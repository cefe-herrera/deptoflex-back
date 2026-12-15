import { Module } from '@nestjs/common';
import { CloudbedsModule } from '../cloudbeds/cloudbeds.module';
import { AuthModule } from '../auth/auth.module';
import { EmailModule } from '../email/email.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PartnerApiController } from './partner-api.controller';
import { PartnerFlexController } from './partner-flex.controller';
import { PartnerFlexService } from './partner-flex.service';
import { PropertyFlexModule } from '../property-flex/property-flex.module';
import { AdminApiClientsController } from './admin-api-clients.controller';
import { ApiPortalController } from './api-portal.controller';
import { ApiInvitationsController } from './api-invitations.controller';
import { ApiOrganizationService } from './api-organization.service';
import { PartnerBookingsService } from './partner-bookings.service';
import { AdminPartnerBookingsController } from './admin-partner-bookings.controller';
import { PartnerApiService } from './partner-api.service';
import { ApiClientsService } from './api-clients.service';
import { ApiKeysService } from './api-keys.service';
import { ApiRateLimiterService } from './api-rate-limiter.service';
import { ApiUsageService } from './api-usage.service';
import { ApiKeyGuard } from './guards/api-key.guard';
import { ApiUsageInterceptor } from './api-usage.interceptor';
import { PartnerWebhooksService } from './webhooks/partner-webhooks.service';
import { AdminPartnerWebhooksController } from './webhooks/admin-partner-webhooks.controller';
import { CloudbedsGatewayClient } from './gateway/cloudbeds-gateway.client';
import { PartnerBookingSyncService } from './gateway/partner-booking-sync.service';

/**
 * Partner API: acceso de terceros por API key a la disponibilidad de
 * propiedades temporales (Cloudbeds) y flex (mensualizadas), con rate limit
 * y métricas de uso.
 */
@Module({
  imports: [
    CloudbedsModule,
    AuthModule,
    EmailModule,
    NotificationsModule,
    PropertyFlexModule,
  ],
  controllers: [
    PartnerApiController,
    PartnerFlexController,
    AdminApiClientsController,
    ApiPortalController,
    ApiInvitationsController,
    AdminPartnerBookingsController,
    AdminPartnerWebhooksController,
  ],
  providers: [
    PartnerApiService,
    PartnerFlexService,
    ApiClientsService,
    ApiOrganizationService,
    PartnerBookingsService,
    ApiKeysService,
    ApiRateLimiterService,
    ApiUsageService,
    ApiKeyGuard,
    ApiUsageInterceptor,
    PartnerWebhooksService,
    CloudbedsGatewayClient,
    PartnerBookingSyncService,
  ],
})
export class PartnerApiModule {}
