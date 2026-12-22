import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiKeyAuth } from './api-key-auth.decorator';
import { PartnerApiService } from './partner-api.service';
import { PartnerBookingsService } from './partner-bookings.service';
import { PartnerBookingSyncService } from './gateway/partner-booking-sync.service';
import { PartnerAvailabilityQueryDto } from './dto/partner-availability-query.dto';
import {
  CancelPartnerBookingDto,
  CreatePartnerBookingDto,
  ListPartnerBookingsQueryDto,
} from './dto/partner-booking.dto';
import type { ApiClientContext, PartnerRequest } from './partner-api.types';

/** El ApiKeyGuard ya validó la key: el cliente siempre está presente. */
const clientOf = (req: PartnerRequest): ApiClientContext => req.apiClient!;

@ApiTags('Partner API')
@ApiKeyAuth()
@Controller('partner')
export class PartnerApiController {
  constructor(
    private readonly partner: PartnerApiService,
    private readonly bookings: PartnerBookingsService,
    private readonly sync: PartnerBookingSyncService,
  ) {}

  @Get('properties')
  @ApiOperation({
    summary: 'Listar propiedades temporales disponibles',
    description:
      'Propiedades activas para consultar disponibilidad y reservar. El listado puede cambiar: se suman y salen propiedades.',
  })
  listProperties() {
    return this.partner.listProperties();
  }

  @Get('availability')
  @ApiOperation({
    summary: 'Consultar disponibilidad y tarifas',
    description:
      'Disponibilidad y tarifas por tipo de habitación para un rango de fechas. Las respuestas pueden venir de caché (5-15 min). Si el proveedor no responde se sirven los últimos datos conocidos con `stale: true`.',
  })
  availability(
    @Query() query: PartnerAvailabilityQueryDto,
    @Req() req: PartnerRequest,
  ) {
    req.apiUsage = {};
    return this.partner.availability(
      query,
      { ipAddress: req.ip, userAgent: req.headers['user-agent'] },
      req.apiUsage,
    );
  }

  // ─── Reservas ───────────────────────────────────────────────────────────────

  @Post('bookings')
  @ApiOperation({
    summary: 'Solicitar una reserva',
    description:
      'Registra la reserva con los datos del huésped, el precio final y tu comisión. Se verifica que la habitación siga disponible y Weflex la crea en el sistema de la propiedad. Normalmente la respuesta ya viene `CONFIRMED` (con `confirmationCode`) o `REJECTED` (con `rejectionReason`); si la creación tarda más de ~25 s, viene `PENDING` y el resultado llega por webhook o con `GET /partner/bookings/{id}`. Enviando `externalReference` la operación es idempotente.',
  })
  async createBooking(
    @Body() dto: CreatePartnerBookingDto,
    @Req() req: PartnerRequest,
  ) {
    req.apiUsage = {};
    const client = clientOf(req);
    const booking = await this.bookings.create(
      client,
      dto,
      { ipAddress: req.ip, userAgent: req.headers['user-agent'] },
      req.apiUsage,
    );
    if (booking.status !== 'PENDING') return booking;
    await this.sync.settle(booking.id);
    return this.bookings.getForClient(client.clientId, booking.id);
  }

  @Get('bookings')
  @ApiOperation({ summary: 'Listar tus solicitudes de reserva' })
  listBookings(
    @Query() query: ListPartnerBookingsQueryDto,
    @Req() req: PartnerRequest,
  ) {
    return this.bookings.listForClient(clientOf(req).clientId, query);
  }

  @Get('bookings/:id')
  @ApiOperation({ summary: 'Estado de una solicitud de reserva' })
  getBooking(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() req: PartnerRequest,
  ) {
    return this.bookings.getForClient(clientOf(req).clientId, id);
  }

  @Post('bookings/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Solicitar la cancelación de una reserva',
    description:
      'Si la reserva todavía está `PENDING` se cancela en el momento (`CANCELLED`); si justo se está creando responde 409 y hay que reintentar en unos segundos. Si ya está `CONFIRMED`, Weflex la cancela en el sistema de la propiedad: normalmente la respuesta ya viene `CANCELLED`; si tarda, viene `CANCELLATION_REQUESTED` y el resultado llega por webhook o consultando el estado.',
  })
  async cancelBooking(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelPartnerBookingDto,
    @Req() req: PartnerRequest,
  ) {
    const { clientId } = clientOf(req);
    const booking = await this.bookings.requestCancellation(
      clientId,
      id,
      dto.reason,
    );
    if (booking.status !== 'CANCELLATION_REQUESTED') return booking;
    await this.sync.settle(id);
    return this.bookings.getForClient(clientId, id);
  }
}
