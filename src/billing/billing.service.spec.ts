import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TopUpMethod, TopUpStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BillingService } from './billing.service';
import type { CreateTopUpRequestDto } from './dto/create-topup-request.dto';
import {
  CREDIT_REASON_TOPUP,
  CREDIT_REASON_TOPUP_REFUND,
  CREDIT_REASON_WELCOME_BONUS,
  DUPLICATE_TRANSACTION_REF_MESSAGE,
  INVALID_METHOD_MESSAGE,
  PACK_NOT_FOUND_MESSAGE,
  PACK_NOT_PURCHASABLE_MESSAGE,
} from './billing.constants';
import { CREDIT_REASON_ADMIN_GRANT } from '../admin';
import {
  CREDIT_REASON_SEND,
  CREDIT_REASON_SEND_REFUND,
} from '../emails/emails.constants';

/**
 * Reproduit le filtrage de `Prisma.creditEntry.aggregate` sur un ledger en
 * mémoire, pour que les tests de `getBalance` vérifient un vrai calcul par
 * motif plutôt que des valeurs de retour câblées par position d'appel. Un
 * retour à « somme de tous les deltas positifs » ferait donc réellement
 * échouer ces tests, au lieu de passer parce que les mocks tombent dans le
 * bon ordre.
 */
function fakeAggregateOver(
  ledger: Array<{ userId: string; delta: number; reason: string }>,
) {
  return ({
    where,
  }: {
    where: {
      userId: string;
      delta?: { gt?: number; lt?: number };
      reason?: string | { not: string } | { notIn: string[] };
    };
  }) => {
    const rows = ledger.filter((row) => {
      if (row.userId !== where.userId) return false;
      if (where.delta?.gt !== undefined && !(row.delta > where.delta.gt)) {
        return false;
      }
      if (where.delta?.lt !== undefined && !(row.delta < where.delta.lt)) {
        return false;
      }
      if (where.reason !== undefined) {
        if (typeof where.reason === 'string') {
          if (row.reason !== where.reason) return false;
        } else if ('notIn' in where.reason) {
          if (where.reason.notIn.includes(row.reason)) return false;
        } else if (row.reason === where.reason.not) {
          return false;
        }
      }
      return true;
    });

    if (rows.length === 0) {
      return { _sum: { delta: null } };
    }

    return {
      _sum: { delta: rows.reduce((sum, row) => sum + row.delta, 0) },
    };
  };
}

const CREDIT_ENTRY_SELECT = {
  delta: true,
  reason: true,
  reference: true,
  createdAt: true,
};

const TOPUP_REQUEST_SELECT = {
  id: true,
  packId: true,
  credits: true,
  amountGnf: true,
  method: true,
  phoneNumber: true,
  transactionRef: true,
  status: true,
  rejectionReason: true,
  createdAt: true,
};

function dtoWith(
  overrides: Partial<CreateTopUpRequestDto> = {},
): CreateTopUpRequestDto {
  return {
    packId: 'pack-15000',
    method: TopUpMethod.ORANGE_MONEY,
    phoneNumber: '+224 622 00 11 22',
    transactionRef: 'OM-123456',
    ...overrides,
  };
}

