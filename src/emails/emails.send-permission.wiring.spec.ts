import { getQueueToken } from '@nestjs/bullmq';
import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, TestingModule } from '@nestjs/testing';
import { CredentialDomainScope, UserRole, UserStatus } from '@prisma/client';
import request from 'supertest';
import { API_KEY_FAILURE_KEY_PREFIX } from '../api-keys/api-keys.constants';
import { SESSION_REDIS } from '../auth';
import { AllExceptionsFilter } from '../common/http-exception.filter';
import { PrismaService } from '../prisma/prisma.service';
import { EMAIL_SEND_QUEUE } from '../queues/queues';
import { RATE_LIMIT_REDIS } from '../rate-limit/rate-limit.constants';
import { ReputationService } from '../reputation';
import { EmailSendProcessor } from './email-send.processor';
import { EmailsModule } from './emails.module';

/** Double de `ioredis` pour le compteur d'échecs : jamais bloquant ici. */
class FakeThrottleRedis {
  /** Clés de compteur vues par le script Lua, dans l'ordre. */
  readonly keys: string[] = [];

  defineCommand(name: string): void {
    (this as unknown as Record<string, unknown>)[name] = (
      hitsKey: string,
    ): Promise<[number, number, number, number]> => {
      this.keys.push(hitsKey);
      return Promise.resolve([1, 60_000, 0, 0]);
    };
  }

  disconnect(): void {
    // Aucune socket ouverte.
  }
}

const KEY = `zd_live_${'a'.repeat(43)}`;

const userRecord = {
  id: 'user_1',
  email: 'aissatou@exemple.gn',
  name: 'Aïssatou',
  company: null,
  declaredUsage: null,
  role: UserRole.CUSTOMER,
  status: UserStatus.ACTIVE,
  emailVerifiedAt: new Date('2026-01-01T00:00:00.000Z'),
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
};

const prisma = {
  apiKey: { findUnique: jest.fn(), update: jest.fn() },
  user: { findUnique: jest.fn() },
  domain: { findFirst: jest.fn() },
  suppression: { findFirst: jest.fn() },
  creditEntry: { aggregate: jest.fn(), create: jest.fn() },
  email: { create: jest.fn(), count: jest.fn() },
  $queryRaw: jest.fn().mockResolvedValue([]),
  $transaction: jest.fn(),
};
const queue = { add: jest.fn() };

@Global()
@Module({
  providers: [
    { provide: PrismaService, useValue: prisma },
    { provide: ConfigService, useValue: { get: jest.fn(() => undefined) } },
    { provide: ReputationService, useValue: {} },
  ],
  exports: [PrismaService, ConfigService, ReputationService],
})
class InfrastructureDoubleModule {}

/**
 * Permission d'envoi d'une clé API (V26), vérifiée **câblée comme en
 * production** : le vrai `EmailsModule` (vrais gardes, vrai contrôleur, vrai
 * service) reçoit une vraie requête HTTP. Seules la base, la file et Redis
 * sont doublés.
 */
describe('Permission d’envoi d’une clé API (câblage réel via POST /v1/emails)', () => {
  let app: NestExpressApplication;
  const throttleRedis = new FakeThrottleRedis();
  const failureKeys = () =>
    throttleRedis.keys.filter((key) =>
      key.includes(API_KEY_FAILURE_KEY_PREFIX),
    );

  beforeAll(async () => {
    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [InfrastructureDoubleModule, EmailsModule],
    })
      .overrideProvider(getQueueToken(EMAIL_SEND_QUEUE))
      .useValue(queue)
      .overrideProvider(EmailSendProcessor)
      .useValue({})
      .overrideProvider(RATE_LIMIT_REDIS)
      .useValue(throttleRedis)
      .overrideProvider(SESSION_REDIS)
      .useValue({ disconnect: jest.fn() })
      .compile();

    app = moduleRef.createNestApplication<NestExpressApplication>();
    app.setGlobalPrefix('v1');
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  function givenKey(canSend: boolean): void {
    prisma.apiKey.findUnique.mockImplementation(
      ({ select }: { select: Record<string, unknown> }) =>
        Promise.resolve(
          'user' in select
            ? { id: 'key_1', revokedAt: null, canSend, user: userRecord }
            : { domainScope: CredentialDomainScope.ALL, domains: [] },
        ),
    );
  }

  beforeEach(() => {
    jest.clearAllMocks();
    throttleRedis.keys.length = 0;
    prisma.apiKey.update.mockResolvedValue({});
    prisma.user.findUnique.mockResolvedValue({
      ...userRecord,
      dailySendLimit: 200,
      lastActivityAt: null,
      lowBalanceAlertSentAt: null,
    });
    prisma.domain.findFirst.mockResolvedValue({ id: 'dom_1' });
    prisma.suppression.findFirst.mockResolvedValue(null);
    prisma.creditEntry.aggregate.mockResolvedValue({ _sum: { delta: 10 } });
    prisma.creditEntry.create.mockResolvedValue({});
    prisma.email.count.mockResolvedValue(0);
    prisma.email.create.mockResolvedValue({ id: 'email_1', publicId: 'e_1' });
    prisma.$transaction.mockImplementation(
      (run: (tx: typeof prisma) => Promise<unknown>) => run(prisma),
    );
    queue.add.mockResolvedValue({ id: 'job_1' });
  });

  const send = () =>
    request(app.getHttpServer())
      .post('/v1/emails')
      .set('Authorization', `Bearer ${KEY}`)
      .send({
        from: 'contact@boutique-awa.gn',
        to: 'client@exemple.gn',
        subject: 'Bonjour',
        html: '<p>Bonjour</p>',
      });

  it('refuse (403, SEND_NOT_ALLOWED) une clé sans envoi : aucun email, aucun crédit, aucun quota, aucune file', async () => {
    givenKey(false);

    const response = await send();
    const body = response.body as {
      message: string;
      errors: string[];
      code: string;
    };

    expect(response.status).toBe(403);
    expect(body.message).toBe(
      "Cette clé API n'a pas l'autorisation d'envoyer : créez une clé avec l'envoi autorisé.",
    );
    expect(body.errors).toEqual([body.message]);
    expect(body.code).toBe('SEND_NOT_ALLOWED');
    expect(prisma.email.create).not.toHaveBeenCalled();
    expect(prisma.creditEntry.create).not.toHaveBeenCalled();
    expect(prisma.creditEntry.aggregate).not.toHaveBeenCalled();
    expect(prisma.email.count).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(queue.add).not.toHaveBeenCalled();
  });

  it('refuse avant la validation du corps : un corps vide reçoit 403, pas 400', async () => {
    givenKey(false);

    const response = await request(app.getHttpServer())
      .post('/v1/emails')
      .set('Authorization', `Bearer ${KEY}`)
      .send({});

    expect(response.status).toBe(403);
  });

  it('accepte (202) une clé avec envoi, comme avant', async () => {
    givenKey(true);

    const response = await send();

    expect(response.status).toBe(202);
    expect(prisma.email.create).toHaveBeenCalledTimes(1);
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('un 403 d’envoi ne compte pas comme un échec d’authentification (compteur par IP intact)', async () => {
    givenKey(false);

    for (let i = 0; i < 3; i += 1) {
      expect((await send()).status).toBe(403);
    }

    expect(failureKeys()).toHaveLength(0);
  });

  it('contre-preuve : une clé inconnue (401) incrémente bien le compteur d’échecs', async () => {
    prisma.apiKey.findUnique.mockResolvedValue(null);

    const response = await send();

    expect(response.status).toBe(401);
    expect(failureKeys()).toHaveLength(1);
  });
});
