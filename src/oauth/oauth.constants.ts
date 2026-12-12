/** Jeton d'injection du client Redis propre au module OAuth. */
export const OAUTH_REDIS = Symbol('OAUTH_REDIS');

/** Préfixe des jetons d'accès OAuth (reconnus par `McpAuthGuard`). */
export const ACCESS_TOKEN_PREFIX = 'zd_oat_';

/** Préfixe des jetons de rafraîchissement OAuth. */
export const REFRESH_TOKEN_PREFIX = 'zd_ort_';

/** URL publique par défaut du serveur MCP distant. */
export const DEFAULT_MCP_PUBLIC_URL = 'https://api.zendou.app/mcp';

/** Durées de vie, en secondes. */
export const OAUTH_TTL = {
  /** Client enregistré par DCR, une fois un consentement abouti (`touchClient`). */
  CLIENT: 180 * 24 * 3600,
  /** Client enregistré par DCR tant qu'aucun consentement n'a abouti. */
  CLIENT_PENDING: 24 * 3600,
  /** Demande d'autorisation en attente du consentement de l'utilisateur. */
  REQUEST: 10 * 60,
  /** Code d'autorisation, à usage unique. */
  CODE: 10 * 60,
  /** Jeton d'accès. */
  ACCESS_TOKEN: 3600,
  /** Jeton de rafraîchissement, remplacé à chaque usage. */
  REFRESH_TOKEN: 90 * 24 * 3600,
} as const;

/** Portées annoncées, et la permission de clé API que chacune représente. */
export const OAUTH_SCOPES = {
  READ: 'zendou:read',
  SEND: 'zendou:send',
  DOMAINS: 'zendou:domains',
} as const;

export const SUPPORTED_SCOPES: string[] = Object.values(OAUTH_SCOPES);

/** Portées accordées par défaut quand le client n'en demande aucune. */
export const DEFAULT_SCOPES: string[] = [
  OAUTH_SCOPES.READ,
  OAUTH_SCOPES.DOMAINS,
];

/** Garde-fous sur l'enregistrement dynamique des clients. */
export const DCR_LIMITS = {
  MAX_REDIRECT_URIS: 5,
  MAX_URI_LENGTH: 2000,
  MAX_CLIENT_NAME_LENGTH: 100,
} as const;

/** Hôtes https dont l'adresse de retour marque un client comme vérifié. */
export const VERIFIED_REDIRECT_HOSTS: readonly string[] = [
  'claude.ai',
  'claude.com',
];

/** Nom donné à la clé API créée lors d'un consentement. */
export const OAUTH_API_KEY_NAME = (clientName: string): string =>
  `${clientName} (connexion OAuth)`.slice(0, 100);

/** Chemin de la page de consentement sur le front. */
export const CONSENT_PAGE_PATH = '/dashboard/autoriser-connexion';

/** Routes OAuth servies hors du préfixe `/v1` (voir `app-setup.ts`). */
export const OAUTH_UNPREFIXED_ROUTES = [
  '.well-known/oauth-protected-resource',
  '.well-known/oauth-protected-resource/mcp',
  '.well-known/oauth-authorization-server',
  'oauth/register',
  'oauth/authorize',
  'oauth/token',
];
