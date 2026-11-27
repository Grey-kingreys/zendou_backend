import {
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { HubNotificationsService } from './hub-notifications.service';

/**
 * Notifications du hub Djomy : route publique (ni session ni clé API),
 * l'authenticité repose entièrement sur la signature `X-Hub-Signature` du
 * corps brut. Le corps arrive en `Buffer` grâce au parseur brut posé sur ce
 * seul chemin dans `app-setup.ts` (`HUB_NOTIFICATIONS_PATH`).
 */
@Controller('billing/hub-notifications')
export class HubNotificationsController {
  constructor(
    private readonly hubNotificationsService: HubNotificationsService,
  ) {}

  @Post()
  @HttpCode(HttpStatus.NO_CONTENT)
  async receive(
    @Req() request: Request,
    @Headers('x-hub-signature') signature: string | undefined,
    @Headers('x-hub-event-id') eventId: string | undefined,
  ): Promise<void> {
    await this.hubNotificationsService.receive(
      request.body,
      signature,
      eventId,
    );
  }
}
