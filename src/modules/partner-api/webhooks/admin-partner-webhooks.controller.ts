import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../../common/decorators/roles.decorator';
import {
  CurrentUser,
  type CurrentUserPayload,
} from '../../../common/decorators/current-user.decorator';
import { PartnerWebhooksService } from './partner-webhooks.service';
import {
  ListWebhookDeliveriesQueryDto,
  UpsertPartnerWebhookDto,
} from './partner-webhook.dto';

@ApiTags('Admin - Partner API')
@ApiBearerAuth('access-token')
@Roles('ADMIN')
@Controller('admin/api-clients/:id/webhook')
export class AdminPartnerWebhooksController {
  constructor(private readonly webhooks: PartnerWebhooksService) {}

  @Get()
  @ApiOperation({
    summary: 'Webhook de cambios de estado de la organización',
    description: 'Devuelve null si no tiene. El secreto nunca se devuelve.',
  })
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.webhooks.getConfig(id);
  }

  @Put()
  @ApiOperation({
    summary: 'Configurar el webhook (URL, secreto compartido, activo)',
    description:
      'Cada cambio de estado de una solicitud creada por la organización se envía firmado (HMAC-SHA256) a la URL.',
  })
  upsert(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpsertPartnerWebhookDto,
    @CurrentUser() user: CurrentUserPayload,
  ) {
    return this.webhooks.upsertConfig(id, dto, user.id);
  }

  @Delete()
  @ApiOperation({ summary: 'Quitar el webhook' })
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: CurrentUserPayload,
  ) {
    return this.webhooks.removeConfig(id, user.id);
  }

  @Get('deliveries')
  @ApiOperation({ summary: 'Últimos envíos del webhook y su resultado' })
  deliveries(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: ListWebhookDeliveriesQueryDto,
  ) {
    return this.webhooks.listDeliveries(id, q.limit);
  }

  @Post('deliveries/:deliveryId/retry')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reintentar un envío fallido ahora' })
  retry(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('deliveryId', ParseUUIDPipe) deliveryId: string,
  ) {
    return this.webhooks.retry(id, deliveryId);
  }
}
