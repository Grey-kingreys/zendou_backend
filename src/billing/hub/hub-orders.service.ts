import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  HubOrderStatus,
  HubPaymentMethod,
  type HubOrder,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  DEFAULT_LIMIT,
  DEFAULT_PAGE,
  MAX_LIMIT,
  PACK_NOT_FOUND_MESSAGE,
  PACK_NOT_PURCHASABLE_MESSAGE,
} from '../billing.constants';
import { findPack } from '../packs';
import type { RawEntriesListQuery } from '../billing.types';
import { HubApiError, HubClient, HubUnavailableError } from './hub.client';
import {
  HUB_CONFLICT_FALLBACK_MESSAGE,
  HUB_CONFLICT_MESSAGES,
  HUB_DISABLED_MESSAGE,
  HUB_FAILED_STATUSES,
  HUB_METHODS,
  HUB_MISCONFIGURED_MESSAGE,
  HUB_READ_MIN_INTERVAL_MS,
  HUB_START_FAILED_REASON,
  HUB_UNAVAILABLE_MESSAGE,
  ORDER_NOT_FOUND_MESSAGE,
  OTP_REJECTED_MESSAGE,
  PAYER_ACCOUNT_INVALID_MESSAGE,
  PAYER_IDENTIFIER_INVALID_MESSAGE,
  PAYER_IDENTIFIER_REQUIRED_MESSAGE,
  PAYER_PHONE_INVALID_MESSAGE,
  PAYMENT_REJECTED_REASON,
} from './hub.constants';
import type { CreateHubOrderDto } from './dto/create-hub-order.dto';
import type { HubOrderOtpDto } from './dto/hub-order-otp.dto';
import type { RetryHubOrderDto } from './dto/retry-hub-order.dto';
import type {
  HubMethodsResponse,
  HubOrderItem,
  HubOrderNext,
  HubPayment,
  PaginatedHubOrders,
} from './hub.types';

/** Statuts Zendou d'où une relance ou un refus du hub peut encore partir. */
const OPEN_STATUSES: HubOrderStatus[] = [
  HubOrderStatus.PENDING,
  HubOrderStatus.FAILED,
];

/**
 * Commandes de packs payées par le hub Djomy (V24). Ce service **ne crédite
 * jamais** : le crédit n'est écrit que par `HubNotificationsService`, sur une
 * notification `payment.completed` signée. Les lectures du hub faites ici ne
 * servent qu'à l'affichage (`hubStatus`, `next`).
 */
@Injectable()
export class HubOrdersService {
  private readonly logger = new Logger(HubOrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly hubClient: HubClient,
  ) {}

  listMethods(): HubMethodsResponse {
    return this.isEnabled()
      ? { enabled: true, methods: HUB_METHODS.map((method) => ({ ...method })) }
      : { enabled: false, methods: [] };
  }

  /**
   * Crée la commande puis le paiement chez le hub. Montant et crédits viennent
   * du pack côté serveur, jamais du client. L'`app_reference` est l'id de la
   * commande : une seule commande, quoi que réponde le hub.
   */
  async createOrder(
    userId: string,
    dto: CreateHubOrderDto,
  ): Promise<HubOrderItem> {
    this.assertEnabled();

    const pack = findPack(dto.packId);
    if (!pack) {
      throw new BadRequestException(PACK_NOT_FOUND_MESSAGE);
    }
    if (!pack.purchasable) {
      throw new BadRequestException(PACK_NOT_PURCHASABLE_MESSAGE);
    }

    const payerIdentifier = this.requirePayerIdentifier(
      dto.method,
      dto.payerIdentifier,
    );

    const order = await this.prisma.hubOrder.create({
      data: {
        userId,
        packId: pack.id,
        credits: pack.credits,
        amountGnf: pack.amountGnf,
        method: dto.method,
      },
    });

    try {
      const payment = await this.hubClient.createPayment({
        app_reference: order.id,
        amount: pack.amountGnf,
        method: dto.method,
        ...(payerIdentifier ? { payer_identifier: payerIdentifier } : {}),
        ...this.paymentTexts(order),
        metadata: { orderId: order.id, packId: pack.id },
      });

      return this.toItem(await this.applyStartedPayment(order, payment));
    } catch (error) {
      return this.handleStartError(order, error, 'create');
    }
  }

