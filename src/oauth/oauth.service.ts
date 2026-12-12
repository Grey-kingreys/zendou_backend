import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ApiKeysService } from '../api-keys';
import { API_KEY_NO_PERMISSION_MESSAGE } from '../api-keys/api-keys.constants';
import { PrismaService } from '../prisma/prisma.service';
import {
  ACCESS_TOKEN_PREFIX,
  DCR_LIMITS,
  DEFAULT_SCOPES,
  OAUTH_API_KEY_NAME,
  OAUTH_SCOPES,
  OAUTH_TTL,
  REFRESH_TOKEN_PREFIX,
  SUPPORTED_SCOPES,
} from './oauth.constants';
import { OAuthConfig } from './oauth.config';
import { randomToken, seal, unseal, verifyPkceS256 } from './oauth.crypto';
import {
  isAcceptableRedirectUri,
  isLoopbackRedirect,
  isVerifiedClient,
  matchesRegisteredRedirect,
  withParams,
} from './oauth-redirect';
import { Grant, OAuthStore } from './oauth.store';

/** Erreur OAuth au sens de la RFC 6749 (champ `error` de la réponse). */
export class OAuthError extends Error {
  constructor(
    readonly error: string,
    readonly description: string,
    readonly status = 400,
  ) {
    super(description);
  }
}

/** Permissions choisies par l'utilisateur sur la page de consentement. */
export interface ConsentPermissions {
  canRead: boolean;
  canSend: boolean;
  canManageDomains: boolean;
}

/** Ce que la page de consentement affiche. */
export interface ConsentView {
  clientName: string;
  redirectHost: string;
  isLoopback: boolean;
  /** Toutes les adresses de retour du client sont celles d'un éditeur connu. */
  verifiedClient: boolean;
  requested: ConsentPermissions;
}

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

type Params = Record<string, unknown>;

