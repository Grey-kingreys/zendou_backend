import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { HubOrderStatus, Prisma, type HubOrder } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { lockUserLedger, readLockedBalance } from '../credit-ledger-lock';
import {
  CREDIT_REASON_TOPUP,
  CREDIT_REASON_TOPUP_REFUND,
} from '../billing.constants';
import {
  HUB_CURRENCY,
  INVALID_EVENT_MESSAGE,
  INVALID_SIGNATURE_MESSAGE,
  PAYMENT_FAILED_REASON,
} from './hub.constants';
import { isValidHubSignature } from './hub-signature';
import type { HubNotification } from './hub.types';

type Tx = Prisma.TransactionClient;

/** Plus long `event_id` accepté (le hub envoie un UUID). */
const MAX_EVENT_ID_LENGTH = 200;

/**
 * Notifications du hub Djomy (`POST /v1/billing/hub-notifications`), seule
 * source du crédit d'un pack payé par le hub (V24).
 *
 * Ordre des vérifications, imposé par le contrat du hub : signature du corps
 * brut (rien n'est écrit sans elle), déduplication par `event_id` (contrainte
 * d'unicité), puis montant et devise contre la commande. Tout se passe dans
 * une transaction qui verrouille la ligne de la commande (`FOR UPDATE`) : deux
 * notifications du même paiement, même d'`event_id` différents et
 * simultanées, sont traitées l'une après l'autre, et la seconde voit l'état
 * écrit par la première.
 */
@Injectable()
export class HubNotificationsService {
  private readonly logger = new Logger(HubNotificationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
  ) {}

  async receive(
    rawBody: unknown,
    signature: string | undefined,
    eventIdHeader: string | undefined,
  ): Promise<void> {
    const secret = this.configService.get<string>('DJOMY_HUB_WEBHOOK_SECRET');
    if (!secret) {
      throw new NotFoundException();
    }

    if (
      !Buffer.isBuffer(rawBody) ||
      !isValidHubSignature(rawBody, signature, secret)
    ) {
      throw new UnauthorizedException(INVALID_SIGNATURE_MESSAGE);
    }

    const event = parseNotification(rawBody);
    if (
      !event ||
      (eventIdHeader !== undefined && eventIdHeader !== event.event_id)
    ) {
      throw new BadRequestException(INVALID_EVENT_MESSAGE);
    }

    await this.prisma.$transaction((tx) => this.apply(tx, event));
  }

  private async apply(tx: Tx, event: ParsedNotification): Promise<void> {
    const reference =
      typeof event.app_reference === 'string' ? event.app_reference : null;

    // Verrou de la commande AVANT tout le reste : il sérialise les
    // notifications d'un même paiement jusqu'à la fin de la transaction.
    const locked = reference
      ? await tx.$queryRaw<{ id: string }[]>`
          SELECT "id" FROM "HubOrder" WHERE "id" = ${reference} FOR UPDATE`
      : [];
    const orderId = locked[0]?.id ?? null;

    const inserted = await tx.hubNotificationEvent.createMany({
      data: [
        {
          eventId: event.event_id,
          type: event.type,
          hubPaymentId:
            typeof event.hub_payment_id === 'string'
              ? event.hub_payment_id
              : null,
          orderId,
          occurredAt: parseDate(event.occurred_at),
          payload: event.payload,
        },
      ],
      skipDuplicates: true,
    });

    if (inserted.count === 0) {
      this.logger.log(`Notification ${event.event_id} déjà reçue, ignorée`);
      return;
    }

    if (!orderId) {
      this.logger.warn(
        `Notification ${event.event_id} (${event.type}) pour une référence inconnue, rien appliqué`,
      );
      return;
    }

    const order = await tx.hubOrder.findUniqueOrThrow({
      where: { id: orderId },
    });

    if (event.amount !== order.amountGnf || event.currency !== HUB_CURRENCY) {
      this.logger.warn(
        `Notification ${event.event_id} (${event.type}) : montant ou devise différents de la commande ${order.id}, rien appliqué`,
      );
      return;
    }

    switch (event.type) {
      case 'payment.completed':
        return this.completed(tx, order, event);
      case 'payment.failed':
        return this.failed(tx, order, event);
      case 'payment.refunded':
        return this.refunded(tx, order, event);
      default:
        this.logger.warn(
          `Notification ${event.event_id} de type inconnu (${event.type}), enregistrée sans effet`,
        );
    }
  }

