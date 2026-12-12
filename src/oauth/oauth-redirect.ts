import { DCR_LIMITS, VERIFIED_REDIRECT_HOSTS } from './oauth.constants';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function parse(uri: string): URL | null {
  try {
    return new URL(uri);
  } catch {
    return null;
  }
}

/** Vrai pour une adresse de retour `http://` vers la machine locale. */
export function isLoopbackRedirect(uri: string): boolean {
  const url = parse(uri);
  return (
    url !== null && url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)
  );
}

/**
 * Client vérifié : chaque adresse de retour est `https://` vers un hôte exact
 * de `VERIFIED_REDIRECT_HOSTS` (sans sous-domaine ni port), ou la boucle locale.
 */
export function isVerifiedClient(redirectUris: readonly string[]): boolean {
  return redirectUris.every((uri) => {
    if (isLoopbackRedirect(uri)) return true;
    const url = parse(uri);
    return (
      url !== null &&
      url.protocol === 'https:' &&
      url.port === '' &&
      VERIFIED_REDIRECT_HOSTS.includes(url.hostname)
    );
  });
}

/**
 * Adresse de retour acceptable à l'enregistrement : `https://` sans
 * identifiants ni fragment, ou `http://` vers la boucle locale (Claude Code,
 * outils en ligne de commande). Les schémas personnalisés sont refusés.
 */
export function isAcceptableRedirectUri(uri: unknown): uri is string {
  if (typeof uri !== 'string' || uri.length > DCR_LIMITS.MAX_URI_LENGTH) {
    return false;
  }
  const url = parse(uri);
  if (!url || url.hash || url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  return isLoopbackRedirect(uri);
}

/**
 * Compare une adresse de retour reçue à celles du client. Égalité stricte,
 * sauf pour la boucle locale où le port est ignoré (RFC 8252, section 7.3) :
 * Claude Code écoute sur un port choisi au lancement.
 */
export function matchesRegisteredRedirect(
  candidate: string,
  registered: readonly string[],
): boolean {
  if (registered.includes(candidate)) return true;
  if (!isLoopbackRedirect(candidate)) return false;
  const c = parse(candidate)!;
  return registered.some((r) => {
    if (!isLoopbackRedirect(r)) return false;
    const u = parse(r)!;
    return (
      u.hostname === c.hostname &&
      u.pathname === c.pathname &&
      u.search === c.search
    );
  });
}

/** Ajoute des paramètres à une adresse de retour sans écraser sa requête. */
export function withParams(
  uri: string,
  params: Record<string, string | undefined>,
): string {
  const url = new URL(uri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) url.searchParams.set(k, v);
  }
  return url.toString();
}
