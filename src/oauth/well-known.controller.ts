import { Controller, Get, NotFoundException } from '@nestjs/common';
import { SUPPORTED_SCOPES } from './oauth.constants';
import { OAuthConfig } from './oauth.config';

/**
 * Documents de découverte lus par les clients MCP (Claude, Claude Code) :
 * métadonnées de la ressource protégée (RFC 9728) et du serveur
 * d'autorisation (RFC 8414). Hors préfixe `/v1`.
 */
@Controller('.well-known')
export class WellKnownController {
  constructor(private readonly config: OAuthConfig) {}

  private protectedResource() {
    if (!this.config.enabled) throw new NotFoundException();
    return {
      resource: this.config.resource,
      authorization_servers: [this.config.issuer],
      scopes_supported: SUPPORTED_SCOPES,
      bearer_methods_supported: ['header'],
      resource_name: 'Zendou',
    };
  }

  @Get('oauth-protected-resource')
  protectedResourceRoot() {
    return this.protectedResource();
  }

  @Get('oauth-protected-resource/mcp')
  protectedResourceMcp() {
    return this.protectedResource();
  }

  /**
   * `offline_access` n'est volontairement pas annoncé : un jeton de
   * rafraîchissement est toujours délivré. CIMD n'est pas annoncé non plus,
   * Claude passe donc par l'enregistrement dynamique (DCR).
   */
  @Get('oauth-authorization-server')
  authorizationServer() {
    if (!this.config.enabled) throw new NotFoundException();
    const { issuer } = this.config;
    return {
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: SUPPORTED_SCOPES,
    };
  }
}
