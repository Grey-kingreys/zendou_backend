/**
 * Packs de crédits — catalogue en dur (cahier des charges §7.2).
 * Volontairement pas en base : le catalogue est un artefact de code, pas
 * une donnée métier modifiable en production tant qu'il n'y a qu'une
 * poignée d'offres. Grille tarifaire figée par le porteur le 13/08/2026
 * (tranche le point ouvert §12.2 — ce n'est plus la proposition indicative
 * du §7.2) ; elle reste modifiable ici en code si le porteur revoit les
 * tarifs plus tard, mais ce n'est plus un brouillon à valider.
 *
 * Le prix unitaire doit décroître avec le volume (cf. packs.spec.ts) :
 * un petit pack plus cher au crédit que le plus gros pack n'a pas de sens
 * commercial.
 */
export interface CreditPack {
  id: string;
  label: string;
  credits: number;
  amountGnf: number;
  /** Un pack non achetable est seulement informatif (ex. offre découverte). */
  purchasable: boolean;
  /** Pack historique (V25) : jamais proposé, seulement libellé dans l'historique. */
  legacy: boolean;
}

export const CREDIT_PACKS: readonly CreditPack[] = [
  {
    id: 'decouverte',
    label: 'Découverte',
    credits: 1_000,
    amountGnf: 0,
    purchasable: false,
    legacy: false,
  },
  {
    id: 'pack-5000',
    label: '5 000 GNF',
    credits: 1_000,
    amountGnf: 5_000,
    purchasable: true,
    legacy: false,
  },
  {
    id: 'pack-10000',
    label: '10 000 GNF',
    credits: 2_500,
    amountGnf: 10_000,
    purchasable: true,
    legacy: false,
  },
  {
    id: 'pack-15000',
    label: '15 000 GNF',
    credits: 4_000,
    amountGnf: 15_000,
    purchasable: true,
    legacy: false,
  },
  {
    id: 'pack-30000',
    label: '30 000 GNF',
    credits: 9_000,
    amountGnf: 30_000,
    purchasable: true,
    legacy: false,
  },
  {
    id: 'pack-50000',
    label: '50 000 GNF',
    credits: 16_500,
    amountGnf: 50_000,
    purchasable: true,
    legacy: false,
  },
  // Packs historiques (avant V25) : retirés de la vente, gardés pour libeller
  // les anciennes commandes et demandes de recharge.
  {
    id: 'starter',
    label: 'Starter',
    credits: 15_000,
    amountGnf: 50_000,
    purchasable: false,
    legacy: true,
  },
  {
    id: 'growth',
    label: 'Growth',
    credits: 30_000,
    amountGnf: 90_000,
    purchasable: false,
    legacy: true,
  },
];

/** Retrouve un pack par son identifiant, ou `undefined` s'il n'existe pas. */
export function findPack(packId: string): CreditPack | undefined {
  return CREDIT_PACKS.find((pack) => pack.id === packId);
}