  async listOrders(
    userId: string,
    query: RawEntriesListQuery,
  ): Promise<PaginatedHubOrders> {
    const page = this.parsePositiveInt(query.page, 'page', DEFAULT_PAGE);
    const limit = this.parsePositiveInt(
      query.limit,
      'limit',
      DEFAULT_LIMIT,
      MAX_LIMIT,
    );

    const [orders, total] = await Promise.all([
      this.prisma.hubOrder.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.hubOrder.count({ where: { userId } }),
    ]);

    return {
      items: orders.map((order) => this.toItem(order)),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Commande du seul propriétaire (404 sinon). Une commande `PENDING` est
   * relue chez le hub au plus toutes les 3 s, pour l'affichage seulement :
   * cette route ne crédite jamais, même si le hub répond `SUCCESS`.
   */
  async getOrder(userId: string, id: string): Promise<HubOrderItem> {
    const order = await this.findOwned(userId, id);

    if (order.status !== HubOrderStatus.PENDING || !this.isEnabled()) {
      return this.toItem(order);
    }

    return this.toItem(await this.refreshFromHub(order));
  }

  async confirmOtp(
    userId: string,
    id: string,
    dto: HubOrderOtpDto,
  ): Promise<HubOrderItem> {
    this.assertEnabled();
    const order = await this.findOwned(userId, id);

    if (!order.hubPaymentId) {
      throw this.conflict('PAYMENT_NOT_READY');
    }

    try {
      const payment = await this.hubClient.confirmOtp(
        order.hubPaymentId,
        dto.code,
      );
      return this.toItem(
        await this.prisma.hubOrder.update({
          where: { id: order.id },
          data: { hubStatus: payment.status, lastHubReadAt: new Date() },
        }),
      );
    } catch (error) {
      if (error instanceof HubApiError) {
        if (error.status === 409) {
          throw this.conflict(error.code);
        }
        if (error.status === 400 || error.status === 422) {
          throw new BadRequestException({
            message: OTP_REJECTED_MESSAGE,
            field: 'code',
            code: error.code,
          });
        }
      }
      throw this.unexpectedHubError(order, error);
    }
  }

  /**
   * Nouvelle tentative pour la même commande (même `app_reference`). Une
   * commande dont la création est restée sans réponse du hub (502) n'a pas
   * encore de `hubPaymentId` : on le cherche par référence, et si le hub n'a
   * rien, on relance la création (idempotente côté hub).
   */
  async retryOrder(
    userId: string,
    id: string,
    dto: RetryHubOrderDto,
  ): Promise<HubOrderItem> {
    this.assertEnabled();
    const order = await this.findOwned(userId, id);

    if (!OPEN_STATUSES.includes(order.status)) {
      throw this.conflict('PAYMENT_ALREADY_PAID');
    }

    const payerIdentifier = this.requirePayerIdentifier(
      order.method,
      dto.payerIdentifier,
    );

    try {
      const hubPaymentId =
        order.hubPaymentId ?? (await this.findHubPaymentId(order));

      const payment = hubPaymentId
        ? await this.hubClient.retryPayment(hubPaymentId, {
            ...(payerIdentifier ? { payer_identifier: payerIdentifier } : {}),
            ...this.paymentTexts(order),
          })
        : await this.hubClient.createPayment({
            app_reference: order.id,
            amount: order.amountGnf,
            method: order.method,
            ...(payerIdentifier ? { payer_identifier: payerIdentifier } : {}),
            ...this.paymentTexts(order),
            metadata: { orderId: order.id, packId: order.packId },
          });

      return this.toItem(await this.applyStartedPayment(order, payment));
    } catch (error) {
      return this.handleStartError(order, error, 'retry');
    }
  }

  /**
   * Écrit la réponse du hub à une création ou une relance. Une commande
   * `FAILED` relancée repasse `PENDING` ; une commande payée ou remboursée
   * entre-temps (notification) n'est jamais réécrite.
   */
  private async applyStartedPayment(
    order: HubOrder,
    payment: HubPayment,
  ): Promise<HubOrder> {
    await this.prisma.hubOrder.updateMany({
      where: { id: order.id, status: { in: OPEN_STATUSES } },
      data: {
        status: HubOrderStatus.PENDING,
        hubPaymentId: payment.hub_payment_id,
        hubStatus: payment.status,
        redirectUrl: payment.redirect_url ?? null,
        otpRequired: payment.otp_required === true,
        attempt: payment.attempt ?? order.attempt,
        failureReason: null,
        retryAfter: null,
      },
    });

    return this.prisma.hubOrder.findUniqueOrThrow({ where: { id: order.id } });
  }

  /**
   * Traduction des erreurs du hub à la création et à la relance (contrat V24).
   */
  private async handleStartError(
    order: HubOrder,
    error: unknown,
    context: 'create' | 'retry',
  ): Promise<HubOrderItem> {
    // Issue inconnue (502 du hub, réseau, délai) : le hub a pu créer le
    // paiement. La commande reste PENDING, jamais de seconde commande.
    if (
      error instanceof HubUnavailableError ||
      (error instanceof HubApiError && error.status >= 500)
    ) {
      this.logger.warn(
        `Hub Djomy sans réponse exploitable pour la commande ${order.id} (${context}) : ${describeHubError(error)}`,
      );
      return this.toItem(
        await this.updateIfOpen(order, {
          status: HubOrderStatus.PENDING,
          hubStatus: context === 'retry' ? 'PENDING' : order.hubStatus,
          redirectUrl: null,
          otpRequired: false,
          failureReason: null,
        }),
      );
    }

    if (!(error instanceof HubApiError)) {
      throw error;
    }

    if (
      error.status === 400 &&
      (error.code === 'VALIDATION_FAILED' ||
        error.code === 'INVALID_PAYER_IDENTIFIER')
    ) {
      const message = this.payerIdentifierMessage(order.method);
      if (context === 'create') {
        await this.updateIfOpen(order, {
          status: HubOrderStatus.FAILED,
          failureReason: message,
        });
      }
      throw new BadRequestException({
        message,
        field: 'payerIdentifier',
        code: error.code,
      });
    }

    if (error.status === 422) {
      return this.toItem(
        await this.updateIfOpen(order, {
          status: HubOrderStatus.FAILED,
          hubStatus: 'FAILED',
          redirectUrl: null,
          otpRequired: false,
          failureReason: PAYMENT_REJECTED_REASON,
        }),
      );
    }

    if (error.status === 409) {
      if (error.code === 'RETRY_LOCKED') {
        const retryAfter = readRetryAfter(error.details);
        if (retryAfter) {
          await this.updateIfOpen(order, { retryAfter });
        }
        throw this.conflict(error.code, retryAfter);
      }
      if (context === 'create') {
        await this.updateIfOpen(order, {
          status: HubOrderStatus.FAILED,
          failureReason: HUB_START_FAILED_REASON,
        });
      }
      throw this.conflict(error.code);
    }

    if (context === 'create') {
      await this.updateIfOpen(order, {
        status: HubOrderStatus.FAILED,
        failureReason: HUB_START_FAILED_REASON,
      });
    }
    throw this.unexpectedHubError(order, error);
  }

  /** Mise à jour qui ne touche jamais une commande payée ou remboursée. */
  private async updateIfOpen(
    order: HubOrder,
    data: Partial<
      Pick<
        HubOrder,
        | 'status'
        | 'hubStatus'
        | 'redirectUrl'
        | 'otpRequired'
        | 'failureReason'
        | 'retryAfter'
      >
    >,
  ): Promise<HubOrder> {
    await this.prisma.hubOrder.updateMany({
      where: { id: order.id, status: { in: OPEN_STATUSES } },
      data,
    });
    return this.prisma.hubOrder.findUniqueOrThrow({ where: { id: order.id } });
  }

  private async refreshFromHub(order: HubOrder): Promise<HubOrder> {
    const now = new Date();

    // Réservation atomique de la relecture : deux GET simultanés, ou deux
    // onglets qui relisent toutes les secondes, ne font qu'un appel au hub
    // par fenêtre de 3 s.
    const claimed = await this.prisma.hubOrder.updateMany({
      where: {
        id: order.id,
        status: HubOrderStatus.PENDING,
        OR: [
          { lastHubReadAt: null },
          {
            lastHubReadAt: {
              lt: new Date(now.getTime() - HUB_READ_MIN_INTERVAL_MS),
            },
          },
        ],
      },
      data: { lastHubReadAt: now },
    });

    if (claimed.count === 0) {
      return order;
    }

    try {
      const payment = order.hubPaymentId
        ? await this.hubClient.getPayment(order.hubPaymentId)
        : await this.hubClient.getPaymentByReference(order.id);

      // Affichage seulement : `status` n'est jamais écrit ici.
      return await this.prisma.hubOrder.update({
        where: { id: order.id },
        data: {
          hubStatus: payment.status,
          hubPaymentId: order.hubPaymentId ?? payment.hub_payment_id,
        },
      });
    } catch (error) {
      if (!(error instanceof HubApiError && error.status === 404)) {
        this.logger.warn(
          `Relecture du hub impossible pour la commande ${order.id} : ${describeHubError(error)}`,
        );
      }
      return { ...order, lastHubReadAt: now };
    }
  }

  /** `hub_payment_id` d'une commande créée sans réponse du hub, ou `null`. */
  private async findHubPaymentId(order: HubOrder): Promise<string | null> {
    try {
      const payment = await this.hubClient.getPaymentByReference(order.id);
      return payment.hub_payment_id;
    } catch (error) {
      if (error instanceof HubApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  private async findOwned(userId: string, id: string): Promise<HubOrder> {
    const order = await this.prisma.hubOrder.findFirst({
      where: { id, userId },
    });

    if (!order) {
      throw new NotFoundException(ORDER_NOT_FOUND_MESSAGE);
    }

    return order;
  }

  private toItem(order: HubOrder): HubOrderItem {
    return {
      id: order.id,
      packId: order.packId,
      credits: order.credits,
      amountGnf: order.amountGnf,
      method: order.method,
      status: order.status,
      hubStatus: order.hubStatus,
      next: nextStep(order),
      redirectUrl: order.redirectUrl,
      attempt: order.attempt,
      failureReason: order.failureReason,
      retryAfter: order.retryAfter,
      createdAt: order.createdAt,
      paidAt: order.paidAt,
    };
  }

  /** Description et URLs de retour envoyées au hub pour une commande. */
  private paymentTexts(order: HubOrder): {
    description: string;
    return_url: string;
    cancel_url: string;
  } {
    const pack = findPack(order.packId);
    const base = (
      this.configService.get<string>('APP_BASE_URL') ??
      this.configService.get<string>('FRONTEND_ORIGIN') ??
      ''
    ).replace(/\/+$/, '');
    const returnUrl = `${base}/dashboard/facturation/paiement/${order.id}`;

    return {
      description: `Pack ${pack?.label ?? order.packId}, ${order.credits} crédits`,
      return_url: returnUrl,
      cancel_url: `${returnUrl}?annule=1`,
    };
  }

  /**
   * Identifiant du payeur, obligatoire sauf pour la carte. Sa forme fine est
   * contrôlée par le hub ; il n'est jamais enregistré ni journalisé.
   */
  private requirePayerIdentifier(
    method: HubPaymentMethod,
    raw: string | undefined,
  ): string | undefined {
    const value = raw?.trim() || undefined;

    if (!value && method !== HubPaymentMethod.CARD) {
      throw new BadRequestException({
        message: PAYER_IDENTIFIER_REQUIRED_MESSAGE,
        field: 'payerIdentifier',
      });
    }

    return value;
  }

  private payerIdentifierMessage(method: HubPaymentMethod): string {
    const kind = HUB_METHODS.find((item) => item.id === method)?.identifier;
    if (kind === 'PHONE') {
      return PAYER_PHONE_INVALID_MESSAGE;
    }
    if (kind === 'ACCOUNT') {
      return PAYER_ACCOUNT_INVALID_MESSAGE;
    }
    return PAYER_IDENTIFIER_INVALID_MESSAGE;
  }

  private conflict(code: string, retryAfter?: Date): ConflictException {
    return new ConflictException({
      message: HUB_CONFLICT_MESSAGES[code] ?? HUB_CONFLICT_FALLBACK_MESSAGE,
      code,
      ...(retryAfter ? { retryAfter: retryAfter.toISOString() } : {}),
    });
  }

  /**
   * Erreur du hub hors contrat (clé refusée, produit suspendu, 404...) ou
   * hub sans réponse en dehors d'une création : journalisée sans la clé, et
   * rendue au client sans détail interne.
   */
  private unexpectedHubError(order: HubOrder, error: unknown): Error {
    if (
      error instanceof HubUnavailableError ||
      (error instanceof HubApiError && error.status >= 500)
    ) {
      this.logger.warn(
        `Hub Djomy sans réponse exploitable pour la commande ${order.id} : ${describeHubError(error)}`,
      );
      return new BadGatewayException({
        message: HUB_UNAVAILABLE_MESSAGE,
        code: 'HUB_UNAVAILABLE',
      });
    }

    if (error instanceof HubApiError) {
      this.logger.error(
        `Erreur inattendue du hub Djomy pour la commande ${order.id} : ${describeHubError(error)}`,
      );
      return new ServiceUnavailableException(HUB_MISCONFIGURED_MESSAGE);
    }

    return error instanceof Error ? error : new Error(String(error));
  }

  private isEnabled(): boolean {
    return this.configService.get<boolean>('DJOMY_HUB_ENABLED') === true;
  }

  private assertEnabled(): void {
    if (!this.isEnabled()) {
      throw new NotFoundException(HUB_DISABLED_MESSAGE);
    }
  }

  private parsePositiveInt(
    raw: string | undefined,
    field: string,
    fallback: number,
    max?: number,
  ): number {
    if (raw === undefined || raw === '') {
      return fallback;
    }

    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1) {
      throw new BadRequestException(
        `${field} doit être un entier supérieur ou égal à 1`,
      );
    }

    if (max !== undefined && value > max) {
      throw new BadRequestException(
        `${field} doit être inférieur ou égal à ${max}`,
      );
    }

    return value;
  }
}

/** Écran suivant, décidé d'après l'état Zendou puis la réponse du hub. */
export function nextStep(
  order: Pick<HubOrder, 'status' | 'hubStatus' | 'redirectUrl' | 'otpRequired'>,
): HubOrderNext {
  if (
    order.status === HubOrderStatus.PAID ||
    order.status === HubOrderStatus.REFUNDED
  ) {
    return 'DONE';
  }
  if (order.status === HubOrderStatus.FAILED) {
    return 'FAILED';
  }
  if (order.hubStatus === 'SUCCESS' || order.hubStatus === 'REFUNDED') {
    return 'CONFIRMING';
  }
  if (order.hubStatus && HUB_FAILED_STATUSES.includes(order.hubStatus)) {
    return 'FAILED';
  }
  if (order.redirectUrl) {
    return 'REDIRECT';
  }
  if (order.otpRequired) {
    return 'OTP';
  }
  return 'WAIT';
}

function readRetryAfter(details: unknown): Date | undefined {
  if (typeof details !== 'object' || details === null) {
    return undefined;
  }
  const raw = (details as { retry_after?: unknown }).retry_after;
  if (typeof raw !== 'string') {
    return undefined;
  }
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** Résumé d'erreur du hub pour le journal : statut et code, jamais la clé. */
function describeHubError(error: unknown): string {
  if (error instanceof HubApiError) {
    return `HTTP ${error.status} ${error.code}`;
  }
  return error instanceof Error ? error.message : String(error);
}
