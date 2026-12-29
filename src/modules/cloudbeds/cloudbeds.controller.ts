import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle, Throttle, ThrottlerGuard } from '@nestjs/throttler';
import type { Request } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import {
  CurrentUser,
  type CurrentUserPayload,
} from '../../common/decorators/current-user.decorator';
import { OptionalJwtAuthGuard } from '../../common/guards/optional-jwt-auth.guard';
import { PlatformSettingsService } from '../platform-settings/platform-settings.service';
import { CloudbedsService } from './cloudbeds.service';
import { ReservationIntentsService } from './reservation-intents.service';
import { SearchAvailabilityDto } from './dto/search-availability.dto';
import { CreateReservationIntentDto } from './dto/create-reservation-intent.dto';
import { CalculateTotalsDto } from './dto/calculate-totals.dto';
import { PrepareBookingDto } from './dto/prepare-booking.dto';
import { ConfirmReservationDto } from './dto/confirm-reservation.dto';
import type { PrepareBookingResult } from './providers/booking-provider.interface';
import type { ExternalRequestLogContext } from './external-request.types';

function requestLogContext(
  req: Request,
  user?: CurrentUserPayload,
): ExternalRequestLogContext {
  return {
    userId: user?.id,
    ipAddress: req.ip,
    userAgent: req.headers['user-agent'],
  };
}

@ApiTags('Booking (Cloudbeds)')
@ApiBearerAuth('access-token')
@UseGuards(ThrottlerGuard)
// Solo aplica el contador `booking` de cada ruta: sin esto también cuentan
// `auth` (20/min) y `global` (100/min), y el límite real era 20/min.
@SkipThrottle({ auth: true, global: true })
@Controller()
export class CloudbedsController {
  constructor(
    private readonly cloudbeds: CloudbedsService,
    private readonly intents: ReservationIntentsService,
    private readonly platformSettings: PlatformSettingsService,
  ) {}

  @Public()
  @Throttle({ booking: { limit: 120, ttl: 60_000 } })
  @Post('booking/search')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Buscar disponibilidad y tarifas en Cloudbeds (público)',
    description:
      'Consulta el booking engine público de Cloudbeds para una propiedad local mapeada y devuelve habitaciones disponibles con tarifas, fotos, amenities, comparación con OTAs (si está disponible) y mapeo a unidades locales. Cachea resultados 5 min (y sirve el caché vencido hace poco mientras revalida en segundo plano) y persiste un snapshot de auditoría. Responde sin esperar al carrito de Cloudbeds: las tarifas sin precio final salen con `priceStatus=SUBTOTAL` y `meta.quotesPending=true`; al volver a consultar, los precios finales ya están en caché. Solo lectura: para concretar la reserva se debe usar `POST /reservation-intents` y redirigir al motor oficial. Rate-limited a 120 req/min por IP.',
  })
  searchAvailability(
    @Body() dto: SearchAvailabilityDto,
    @Req() req: Request,
    @CurrentUser() user?: CurrentUserPayload,
  ) {
    return this.cloudbeds.searchAvailability(dto, requestLogContext(req, user));
  }

  @Public()
  @Throttle({ booking: { limit: 30, ttl: 60_000 } })
  @Post('booking/calculate-totals')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Calcular totales (impuestos, fees, grandTotal) y obtener cartToken',
    description:
      'Llama al endpoint `calculateTotals` del motor público de Cloudbeds para una selección de tarifas. Devuelve el desglose de impuestos y fees, el subtotal, el grandTotal y el `cartToken` opaco que se usará en pasos posteriores del flujo de reserva. Solo lectura. Rate-limited a 30 req/min.',
  })
  calculateTotals(
    @Body() dto: CalculateTotalsDto,
    @Req() req: Request,
    @CurrentUser() user?: CurrentUserPayload,
  ) {
    return this.cloudbeds.calculateTotals(dto, requestLogContext(req, user));
  }

  @Public()
  @Throttle({ booking: { limit: 30, ttl: 60_000 } })
  @Post('booking/prepare')
  @UseGuards(OptionalJwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Prepara la reserva',
    description:
      'Llama al endpoint público `booking/prepare` de Cloudbeds usando el `cartToken` obtenido en `booking/calculate-totals` y los datos del huésped. Devuelve el identificador de reserva y estado normalizados. Si la política de reservas exige embajador aprobado, rechaza a quien no lo sea (401/403).',
  })
  async prepareBooking(
    @Body() dto: PrepareBookingDto,
    @Req() req: Request,
    @CurrentUser() user?: CurrentUserPayload,
  ): Promise<PrepareBookingResult> {
    await this.platformSettings.assertCanCreateBookings(user);
    return this.cloudbeds.prepareBooking(dto, requestLogContext(req, user));
  }

  @Public()
  @Throttle({ booking: { limit: 20, ttl: 60_000 } })
  @Post('booking/confirm')
  @UseGuards(OptionalJwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Confirmar reserva Cloudbeds y registrarla en nuestro sistema',
    description:
      'Recibe el token `data_res` devuelto por Cloudbeds en la URL de confirmación, descarga y parsea la página de confirmación, y registra la reserva en nuestro sistema como `Booking` (source=CLOUDBEDS, status=CONFIRMED) junto con su `Commission`. Si se pasa `reservationIntentId`, se usa para resolver propiedad, embajador y fechas canónicas; si no, la comisión se atribuye al embajador autenticado (si lo hay). Idempotente por id de reserva de Cloudbeds.',
  })
  confirmReservation(
    @Body() dto: ConfirmReservationDto,
    @Req() req: Request,
    @CurrentUser() user?: CurrentUserPayload,
  ) {
    return this.intents.confirmFromCloudbeds(dto, requestLogContext(req, user));
  }

  @Public()
  @Throttle({ booking: { limit: 10, ttl: 60_000 } })
  @Post('reservation-intents')
  @UseGuards(OptionalJwtAuthGuard)
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Crear intención de reserva y obtener URL de redirección oficial',
    description:
      'Re-consulta disponibilidad en Cloudbeds para reducir riesgo de precio/disponibilidad desactualizada, persiste una `ReservationIntent` con status PENDING y devuelve la URL del motor oficial de Cloudbeds donde el usuario debe finalizar la reserva. **Nuestro sistema nunca confirma reservas.** Las intents quedan EXPIRED automáticamente si no se usan dentro de la ventana configurada. Si la política de reservas exige embajador aprobado, rechaza a quien no lo sea (401/403).',
  })
  async createReservationIntent(
    @Body() dto: CreateReservationIntentDto,
    @Req() req: Request,
    @CurrentUser() user?: CurrentUserPayload,
  ) {
    await this.platformSettings.assertCanCreateBookings(user);
    return this.intents.create(dto, {
      userId: user?.id,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
    });
  }

  @Public()
  @Get('reservation-intents/:id')
  @ApiOperation({
    summary: 'Obtener una reservation intent',
    description:
      'Devuelve el detalle de una intent (estado, redirectUrl, expiración). Útil para reanudar el flujo o auditar.',
  })
  findIntent(@Param('id', ParseUUIDPipe) id: string) {
    return this.intents.findOne(id);
  }

  @Public()
  @Post('reservation-intents/:id/redirected')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: 'Marcar intent como redireccionada',
    description:
      'Endpoint de tracking: el frontend debe llamarlo cuando efectivamente abre la `redirectUrl` oficial de Cloudbeds. Cambia el status de PENDING a REDIRECTED.',
  })
  async markRedirected(@Param('id', ParseUUIDPipe) id: string): Promise<void> {
    await this.intents.markRedirected(id);
  }
}
