import { createHmac } from 'node:crypto';
import { HttpException, HttpStatus } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { EmailStatus, PrismaClient } from '@prisma/client';
import type { Queue } from 'bullmq';
import { EmailSendProcessor } from '../emails/email-send.processor';
import { EmailsService } from '../emails/emails.service';
import type { EmailSendJobData } from '../emails/emails.types';
import type { PrismaService } from '../prisma/prisma.service';
import type { ReputationService } from '../reputation';
import { lockUserLedger } from './credit-ledger-lock';
import { HubNotificationsService } from './hub/hub-notifications.service';

/**
 * Preuves de concurrence EN BASE RÉELLE (V25). Ces tests ne tournent que si
 * `V25_PG_URL` pointe vers une base PostgreSQL JETABLE aux migrations
 * appliquées (jamais la base de développement) ; sinon la suite est sautée
 * proprement et `npm test` reste vert sans base.
 *
 *   docker run -d --name zendou-v25-pg -e POSTGRES_PASSWORD=... -p 5446:5432 postgres:16
 *   DATABASE_URL=<url> npx prisma migrate deploy
 *   V25_PG_URL=<url> npx jest credit-concurrency
 *
 * Les verrous (`lockUserLedger`) sont les seuls garants de ces invariants : les
 * retirer fait échouer ces tests (mutations consignées dans le rapport V25).
 */
const URL = process.env.V25_PG_URL;
const describeIfDb = URL ? describe : describe.skip;

const SECRET = 'secret-concurrence';

