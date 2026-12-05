import { CREDIT_PACKS, findPack } from './packs';

describe('CREDIT_PACKS', () => {
  it('marks decouverte as informative only (not purchasable)', () => {
    const decouverte = findPack('decouverte');

    expect(decouverte).toMatchObject({
      credits: 1_000,
      amountGnf: 0,
      purchasable: false,
      legacy: false,
    });
  });

  it.each([
    ['pack-5000', 1_000, 5_000, '5 000 GNF'],
    ['pack-10000', 2_500, 10_000, '10 000 GNF'],
    ['pack-15000', 4_000, 15_000, '15 000 GNF'],
    ['pack-30000', 9_000, 30_000, '30 000 GNF'],
    ['pack-50000', 16_500, 50_000, '50 000 GNF'],
  ])(
    'exposes %s as purchasable, non legacy, with the right credits/price',
    (id, credits, amountGnf, label) => {
      expect(findPack(id)).toEqual({
        id,
        label,
        credits,
        amountGnf,
        purchasable: true,
        legacy: false,
      });
    },
  );

  it.each([
    ['starter', 15_000, 50_000],
    ['growth', 30_000, 90_000],
  ])(
    'keeps %s as a legacy pack that can be labelled but not bought',
    (id, credits, amountGnf) => {
      expect(findPack(id)).toMatchObject({
        credits,
        amountGnf,
        purchasable: false,
        legacy: true,
      });
    },
  );

  it('flags only starter and growth as legacy', () => {
    expect(
      CREDIT_PACKS.filter((pack) => pack.legacy)
        .map((pack) => pack.id)
        .sort(),
    ).toEqual(['growth', 'starter']);
  });

  it('returns undefined for an unknown pack id', () => {
    expect(findPack('does-not-exist')).toBeUndefined();
  });

  it('gives every pack a distinct id', () => {
    const ids = CREDIT_PACKS.map((pack) => pack.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("never mentions a duration or an expiration in a label (crédits cumulatifs, rien n'expire)", () => {
    const suspicious = /expir|durée|valable|jour|mois|an(s)?\b/i;

    for (const pack of CREDIT_PACKS) {
      expect(pack.label).not.toMatch(suspicious);
    }
  });

  it('has a strictly decreasing unit price (GNF/crédit) as volume grows across purchasable packs', () => {
    const purchasable = CREDIT_PACKS.filter((pack) => pack.purchasable).sort(
      (a, b) => a.credits - b.credits,
    );

    const unitPrices = purchasable.map((pack) => pack.amountGnf / pack.credits);

    for (let i = 1; i < unitPrices.length; i += 1) {
      expect(unitPrices[i]).toBeLessThan(unitPrices[i - 1]);
    }
  });
});
