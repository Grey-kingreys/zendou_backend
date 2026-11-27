import type { HubOrderStatus, HubPaymentMethod } from '@prisma/client';

/** Ce que le client saisit pour un moyen : téléphone, numéro de compte, rien. */
export type HubIdentifierKind = 'PHONE' | 'ACCOUNT' | 'NONE';

export interface HubMethodItem {
  id: HubPaymentMethod;
  label: string;
  identifier: HubIdentifierKind;
}

/** Réponse de `GET /v1/billing/hub/methods`. */
export interface HubMethodsResponse {
  enabled: boolean;
  methods: HubMethodItem[];
}

/**
 * Écran que le front doit montrer, décidé d'après la réponse du hub :
 * `REDIRECT` (aller sur `redirectUrl`), `OTP` (saisir le code), `WAIT`
 * (valider sur le téléphone, relire), `DONE` (commande payée ou remboursée),
 * `CONFIRMING` (le hub dit SUCCESS, la notification n'est pas encore là),
 * `FAILED` (relance possible).
 */
export type HubOrderNext =
  'REDIRECT' | 'OTP' | 'WAIT' | 'DONE' | 'CONFIRMING' | 'FAILED';

/** Commande telle qu'exposée à son propriétaire (`Order` du contrat V24). */
export interface HubOrderItem {
  id: string;
  packId: string;
  credits: number;
  amountGnf: number;
  method: HubPaymentMethod;
  status: HubOrderStatus;
  hubStatus: string | null;
  next: HubOrderNext;
  redirectUrl: string | null;
  attempt: number;
  failureReason: string | null;
  retryAfter: Date | null;
  createdAt: Date;
  paidAt: Date | null;
}

export interface PaginatedHubOrders {
  items: HubOrderItem[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/** Paiement tel que le hub le rend (création, relance, consultation, code). */
export interface HubPayment {
  hub_payment_id: string;
  app_reference: string;
  status: string;
  amount: number;
  currency: string;
  method: string;
  otp_required?: boolean;
  redirect_url?: string | null;
  attempt?: number;
}

/** Corps de `POST /v1/payments` du hub. */
export interface HubCreatePaymentBody {
  app_reference: string;
  amount: number;
  method: HubPaymentMethod;
  payer_identifier?: string;
  description: string;
  return_url: string;
  cancel_url: string;
  metadata: Record<string, string>;
}

/** Corps de `POST /v1/payments/{id}/retry` du hub. */
export interface HubRetryPaymentBody {
  payer_identifier?: string;
  description: string;
  return_url: string;
  cancel_url: string;
}

/** Notification du hub, champs lus par Zendou (le reste est conservé tel quel). */
export interface HubNotification {
  event_id: string;
  type: string;
  hub_payment_id?: unknown;
  app_reference?: unknown;
  status?: unknown;
  amount?: unknown;
  currency?: unknown;
  paid_at?: unknown;
  occurred_at?: unknown;
}
