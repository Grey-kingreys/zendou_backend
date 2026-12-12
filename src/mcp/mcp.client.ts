/**
 * Client HTTP de l'API Zendou utilisé par le serveur MCP distant.
 *
 * Portage TypeScript du client du paquet `@zendou/mcp` (0.2.0). Une
 * différence : en mode distant, le serveur MCP appelle l'API **en boucle
 * locale** (`http://127.0.0.1:PORT`) avec la clé de l'appelant, et transmet
 * l'IP réelle du client dans `X-Forwarded-For`. Toutes les règles de l'API
 * (permissions de la clé, validation, limites de débit, crédits) s'appliquent
 * donc à l'identique, sans rien dupliquer côté MCP.
 */

export const DEFAULT_TIMEOUT_MS = 20_000;
/** Taille maximale d'une réponse de l'API lue en mémoire. */
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

/** Erreur renvoyée à l'assistant : le message ne contient jamais la clé. */
export class ZendouError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
    readonly retryAfter?: string,
  ) {
    super(message);
    this.name = 'ZendouError';
  }
}

/** Normalise l'URL de base : sans slash final et sans suffixe /v1. */
export function normalizeApiUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '').replace(/\/v1$/, '');
}

/**
 * Vérifie l'adresse de l'API : `https://`, ou `http://` uniquement vers
 * `localhost` / `127.0.0.1` (la boucle locale du serveur lui-même).
 */
export function checkApiUrl(baseUrl: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return `Adresse interne de l'API Zendou invalide (« ${baseUrl} »).`;
  }
  if (parsed.protocol === 'https:') return undefined;
  if (
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
  ) {
    return undefined;
  }
  return `Adresse interne de l'API Zendou refusée (« ${baseUrl} ») : seul https:// est accepté, sauf vers localhost et 127.0.0.1.`;
}

export interface ZendouClientOptions {
  apiKey: string;
  apiUrl: string;
  userAgent: string;
  /** IP réelle du client MCP, relayée dans `X-Forwarded-For`. */
  forwardedFor?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
}

export class ZendouClient {
  readonly baseUrl: string;
  private readonly urlError?: string;
  private readonly apiKey: string;
  private readonly userAgent: string;
  private readonly forwardedFor?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ZendouClientOptions) {
    this.apiKey = options.apiKey.trim();
    this.baseUrl = normalizeApiUrl(options.apiUrl);
    this.urlError = checkApiUrl(this.baseUrl);
    this.userAgent = options.userAgent;
    this.forwardedFor = options.forwardedFor;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** Retire toute occurrence de la clé d'un texte. */
  redact(text: string): string {
    return this.apiKey ? text.split(this.apiKey).join('[clé masquée]') : text;
  }

  async request<T = Record<string, unknown>>(
    method: 'GET' | 'POST',
    path: string,
    options: RequestOptions = {},
  ): Promise<T> {
    if (this.urlError) {
      throw new ZendouError(this.urlError);
    }
    const url = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(options.query ?? {})) {
      if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      'User-Agent': this.userAgent,
      Accept: 'application/json',
    };
    if (this.forwardedFor) headers['X-Forwarded-For'] = this.forwardedFor;

    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
      redirect: 'error',
    };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }

    let response: Response;
    try {
      response = await this.fetchImpl(url, init);
    } catch (err) {
      const name = err instanceof Error ? err.name : '';
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new ZendouError(
          `L'API Zendou n'a pas répondu en ${Math.round(this.timeoutMs / 1000)} secondes. Réessayez dans un instant.`,
        );
      }
      throw new ZendouError(
        "Impossible de joindre l'API Zendou depuis le serveur MCP. Réessayez dans un instant.",
      );
    }

    const tooBig = () =>
      new ZendouError(
        `La réponse de l'API Zendou dépasse ${MAX_RESPONSE_BYTES / (1024 * 1024)} Mo : elle est refusée.`,
        response.status,
      );
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
      void response.body?.cancel().catch(() => undefined);
      throw tooBig();
    }

    let raw: string;
    try {
      raw = await readLimited(response, tooBig);
    } catch (err) {
      if (err instanceof ZendouError) throw err;
      throw new ZendouError(
        "Lecture de la réponse de l'API Zendou interrompue. Réessayez dans un instant.",
      );
    }

    let data: unknown;
    try {
      data = raw ? JSON.parse(raw) : undefined;
    } catch {
      data = undefined;
    }
    if (!response.ok) {
      throw this.toError(response, data);
    }
    if (data === undefined) {
      throw new ZendouError(
        `Réponse inattendue de l'API Zendou (HTTP ${response.status}) : le corps n'est pas du JSON.`,
        response.status,
      );
    }
    return data as T;
  }

  private toError(response: Response, data: unknown): ZendouError {
    const body = (data && typeof data === 'object' ? data : {}) as Record<
      string,
      unknown
    >;
    const rawMessage =
      typeof body.message === 'string' ? body.message : undefined;
    const errors = Array.isArray(body.errors)
      ? body.errors.filter((e): e is string => typeof e === 'string')
      : [];
    let message =
      rawMessage ?? errors[0] ?? `Erreur HTTP ${response.status}.`;
    // Le backend garantit message === errors.join(' ') : on n'ajoute que ce
    // que message ne contient pas.
    const extra = errors.filter((e) => !message.includes(e));
    if (extra.length > 0) message += ` (${extra.join(' ; ')})`;
    const code = typeof body.code === 'string' ? body.code : undefined;
    const retryAfter = response.headers.get('retry-after') ?? undefined;
    return new ZendouError(
      this.redact(message),
      response.status,
      code,
      retryAfter,
    );
  }
}

/** Lit le corps en flux et s'arrête dès que le plafond est dépassé. */
async function readLimited(
  response: Response,
  tooBig: () => ZendouError,
): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw tooBig();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
