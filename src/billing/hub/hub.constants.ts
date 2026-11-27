import { HubPaymentMethod } from '@prisma/client';
import type { HubMethodItem } from './hub.types';

/**
 * Moyens proposés par le hub Djomy (contrat V24), dans l'ordre d'affichage.
 * `identifier` dit ce que le client doit saisir : un téléphone guinéen, un
 * numéro de compte, ou rien (la carte se saisit sur la page du fournisseur).
 */
export const HUB_METHODS: readonly HubMethodItem[] = [
  { id: HubPaymentMethod.OM, label: 'Orange Money', identifier: 'PHONE' },
  { id: HubPaymentMethod.MOMO, label: 'MTN MoMo', identifier: 'PHONE' },
  { id: HubPaymentMethod.KULU, label: 'Kulu', identifier: 'PHONE' },
  { id: HubPaymentMethod.PAYCARD, label: 'PayCard', identifier: 'ACCOUNT' },
  {
    id: HubPaymentMethod.SOUTRA_MONEY,
    label: 'Soutra Money',
    identifier: 'ACCOUNT',
  },
  { id: HubPaymentMethod.CARD, label: 'Carte bancaire', identifier: 'NONE' },
];

/** Chemin complet de la route de notification (corps brut, voir `app-setup.ts`). */
export const HUB_NOTIFICATIONS_PATH = '/v1/billing/hub-notifications';

/** Un corps de notification du hub tient en moins d'un Ko. */
export const HUB_NOTIFICATION_MAX_BODY = '64kb';

/** Préfixe de version de `X-Hub-Signature` (`v1=<hex>`). */
export const HUB_SIGNATURE_PREFIX = 'v1=';

/** Seule devise des paiements du hub. */
export const HUB_CURRENCY = 'GNF';

/**
 * Délai des appels qui font parler le hub à Djomy (création, relance, code) :
 * le hub attend lui-même Djomy avant de répondre.
 */
export const HUB_WRITE_TIMEOUT_MS = 15_000;

/** Délai d'une lecture, sur le chemin de la page d'attente du client. */
export const HUB_READ_TIMEOUT_MS = 5_000;

/** `GET /v1/billing/orders/:id` relit le hub au plus une fois par intervalle. */
export const HUB_READ_MIN_INTERVAL_MS = 3_000;

/** Statuts du hub qui valent échec du paiement. */
export const HUB_FAILED_STATUSES = ['FAILED', 'CANCELLED', 'TIMEOUT'];

export const HUB_DISABLED_MESSAGE =
  "Le paiement en ligne n'est pas disponible.";
export const ORDER_NOT_FOUND_MESSAGE = 'Commande introuvable.';
export const PAYER_IDENTIFIER_REQUIRED_MESSAGE =
  'Indiquez le numéro à débiter pour ce moyen de paiement.';
export const PAYER_PHONE_INVALID_MESSAGE =
  'Numéro de téléphone invalide : indiquez un numéro guinéen de 9 chiffres, avec ou sans +224.';
export const PAYER_ACCOUNT_INVALID_MESSAGE =
  'Numéro de compte invalide : 6 à 20 chiffres, sans indicatif ni séparateur.';
export const PAYER_IDENTIFIER_INVALID_MESSAGE = 'Numéro à débiter invalide.';
export const OTP_CODE_FORMAT_MESSAGE = 'Le code doit contenir 4 à 6 chiffres.';
export const OTP_REJECTED_MESSAGE = 'Code refusé. Vérifiez-le et réessayez.';
export const PAYMENT_REJECTED_REASON =
  "Le paiement a été refusé par l'opérateur. Vérifiez le numéro et le solde, puis réessayez.";
export const PAYMENT_FAILED_REASON = "Le paiement n'a pas abouti.";
export const HUB_START_FAILED_REASON =
  "Le paiement n'a pas pu être lancé. Réessayez plus tard.";
export const HUB_UNAVAILABLE_MESSAGE =
  'Le service de paiement ne répond pas pour le moment. Réessayez dans quelques instants.';
export const HUB_MISCONFIGURED_MESSAGE =
  'Le paiement en ligne est momentanément indisponible.';
export const INVALID_SIGNATURE_MESSAGE = 'Signature invalide.';
export const INVALID_EVENT_MESSAGE = 'Notification invalide.';

/** Phrase française de chaque code 409 du hub relayé au client. */
export const HUB_CONFLICT_MESSAGES: Record<string, string> = {
  REFERENCE_CONFLICT:
    "Cette commande existe déjà chez le service de paiement avec d'autres données.",
  RETRY_LOCKED:
    "Un paiement est encore en cours de validation : une nouvelle tentative sera possible à l'heure indiquée.",
  RETRY_LIMIT_REACHED:
    'Nombre maximal de tentatives atteint pour cette commande : créez une nouvelle commande.',
  PAYMENT_ALREADY_PAID: 'Cette commande est déjà payée.',
  PAYMENT_NOT_PENDING:
    "Ce paiement n'est plus en attente : le code ne peut plus être saisi.",
  OTP_NOT_APPLICABLE:
    'Ce paiement se termine sur la page du fournisseur, pas par un code.',
  PAYMENT_NOT_READY:
    "Le paiement n'est pas encore prêt à recevoir le code : réessayez dans quelques secondes.",
};

/** Phrase d'un 409 du hub au code inconnu de cette table. */
export const HUB_CONFLICT_FALLBACK_MESSAGE =
  "Cette opération n'est pas possible dans l'état actuel du paiement.";