describe('BillingService', () => {
  let service: BillingService;

  const aggregate = jest.fn();
  const findMany = jest.fn();
  const count = jest.fn();
  const findFirst = jest.fn();
  const create = jest.fn();
  const topUpFindMany = jest.fn();
  const configGet = jest.fn();

  const prisma = {
    creditEntry: { aggregate, findMany, count },
    topUpRequest: { findFirst, create, findMany: topUpFindMany },
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    // Par défaut, seule ORANGE_MONEY est configurée (le numéro compte peu,
    // seule sa présence importe pour ces tests) : `dtoWith()` utilise cette
    // méthode par défaut, donc les tests de `createTopUpRequest` déjà en
    // place n'ont pas à connaître la nouvelle règle B22 pour continuer de
    // passer.
    configGet.mockImplementation((key: string) =>
      key === 'MOBILE_MONEY_ORANGE_NUMBER' ? '+224 620 00 00 00' : undefined,
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BillingService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: configGet } },
      ],
    }).compile();

    service = module.get<BillingService>(BillingService);
  });

  describe('getBalance', () => {
    it('sums delta for the balance, TOPUP-only positive deltas for purchased, non-TOPUP positive deltas for gifted, and abs(negative) for consumed', async () => {
      aggregate
        .mockResolvedValueOnce({ _sum: { delta: 15 } }) // total
        .mockResolvedValueOnce({ _sum: { delta: 25 } }) // purchased (delta > 0, reason == TOPUP)
        .mockResolvedValueOnce({ _sum: { delta: 0 } }) // gifted (delta > 0, reason != TOPUP)
        .mockResolvedValueOnce({ _sum: { delta: -10 } }) // debits (delta < 0)
        .mockResolvedValueOnce({ _sum: { delta: 0 } }) // SEND_REFUND
        .mockResolvedValueOnce({ _sum: { delta: 0 } }); // TOPUP_REFUND

      const result = await service.getBalance('user_1');

      expect(result).toEqual({
        balance: 15,
        totalPurchased: 25,
        totalGifted: 0,
        totalConsumed: 10,
      });
      expect(aggregate).toHaveBeenNthCalledWith(1, {
        where: { userId: 'user_1' },
        _sum: { delta: true },
      });
      expect(aggregate).toHaveBeenNthCalledWith(2, {
        where: {
          userId: 'user_1',
          delta: { gt: 0 },
          reason: CREDIT_REASON_TOPUP,
        },
        _sum: { delta: true },
      });
      expect(aggregate).toHaveBeenNthCalledWith(3, {
        where: {
          userId: 'user_1',
          delta: { gt: 0 },
          reason: { notIn: [CREDIT_REASON_TOPUP, CREDIT_REASON_SEND_REFUND] },
        },
        _sum: { delta: true },
      });
      expect(aggregate).toHaveBeenNthCalledWith(4, {
        where: {
          userId: 'user_1',
          delta: { lt: 0 },
          reason: { not: CREDIT_REASON_TOPUP_REFUND },
        },
        _sum: { delta: true },
      });
    });

    it('treats a client with no credit entries at all as all zeros', async () => {
      aggregate.mockResolvedValue({ _sum: { delta: null } });

      const result = await service.getBalance('user_1');

      expect(result).toEqual({
        balance: 0,
        totalPurchased: 0,
        totalGifted: 0,
        totalConsumed: 0,
      });
    });

    it('counts a lone paid top-up entirely as totalPurchased, nothing as gifted', async () => {
      aggregate.mockImplementation(
        fakeAggregateOver([
          { userId: 'user_1', delta: 500, reason: CREDIT_REASON_TOPUP },
        ]),
      );

      const result = await service.getBalance('user_1');

      expect(result).toEqual({
        balance: 500,
        totalPurchased: 500,
        totalGifted: 0,
        totalConsumed: 0,
      });
    });

    it('reports totalPurchased at 0 and a full 1000-credit balance for an account with only the welcome bonus', async () => {
      aggregate.mockImplementation(
        fakeAggregateOver([
          {
            userId: 'user_1',
            delta: 1000,
            reason: CREDIT_REASON_WELCOME_BONUS,
          },
        ]),
      );

      const result = await service.getBalance('user_1');

      expect(result).toEqual({
        balance: 1000,
        totalPurchased: 0,
        totalGifted: 1000,
        totalConsumed: 0,
      });
    });

    it('counts an admin-granted credit as totalGifted, never as totalPurchased — the allow-list regression this fixes', async () => {
      aggregate.mockImplementation(
        fakeAggregateOver([
          { userId: 'user_1', delta: 2000, reason: CREDIT_REASON_ADMIN_GRANT },
        ]),
      );

      const result = await service.getBalance('user_1');

      expect(result).toEqual({
        balance: 2000,
        totalPurchased: 0,
        totalGifted: 2000,
        totalConsumed: 0,
      });
    });

    it('excludes the welcome bonus from totalPurchased when the ledger has both a welcome bonus and a paid top-up, keeping the balance correct', async () => {
      aggregate.mockImplementation(
        fakeAggregateOver([
          {
            userId: 'user_1',
            delta: 1000,
            reason: CREDIT_REASON_WELCOME_BONUS,
          },
          { userId: 'user_1', delta: 500, reason: CREDIT_REASON_TOPUP },
        ]),
      );

      const result = await service.getBalance('user_1');

      expect(result).toEqual({
        balance: 1500,
        totalPurchased: 500, // uniquement la recharge payée, pas le cadeau
        totalGifted: 1000,
        totalConsumed: 0,
      });
    });

    it('keeps balance === totalPurchased + totalGifted - totalConsumed across a TOPUP, a WELCOME_BONUS, an ADMIN_GRANT and a SEND debit', async () => {
      aggregate.mockImplementation(
        fakeAggregateOver([
          { userId: 'user_1', delta: 500, reason: CREDIT_REASON_TOPUP },
          {
            userId: 'user_1',
            delta: 1000,
            reason: CREDIT_REASON_WELCOME_BONUS,
          },
          { userId: 'user_1', delta: 2000, reason: CREDIT_REASON_ADMIN_GRANT },
          { userId: 'user_1', delta: -300, reason: CREDIT_REASON_SEND },
        ]),
      );

      const result = await service.getBalance('user_1');

      expect(result).toEqual({
        balance: 3200,
        totalPurchased: 500,
        totalGifted: 3000,
        totalConsumed: 300,
      });
      expect(result.balance).toBe(
        result.totalPurchased + result.totalGifted - result.totalConsumed,
      );
    });
  });

  describe('getBalance - SEND_REFUND (V25)', () => {
    it('counts a refund as neither purchased nor gifted: it reduces totalConsumed, the identity holds', async () => {
      aggregate.mockImplementation(
        fakeAggregateOver([
          { userId: 'user_1', delta: 500, reason: CREDIT_REASON_TOPUP },
          {
            userId: 'user_1',
            delta: 1000,
            reason: CREDIT_REASON_WELCOME_BONUS,
          },
          { userId: 'user_1', delta: -1, reason: CREDIT_REASON_SEND },
          { userId: 'user_1', delta: -1, reason: CREDIT_REASON_SEND },
          { userId: 'user_1', delta: -1, reason: CREDIT_REASON_SEND },
          { userId: 'user_1', delta: 1, reason: CREDIT_REASON_SEND_REFUND },
        ]),
      );

      const result = await service.getBalance('user_1');

      expect(result).toEqual({
        balance: 1498,
        totalPurchased: 500,
        totalGifted: 1000,
        totalConsumed: 2,
      });
      expect(result.balance).toBe(
        result.totalPurchased + result.totalGifted - result.totalConsumed,
      );
    });
  });

  describe('getBalance - TOPUP_REFUND (V25-B2)', () => {
    const topup = (delta: number) => ({
      userId: 'user_1',
      delta,
      reason: CREDIT_REASON_TOPUP,
    });
    const topupRefund = (delta: number) => ({
      userId: 'user_1',
      delta,
      reason: CREDIT_REASON_TOPUP_REFUND,
    });

    it('real case: a refunded purchase leaves purchased 16000, gifted 1000, consumed 0, balance 17000', async () => {
      aggregate.mockImplementation(
        fakeAggregateOver([
          topup(15000),
          topupRefund(-15000),
          topup(15000),
          topup(1000),
          {
            userId: 'user_1',
            delta: 1000,
            reason: CREDIT_REASON_WELCOME_BONUS,
          },
        ]),
      );

      const result = await service.getBalance('user_1');

      expect(result).toEqual({
        balance: 17000,
        totalPurchased: 16000,
        totalGifted: 1000,
        totalConsumed: 0,
      });
    });

    it('mixed ledger: purchases, purchase refund, sends, a refunded send, bonus and an admin withdrawal keep the identity', async () => {
      aggregate.mockImplementation(
        fakeAggregateOver([
          topup(10000),
          topup(5000),
          topupRefund(-5000),
          {
            userId: 'user_1',
            delta: 1000,
            reason: CREDIT_REASON_WELCOME_BONUS,
          },
          { userId: 'user_1', delta: 200, reason: CREDIT_REASON_ADMIN_GRANT },
          { userId: 'user_1', delta: -50, reason: CREDIT_REASON_ADMIN_GRANT },
          { userId: 'user_1', delta: -1, reason: CREDIT_REASON_SEND },
          { userId: 'user_1', delta: -1, reason: CREDIT_REASON_SEND },
          { userId: 'user_1', delta: -1, reason: CREDIT_REASON_SEND },
          { userId: 'user_1', delta: 1, reason: CREDIT_REASON_SEND_REFUND },
        ]),
      );

      const result = await service.getBalance('user_1');

      expect(result).toEqual({
        balance: 11148,
        totalPurchased: 10000,
        totalGifted: 1200,
        totalConsumed: 52, // 3 envois + 50 retrait admin - 1 envoi rembourse
      });
      expect(result.balance).toBe(
        result.totalPurchased + result.totalGifted - result.totalConsumed,
      );
    });

    it('a capped purchase refund (less than the pack) only removes the refunded amount', async () => {
      aggregate.mockImplementation(
        fakeAggregateOver([topup(15000), topupRefund(-6000)]),
      );

      const result = await service.getBalance('user_1');

      expect(result).toEqual({
        balance: 9000,
        totalPurchased: 9000,
        totalGifted: 0,
        totalConsumed: 0,
      });
    });
  });

  describe('listEntries', () => {
    it('applies default pagination (page 1, limit 25) scoped to the current user, newest first', async () => {
      findMany.mockResolvedValue([]);
      count.mockResolvedValue(0);

      const result = await service.listEntries('user_1', {});

      expect(findMany).toHaveBeenCalledWith({
        where: { userId: 'user_1' },
        select: CREDIT_ENTRY_SELECT,
        orderBy: { createdAt: 'desc' },
        skip: 0,
        take: 25,
      });
      expect(count).toHaveBeenCalledWith({ where: { userId: 'user_1' } });
      expect(result).toEqual({
        items: [],
        total: 0,
        page: 1,
        limit: 25,
        totalPages: 0,
      });
    });

    it('computes skip/take and totalPages for a given page/limit', async () => {
      findMany.mockResolvedValue([]);
      count.mockResolvedValue(42);

      const result = await service.listEntries('user_1', {
        page: '3',
        limit: '10',
      });

      expect(findMany).toHaveBeenCalledWith(
        expect.objectContaining({ skip: 20, take: 10 }),
      );
      expect(result).toMatchObject({ page: 3, limit: 10, totalPages: 5 });
    });

    it('rejects a limit above the max of 100', async () => {
      await expect(
        service.listEntries('user_1', { limit: '101' }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(findMany).not.toHaveBeenCalled();
    });

    it('rejects a non-integer page', async () => {
      await expect(
        service.listEntries('user_1', { page: 'abc' }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('listPacks', () => {
    it('returns the hard-coded catalogue, decouverte non purchasable', () => {
      const packs = service.listPacks();

      const decouverte = packs.find((pack) => pack.id === 'decouverte');
      const starter = packs.find((pack) => pack.id === 'starter');
      const pack5000 = packs.find((pack) => pack.id === 'pack-5000');

      expect(decouverte).toMatchObject({
        purchasable: false,
        legacy: false,
        credits: 1_000,
      });
      expect(pack5000).toMatchObject({
        purchasable: true,
        legacy: false,
        credits: 1_000,
        amountGnf: 5_000,
      });
      expect(starter).toMatchObject({
        purchasable: false,
        legacy: true,
        credits: 15_000,
        amountGnf: 50_000,
      });
      expect(packs).toHaveLength(8);
    });
  });

  describe('listPaymentMethods', () => {
    it('returns both methods, in enum order, when both numbers are configured', () => {
      configGet.mockImplementation((key: string) => {
        if (key === 'MOBILE_MONEY_ORANGE_NUMBER') return '+224 620 00 00 00';
        if (key === 'MOBILE_MONEY_MTN_NUMBER') return '+224 660 11 11 11';
        return undefined;
      });

      const methods = service.listPaymentMethods();

      expect(methods).toEqual([
        {
          method: TopUpMethod.ORANGE_MONEY,
          label: 'Orange Money',
          number: '+224 620 00 00 00',
          accountName: null,
        },
        {
          method: TopUpMethod.MTN_MOMO,
          label: 'MTN MoMo',
          number: '+224 660 11 11 11',
          accountName: null,
        },
      ]);
    });

    it('returns only the configured method, and it is the right one, when a single number is set', () => {
      configGet.mockImplementation((key: string) =>
        key === 'MOBILE_MONEY_MTN_NUMBER' ? '+224 660 11 11 11' : undefined,
      );

      const methods = service.listPaymentMethods();

      expect(methods).toHaveLength(1);
      expect(methods[0]).toMatchObject({
        method: TopUpMethod.MTN_MOMO,
        label: 'MTN MoMo',
        number: '+224 660 11 11 11',
      });
    });

    it('returns an empty array, not an error, when nothing is configured', () => {
      configGet.mockReturnValue(undefined);

      expect(service.listPaymentMethods()).toEqual([]);
    });

    it('treats a number left blank in the environment as unconfigured', () => {
      configGet.mockImplementation((key: string) =>
        key === 'MOBILE_MONEY_ORANGE_NUMBER' ? '   ' : undefined,
      );

      expect(service.listPaymentMethods()).toEqual([]);
    });

    it('sets accountName to null when MOBILE_MONEY_ACCOUNT_NAME is not configured', () => {
      configGet.mockImplementation((key: string) =>
        key === 'MOBILE_MONEY_ORANGE_NUMBER' ? '+224 620 00 00 00' : undefined,
      );

      const methods = service.listPaymentMethods();

      expect(methods[0].accountName).toBeNull();
    });

    it('reports accountName on every configured method when MOBILE_MONEY_ACCOUNT_NAME is set', () => {
      configGet.mockImplementation((key: string) => {
        if (key === 'MOBILE_MONEY_ORANGE_NUMBER') return '+224 620 00 00 00';
        if (key === 'MOBILE_MONEY_ACCOUNT_NAME') return 'Zendou SARL';
        return undefined;
      });

      const methods = service.listPaymentMethods();

      expect(methods[0].accountName).toBe('Zendou SARL');
    });
  });

  describe('createTopUpRequest', () => {
    it('refuses a method that has no configured number with a 400', async () => {
      configGet.mockReturnValue(undefined);

      await expect(
        service.createTopUpRequest(
          'user_1',
          dtoWith({ method: TopUpMethod.MTN_MOMO }),
        ),
      ).rejects.toThrow(new BadRequestException(INVALID_METHOD_MESSAGE));

      expect(create).not.toHaveBeenCalled();
    });

    it('still accepts a configured method (unchanged 201 path)', async () => {
      findFirst.mockResolvedValue(null);
      create.mockResolvedValue({ id: 'topup_1' });

      await expect(
        service.createTopUpRequest('user_1', dtoWith()),
      ).resolves.toEqual({ id: 'topup_1' });
    });

    it('rejects an unknown pack with a 400', async () => {
      await expect(
        service.createTopUpRequest('user_1', dtoWith({ packId: 'ghost' })),
      ).rejects.toThrow(new BadRequestException(PACK_NOT_FOUND_MESSAGE));

      expect(create).not.toHaveBeenCalled();
    });

    it.each(['starter', 'growth'])(
      'rejects the legacy pack %s with a 400',
      async (packId) => {
        await expect(
          service.createTopUpRequest('user_1', dtoWith({ packId })),
        ).rejects.toThrow(
          new BadRequestException(PACK_NOT_PURCHASABLE_MESSAGE),
        );

        expect(create).not.toHaveBeenCalled();
      },
    );

    it('rejects a non-purchasable pack with a 400', async () => {
      await expect(
        service.createTopUpRequest('user_1', dtoWith({ packId: 'decouverte' })),
      ).rejects.toThrow(new BadRequestException(PACK_NOT_PURCHASABLE_MESSAGE));

      expect(create).not.toHaveBeenCalled();
    });

    it('rejects a phone number with letters or an invalid digit count', async () => {
      await expect(
        service.createTopUpRequest(
          'user_1',
          dtoWith({ phoneNumber: '622-abc-1122' }),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      await expect(
        service.createTopUpRequest('user_1', dtoWith({ phoneNumber: '12345' })),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(create).not.toHaveBeenCalled();
    });

    it('refuses a duplicate PENDING transactionRef for the same user with a 409', async () => {
      findFirst.mockResolvedValue({ id: 'topup_existing' });

      await expect(
        service.createTopUpRequest('user_1', dtoWith()),
      ).rejects.toThrow(
        new ConflictException(DUPLICATE_TRANSACTION_REF_MESSAGE),
      );

      expect(findFirst).toHaveBeenCalledWith({
        where: {
          userId: 'user_1',
          transactionRef: 'OM-123456',
          status: TopUpStatus.PENDING,
        },
        select: { id: true },
      });
      expect(create).not.toHaveBeenCalled();
    });

    it('takes credits/amountGnf from the server-side pack, never from the body', async () => {
      findFirst.mockResolvedValue(null);
      create.mockResolvedValue({ id: 'topup_1' });

      // Le body tente de mentir sur credits/amountGnf : ce ne sont même pas
      // des champs du DTO, donc impossibles à faire passer par la requête.
      await service.createTopUpRequest(
        'user_1',
        dtoWith({ packId: 'pack-30000' }),
      );

      expect(create).toHaveBeenCalledWith({
        data: {
          userId: 'user_1',
          packId: 'pack-30000',
          credits: 9_000,
          amountGnf: 30_000,
          method: TopUpMethod.ORANGE_MONEY,
          phoneNumber: '+224 622 00 11 22',
          transactionRef: 'OM-123456',
        },
        select: TOPUP_REQUEST_SELECT,
      });
    });
  });

  describe('listTopUpRequests', () => {
    it('returns the current user requests, newest first', async () => {
      topUpFindMany.mockResolvedValue([]);

      await service.listTopUpRequests('user_1');

      expect(topUpFindMany).toHaveBeenCalledWith({
        where: { userId: 'user_1' },
        select: TOPUP_REQUEST_SELECT,
        orderBy: { createdAt: 'desc' },
      });
    });
  });
});
