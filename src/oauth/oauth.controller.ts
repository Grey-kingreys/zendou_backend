import {
  Controller,
  Get,
  HttpException,
  HttpStatus,
  Logger,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { RATE_LIMIT_POLICY } from '../rate-limit/rate-limit.constants';
import { RateLimit } from '../rate-limit/rate-limit.decorator';
import { OAuthError, OAuthService } from './oauth.service';

/**
 * Points d'entrée OAuth publics (`/oauth/register`, `/oauth/authorize`,
 * `/oauth/token`), hors préfixe `/v1`.
 *
 * Les réponses sont écrites à la main (`@Res`) : la RFC 6749 impose leur
 * forme (`error`, `error_description`) et le filtre global d'erreurs de l'API
 * la remplacerait. Les corps sont lus tels quels, sans DTO : le pipe de
 * validation global refuserait les champs inconnus que les clients OAuth
 * envoient légitimement.
 */
@Controller('oauth')
export class OAuthController {
  private readonly logger = new Logger(OAuthController.name);

  constructor(private readonly oauth: OAuthService) {}

  private sendError(res: Response, err: unknown): void {
    res.setHeader('Cache-Control', 'no-store');
    if (err instanceof OAuthError) {
      res.status(err.status).json({
        error: err.error,
        error_description: err.description,
      });
      return;
    }
    if (err instanceof HttpException) {
      res.status(err.getStatus()).json({ error: 'not_found' });
      return;
    }
    this.logger.error(
      `Erreur OAuth : ${err instanceof Error ? err.message : 'inconnue'}`,
    );
    res
      .status(HttpStatus.INTERNAL_SERVER_ERROR)
      .json({ error: 'server_error', error_description: 'Erreur interne.' });
  }

  @Post('register')
  @RateLimit(RATE_LIMIT_POLICY.OAUTH_REGISTER)
  async register(@Req() req: Request, @Res() res: Response): Promise<void> {
    try {
      const client = await this.oauth.register(
        (req.body ?? {}) as Record<string, unknown>,
      );
      res.setHeader('Cache-Control', 'no-store');
      res.status(HttpStatus.CREATED).json(client);
    } catch (err) {
      this.sendError(res, err);
    }
  }

  @Get('authorize')
  async authorize(@Req() req: Request, @Res() res: Response): Promise<void> {
    try {
      const location = await this.oauth.authorize(req.query);
      res.redirect(HttpStatus.FOUND, location);
    } catch (err) {
      this.sendError(res, err);
    }
  }

  /** Accepte `application/x-www-form-urlencoded` (norme) et JSON. */
  @Post('token')
  async token(@Req() req: Request, @Res() res: Response): Promise<void> {
    try {
      const tokens = await this.oauth.token(
        (req.body ?? {}) as Record<string, unknown>,
      );
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');
      res.status(HttpStatus.OK).json(tokens);
    } catch (err) {
      this.sendError(res, err);
    }
  }
}
