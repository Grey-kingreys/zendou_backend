import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CONSENT_PAGE_PATH, DEFAULT_MCP_PUBLIC_URL } from './oauth.constants';
import { parseEncryptionKey } from './oauth.crypto';

/**
 * Réglages OAuth dérivés de l'environnement, calculés une fois.
 *
 * Sans `OAUTH_ENCRYPTION_KEY` valide, `enabled` est faux : les métadonnées et
 * les points d'entrée OAuth répondent 404, et `/mcp` n'accepte que les clés
 * API, comme avant.
 */
@Injectable()
export class OAuthConfig {
  readonly encryptionKey: Buffer | null;
  /** URL exacte du serveur MCP, annoncée comme `resource` (RFC 9728). */
  readonly resource: string;
  /** Émetteur : l'origine de l'URL MCP, sans chemin. */
  readonly issuer: string;
  readonly frontendOrigin: string;

  constructor(configService: ConfigService) {
    this.encryptionKey = parseEncryptionKey(
      configService.get<string>('OAUTH_ENCRYPTION_KEY'),
    );
    this.resource =
      configService.get<string>('MCP_PUBLIC_URL') ?? DEFAULT_MCP_PUBLIC_URL;
    this.issuer = new URL(this.resource).origin;
    this.frontendOrigin = configService
      .get<string>('FRONTEND_ORIGIN')!
      .replace(/\/+$/, '');
  }

  get enabled(): boolean {
    return this.encryptionKey !== null;
  }

  /** Document de métadonnées de la ressource protégée, chemin compris. */
  get resourceMetadataUrl(): string {
    const path = new URL(this.resource).pathname.replace(/\/+$/, '');
    return `${this.issuer}/.well-known/oauth-protected-resource${path}`;
  }

  consentPageUrl(requestId: string): string {
    return `${this.frontendOrigin}${CONSENT_PAGE_PATH}?demande=${encodeURIComponent(requestId)}`;
  }
}
