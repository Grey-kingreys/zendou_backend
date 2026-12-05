import { Test, TestingModule } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import { EmailStatus } from '@prisma/client';
import type { Job } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service';
import { ReputationService } from '../reputation';
import { EmailSendProcessor } from './email-send.processor';
import { SEND_JOB_ATTEMPTS } from './emails.constants';
import type { EmailSendJobData } from './emails.types';
import { SES_SEND_DRIVER, SesSendError } from './ses/ses-send-driver';

const EMAIL_ID = 'email_1';

const storedEmail = {
  id: EMAIL_ID,
  publicId: 'e_0123456789ab',
  userId: 'user_1',
  fromAddress: 'Awa Diallo <contact@boutique-awa.gn>',
  toAddress: 'client@exemple.gn',
  subject: 'Votre commande est prête',
  status: EmailStatus.QUEUED,
};

function jobFor(
  data: Partial<EmailSendJobData> = {},
  overrides: Partial<Job<EmailSendJobData>> = {},
): Job<EmailSendJobData> {
  return {
    data: { emailId: EMAIL_ID, html: '<p>Bonjour</p>', ...data },
    opts: { attempts: SEND_JOB_ATTEMPTS },
    attemptsMade: 1,
    ...overrides,
  } as Job<EmailSendJobData>;
}

interface EmailUpdateArgs {
  where: { id: string };
  data: Record<string, unknown>;
}

