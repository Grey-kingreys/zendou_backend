import { Module } from '@nestjs/common';
import { ApiKeysModule } from '../api-keys';
import { AuthModule } from '../auth/auth.module';
import { BillingController } from './billing.controller';
import { BillingService } from './billing.service';
import { SessionOrApiKeyGuard } from '../common/session-or-api-key.guard';
import { AdminGuard } from './admin/admin.guard';
import { AdminBillingController } from './admin/admin-billing.controller';
import { AdminBillingService } from './admin/admin-billing.service';
import { HubClient } from './hub/hub.client';
import { HubNotificationsController } from './hub/hub-notifications.controller';
import { HubNotificationsService } from './hub/hub-notifications.service';
import { HubOrdersController } from './hub/hub-orders.controller';
import { HubOrdersService } from './hub/hub-orders.service';

/**
 * Crédits et facturation, y compris la revue admin des demandes de
 * recharge Mobile Money (activation manuelle, cahier §7.3), et le
 * paiement des packs par le hub Djomy (V24).
 */
@Module({
  imports: [AuthModule, ApiKeysModule],
  controllers: [
    BillingController,
    AdminBillingController,
    HubOrdersController,
    HubNotificationsController,
  ],
  providers: [
    BillingService,
    SessionOrApiKeyGuard,
    AdminGuard,
    AdminBillingService,
    HubClient,
    HubOrdersService,
    HubNotificationsService,
  ],
})
export class BillingModule {}
