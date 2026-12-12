import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Request, Response } from 'express';
import { extractBearerToken } from '../api-keys/api-key.utils';
import { resolveClientIp } from '../rate-limit/rate-limit.identity';
import type { RateLimitRequest } from '../rate-limit/rate-limit.types';
import { McpAuthGuard } from './mcp-auth.guard';
import { ZendouClient } from './mcp.client';
import { createMcpServer, MCP_SERVER_VERSION } from './mcp.server';

/** Corps JSON-RPC renvoyé quand la méthode HTTP n'est pas prise en charge. */
const METHOD_NOT_ALLOWED_BODY = {
  jsonrpc: '2.0',
  error: {
    code: -32000,
    message:
      'Méthode non prise en charge : ce serveur MCP fonctionne sans session, en POST uniquement.',
  },
  id: null,
};

/**
 * Serveur MCP distant de Zendou (transport « Streamable HTTP », sans état).
 *
 * URL : `https://api.zendou.app/mcp` (hors préfixe `/v1`, voir
 * `app-setup.ts`). Authentification : `Authorization: Bearer zd_live_...`,
 * la même clé API que pour l'API REST, ou un jeton OAuth `zd_oat_...` que
 * `McpAuthGuard` traduit en la clé qu'il porte. Dans les deux cas,
 * `ApiKeyAuthGuard` décide (401, 403 compte suspendu, 429 sur trop d'échecs
 * par IP) avant toute réponse MCP.
 *
 * Chaque requête crée un serveur MCP lié à la clé de l'appelant, qui appelle
 * l'API en boucle locale : permissions de la clé, crédits et limites de débit
 * restent ceux de l'API, sans aucune logique dupliquée ici.
 */
@Controller('mcp')
@UseGuards(McpAuthGuard)
export class McpController {
  private readonly logger = new Logger(McpController.name);
  private readonly internalApiUrl: string;

  constructor(configService: ConfigService) {
    const port = configService.get<number>('PORT') ?? 4000;
    this.internalApiUrl =
      configService.get<string>('MCP_INTERNAL_API_URL') ??
      `http://127.0.0.1:${port}`;
  }

  @Post()
  async handle(@Req() req: Request, @Res() res: Response): Promise<void> {
    // Le garde a déjà validé la clé (et remplacé un jeton OAuth par elle).
    const apiKey = extractBearerToken(req.headers.authorization) ?? '';
    const client = new ZendouClient({
      apiKey,
      apiUrl: this.internalApiUrl,
      userAgent: `zendou-mcp-http/${MCP_SERVER_VERSION}`,
      forwardedFor: resolveClientIp(req as unknown as RateLimitRequest),
    });
    const server = createMcpServer(client);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      this.logger.error(
        `Requête MCP en échec : ${err instanceof Error ? err.message : 'erreur inconnue'}`,
      );
      if (!res.headersSent) {
        res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Erreur interne du serveur MCP.' },
          id: null,
        });
      }
    }
  }

  @Get()
  @HttpCode(HttpStatus.METHOD_NOT_ALLOWED)
  getNotAllowed(@Res({ passthrough: true }) res: Response) {
    res.setHeader('Allow', 'POST');
    return METHOD_NOT_ALLOWED_BODY;
  }

  @Delete()
  @HttpCode(HttpStatus.METHOD_NOT_ALLOWED)
  deleteNotAllowed(@Res({ passthrough: true }) res: Response) {
    res.setHeader('Allow', 'POST');
    return METHOD_NOT_ALLOWED_BODY;
  }
}
