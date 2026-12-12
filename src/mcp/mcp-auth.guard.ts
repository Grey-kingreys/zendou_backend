import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { ApiKeyAuthGuard } from '../api-keys';
import { extractBearerToken } from '../api-keys/api-key.utils';
import { ACCESS_TOKEN_PREFIX } from '../oauth/oauth.constants';
import { OAuthConfig } from '../oauth/oauth.config';
import { OAuthService } from '../oauth/oauth.service';

/**
 * Garde de `/mcp` : accepte une clé API (`zd_live_...`) comme avant, ou un
 * jeton d'accès OAuth (`zd_oat_...`).
 *
 * Un jeton OAuth est traduit en la clé API qu'il porte, puis la requête suit
 * exactement le chemin d'une clé : `ApiKeyAuthGuard` (révocation, suspension,
 * compteur d'échecs par IP) et appels à l'API en boucle locale. Les jetons
 * OAuth ne valent donc que sur `/mcp` ; l'API REST ne les connaît pas.
 *
 * Sur un refus 401, l'en-tête `WWW-Authenticate` indique aux clients MCP où
 * trouver les métadonnées OAuth (RFC 9728), ce qui déclenche la connexion.
 */
@Injectable()
export class McpAuthGuard implements CanActivate {
  constructor(
    private readonly apiKeyGuard: ApiKeyAuthGuard,
    private readonly oauth: OAuthService,
    private readonly config: OAuthConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();

    try {
      const token = extractBearerToken(req.headers.authorization);
      if (token?.startsWith(ACCESS_TOKEN_PREFIX)) {
        const apiKey = await this.oauth.resolveAccessToken(token);
        if (!apiKey) {
          throw new UnauthorizedException(
            'Jeton OAuth invalide ou expiré.',
          );
        }
        req.headers.authorization = `Bearer ${apiKey}`;
      }
      return await this.apiKeyGuard.canActivate(context);
    } catch (err) {
      if (err instanceof UnauthorizedException && this.config.enabled) {
        res.setHeader(
          'WWW-Authenticate',
          `Bearer resource_metadata="${this.config.resourceMetadataUrl}"`,
        );
      }
      throw err;
    }
  }
}
