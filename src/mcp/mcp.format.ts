import { getDomain } from 'tldts';
import { ZendouError } from './mcp.client';

/**
 * Mise en forme française des réponses de l'API pour l'assistant.
 * Portage TypeScript de `format.js` du paquet `@zendou/mcp` (0.2.0).
 */

type Obj = Record<string, unknown>;

const str = (v: unknown): string =>
  // eslint-disable-next-line @typescript-eslint/no-base-to-string
  v === null || v === undefined || v === '' ? '-' : String(v);

const asObj = (v: unknown): Obj =>
  v && typeof v === 'object' ? (v as Obj) : {};

const asList = (v: unknown): Obj[] =>
  Array.isArray(v) ? v.map((item) => asObj(item)) : [];

const STATUS_LABELS: Record<string, string> = {
  QUEUED: "en file d'attente",
  SENT: 'envoyé',
  DELIVERED: 'délivré',
  BOUNCED: 'rejeté par le destinataire (rebond)',
  COMPLAINED: 'signalé comme indésirable',
  REJECTED: 'refusé',
  FAILED: 'échec',
  SUPPRESSED: 'supprimé (adresse sur liste de suppression)',
};

function statusLabel(s: unknown): string {
  const key = str(s);
  return STATUS_LABELS[key] ? `${key} (${STATUS_LABELS[key]})` : key;
}

export function formatSend(raw: unknown): string {
  const r = asObj(raw);
  return `Email accepté pour envoi.\nIdentifiant : ${str(r.id)}\nStatut : ${statusLabel(r.status)}\nUtilisez get_email avec cet identifiant pour suivre la livraison (clé avec lecture requise).`;
}

export function formatBalance(raw: unknown): string {
  const r = asObj(raw);
  return [
    `Crédits disponibles : ${str(r.balance)}`,
    `Total acheté : ${str(r.totalPurchased)}`,
    `Total offert : ${str(r.totalGifted)}`,
    `Total consommé : ${str(r.totalConsumed)}`,
  ].join('\n');
}

export function formatEmailList(raw: unknown): string {
  const r = asObj(raw);
  const items = asList(r.items);
  const head = `${str(r.total)} email(s) au total, page ${str(r.page)} sur ${str(r.totalPages)} (${str(r.limit)} par page).`;
  if (items.length === 0) return `${head}\nAucun email ne correspond.`;
  const lines = items.map(
    (e) =>
      `- ${str(e.publicId)} | ${statusLabel(e.status)} | de ${str(e.fromAddress)} à ${str(e.toAddress)} | « ${str(e.subject)} » | canal ${str(e.channel)} | mis en file ${str(e.queuedAt)} | dernier événement ${str(e.lastEventAt)}`,
  );
  return `${head}\n${lines.join('\n')}`;
}

export function formatEmail(raw: unknown): string {
  const e = asObj(raw);
  const lines = [
    `Email ${str(e.publicId)}`,
    `Statut : ${statusLabel(e.status)}`,
    `De : ${str(e.fromAddress)}`,
    `À : ${str(e.toAddress)}`,
    `Sujet : ${str(e.subject)}`,
    `Canal : ${str(e.channel)}`,
    `Mis en file : ${str(e.queuedAt)}`,
    `Envoyé : ${str(e.sentAt)}`,
    `Délivré : ${str(e.deliveredAt)}`,
    `Dernier événement : ${str(e.lastEventAt)}`,
  ];
  if (e.errorMessage) lines.push(`Message d'erreur : ${str(e.errorMessage)}`);
  if (e.sesMessageId) lines.push(`Identifiant SES : ${str(e.sesMessageId)}`);
  if (e.smtpCredentialId) {
    lines.push(`Identifiant SMTP : ${str(e.smtpCredentialId)}`);
  }
  return lines.join('\n');
}

export function formatDomainList(raw: unknown): string {
  const items = asList(raw);
  if (items.length === 0) {
    return 'Aucun domaine enregistré sur ce compte (ou aucun dans la portée de cette clé).';
  }
  const lines = items.map(
    (d) =>
      `- ${str(d.name)} | id ${str(d.id)} | statut ${str(d.status)} | vérifié le ${str(d.verifiedAt)} | créé le ${str(d.createdAt)}`,
  );
  return `${items.length} domaine(s) :\n${lines.join('\n')}`;
}

const PURPOSE_ORDER = ['MX', 'SPF', 'DMARC'];

function purposeRank(r: Obj): number {
  const i = PURPOSE_ORDER.indexOf(str(r.purpose));
  return i === -1 ? PURPOSE_ORDER.length : i;
}

function formatRecords(
  title: string,
  records: unknown,
  withPurpose: boolean,
  start: number,
  zone: string | null,
): { lines: string[]; next: number } {
  let list = asList(records);
  if (withPurpose) {
    // tri stable : les purposes inconnus restent à la fin dans leur ordre d'origine
    list = list
      .map((r, i) => ({ r, i }))
      .sort((x, y) => purposeRank(x.r) - purposeRank(y.r) || x.i - y.i)
      .map((x) => x.r);
  }
  if (list.length === 0) return { lines: [`${title} : aucun.`], next: start };
  const out = [`${title} :`];
  let n = start;
  for (const r of list) {
    const prio =
      r.priority !== undefined && r.priority !== null
        ? `, priorité ${str(r.priority)}`
        : '';
    const full = str(r.name).replace(/\.$/, '');
    let rel = full;
    if (zone) {
      if (full === zone) rel = '@';
      else if (full.endsWith(`.${zone}`)) {
        rel = full.slice(0, -(zone.length + 1));
      }
    }
    out.push('');
    out.push(`Enregistrement ${n} : ${str(r.type)}${prio}`);
    out.push(`Nom (nom complet : ${full}) :`);
    out.push('```', rel, '```');
    out.push('Valeur :');
    out.push('```', str(r.value), '```');
    if (withPurpose) {
      if (r.purpose) out.push(`Rôle : ${str(r.purpose)}`);
      if (r.note) out.push(`Note : ${str(r.note)}`);
    }
    n++;
  }
  return { lines: out, next: n };
}