describeIfDb('Crédits sous concurrence (PostgreSQL réel)', () => {
  let prisma: PrismaClient;
  let emails: EmailsService;
  let queueAdd: jest.Mock;
  let seq = 0;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasourceUrl: URL });
    await prisma.$connect();
    queueAdd = jest.fn().mockResolvedValue({ id: 'job' });
    emails = new EmailsService(
      prisma as unknown as PrismaService,
      { add: queueAdd } as unknown as Queue<EmailSendJobData>,
      { get: () => undefined } as unknown as ConfigService,
    );
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  /** Compte confirmé, domaine vérifié, clé ALL, solde de départ. */
  async function seedAccount(balance: number): Promise<{
    userId: string;
    apiKeyId: string;
    domain: string;
  }> {
    seq += 1;
    const tag = `${Date.now()}${seq}`;
    const user = await prisma.user.create({
      data: {
        email: `u${tag}@exemple.gn`,
        name: 'Test',
        emailVerifiedAt: new Date(),
        dailySendLimit: 1000,
      },
    });
    const domain = `d${tag}.exemple.gn`;
    await prisma.domain.create({
      data: {
        userId: user.id,
        name: domain,
        status: 'VERIFIED',
        verifiedAt: new Date(),
        dkimTokens: [],
      },
    });
    const key = await prisma.apiKey.create({
      data: {
        userId: user.id,
        name: 'k',
        prefix: 'zd_live_xxxx',
        keyHash: `h${tag}`,
      },
    });
    if (balance > 0) {
      await prisma.creditEntry.create({
        data: { userId: user.id, delta: balance, reason: 'ADMIN_GRANT' },
      });
    }
    return { userId: user.id, apiKeyId: key.id, domain };
  }

  const balanceOf = async (userId: string): Promise<number> =>
    (
      await prisma.creditEntry.aggregate({
        where: { userId },
        _sum: { delta: true },
      })
    )._sum.delta ?? 0;

  it('solde 3, 10 envois simultanés : exactement 3 acceptés, 7 refus 402, solde 0', async () => {
    const { userId, apiKeyId, domain } = await seedAccount(3);

    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, index) =>
        emails.send(
          userId,
          {
            from: `contact@${domain}`,
            to: `client${index}@exemple.gn`,
            subject: 'Concurrence',
            html: '<p>x</p>',
          },
          apiKeyId,
        ),
      ),
    );

    const accepted = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected',
    );

    expect(accepted).toHaveLength(3);
    expect(refused).toHaveLength(7);
    for (const refusal of refused) {
      expect(refusal.reason).toBeInstanceOf(HttpException);
      expect((refusal.reason as HttpException).getStatus()).toBe(
        HttpStatus.PAYMENT_REQUIRED,
      );
    }
    expect(await balanceOf(userId)).toBe(0);
    expect(
      await prisma.creditEntry.count({ where: { userId, reason: 'SEND' } }),
    ).toBe(3);
    expect(await prisma.email.count({ where: { userId } })).toBe(3);
  });

  describe('remboursement d’un envoi FAILED', () => {
    function processor(): EmailSendProcessor {
      return new EmailSendProcessor(
        prisma as unknown as PrismaService,
        { send: jest.fn() },
        {} as unknown as ReputationService,
      );
    }

    async function seedDebitedEmail(
      debited: boolean,
    ): Promise<{ userId: string; emailId: string; publicId: string }> {
      const { userId, domain } = await seedAccount(10);
      seq += 1;
      const publicId = `e_c${Date.now()}${seq}`.slice(0, 14);
      const email = await prisma.email.create({
        data: {
          publicId,
          userId,
          fromAddress: `contact@${domain}`,
          toAddress: 'client@exemple.gn',
          subject: 'x',
          status: EmailStatus.QUEUED,
          system: !debited,
        },
      });
      if (debited) {
        await prisma.creditEntry.create({
          data: { userId, delta: -1, reason: 'SEND', reference: publicId },
        });
      }
      return { userId, emailId: email.id, publicId };
    }

    const failedJob = (emailId: string) =>
      ({
        data: { emailId },
        opts: { attempts: 3 },
        attemptsMade: 3,
      }) as never;

    it('8 markFailed concurrents sur le même email : un seul SEND_REFUND', async () => {
      const { userId, emailId, publicId } = await seedDebitedEmail(true);
      const worker = processor();

      await Promise.all(
        Array.from({ length: 8 }, () =>
          worker.onFailed(failedJob(emailId), new Error('SES en panne')),
        ),
      );

      expect(
        await prisma.creditEntry.count({
          where: { userId, reason: 'SEND_REFUND', reference: publicId },
        }),
      ).toBe(1);
      expect(await balanceOf(userId)).toBe(10);
      expect(
        (await prisma.email.findUniqueOrThrow({ where: { id: emailId } }))
          .status,
      ).toBe(EmailStatus.FAILED);
    });

    it('un envoi système (jamais débité) n’est jamais remboursé', async () => {
      const { userId, emailId } = await seedDebitedEmail(false);

      await processor().onFailed(failedJob(emailId), new Error('boom'));

      expect(
        await prisma.creditEntry.count({
          where: { userId, reason: 'SEND_REFUND' },
        }),
      ).toBe(0);
      expect(await balanceOf(userId)).toBe(10);
    });
  });

  describe('remboursement du hub contre envois simultanés', () => {
    const configService = {
      get: (key: string) =>
        key === 'DJOMY_HUB_WEBHOOK_SECRET' ? SECRET : undefined,
    } as unknown as ConfigService;

    it('la reprise attend le verrou du compte et lit le plafond APRÈS le débit concurrent : solde jamais négatif', async () => {
      const hub = new HubNotificationsService(
        prisma as unknown as PrismaService,
        configService,
      );
      const { userId } = await seedAccount(5);
      seq += 1;
      const order = await prisma.hubOrder.create({
        data: {
          userId,
          packId: 'pack-5000',
          credits: 1000,
          amountGnf: 5000,
          method: 'OM',
          status: 'PAID',
          hubPaymentId: `pay_c${Date.now()}${seq}`,
        },
      });
      const body = Buffer.from(
        JSON.stringify({
          event_id: `evt-c${Date.now()}${seq}`,
          type: 'payment.refunded',
          app_reference: order.id,
          amount: 5000,
          currency: 'GNF',
        }),
      );
      const signature = `v1=${createHmac('sha256', SECRET).update(body).digest('hex')}`;

      let refundDone = false;
      let refund: Promise<void> = Promise.resolve();

      // Un « envoi » tient le verrou du compte, lance la reprise du hub, puis
      // débite les 5 crédits restants avant de valider.
      await prisma.$transaction(async (tx) => {
        await lockUserLedger(tx, userId);
        refund = hub.receive(body, signature, undefined).then(() => {
          refundDone = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 600));

        // Sans verrou côté reprise, elle aurait déjà lu le solde (5) et fini.
        expect(refundDone).toBe(false);

        await tx.creditEntry.create({
          data: { userId, delta: -5, reason: 'SEND', reference: 'e_conc' },
        });
      });
      await refund;

      expect(await balanceOf(userId)).toBe(0);
      expect(
        await prisma.creditEntry.count({
          where: { userId, reason: 'TOPUP_REFUND' },
        }),
      ).toBe(0);
      expect(
        (await prisma.hubOrder.findUniqueOrThrow({ where: { id: order.id } }))
          .refundShortfall,
      ).toBe(1000);
    }, 30_000);
  });
});
