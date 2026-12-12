import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser, EmailVerifiedGuard, SessionAuthGuard } from '../auth';
import type { AuthUser } from '../auth';
import { ApproveOAuthRequestDto } from './dto/approve-oauth-request.dto';
import { ConsentView, OAuthService } from './oauth.service';

/**
 * API de la page de consentement (`/v1/oauth/requests/:id`), réservée à
 * l'utilisateur connecté. Approuver crée une clé API : c'est donc fermé aux
 * comptes non confirmés, comme la création de clé depuis le tableau de bord.
 */
@Controller('oauth/requests')
@UseGuards(SessionAuthGuard)
export class OAuthConsentController {
  constructor(private readonly oauth: OAuthService) {}

  @Get(':id')
  describe(@Param('id') id: string): Promise<ConsentView> {
    return this.oauth.describeRequest(id);
  }

  @Post(':id/approve')
  @UseGuards(EmailVerifiedGuard)
  @HttpCode(HttpStatus.OK)
  approve(
    @CurrentUser() user: AuthUser,
    @Param('id') id: string,
    @Body() dto: ApproveOAuthRequestDto,
  ): Promise<{ redirectUrl: string }> {
    return this.oauth.approve(user.id, id, dto);
  }

  @Post(':id/deny')
  @HttpCode(HttpStatus.OK)
  deny(@Param('id') id: string): Promise<{ redirectUrl: string }> {
    return this.oauth.deny(id);
  }
}