export function formatDomain(raw: unknown): string {
  const d = asObj(raw);
  const zone = getDomain(str(d.name));
  const required = formatRecords(
    'Enregistrements DNS requis (DKIM)',
    d.dkimRecords,
    false,
    1,
    zone,
  );
  const recommended = formatRecords(
    'Enregistrements DNS recommandés (MAIL FROM MX et SPF, DMARC)',
    d.recommendedRecords,
    true,
    required.next,
    zone,
  );
  return [
    `Domaine ${str(d.name)} (id ${str(d.id)})`,
    `Statut : ${str(d.status)}`,
    `Vérifié le : ${str(d.verifiedAt)}`,
    `Créé le : ${str(d.createdAt)}`,
    `Domaine MAIL FROM : ${str(d.mailFromDomain)} (statut ${str(d.mailFromStatus)})`,
    ...(zone
      ? [
          `Zone DNS supposée : ${zone} (les noms ci-dessous sont relatifs à cette zone ; si votre zone est le domaine lui-même, utilisez le nom complet).`,
        ]
      : []),
    ...required.lines,
    ...recommended.lines,
  ].join('\n');
}

const REASON_LABELS: Record<string, string> = {
  TOPUP: 'achat de crédits',
  TOPUP_REFUND: "remboursement d'un achat",
  WELCOME_BONUS: 'crédits de bienvenue',
  ADMIN_GRANT: "ajout par l'équipe Zendou",
  SEND: 'envoi',
  SEND_REFUND: 'remboursement (envoi échoué)',
};

export function formatCreditHistory(raw: unknown): string {
  const r = asObj(raw);
  const items = asList(r.items);
  const head = `${str(r.total)} mouvement(s) au total, page ${str(r.page)} sur ${str(r.totalPages)} (${str(r.limit)} par page).`;
  if (items.length === 0) return `${head}\nAucun mouvement de crédits.`;
  const lines = items.map((e) => {
    const n = Number(e.delta);
    const delta = Number.isFinite(n)
      ? n > 0
        ? `+${n}`
        : String(n)
      : str(e.delta);
    const reason = REASON_LABELS[str(e.reason)] ?? str(e.reason);
    const ref = e.reference ? ` | référence ${str(e.reference)}` : '';
    return `- ${str(e.createdAt)} | ${delta} crédit(s) | ${reason}${ref}`;
  });
  return `${head}\n${lines.join('\n')}`;
}

export function formatDomainCheck(raw: unknown): string {
  const r = asObj(raw);
  const verified = r.status === 'VERIFIED';
  return [
    `Vérification lancée pour le domaine (id ${str(r.id)}).`,
    `Statut : ${str(r.status)}`,
    `Vérifié le : ${str(r.verifiedAt)}`,
    `Statut MAIL FROM : ${str(r.mailFromStatus)}`,
    verified
      ? 'Le domaine est vérifié : il peut servir à envoyer des emails.'
      : "Le domaine n'est pas encore vérifié : les enregistrements DNS peuvent mettre du temps à se propager. Utilisez get_domain pour revoir les enregistrements à créer, puis relancez verify_domain plus tard.",
  ].join('\n');
}

/** Où l'utilisateur met sa clé, selon le mode de connexion. */
export const KEY_LOCATION_HTTP =
  "l'en-tête Authorization (Bearer) de la configuration du connecteur MCP";

const readHelp = (keyLocation: string): string =>
  'Pour utiliser cet outil, créez une nouvelle clé API dans le tableau de bord Zendou (menu Clés API) en cochant « Autoriser la lecture », ' +
  `puis mettez-la dans ${keyLocation}. La lecture se choisit à la création de la clé et ne peut pas être ajoutée ensuite.`;

/** Transforme une erreur en texte d'erreur d'outil lisible, en français. */
export function describeError(
  err: unknown,
  keyLocation = KEY_LOCATION_HTTP,
): string {
  if (!(err instanceof ZendouError)) {
    return 'Erreur inattendue dans le serveur MCP Zendou. Réessayez ; si le problème persiste, signalez-le.';
  }
  if (err.status === undefined) return err.message;
  const parts = [
    `Erreur Zendou (HTTP ${err.status}${err.code ? `, code ${err.code}` : ''}) : ${err.message}`,
  ];
  if (err.status === 403 && /lecture/i.test(err.message) && !err.code) {
    parts.push(readHelp(keyLocation));
  }
  if (err.status === 429) {
    const n = Number(err.retryAfter);
    parts.push(
      err.retryAfter !== undefined && Number.isFinite(n)
        ? `Trop de requêtes : réessayez dans ${n} seconde(s).`
        : 'Trop de requêtes : patientez un moment avant de réessayer.',
    );
  }
  if (err.status === 401) {
    parts.push(
      `Vérifiez la clé dans ${keyLocation} : elle est peut-être erronée ou révoquée.`,
    );
  }
  if (err.status === 402) {
    parts.push('Rechargez vos crédits depuis le tableau de bord Zendou.');
  }
  return parts.join('\n');
}
