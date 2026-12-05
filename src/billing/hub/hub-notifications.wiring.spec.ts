import { getQueueToken } from '@nestjs/bullmq';
import { Global, Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { HubOrderStatus } from '@prisma/client';
import { createHmac } from 'crypto';
import request from 'supertest';
import { setupApp } from '../../app-setup';
import { SESSION_REDIS, SessionService } from '../../auth';
import { PrismaService } from '../../prisma/prisma.service';
import { EMAIL_SEND_QUEUE } from '../../queues/queues';
import { RATE_LIMIT_REDIS } from '../../rate-limit/rate-limit.constants';
import { ReputationService } from '../../reputation';
import {
  CREDIT_REASON_TOPUP,
  CREDIT_REASON_TOPUP_REFUND,
} from '../billing.constants';
import { BillingModule } from '../billing.module';
import { HubInMemoryPrisma } from './fixtures/hub-in-memory-prisma';
import { HUB_NOTIFICATIONS_PATH } from './hub.constants';

/** Double de `ioredis` pour le compteur d'échecs : jamais bloquant ici. */
class FakeThrottleRedis {
  defineCommand(name: string): void {
    (this as unknown as Record<string, unknown>)[name] = (): Promise<
      [number, number, number, number]
    > => Promise.resolve([1, 60_000, 0, 0]);
  }

  disconnect(): void {
    // Aucune socket ouverte.
  }
}

const SECRET = 'whsec_secret_de_test_zendou';

const config: Record<string, unknown> = {
  FRONTEND_ORIGIN: 'http://localhost:3000',
  DJOMY_HUB_ENABLED: true,
  DJOMY_HUB_BASE_URL: 'http://hub.test',
  DJOMY_HUB_APP_KEY: 'cle-hub-de-test',
  DJOMY_HUB_WEBHOOK_SECRET: SECRET,
};

const configService = {
  get: jest.fn((name: string) => config[name]),
} as unknown as ConfigService;

let prisma = new HubInMemoryPrisma();

/** Le module voit toujours le double courant, recréé à chaque test. */
const prismaProxy = new Proxy(
  {},
  {
    get: (_target, property) =>
      (prisma as unknown as Record<string | symbol, unknown>)[property],
  },
);

@Global()
@Module({
  providers: [
    { provide: PrismaService, useValue: prismaProxy },
    { provide: ConfigService, useValue: configService },
    { provide: ReputationService, useValue: {} },
  ],
  exports: [PrismaService, ConfigService, ReputationService],
})
class InfrastructureDoubleModule {}

function sign(body: string, secret = SECRET): string {
  return `v1=${createHmac('sha256', secret).update(body).digest('hex')}`;
}

let eventSequence = 0;

function notification(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  eventSequence += 1;
  return {
    event_id: `evt-${eventSequence}`,
    type: 'payment.completed',
    hub_payment_id: 'pay_1',
    app_reference: 'ord1',
    merchant_reference: 'ZEND-ord1',
    status: 'SUCCESS',
    amount: 50_000,
    currency: 'GNF',
    fee: 750,
    net: 49_250,
    method: 'OM',
    metadata: { orderId: 'ord1', packId: 'starter' },
    paid_at: '2026-11-27T10:01:00.000Z',
    occurred_at: '2026-11-27T10:01:00.000Z',
    ...overrides,
  };
}

/**
 * `POST /v1/billing/hub-notifications` avec le **vrai** `BillingModule` et le
 * vrai `setupApp` (parseur brut de la route compris) : signature, dédup,
 * montant, devise et transitions, de la requête HTTP jusqu'au ledger.
 */
describe('Notifications du hub Djomy (câblage réel)', () => {
  let app: NestExpressApplication;
  let warn: jest.SpyInstance;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [InfrastructureDoubleModule, BillingModule],
    })
      .overrideProvider(getQueueToken(EMAIL_SEND_QUEUE))
      .useValue({ add: jest.fn() })
      .overrideProvider(RATE_LIMIT_REDIS)
      .useValue(new FakeThrottleRedis())
      .overrideProvider(SESSION_REDIS)
      .useValue({ disconnect: jest.fn() })
      .overrideProvider(SessionService)
      .useValue({ resolve: jest.fn(), destroy: jest.fn() })
      .compile();

    app = moduleRef.createNestApplication<NestExpressApplication>({
      logger: false,
    });
    setupApp(app, configService);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    prisma = new HubInMemoryPrisma();
    prisma.seedOrder({ id: 'ord1', hubPaymentId: 'pay_1' });
    config.DJOMY_HUB_WEBHOOK_SECRET = SECRET;
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });

  afterEach(() => {
    warn.mockRestore();
  });

  const post = (
    body: string,
    headers: Record<string, string | undefined> = {},
  ): request.Test => {
    const req = request(app.getHttpServer())
      .post(HUB_NOTIFICATIONS_PATH)
      .set('Content-Type', 'application/json');
    for (const [name, value] of Object.entries(headers)) {
      if (value !== undefined) {
        req.set(name, value);
      }
    }
    return req.send(body);
  };

  /** Notification correctement signée, avec son `X-Hub-Event-Id`. */
  const deliver = (event: Record<string, unknown>): request.Test => {
    const body = JSON.stringify(event);
    return post(body, {
      'X-Hub-Signature': sign(body),
      'X-Hub-Event-Id': event.event_id as string,
    });
  };

  const topups = () =>
    prisma.credits.filter((entry) => entry.reason === CREDIT_REASON_TOPUP);

  // -------------------------------------------------------------------------
  // Signature
  // -------------------------------------------------------------------------

  it('signature valide : 204, commande PAID et pack crédité', async () => {
    const response = await deliver(notification());

    expect(response.status).toBe(204);
    expect(prisma.orders.get('ord1')?.status).toBe(HubOrderStatus.PAID);
    expect(prisma.orders.get('ord1')?.paidAt).toEqual(
      new Date('2026-11-27T10:01:00.000Z'),
    );
    expect(prisma.credits).toEqual([
      {
        userId: 'user_1',
        delta: 15_000,
        reason: CREDIT_REASON_TOPUP,
        reference: 'ord1',
      },
    ]);
    expect(prisma.events.size).toBe(1);
  });

  it('signature fausse : 401 et rien d’écrit', async () => {
    const event = notification();
    const body = JSON.stringify(event);

    const response = await post(body, {
      'X-Hub-Signature': sign(body, 'whsec_autre_secret'),
      'X-Hub-Event-Id': event.event_id as string,
    });

    expect(response.status).toBe(401);
    expect(prisma.events.size).toBe(0);
    expect(prisma.credits).toEqual([]);
    expect(prisma.orders.get('ord1')?.status).toBe(HubOrderStatus.PENDING);
  });

  it('corps modifié après signature : 401 et rien d’écrit', async () => {
    const event = notification();
    const signed = JSON.stringify(event);
    const tampered = JSON.stringify({ ...event, amount: 1 });

    const response = await post(tampered, {
      'X-Hub-Signature': sign(signed),
    });

    expect(response.status).toBe(401);
    expect(prisma.events.size).toBe(0);
    expect(prisma.credits).toEqual([]);
  });

  it('signature absente : 401 et rien d’écrit', async () => {
    const response = await post(JSON.stringify(notification()));

    expect(response.status).toBe(401);
    expect(prisma.events.size).toBe(0);
    expect(prisma.credits).toEqual([]);
  });

  it('signature juste mais sans le préfixe v1= : 401 et rien d’écrit', async () => {
    const body = JSON.stringify(notification());

    const response = await post(body, {
      'X-Hub-Signature': sign(body).slice('v1='.length),
    });

    expect(response.status).toBe(401);
    expect(prisma.events.size).toBe(0);
    expect(prisma.credits).toEqual([]);
  });

  it('signature tronquée : 401 sans lever d’erreur interne', async () => {
    const body = JSON.stringify(notification());

    const response = await post(body, {
      'X-Hub-Signature': sign(body).slice(0, 40),
    });

    expect(response.status).toBe(401);
    expect(prisma.events.size).toBe(0);
  });

  it('secret non configuré : 404, rien d’écrit', async () => {
    config.DJOMY_HUB_WEBHOOK_SECRET = undefined;

    const response = await deliver(notification());

    expect(response.status).toBe(404);
    expect(prisma.events.size).toBe(0);
  });

  it('X-Hub-Event-Id différent de event_id : 400, rien d’écrit', async () => {
    const body = JSON.stringify(notification());

    const response = await post(body, {
      'X-Hub-Signature': sign(body),
      'X-Hub-Event-Id': 'autre-evenement',
    });

    expect(response.status).toBe(400);
    expect(prisma.events.size).toBe(0);
    expect(prisma.credits).toEqual([]);
  });

  it('corps signé mais sans event_id : 400, rien d’écrit', async () => {
    const body = JSON.stringify({ type: 'payment.completed' });

    const response = await post(body, { 'X-Hub-Signature': sign(body) });

    expect(response.status).toBe(400);
    expect(prisma.events.size).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Déduplication et crédit unique
  // -------------------------------------------------------------------------

  it('doublon du même event : 2xx les deux fois, un seul crédit', async () => {
    const event = notification();

    const first = await deliver(event);
    const second = await deliver(event);

    expect(first.status).toBe(204);
    expect(second.status).toBe(204);
    expect(prisma.events.size).toBe(1);
    expect(topups()).toHaveLength(1);
  });

  it('deux payment.completed d’event_id différents : un seul crédit', async () => {
    await deliver(notification());
    const second = await deliver(notification());

    expect(second.status).toBe(204);
    expect(prisma.events.size).toBe(2);
    expect(topups()).toHaveLength(1);
    expect(prisma.balance('user_1')).toBe(15_000);
  });

  it('payment.failed renvoyé après une relance : ignoré, la commande reste PENDING', async () => {
    const failed = notification({ type: 'payment.failed', status: 'FAILED' });
    await deliver(failed);
    expect(prisma.orders.get('ord1')?.status).toBe(HubOrderStatus.FAILED);
    // Relance réussie entre-temps : la commande repasse PENDING.
    prisma.orders.get('ord1')!.status = HubOrderStatus.PENDING;

    const again = await deliver(failed);

    expect(again.status).toBe(204);
    expect(prisma.orders.get('ord1')?.status).toBe(HubOrderStatus.PENDING);
  });

  // -------------------------------------------------------------------------
  // Montant, devise, référence
  // -------------------------------------------------------------------------

  it('montant différent de la commande : enregistré, rien crédité, warn, 2xx', async () => {
    const response = await deliver(notification({ amount: 5_000 }));

    expect(response.status).toBe(204);
    expect(prisma.events.size).toBe(1);
    expect(prisma.credits).toEqual([]);
    expect(prisma.orders.get('ord1')?.status).toBe(HubOrderStatus.PENDING);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('montant ou devise'),
    );
  });

  it('devise différente : enregistré, rien crédité, warn, 2xx', async () => {
    const response = await deliver(notification({ currency: 'XOF' }));

    expect(response.status).toBe(204);
    expect(prisma.events.size).toBe(1);
    expect(prisma.credits).toEqual([]);
    expect(prisma.orders.get('ord1')?.status).toBe(HubOrderStatus.PENDING);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('montant ou devise'),
    );
  });

  it('référence inconnue : enregistré sans commande, rien crédité, warn, 2xx', async () => {
    const event = notification({ app_reference: 'inconnue' });

    const response = await deliver(event);

    expect(response.status).toBe(204);
    expect(prisma.events.get(event.event_id as string)?.orderId).toBeNull();
    expect(prisma.credits).toEqual([]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('référence inconnue'),
    );
  });

  // -------------------------------------------------------------------------
  // Ordre non garanti
  // -------------------------------------------------------------------------

  it('failed puis completed (relance réussie) : FAILED puis PAID, un crédit', async () => {
    await deliver(notification({ type: 'payment.failed', status: 'FAILED' }));
    expect(prisma.orders.get('ord1')?.status).toBe(HubOrderStatus.FAILED);
    expect(prisma.credits).toEqual([]);

    await deliver(notification());

    expect(prisma.orders.get('ord1')?.status).toBe(HubOrderStatus.PAID);
    expect(topups()).toHaveLength(1);
  });

  it('completed puis failed : reste PAID, jamais dé-crédité', async () => {
    await deliver(notification());
    await deliver(notification({ type: 'payment.failed', status: 'FAILED' }));

    expect(prisma.orders.get('ord1')?.status).toBe(HubOrderStatus.PAID);
    expect(prisma.credits).toHaveLength(1);
    expect(prisma.balance('user_1')).toBe(15_000);
  });

  // -------------------------------------------------------------------------
  // Remboursement (option A)
  // -------------------------------------------------------------------------

  const refunded = () =>
    notification({ type: 'payment.refunded', status: 'REFUNDED' });

  it('refunded avec solde suffisant : reprend le pack entier', async () => {
    await deliver(notification());

    const response = await deliver(refunded());

    expect(response.status).toBe(204);
    const order = prisma.orders.get('ord1');
    expect(order?.status).toBe(HubOrderStatus.REFUNDED);
    expect(order?.refundShortfall).toBe(0);
    expect(
      prisma.credits.filter(
        (entry) => entry.reason === CREDIT_REASON_TOPUP_REFUND,
      ),
    ).toEqual([
      {
        userId: 'user_1',
        delta: -15_000,
        reason: CREDIT_REASON_TOPUP_REFUND,
        reference: 'ord1',
      },
    ]);
    expect(prisma.balance('user_1')).toBe(0);
  });

  it('refunded : verrou de la commande, puis verrou du compte, puis lecture du plafond (V25)', async () => {
    await deliver(notification());
    prisma.lockLog.length = 0;

    await deliver(refunded());

    expect(prisma.lockLog).toEqual([
      'order:ord1',
      'user:user_1',
      'balance:user_1',
    ]);
  });

  it('refunded avec solde insuffisant : plafonné au solde, écart gardé et journalisé', async () => {
    await deliver(notification());
    // 11 000 crédits déjà consommés : il en reste 4 000.
    prisma.credits.push({
      userId: 'user_1',
      delta: -11_000,
      reason: 'EMAIL_SEND',
      reference: 'em_1',
    });

    await deliver(refunded());

    const order = prisma.orders.get('ord1');
    expect(order?.status).toBe(HubOrderStatus.REFUNDED);
    expect(order?.refundShortfall).toBe(11_000);
    expect(
      prisma.credits.filter(
        (entry) => entry.reason === CREDIT_REASON_TOPUP_REFUND,
      ),
    ).toEqual([expect.objectContaining({ delta: -4_000, reference: 'ord1' })]);
    expect(prisma.balance('user_1')).toBe(0);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('11000 crédits sur 15000 non repris'),
    );
  });

  it('refunded avec solde déjà négatif : aucun débit, tout en écart', async () => {
    await deliver(notification());
    prisma.credits.push({
      userId: 'user_1',
      delta: -16_000,
      reason: 'EMAIL_SEND',
      reference: 'em_1',
    });

    await deliver(refunded());

    expect(prisma.orders.get('ord1')?.refundShortfall).toBe(15_000);
    expect(
      prisma.credits.filter(
        (entry) => entry.reason === CREDIT_REASON_TOPUP_REFUND,
      ),
    ).toEqual([]);
    expect(prisma.balance('user_1')).toBe(-1_000);
  });

  it('deux payment.refunded d’event_id différents : un seul débit', async () => {
    await deliver(notification());
    await deliver(refunded());
    await deliver(refunded());

    expect(
      prisma.credits.filter(
        (entry) => entry.reason === CREDIT_REASON_TOPUP_REFUND,
      ),
    ).toHaveLength(1);
    expect(prisma.balance('user_1')).toBe(0);
    expect(prisma.orders.get('ord1')?.refundShortfall).toBe(0);
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('jamais créditée'),
    );
  });

  it('refunded arrivé avant completed : jamais crédité ni débité', async () => {
    // Crédits venus d'ailleurs : rien ne doit y être prélevé.
    const grant = {
      userId: 'user_1',
      delta: 20_000,
      reason: 'ADMIN_GRANT',
      reference: null,
    };
    prisma.credits.push(grant);

    await deliver(refunded());
    await deliver(notification());

    expect(prisma.orders.get('ord1')?.status).toBe(HubOrderStatus.REFUNDED);
    expect(prisma.credits).toEqual([grant]);
  });
});
