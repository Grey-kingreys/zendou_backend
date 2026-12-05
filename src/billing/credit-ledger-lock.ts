import type { Prisma } from '@prisma/client';

/**
 * Verrou du grand livre de crédits d'un compte (V25).
 *
 * Le solde est dérivé du ledger (somme des `CreditEntry`), il n'existe aucune
 * colonne à verrouiller. Le verrou porte donc sur la ligne `User` du
 * propriétaire : tout mouvement qui DOIT lire le solde avant d'écrire (débit
 * `SEND`, reprise `TOPUP_REFUND`) ou qui doit garantir l'unicité d'une
 * écriture (`SEND_REFUND`) prend ce verrou, puis relit le solde DANS la même
 * transaction. Deux transactions du même compte se sérialisent ; celles de
 * comptes différents ne se gênent pas.
 *
 * ORDRE DES VERROUS (à respecter partout, il évite l'interblocage) :
 *   1. `HubOrder` (la commande du hub, FOR UPDATE de `hub-notifications`),
 *   2. `User` (ce verrou).
 * Le chemin d'envoi et le remboursement d'un envoi échoué ne prennent QUE le
 * verrou `User` : ils ne peuvent donc jamais attendre une commande tenue par
 * une transaction qui attend elle-même un `User`. Une transaction ne prend
 * jamais le verrou d'une commande après celui d'un `User`.
 *
 * `FOR NO KEY UPDATE` (et non `FOR UPDATE`) : même exclusion mutuelle entre
 * deux débits (les deux verrous se conflictent), mais sans bloquer les
 * insertions d'autres tables qui référencent l'utilisateur par clé étrangère
 * (elles prennent `FOR KEY SHARE`, compatible).
 *
 * Doit être appelé au début de la transaction, avant toute lecture du solde.
 */
export async function lockUserLedger(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  userId: string,
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR NO KEY UPDATE`;
}

/** Solde du compte lu dans la transaction (à appeler APRÈS `lockUserLedger`). */
export async function readLockedBalance(
  tx: Pick<Prisma.TransactionClient, 'creditEntry'>,
  userId: string,
): Promise<number> {
  const { _sum } = await tx.creditEntry.aggregate({
    where: { userId },
    _sum: { delta: true },
  });

  return _sum.delta ?? 0;
}