describe('EmailSendProcessor', () => {
  let processor: EmailSendProcessor;
  let capturedUpdates: EmailUpdateArgs[];

  const email = { findUnique: jest.fn(), update: jest.fn() };
  const suppression = { findFirst: jest.fn() };
  /** Grand livre en mémoire : `findFirst` filtre réellement sur motif et référence. */
  let ledger: {
    userId: string;
    delta: number;
    reason: string;
    reference: string;
  }[];
  const creditEntry = {
    findFirst: jest.fn(
      ({
        where,
      }: {
        where: { userId: string; reason: string; reference: string };
      }) =>
        Promise.resolve(
          ledger.find(
            (row) =>
              row.userId === where.userId &&
              row.reason === where.reason &&
              row.reference === where.reference,
          ) ?? null,
        ),
    ),
    create: jest.fn(({ data }: { data: (typeof ledger)[number] }) => {
      ledger.push(data);
      return Promise.resolve(data);
    }),
  };
  const queryRaw = jest.fn().mockResolvedValue([]);
  const prisma = {
    email,
    suppression,
    creditEntry,
    $queryRaw: queryRaw,
    $transaction: jest.fn(),
  };
  const driver = { send: jest.fn() };
  const reputation = { recomputeDailyLimit: jest.fn() };

  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    capturedUpdates = [];
    prisma.$transaction.mockImplementation(
      (run: (tx: typeof prisma) => Promise<unknown>) => run(prisma),
    );
    ledger = [
      {
        userId: 'user_1',
        delta: -1,
        reason: 'SEND',
        reference: storedEmail.publicId,
      },
    ];

    email.findUnique.mockResolvedValue({ ...storedEmail });
    email.update.mockImplementation((args: EmailUpdateArgs) => {
      capturedUpdates.push(args);
      return Promise.resolve({ id: EMAIL_ID });
    });
    suppression.findFirst.mockResolvedValue(null);
    driver.send.mockResolvedValue({ messageId: 'stub-a1b2c3d4' });
    reputation.recomputeDailyLimit.mockResolvedValue(200);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EmailSendProcessor,
        { provide: PrismaService, useValue: prisma },
        { provide: SES_SEND_DRIVER, useValue: driver },
        { provide: ReputationService, useValue: reputation },
      ],
    }).compile();

    processor = module.get(EmailSendProcessor);
  });

  function lastUpdate(): EmailUpdateArgs {
    return capturedUpdates[capturedUpdates.length - 1];
  }

  it('sends the email and records SENT with the SES message id', async () => {
    await processor.process(jobFor({ text: 'Bonjour' }));

    expect(driver.send).toHaveBeenCalledWith({
      from: storedEmail.fromAddress,
      to: storedEmail.toAddress,
      subject: storedEmail.subject,
      kind: 'simple',
      html: '<p>Bonjour</p>',
      text: 'Bonjour',
    });

    const update = lastUpdate();
    expect(update.where).toEqual({ id: EMAIL_ID });
    expect(update.data).toMatchObject({
      status: EmailStatus.SENT,
      sesMessageId: 'stub-a1b2c3d4',
    });
    expect(update.data.sentAt).toBeInstanceOf(Date);
  });

  /**
   * (e) L'adresse de réponse voyage dans le job comme les corps - le modèle
   * `Email` ne la stocke pas. Le worker ne la valide pas : c'est fait, et
   * c'est fait une seule fois, au point d'acceptation.
   */
  it('transmet au driver l’adresse de réponse portée par le job', async () => {
    await processor.process(
      jobFor({ replyTo: 'SAV Awa <sav@boutique-awa.gn>' }),
    );

    expect(driver.send).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'simple',
        replyTo: 'SAV Awa <sav@boutique-awa.gn>',
      }),
    );
  });

  it('transmet au driver les en-têtes personnalisés portés par le job', async () => {
    await processor.process(jobFor({ headers: { 'X-Campagne': 'rentree' } }));

    expect(driver.send).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'simple',
        headers: { 'X-Campagne': 'rentree' },
      }),
    );
  });

  it('transmet au driver le nom d’affichage du destinataire porté par le job', async () => {
    await processor.process(
      jobFor({ toDisplay: 'Client Test <client@exemple.gn>' }),
    );

    expect(driver.send).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'simple',
        toDisplay: 'Client Test <client@exemple.gn>',
      }),
    );
  });

  it('n’invente aucune adresse de réponse quand le job n’en porte pas', async () => {
    await processor.process(jobFor());

    const [payload] = driver.send.mock.calls[0] as [Record<string, unknown>];
    expect(payload.replyTo).toBeUndefined();
  });

  it('asks for a daily-limit recompute after a successful send', async () => {
    await processor.process(jobFor());

    expect(reputation.recomputeDailyLimit).toHaveBeenCalledWith(
      storedEmail.userId,
    );
  });

  it('never recomputes the daily limit when the send failed', async () => {
    driver.send.mockRejectedValue(new Error('SES indisponible'));

    await expect(processor.process(jobFor())).rejects.toThrow(
      'SES indisponible',
    );

    expect(reputation.recomputeDailyLimit).not.toHaveBeenCalled();
  });

  // Le recalcul est un à-côté : son échec ne doit jamais faire rejouer un
  // email déjà parti chez SES.
  it('keeps the send successful when the recompute fails', async () => {
    reputation.recomputeDailyLimit.mockRejectedValue(new Error('redis down'));

    await expect(processor.process(jobFor())).resolves.toBeUndefined();

    // Laisse la microtâche du `catch` s'exécuter.
    await Promise.resolve();

    expect(lastUpdate().data).toMatchObject({ status: EmailStatus.SENT });
  });

  it('does nothing when the email row is gone', async () => {
    email.findUnique.mockResolvedValue(null);

    await expect(processor.process(jobFor())).resolves.toBeUndefined();

    expect(driver.send).not.toHaveBeenCalled();
    expect(email.update).not.toHaveBeenCalled();
  });

  it.each([EmailStatus.SENT, EmailStatus.FAILED, EmailStatus.SUPPRESSED])(
    'stays idempotent when the email is already %s',
    async (status) => {
      email.findUnique.mockResolvedValue({ ...storedEmail, status });

      await expect(processor.process(jobFor())).resolves.toBeUndefined();

      expect(driver.send).not.toHaveBeenCalled();
      expect(email.update).not.toHaveBeenCalled();
    },
  );

  it('re-checks the suppression list and stops before calling SES', async () => {
    suppression.findFirst.mockResolvedValue({ id: 'sup_1' });

    await processor.process(jobFor());

    expect(driver.send).not.toHaveBeenCalled();
    expect(lastUpdate().data).toMatchObject({
      status: EmailStatus.SUPPRESSED,
    });
  });

  it('records FAILED without rethrowing on a permanent SES error', async () => {
    driver.send.mockRejectedValue(
      new SesSendError(
        'PERMANENT',
        'MessageRejected: Email address is not verified',
      ),
    );

    await expect(processor.process(jobFor())).resolves.toBeUndefined();

    expect(lastUpdate().data).toMatchObject({
      status: EmailStatus.FAILED,
      errorMessage: 'MessageRejected: Email address is not verified',
    });
  });

  describe('remboursement d’un envoi FAILED (V25)', () => {
    const refunds = () => ledger.filter((row) => row.reason === 'SEND_REFUND');
    const permanent = () =>
      driver.send.mockRejectedValue(new SesSendError('PERMANENT', 'rejeté'));

    it('rembourse un crédit (+1, référence = publicId) dans la transaction qui passe l’email à FAILED', async () => {
      permanent();

      await processor.process(jobFor());

      expect(refunds()).toEqual([
        {
          userId: 'user_1',
          delta: 1,
          reason: 'SEND_REFUND',
          reference: storedEmail.publicId,
        },
      ]);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(lastUpdate().data).toMatchObject({ status: EmailStatus.FAILED });
    });

    it('prend le verrou du compte avant d’écrire', async () => {
      permanent();

      await processor.process(jobFor());

      expect(queryRaw).toHaveBeenCalledTimes(1);
      expect(queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        email.update.mock.invocationCallOrder[0],
      );
    });

    it('ne rembourse pas un envoi jamais débité (envoi système)', async () => {
      ledger = [];
      permanent();

      await processor.process(jobFor());

      expect(refunds()).toHaveLength(0);
      expect(lastUpdate().data).toMatchObject({ status: EmailStatus.FAILED });
    });

    it('rembourse au plus une fois : markFailed rejoué par onFailed ne crée pas de second remboursement', async () => {
      permanent();

      await processor.process(jobFor());
      await processor.onFailed(
        jobFor({}, { attemptsMade: SEND_JOB_ATTEMPTS }),
        new Error('timeout'),
      );

      expect(refunds()).toHaveLength(1);
    });

    it('rembourse aussi quand les tentatives sont épuisées (onFailed)', async () => {
      await processor.onFailed(
        jobFor({}, { attemptsMade: SEND_JOB_ATTEMPTS }),
        new Error('timeout'),
      );

      expect(refunds()).toHaveLength(1);
    });

    it('journalise un avertissement explicite quand l’email a disparu, sans lever ni rembourser', async () => {
      email.findUnique.mockResolvedValue(null);
      const warn = jest.spyOn(Logger.prototype, 'warn');

      await expect(
        processor.onFailed(
          jobFor({}, { attemptsMade: SEND_JOB_ATTEMPTS }),
          new Error('timeout'),
        ),
      ).resolves.toBeUndefined();

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(`Email ${EMAIL_ID} introuvable`),
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(refunds()).toHaveLength(0);
    });

    it('ne rembourse pas un échec transitoire encore à rejouer', async () => {
      driver.send.mockRejectedValue(new SesSendError('TRANSIENT', 'lent'));

      await expect(processor.process(jobFor())).rejects.toBeDefined();

      expect(refunds()).toHaveLength(0);
    });

    it('ne rembourse pas un email bloqué par la liste de suppression (SUPPRESSED reste facturé)', async () => {
      suppression.findFirst.mockResolvedValue({ id: 's1' });

      await processor.process(jobFor());

      expect(refunds()).toHaveLength(0);
    });
  });

  it('rethrows a transient SES error so BullMQ retries', async () => {
    const error = new SesSendError(
      'TRANSIENT',
      'TooManyRequestsException: slow down',
    );
    driver.send.mockRejectedValue(error);

    await expect(processor.process(jobFor())).rejects.toBe(error);

    expect(email.update).not.toHaveBeenCalled();
  });

  it('rethrows an unclassified error rather than losing the email', async () => {
    const error = new Error('socket hang up');
    driver.send.mockRejectedValue(error);

    await expect(processor.process(jobFor())).rejects.toBe(error);

    expect(email.update).not.toHaveBeenCalled();
  });

  describe('onFailed', () => {
    it('leaves the email QUEUED while attempts remain', async () => {
      await processor.onFailed(
        jobFor({}, { attemptsMade: 3 }),
        new Error('timeout'),
      );

      expect(email.update).not.toHaveBeenCalled();
    });

    it('records FAILED once the attempts are exhausted', async () => {
      await processor.onFailed(
        jobFor({}, { attemptsMade: SEND_JOB_ATTEMPTS }),
        new Error('timeout'),
      );

      expect(lastUpdate()).toMatchObject({
        where: { id: EMAIL_ID },
        data: { status: EmailStatus.FAILED, errorMessage: 'timeout' },
      });
    });

    it('ignores an event without a job', async () => {
      await expect(
        processor.onFailed(undefined, new Error('timeout')),
      ).resolves.toBeUndefined();

      expect(email.update).not.toHaveBeenCalled();
    });

    it('swallows a database failure while marking the email', async () => {
      email.update.mockRejectedValue(new Error('connexion perdue'));

      await expect(
        processor.onFailed(
          jobFor({}, { attemptsMade: SEND_JOB_ATTEMPTS }),
          new Error('timeout'),
        ),
      ).resolves.toBeUndefined();
    });
  });
});