  /** PENDING ou FAILED vers PAID, et le crédit du pack, une seule fois. */
  private async completed(
    tx: Tx,
    order: HubOrder,
    event: ParsedNotification,
  ): Promise<void> {
    if (
      order.status !== HubOrderStatus.PENDING &&
      order.status !== HubOrderStatus.FAILED
    ) {
      this.logger.log(
        `Notification ${event.event_id} : commande ${order.id} déjà ${order.status}, aucun crédit`,
      );
      return;
    }

    await tx.hubOrder.update({
      where: { id: order.id },
      data: {
        status: HubOrderStatus.PAID,
        hubStatus: 'SUCCESS',
        hubPaymentId: order.hubPaymentId ?? hubPaymentIdOf(event),
        paidAt: parseDate(event.paid_at) ?? new Date(),
        failureReason: null,
        retryAfter: null,
      },
    });

    await tx.creditEntry.create({
      data: {
        userId: order.userId,
        delta: order.credits,
        reason: CREDIT_REASON_TOPUP,
        reference: order.id,
      },
    });

    this.logger.log(
      `Commande ${order.id} payée : ${order.credits} crédits ajoutés`,
    );
  }

  /**
   * Échec du paiement. Une commande déjà payée ou remboursée n'est jamais
   * touchée : un `payment.failed` d'une tentative précédente peut arriver
   * après le `payment.completed` (ordre non garanti).
   */
  private async failed(
    tx: Tx,
    order: HubOrder,
    event: ParsedNotification,
  ): Promise<void> {
    if (order.status !== HubOrderStatus.PENDING) {
      return;
    }

    await tx.hubOrder.update({
      where: { id: order.id },
      data: {
        status: HubOrderStatus.FAILED,
        hubStatus: typeof event.status === 'string' ? event.status : 'FAILED',
        hubPaymentId: order.hubPaymentId ?? hubPaymentIdOf(event),
        failureReason: PAYMENT_FAILED_REASON,
      },
    });
  }

  /**
   * Remboursement, option A : les crédits du pack sont repris, plafonnés au
   * solde du moment (jamais de solde négatif) ; l'écart est gardé sur la
   * commande et journalisé pour l'admin.
   */
  private async refunded(
    tx: Tx,
    order: HubOrder,
    event: ParsedNotification,
  ): Promise<void> {
    if (order.status === HubOrderStatus.REFUNDED) {
      return;
    }

    if (order.status !== HubOrderStatus.PAID) {
      // Remboursement reçu avant le `payment.completed` : rien n'a été
      // crédité, rien à reprendre ; le `completed` arrivé ensuite ne
      // créditera pas une commande REFUNDED.
      await tx.hubOrder.update({
        where: { id: order.id },
        data: { status: HubOrderStatus.REFUNDED, hubStatus: 'REFUNDED' },
      });
      this.logger.warn(
        `Notification ${event.event_id} : remboursement de la commande ${order.id} jamais créditée`,
      );
      return;
    }

    // V25 : verrou du compte AVANT de lire le solde (ordre : commande, puis
    // User, voir `credit-ledger-lock.ts`). Sans lui, un envoi concurrent
    // pourrait consommer des crédits entre la lecture du plafond et la reprise,
    // et le solde passerait sous zéro.
    await lockUserLedger(tx, order.userId);
    const balance = await readLockedBalance(tx, order.userId);
    const taken = Math.min(order.credits, Math.max(balance, 0));
    const shortfall = order.credits - taken;

    await tx.hubOrder.update({
      where: { id: order.id },
      data: {
        status: HubOrderStatus.REFUNDED,
        hubStatus: 'REFUNDED',
        refundShortfall: shortfall,
      },
    });

    if (taken > 0) {
      await tx.creditEntry.create({
        data: {
          userId: order.userId,
          delta: -taken,
          reason: CREDIT_REASON_TOPUP_REFUND,
          reference: order.id,
        },
      });
    }

    if (shortfall > 0) {
      this.logger.warn(
        `Commande ${order.id} remboursée : ${shortfall} crédits sur ${order.credits} non repris faute de solde (utilisateur ${order.userId})`,
      );
    }
  }
}

interface ParsedNotification extends HubNotification {
  payload: Prisma.InputJsonObject;
}

/** Corps signé mais inexploitable (pas d'objet, pas d'`event_id` ou de `type`) : `null`. */
function parseNotification(rawBody: Buffer): ParsedNotification | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }

  const body = parsed as Record<string, unknown>;
  if (
    typeof body.event_id !== 'string' ||
    body.event_id.length === 0 ||
    body.event_id.length > MAX_EVENT_ID_LENGTH ||
    typeof body.type !== 'string'
  ) {
    return null;
  }

  return {
    ...(body as unknown as HubNotification),
    payload: body as Prisma.InputJsonObject,
  };
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== 'string') {
    return null;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function hubPaymentIdOf(event: HubNotification): string | null {
  return typeof event.hub_payment_id === 'string' ? event.hub_payment_id : null;
}