const str = (params: Params, name: string): string | undefined => {
  const value = params[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

function scopesToPermissions(scopes: string[]): ConsentPermissions {
  return {
    canRead: scopes.includes(OAUTH_SCOPES.READ),
    canSend: scopes.includes(OAUTH_SCOPES.SEND),
    canManageDomains: scopes.includes(OAUTH_SCOPES.DOMAINS),
  };
}

function permissionsToScopes(p: ConsentPermissions): string[] {
  return [
    p.canRead && OAUTH_SCOPES.READ,
    p.canSend && OAUTH_SCOPES.SEND,
    p.canManageDomains && OAUTH_SCOPES.DOMAINS,
  ].filter((s): s is Exclude<typeof s, false> => Boolean(s));
}

/**
 * Serveur d'autorisation OAuth 2.1 de Zendou, réservé au serveur MCP.
 *
 * Principe : le consentement crée une **vraie clé API** (usage `MCP`) avec les
 * permissions cochées par l'utilisateur. Les jetons OAuth ne font que porter
 * cette clé, chiffrée ; `McpAuthGuard` la rend au garde habituel. Révoquer la
 * clé depuis le tableau de bord coupe donc la connexion, et toutes les règles
 * de l'API (portée, crédits, suspension, limites) restent les seules en jeu.
 */
@Injectable()
export class OAuthService {
  constructor(
    private readonly config: OAuthConfig,
    private readonly store: OAuthStore,
    private readonly apiKeys: ApiKeysService,
    private readonly prisma: PrismaService,
  ) {}

  private requireEnabled(): Buffer {
    if (!this.config.encryptionKey) throw new NotFoundException();
    return this.config.encryptionKey;
  }

  // ─── Enregistrement dynamique (RFC 7591) ──────────────────────────────────

  async register(body: Params): Promise<Record<string, unknown>> {
    this.requireEnabled();
    const uris = body.redirect_uris;
    if (
      !Array.isArray(uris) ||
      uris.length === 0 ||
      uris.length > DCR_LIMITS.MAX_REDIRECT_URIS ||
      !uris.every(isAcceptableRedirectUri)
    ) {
      throw new OAuthError(
        'invalid_redirect_uri',
        'redirect_uris doit lister 1 à 5 adresses https, ou http vers la boucle locale.',
      );
    }
    const authMethod = str(body, 'token_endpoint_auth_method') ?? 'none';
    if (authMethod !== 'none') {
      throw new OAuthError(
        'invalid_client_metadata',
        'Seuls les clients publics (token_endpoint_auth_method = none) sont acceptés.',
      );
    }
    const rawName = str(body, 'client_name') ?? 'Client MCP';
    const clientName =
      rawName
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f\u007f<>]/g, '')
        .trim()
        .slice(0, DCR_LIMITS.MAX_CLIENT_NAME_LENGTH) || 'Client MCP';

    const clientId = randomToken('zd_cli_');
    const createdAt = new Date();
    await this.store.saveClient(clientId, {
      clientName,
      redirectUris: uris,
      createdAt: createdAt.toISOString(),
    });
    return {
      client_id: clientId,
      client_id_issued_at: Math.floor(createdAt.getTime() / 1000),
      client_name: clientName,
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    };
  }

  // ─── Autorisation ─────────────────────────────────────────────────────────

  /**
   * Valide une demande d'autorisation et rend l'adresse vers laquelle
   * rediriger le navigateur : la page de consentement, ou l'adresse de retour
   * du client avec une erreur.
   *
   * Tant que le client et son adresse de retour ne sont pas validés, on ne
   * redirige nulle part (RFC 6749, section 4.1.2.1) : on lève une
   * `OAuthError` que le contrôleur rend en 400.
   */
  async authorize(query: Params): Promise<string> {
    this.requireEnabled();
    const clientId = str(query, 'client_id');
    const redirectUri = str(query, 'redirect_uri');
    const client = clientId ? await this.store.getClient(clientId) : null;
    if (!client || !clientId) {
      throw new OAuthError('invalid_client', 'Client inconnu ou expiré.');
    }
    if (
      !redirectUri ||
      !matchesRegisteredRedirect(redirectUri, client.redirectUris)
    ) {
      throw new OAuthError(
        'invalid_request',
        'Adresse de retour non enregistrée pour ce client.',
      );
    }

    const state = str(query, 'state');
    const fail = (error: string, description: string): string =>
      withParams(redirectUri, { error, error_description: description, state });

    if (str(query, 'response_type') !== 'code') {
      return fail(
        'unsupported_response_type',
        'Seul response_type=code est accepté.',
      );
    }
    const codeChallenge = str(query, 'code_challenge');
    if (!codeChallenge || str(query, 'code_challenge_method') !== 'S256') {
      return fail(
        'invalid_request',
        'PKCE avec code_challenge_method=S256 est obligatoire.',
      );
    }
    if (!/^[A-Za-z0-9\-_]{43}$/.test(codeChallenge)) {
      return fail('invalid_request', 'code_challenge invalide.');
    }
    const resource = str(query, 'resource');
    if (
      resource &&
      resource.replace(/\/+$/, '') !== this.config.resource.replace(/\/+$/, '')
    ) {
      return fail('invalid_target', 'Ressource inconnue.');
    }

    const requested = (str(query, 'scope') ?? '').split(' ').filter(Boolean);
    const known = requested.filter((s) => SUPPORTED_SCOPES.includes(s));
    const unknownOnly =
      requested.filter((s) => s !== 'offline_access').length > 0 &&
      known.length === 0;
    if (unknownOnly) {
      return fail('invalid_scope', 'Aucune portée reconnue.');
    }

    const requestId = randomToken();
    await this.store.saveRequest(requestId, {
      clientId,
      redirectUri,
      state,
      codeChallenge,
      scopes: known.length > 0 ? known : DEFAULT_SCOPES,
      createdAt: new Date().toISOString(),
    });
    return this.config.consentPageUrl(requestId);
  }

  // ─── Consentement (appelé par le front, utilisateur connecté) ─────────────

  async describeRequest(requestId: string): Promise<ConsentView> {
    this.requireEnabled();
    const request = await this.store.getRequest(requestId);
    const client = request
      ? await this.store.getClient(request.clientId)
      : null;
    if (!request || !client) {
      throw new NotFoundException(
        'Cette demande de connexion a expiré. Relancez-la depuis votre application.',
      );
    }
    return {
      clientName: client.clientName,
      redirectHost: new URL(request.redirectUri).host,
      isLoopback: isLoopbackRedirect(request.redirectUri),
      verifiedClient: isVerifiedClient(client.redirectUris),
      requested: scopesToPermissions(request.scopes),
    };
  }

  async approve(
    userId: string,
    requestId: string,
    permissions: ConsentPermissions,
  ): Promise<{ redirectUrl: string }> {
    const key = this.requireEnabled();
    // Avant de consommer la demande : sans permission, elle reste utilisable.
    if (
      !permissions.canRead &&
      !permissions.canSend &&
      !permissions.canManageDomains
    ) {
      throw new BadRequestException(API_KEY_NO_PERMISSION_MESSAGE);
    }
    const request = await this.store.takeRequest(requestId);
    const client = request
      ? await this.store.getClient(request.clientId)
      : null;
    if (!request || !client) {
      throw new NotFoundException(
        'Cette demande de connexion a expiré. Relancez-la depuis votre application.',
      );
    }

    const created = await this.apiKeys.create(userId, {
      name: OAUTH_API_KEY_NAME(client.clientName),
      canRead: permissions.canRead,
      canSend: permissions.canSend,
      canManageDomains: permissions.canManageDomains,
      purpose: 'MCP',
    });

    await this.store.touchClient(request.clientId);

    const code = randomToken();
    await this.store.saveCode(code, {
      clientId: request.clientId,
      redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge,
      sealedKey: seal(created.key, key),
      apiKeyId: created.id,
      scopes: permissionsToScopes(permissions),
      grantedAt: new Date().toISOString(),
    });
    return {
      redirectUrl: withParams(request.redirectUri, {
        code,
        state: request.state,
        iss: this.config.issuer,
      }),
    };
  }

  async deny(requestId: string): Promise<{ redirectUrl: string }> {
    this.requireEnabled();
    const request = await this.store.takeRequest(requestId);
    if (!request) {
      throw new NotFoundException('Cette demande de connexion a expiré.');
    }
    return {
      redirectUrl: withParams(request.redirectUri, {
        error: 'access_denied',
        error_description: "L'utilisateur a refusé la connexion.",
        state: request.state,
        iss: this.config.issuer,
      }),
    };
  }

  // ─── Jetons ───────────────────────────────────────────────────────────────

  async token(body: Params): Promise<TokenResponse> {
    this.requireEnabled();
    const grantType = str(body, 'grant_type');
    if (grantType === 'authorization_code') return this.exchangeCode(body);
    if (grantType === 'refresh_token') return this.refresh(body);
    throw new OAuthError(
      'unsupported_grant_type',
      'grant_type non pris en charge.',
    );
  }

  private async exchangeCode(body: Params): Promise<TokenResponse> {
    const code = str(body, 'code');
    const clientId = str(body, 'client_id');
    const verifier = str(body, 'code_verifier');
    const redirectUri = str(body, 'redirect_uri');
    if (!code || !clientId || !verifier) {
      throw new OAuthError(
        'invalid_request',
        'code, client_id et code_verifier sont requis.',
      );
    }
    const record = await this.store.takeCode(code);
    if (
      !record ||
      record.clientId !== clientId ||
      (redirectUri !== undefined && redirectUri !== record.redirectUri) ||
      !verifyPkceS256(verifier, record.codeChallenge)
    ) {
      throw new OAuthError(
        'invalid_grant',
        'Code invalide, expiré ou déjà utilisé.',
      );
    }
    return this.issue({
      clientId: record.clientId,
      sealedKey: record.sealedKey,
      apiKeyId: record.apiKeyId,
      scopes: record.scopes,
      grantedAt: record.grantedAt,
    });
  }

  private async refresh(body: Params): Promise<TokenResponse> {
    const token = str(body, 'refresh_token');
    const clientId = str(body, 'client_id');
    if (!token || !token.startsWith(REFRESH_TOKEN_PREFIX)) {
      throw new OAuthError(
        'invalid_grant',
        'Jeton de rafraîchissement invalide.',
      );
    }
    const grant = await this.store.takeRefresh(token);
    if (!grant || (clientId !== undefined && clientId !== grant.clientId)) {
      throw new OAuthError(
        'invalid_grant',
        'Jeton de rafraîchissement invalide ou expiré.',
      );
    }
    // La clé portée doit toujours être valable : révoquée ou régénérée depuis
    // le tableau de bord, la connexion s'arrête et le client doit la refaire.
    const apiKey = await this.prisma.apiKey.findUnique({
      where: { id: grant.apiKeyId },
      select: { revokedAt: true, rotatedAt: true },
    });
    if (
      !apiKey ||
      apiKey.revokedAt ||
      (apiKey.rotatedAt && apiKey.rotatedAt > new Date(grant.grantedAt))
    ) {
      throw new OAuthError(
        'invalid_grant',
        'La clé liée à cette connexion a été révoquée.',
      );
    }
    const tokens = await this.issue(grant);
    await this.store.touchClient(grant.clientId);
    return tokens;
  }

  private async issue(grant: Grant): Promise<TokenResponse> {
    const access = randomToken(ACCESS_TOKEN_PREFIX);
    const refresh = randomToken(REFRESH_TOKEN_PREFIX);
    await this.store.saveTokens(access, refresh, grant);
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: OAUTH_TTL.ACCESS_TOKEN,
      refresh_token: refresh,
      scope: grant.scopes.join(' '),
    };
  }

  /** Rend la clé API portée par un jeton d'accès, ou `null`. */
  async resolveAccessToken(token: string): Promise<string | null> {
    const key = this.config.encryptionKey;
    if (!key || !token.startsWith(ACCESS_TOKEN_PREFIX)) return null;
    const grant = await this.store.getAccess(token);
    return grant ? unseal(grant.sealedKey, key) : null;
  }
}
