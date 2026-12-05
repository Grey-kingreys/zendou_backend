import { getQueueToken } from '@nestjs/bullmq';
import { Global, Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { HubOrderStatus, UserRole, UserStatus } from '@prisma/client';
import request from 'supertest';
import { setupApp } from '../../app-setup';
import { SESSION_COOKIE_NAME, SESSION_REDIS, SessionService } from '../../auth';
import { PrismaService } from '../../prisma/prisma.service';
import { EMAIL_SEND_QUEUE } from '../../queues/queues';
import { RATE_LIMIT_REDIS } from '../../rate-limit/rate-limit.constants';
import { ReputationService } from '../../reputation';
import { BillingModule } from '../billing.module';
import { HubInMemoryPrisma } from './fixtures/hub-in-memory-prisma';
import { HubApiError, HubClient, HubUnavailableError } from './hub.client';
import {
  HUB_DISABLED_MESSAGE,
  PAYER_IDENTIFIER_REQUIRED_MESSAGE,
  PAYER_PHONE_INVALID_MESSAGE,
  PAYMENT_REJECTED_REASON,
} from './hub.constants';
import type { HubPayment } from './hub.types';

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

const config: Record<string, unknown> = {};

const configService = {
  get: jest.fn((name: string) => config[name]),
} as unknown as ConfigService;

const hubClient = {
  createPayment: jest.fn(),
  getPayment: jest.fn(),
  getPaymentByReference: jest.fn(),
  confirmOtp: jest.fn(),
  retryPayment: jest.fn(),
};

const sessionService = {
  resolve: jest.fn((token: string) =>
    Promise.resolve(
      token === 'jeton-1' ? 'user_1' : token === 'jeton-2' ? 'user_2' : null,
    ),
  ),
  destroy: jest.fn(),
};

function userRecord(id: string) {
  return {
    id,
    email: `${id}@exemple.gn`,
    name: id,
    company: null,
    declaredUsage: null,
    role: UserRole.CUSTOMER,
    status: UserStatus.ACTIVE,
    emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z'),
    passwordHash: 'x',
    googleSub: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    lastActivityAt: new Date(),
  };
}

let prisma = new HubInMemoryPrisma();

const prismaProxy = new Proxy(
  {},
  {
    get: (_target, property) => {
      if (property === 'user') {
        return {
          findUnique: ({ where }: { where: { id: string } }) =>
            Promise.resolve(userRecord(where.id)),
          updateMany: () => Promise.resolve({ count: 0 }),
        };
      }
      return (prisma as unknown as Record<string | symbol, unknown>)[property];
    },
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

/** Corps JSON d'une réponse, typé pour la lecture d'un champ. */
function bodyOf(response: request.Response): Record<string, unknown> {
  return response.body as Record<string, unknown>;
}

function payment(overrides: Partial<HubPayment> = {}): HubPayment {
  return {
    hub_payment_id: 'pay_1',
    app_reference: 'ord1',
    status: 'PENDING',
    amount: 50_000,
    currency: 'GNF',
    method: 'OM',
    otp_required: false,
    redirect_url: null,
    ...overrides,
  };
}

/**
 * Routes `/v1/billing/hub/methods` et `/v1/billing/orders*` avec le **vrai**
 * `BillingModule`, le vrai garde de session et le vrai `setupApp` : seuls la
 * base, Redis et le client du hub sont doublés.
 */
describe('Commandes payées par le hub Djomy (câblage réel)', () => {
  let app: NestExpressApplication;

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
      .useValue(sessionService)
      .overrideProvider(HubClient)
      .useValue(hubClient)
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
    jest.clearAllMocks();
    prisma = new HubInMemoryPrisma();
    Object.assign(config, {
      FRONTEND_ORIGIN: 'http://localhost:3000',
      APP_BASE_URL: 'https://zendou.app',
      DJOMY_HUB_ENABLED: true,
      DJOMY_HUB_BASE_URL: 'http://hub.test',
      DJOMY_HUB_APP_KEY: 'cle-hub-de-test',
      DJOMY_HUB_WEBHOOK_SECRET: 'whsec_test',
    });
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const as = (token: string) => `${SESSION_COOKIE_NAME}=${token}`;
  const server = () => request(app.getHttpServer());
  const createOrder = (body: Record<string, unknown>, token = 'jeton-1') =>
    server().post('/v1/billing/orders').set('Cookie', as(token)).send(body);

  // -------------------------------------------------------------------------
  // Interrupteur
  // -------------------------------------------------------------------------

  describe('interrupteur DJOMY_HUB_ENABLED', () => {
    it('allumé : les six moyens du contrat', async () => {
      const response = await server()
        .get('/v1/billing/hub/methods')
        .set('Cookie', as('jeton-1'));

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        enabled: true,
        methods: [
          { id: 'OM', label: 'Orange Money', identifier: 'PHONE' },
          { id: 'MOMO', label: 'MTN MoMo', identifier: 'PHONE' },
          { id: 'KULU', label: 'Kulu', identifier: 'PHONE' },
          { id: 'PAYCARD', label: 'PayCard', identifier: 'ACCOUNT' },
          { id: 'SOUTRA_MONEY', label: 'Soutra Money', identifier: 'ACCOUNT' },
          { id: 'CARD', label: 'Carte bancaire', identifier: 'NONE' },
        ],
      });
    });

    it('éteint : enabled false et aucun moyen', async () => {
      config.DJOMY_HUB_ENABLED = false;

      const response = await server()
        .get('/v1/billing/hub/methods')
        .set('Cookie', as('jeton-1'));

      expect(response.body).toEqual({ enabled: false, methods: [] });
    });

    it('éteint : création, code et relance en 404, aucun appel au hub', async () => {
      config.DJOMY_HUB_ENABLED = false;
      prisma.seedOrder({ id: 'ord1', hubPaymentId: 'pay_1' });

      const created = await createOrder({
        packId: 'pack-50000',
        method: 'CARD',
      });
      const otp = await server()
        .post('/v1/billing/orders/ord1/otp')
        .set('Cookie', as('jeton-1'))
        .send({ code: '1234' });
      const retry = await server()
        .post('/v1/billing/orders/ord1/retry')
        .set('Cookie', as('jeton-1'))
        .send({ payerIdentifier: '620000000' });

      expect([created.status, otp.status, retry.status]).toEqual([
        404, 404, 404,
      ]);
      expect(bodyOf(created).message).toBe(HUB_DISABLED_MESSAGE);
      expect(prisma.orders.size).toBe(1);
      expect(hubClient.createPayment).not.toHaveBeenCalled();
      expect(hubClient.confirmOtp).not.toHaveBeenCalled();
      expect(hubClient.retryPayment).not.toHaveBeenCalled();
    });

    it('sans session : 401', async () => {
      const response = await server().get('/v1/billing/hub/methods');
      expect(response.status).toBe(401);
    });
  });

  // -------------------------------------------------------------------------
  // Création
  // -------------------------------------------------------------------------

  describe('POST /v1/billing/orders', () => {
    it('envoie au hub le montant du pack lu côté serveur, la description et les URLs du contrat', async () => {
      hubClient.createPayment.mockImplementation(
        (body: { app_reference: string }) =>
          Promise.resolve(payment({ app_reference: body.app_reference })),
      );

      const response = await createOrder({
        packId: 'pack-50000',
        method: 'OM',
        payerIdentifier: ' 620 00 00 00 ',
      });

      expect(response.status).toBe(201);
      const [order] = [...prisma.orders.values()];
      expect(hubClient.createPayment).toHaveBeenCalledWith({
        app_reference: order.id,
        amount: 50_000,
        method: 'OM',
        payer_identifier: '620 00 00 00',
        description: 'Pack 50 000 GNF, 16500 crédits',
        return_url: `https://zendou.app/dashboard/facturation/paiement/${order.id}`,
        cancel_url: `https://zendou.app/dashboard/facturation/paiement/${order.id}?annule=1`,
        metadata: { orderId: order.id, packId: 'pack-50000' },
      });
      expect(response.body).toEqual({
        id: order.id,
        packId: 'pack-50000',
        credits: 16_500,
        amountGnf: 50_000,
        method: 'OM',
        status: 'PENDING',
        hubStatus: 'PENDING',
        next: 'WAIT',
        redirectUrl: null,
        attempt: 1,
        failureReason: null,
        retryAfter: null,
        createdAt: order.createdAt.toISOString(),
        paidAt: null,
      });
      expect(order).not.toHaveProperty('payerIdentifier');
      expect(order.hubPaymentId).toBe('pay_1');
    });

    it('refuse un montant fourni par le client', async () => {
      const response = await createOrder({
        packId: 'pack-50000',
        method: 'CARD',
        amountGnf: 100,
      });

      expect(response.status).toBe(400);
      expect(prisma.orders.size).toBe(0);
      expect(hubClient.createPayment).not.toHaveBeenCalled();
    });

    it.each([
      [{ packId: 'inconnu', method: 'CARD' }],
      [{ packId: 'decouverte', method: 'CARD' }],
      [{ packId: 'starter', method: 'CARD' }],
      [{ packId: 'growth', method: 'CARD' }],
      [{ packId: 'pack-50000', method: 'BITCOIN' }],
    ])('pack ou moyen invalide : 400 sans commande (%j)', async (body) => {
      const response = await createOrder(body);

      expect(response.status).toBe(400);
      expect(prisma.orders.size).toBe(0);
    });

    it('numéro absent pour un moyen qui l’exige : 400 sur payerIdentifier, sans commande', async () => {
      const response = await createOrder({
        packId: 'pack-50000',
        method: 'OM',
      });

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({
        message: PAYER_IDENTIFIER_REQUIRED_MESSAGE,
        field: 'payerIdentifier',
      });
      expect(prisma.orders.size).toBe(0);
      expect(hubClient.createPayment).not.toHaveBeenCalled();
    });

    it('redirect_url : next REDIRECT ; otp_required : next OTP', async () => {
      hubClient.createPayment.mockResolvedValueOnce(
        payment({ redirect_url: 'https://pay.djomy.test/x' }),
      );
      const card = await createOrder({ packId: 'pack-50000', method: 'CARD' });
      expect(card.body).toMatchObject({
        next: 'REDIRECT',
        redirectUrl: 'https://pay.djomy.test/x',
      });

      hubClient.createPayment.mockResolvedValueOnce(
        payment({ hub_payment_id: 'pay_2', otp_required: true }),
      );
      const paycard = await createOrder({
        packId: 'pack-30000',
        method: 'PAYCARD',
        payerIdentifier: '537417414',
      });
      expect(paycard.body).toMatchObject({ next: 'OTP', amountGnf: 30_000 });
    });

    it.each(['INVALID_PAYER_IDENTIFIER', 'VALIDATION_FAILED'])(
      'hub 400 %s : 400 sur payerIdentifier, commande créée puis FAILED',
      async (code) => {
        hubClient.createPayment.mockRejectedValue(
          new HubApiError(400, code, 'payer_identifier must be...', []),
        );

        const response = await createOrder({
          packId: 'pack-50000',
          method: 'OM',
          payerIdentifier: '12',
        });

        expect(response.status).toBe(400);
        expect(response.body).toMatchObject({
          message: PAYER_PHONE_INVALID_MESSAGE,
          field: 'payerIdentifier',
          code,
        });
        const [order] = [...prisma.orders.values()];
        expect(order.status).toBe(HubOrderStatus.FAILED);
      },
    );

    it('hub 422 DJOMY_REJECTED : 201 avec une commande FAILED et failureReason', async () => {
      hubClient.createPayment.mockRejectedValue(
        new HubApiError(422, 'DJOMY_REJECTED', 'Djomy rejected', undefined),
      );

      const response = await createOrder({
        packId: 'pack-50000',
        method: 'MOMO',
        payerIdentifier: '660000000',
      });

      expect(response.status).toBe(201);
      expect(response.body).toMatchObject({
        status: 'FAILED',
        next: 'FAILED',
        hubStatus: 'FAILED',
        failureReason: PAYMENT_REJECTED_REASON,
      });
    });

    it.each([
      ['502 du hub', new HubApiError(502, 'DJOMY_UNAVAILABLE', 'x', undefined)],
      ['hub injoignable', new HubUnavailableError('timeout')],
    ])(
      '%s : 201 avec une commande PENDING, next WAIT, une seule commande',
      async (_label, error) => {
        hubClient.createPayment.mockRejectedValue(error);

        const response = await createOrder({
          packId: 'pack-50000',
          method: 'KULU',
          payerIdentifier: '620000000',
        });

        expect(response.status).toBe(201);
        expect(response.body).toMatchObject({
          status: 'PENDING',
          next: 'WAIT',
          hubStatus: null,
        });
        expect(prisma.orders.size).toBe(1);
        expect(hubClient.createPayment).toHaveBeenCalledTimes(1);
      },
    );

    it('hub 409 REFERENCE_CONFLICT : 409 avec le code, commande FAILED', async () => {
      hubClient.createPayment.mockRejectedValue(
        new HubApiError(409, 'REFERENCE_CONFLICT', 'x', undefined),
      );

      const response = await createOrder({
        packId: 'pack-50000',
        method: 'CARD',
      });

      expect(response.status).toBe(409);
      expect(bodyOf(response).code).toBe('REFERENCE_CONFLICT');
      expect([...prisma.orders.values()][0].status).toBe(HubOrderStatus.FAILED);
    });

    it('clé refusée par le hub (401) : 503 sans détail, commande FAILED', async () => {
      hubClient.createPayment.mockRejectedValue(
        new HubApiError(401, 'INVALID_API_KEY', 'Invalid key', undefined),
      );

      const response = await createOrder({
        packId: 'pack-50000',
        method: 'CARD',
      });

      expect(response.status).toBe(503);
      expect(JSON.stringify(response.body)).not.toContain('cle-hub-de-test');
      expect([...prisma.orders.values()][0].status).toBe(HubOrderStatus.FAILED);
    });
  });

  // -------------------------------------------------------------------------
  // Lecture
  // -------------------------------------------------------------------------

  describe('GET /v1/billing/orders et /v1/billing/orders/:id', () => {
    it('commande d’un autre compte : 404, sans appel au hub', async () => {
      prisma.seedOrder({ id: 'ord1', userId: 'user_2', hubPaymentId: 'pay_1' });

      const response = await server()
        .get('/v1/billing/orders/ord1')
        .set('Cookie', as('jeton-1'));

      expect(response.status).toBe(404);
      expect(hubClient.getPayment).not.toHaveBeenCalled();
    });

    it('hub SUCCESS : next CONFIRMING, statut PENDING, aucun crédit', async () => {
      prisma.seedOrder({ id: 'ord1', hubPaymentId: 'pay_1' });
      hubClient.getPayment.mockResolvedValue(payment({ status: 'SUCCESS' }));

      const response = await server()
        .get('/v1/billing/orders/ord1')
        .set('Cookie', as('jeton-1'));

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        status: 'PENDING',
        hubStatus: 'SUCCESS',
        next: 'CONFIRMING',
      });
      expect(prisma.credits).toEqual([]);
    });

    it('relit le hub au plus toutes les 3 s par commande', async () => {
      prisma.seedOrder({ id: 'ord1', hubPaymentId: 'pay_1' });
      hubClient.getPayment.mockResolvedValue(payment());

      const read = () =>
        server().get('/v1/billing/orders/ord1').set('Cookie', as('jeton-1'));

      await read();
      await read();
      expect(hubClient.getPayment).toHaveBeenCalledTimes(1);

      prisma.orders.get('ord1')!.lastHubReadAt = new Date(Date.now() - 3_500);
      await read();
      expect(hubClient.getPayment).toHaveBeenCalledTimes(2);
    });

    it('commande sans hub_payment_id (502 à la création) : relue par référence', async () => {
      prisma.seedOrder({ id: 'ord1' });
      hubClient.getPaymentByReference.mockResolvedValue(
        payment({ hub_payment_id: 'pay_9', status: 'FAILED' }),
      );

      const response = await server()
        .get('/v1/billing/orders/ord1')
        .set('Cookie', as('jeton-1'));

      expect(hubClient.getPaymentByReference).toHaveBeenCalledWith('ord1');
      expect(response.body).toMatchObject({
        next: 'FAILED',
        status: 'PENDING',
      });
      expect(prisma.orders.get('ord1')?.hubPaymentId).toBe('pay_9');
    });

    it('commande PAID : DONE, sans appel au hub', async () => {
      prisma.seedOrder({
        id: 'ord1',
        hubPaymentId: 'pay_1',
        status: HubOrderStatus.PAID,
      });

      const response = await server()
        .get('/v1/billing/orders/ord1')
        .set('Cookie', as('jeton-1'));

      expect(bodyOf(response).next).toBe('DONE');
      expect(hubClient.getPayment).not.toHaveBeenCalled();
    });

    it('liste paginée des seules commandes du compte', async () => {
      prisma.seedOrder({ id: 'ord1' });
      prisma.seedOrder({ id: 'ord2' });
      prisma.seedOrder({ id: 'ord3', userId: 'user_2' });

      const response = await server()
        .get('/v1/billing/orders?page=1&limit=1')
        .set('Cookie', as('jeton-1'));

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        total: 2,
        page: 1,
        limit: 1,
        totalPages: 2,
      });
      expect(bodyOf(response).items).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  // Code OTP
  // -------------------------------------------------------------------------

  describe('POST /v1/billing/orders/:id/otp', () => {
    const sendOtp = (code: unknown, token = 'jeton-1') =>
      server()
        .post('/v1/billing/orders/ord1/otp')
        .set('Cookie', as(token))
        .send({ code });

    beforeEach(() => {
      prisma.seedOrder({
        id: 'ord1',
        hubPaymentId: 'pay_1',
        method: 'PAYCARD',
        otpRequired: true,
      });
    });

    it('commande d’un autre compte : 404, sans appel au hub', async () => {
      const response = await sendOtp('1234', 'jeton-2');

      expect(response.status).toBe(404);
      expect(hubClient.confirmOtp).not.toHaveBeenCalled();
    });

    it('code mal formé : 400 sans appel au hub', async () => {
      const response = await sendOtp('12a4');

      expect(response.status).toBe(400);
      expect(hubClient.confirmOtp).not.toHaveBeenCalled();
    });

    it('code accepté : hubStatus mis à jour, jamais PAID ni crédité', async () => {
      hubClient.confirmOtp.mockResolvedValue(payment({ status: 'SUCCESS' }));

      const response = await sendOtp('0000');

      expect(response.status).toBe(200);
      expect(hubClient.confirmOtp).toHaveBeenCalledWith('pay_1', '0000');
      expect(response.body).toMatchObject({
        status: 'PENDING',
        next: 'CONFIRMING',
      });
      expect(prisma.credits).toEqual([]);
    });

    it.each(['PAYMENT_NOT_PENDING', 'OTP_NOT_APPLICABLE'])(
      'hub 409 %s : 409 avec le code',
      async (code) => {
        hubClient.confirmOtp.mockRejectedValue(
          new HubApiError(409, code, 'x', undefined),
        );

        const response = await sendOtp('1234');

        expect(response.status).toBe(409);
        expect(bodyOf(response).code).toBe(code);
      },
    );
  });

  // -------------------------------------------------------------------------
  // Relance
  // -------------------------------------------------------------------------

  describe('POST /v1/billing/orders/:id/retry', () => {
    const retry = (body: Record<string, unknown> = {}, token = 'jeton-1') =>
      server()
        .post('/v1/billing/orders/ord1/retry')
        .set('Cookie', as(token))
        .send(body);

    it('commande d’un autre compte : 404', async () => {
      prisma.seedOrder({ id: 'ord1', userId: 'user_2', hubPaymentId: 'pay_1' });

      const response = await retry({ payerIdentifier: '620000000' });

      expect(response.status).toBe(404);
      expect(hubClient.retryPayment).not.toHaveBeenCalled();
    });

    it('relance d’une commande FAILED : PENDING, nouvelle tentative', async () => {
      prisma.seedOrder({
        id: 'ord1',
        hubPaymentId: 'pay_1',
        status: HubOrderStatus.FAILED,
        hubStatus: 'FAILED',
        failureReason: 'x',
      });
      hubClient.retryPayment.mockResolvedValue(payment({ attempt: 2 }));

      const response = await retry({ payerIdentifier: '620000000' });

      expect(response.status).toBe(200);
      expect(hubClient.retryPayment).toHaveBeenCalledWith(
        'pay_1',
        expect.objectContaining({
          payer_identifier: '620000000',
          description: 'Pack Starter, 15000 crédits',
        }),
      );
      expect(response.body).toMatchObject({
        status: 'PENDING',
        attempt: 2,
        next: 'WAIT',
        failureReason: null,
      });
    });

    it('RETRY_LOCKED : 409 avec retryAfter ISO', async () => {
      prisma.seedOrder({ id: 'ord1', hubPaymentId: 'pay_1' });
      hubClient.retryPayment.mockRejectedValue(
        new HubApiError(409, 'RETRY_LOCKED', 'x', {
          retry_after: '2026-11-27T10:10:00.000Z',
        }),
      );

      const response = await retry({ payerIdentifier: '620000000' });

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        code: 'RETRY_LOCKED',
        retryAfter: '2026-11-27T10:10:00.000Z',
      });
      expect(prisma.orders.get('ord1')?.retryAfter).toEqual(
        new Date('2026-11-27T10:10:00.000Z'),
      );
    });

    it.each(['RETRY_LIMIT_REACHED', 'PAYMENT_ALREADY_PAID'])(
      '%s : 409 avec le code',
      async (code) => {
        prisma.seedOrder({
          id: 'ord1',
          hubPaymentId: 'pay_1',
          status: HubOrderStatus.FAILED,
        });
        hubClient.retryPayment.mockRejectedValue(
          new HubApiError(409, code, 'x', undefined),
        );

        const response = await retry({ payerIdentifier: '620000000' });

        expect(response.status).toBe(409);
        expect(bodyOf(response).code).toBe(code);
      },
    );

    it('commande déjà PAID : 409 sans appel au hub', async () => {
      prisma.seedOrder({
        id: 'ord1',
        hubPaymentId: 'pay_1',
        status: HubOrderStatus.PAID,
      });

      const response = await retry({ payerIdentifier: '620000000' });

      expect(response.status).toBe(409);
      expect(bodyOf(response).code).toBe('PAYMENT_ALREADY_PAID');
      expect(hubClient.retryPayment).not.toHaveBeenCalled();
    });

    it('commande sans hub_payment_id : cherchée par référence puis relancée', async () => {
      prisma.seedOrder({ id: 'ord1' });
      hubClient.getPaymentByReference.mockResolvedValue(
        payment({ hub_payment_id: 'pay_7' }),
      );
      hubClient.retryPayment.mockResolvedValue(
        payment({ hub_payment_id: 'pay_7', attempt: 2 }),
      );

      const response = await retry({ payerIdentifier: '620000000' });

      expect(response.status).toBe(200);
      expect(hubClient.retryPayment).toHaveBeenCalledWith(
        'pay_7',
        expect.anything(),
      );
      expect(hubClient.createPayment).not.toHaveBeenCalled();
    });

    it('hub 422 à la relance : commande FAILED et failureReason', async () => {
      prisma.seedOrder({ id: 'ord1', hubPaymentId: 'pay_1' });
      hubClient.retryPayment.mockRejectedValue(
        new HubApiError(422, 'DJOMY_REJECTED', 'x', undefined),
      );

      const response = await retry({ payerIdentifier: '620000000' });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        status: 'FAILED',
        failureReason: PAYMENT_REJECTED_REASON,
      });
    });
  });
});
