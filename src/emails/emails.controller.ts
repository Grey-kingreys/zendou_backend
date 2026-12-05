import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiKeyAuthGuard, ApiKeySendGuard } from '../api-keys';
import type { ApiKeyAuthenticatedRequest } from '../api-keys';
import { CurrentUser, EmailVerifiedGuard } from '../auth';
import type { AuthUser } from '../auth';
import { RATE_LIMIT_POLICY } from '../rate-limit/rate-limit.constants';
import { RateLimit } from '../rate-limit/rate-limit.decorator';
import { SendEmailDto } from './dto/send-email.dto';
import { EmailsService } from './emails.service';
import type { SendEmailResponse } from './emails.types';

/**
 * Envoi transactionnel — authentifié par clé API, jamais par session :
 * c'est la surface appelée par les serveurs de nos clients.
 *
 * Cohabite avec `EmailsLogController`, qui sert les `GET /v1/emails`.
 *
 * `ApiKeySendGuard` (V26) refuse en 403 une clé sans permission d'envoi, avant
 * pipes, contrôleur et service : rien n'est créé, débité ni compté.
 *
 * `EmailVerifiedGuard` s'exécute après `ApiKeyAuthGuard` (l'ordre est celui de
 * la liste) : un compte dont l'adresse n'est pas confirmée est authentifié
 * normalement, puis refusé en 403. C'est la moitié de la fermeture ; l'autre
 * est sur la création de clé API, sans quoi il suffirait d'attendre d'avoir
 * une clé pour contourner celle-ci.
 */
@Controller('emails')
@UseGuards(ApiKeyAuthGuard, ApiKeySendGuard, EmailVerifiedGuard)
export class EmailsController {
  constructor(private readonly emailsService: EmailsService) {}

  // Compté par clé API, pas par IP : les serveurs d'un même client sortent
  // souvent d'une IP partagée, et deux clients distincts ne doivent pas se
  // voler leur quota de rafale. Ce plafond ne protège que des rafales ; le
  // quota journalier et les crédits restent les limites métier.
  @Post()
  @RateLimit(RATE_LIMIT_POLICY.EMAIL_SEND)
  @HttpCode(HttpStatus.ACCEPTED)
  send(
    @CurrentUser() user: AuthUser,
    @Body() dto: SendEmailDto,
    @Req() request: ApiKeyAuthenticatedRequest,
  ): Promise<SendEmailResponse> {
    // La clé API voyage jusqu'au point d'acceptation pour sa portée par
    // domaine (B27) : sans elle, la portée ne serait jamais contrôlée.
    return this.emailsService.send(user.id, dto, request.apiKeyId);
  }
}
