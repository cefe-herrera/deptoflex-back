import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { PartnerBookingRequest, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  PartnerBookingsService,
  PRICE_TOLERANCE,
} from '../partner-bookings.service';
import {
  CloudbedsGatewayClient,
  GatewayError,
  isPartnerError,
  isRetryable,
} from './cloudbeds-gateway.client';

/** Cuánto espera el request del partner el resultado antes de responder `PENDING`. */
export const INLINE_WAIT_MS = 25_000;
/** Mientras un intento está en curso la solicitud queda reservada (más que el timeout del cliente, 150 s). */
const LEASE_MS = 4 * 60_000;
/**
 * Espera antes de cada reintento. Cubre el margen de conciliación del gateway
 * (3 min) y una sesión de Cloudbeds vencida por un rato; después, el admin.
 */
export const RETRY_DELAYS_MS = [
  30_000,
  60_000,
  2 * 60_000,
  5 * 60_000,
  10 * 60_000,
  20 * 60_000,
  30 * 60_000,
];
const BATCH_SIZE = 10;

/** No se puede hacer de forma automática: pasa al admin (`FAILED`). */
class ManualReviewError extends Error {}

const toDate = (d: Date) => d.toISOString().slice(0, 10);

const PARTNER_MESSAGES: Record<string, string> = {
  NOT_AVAILABLE: 'Sin disponibilidad para esas fechas en Cloudbeds',
  OCCUPANCY_EXCEEDED: 'La habitación no admite esa cantidad de huéspedes',
};

/**
 * Crea y cancela en Cloudbeds, a través del gateway, las reservas de la
 * Partner API que lo tienen pendiente (`gatewayState` CREATE/CANCEL).
 *
 * Cada solicitud se intenta enseguida (el request del partner espera hasta
 * `INLINE_WAIT_MS`) y un cron reintenta las que quedaron pendientes. Crear
 * usa siempre el ID de la solicitud como `idempotency-key`, así que un
 * reintento después de un corte concilia en vez de duplicar.
 */
@Injectable()
export class PartnerBookingSyncService {
  private readonly logger = new Logger(PartnerBookingSyncService.name);
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: CloudbedsGatewayClient,
    private readonly bookings: PartnerBookingsService,
  ) {}

  /**
   * Procesa la solicitud ahora y espera hasta `INLINE_WAIT_MS`. Si el gateway
   * tarda más, sigue en segundo plano y el partner se entera por webhook o
   * consultando el estado.
   */
  async settle(id: string) {
    let timer: NodeJS.Timeout | undefined;
    const run = this.process(id).catch((err) =>
      this.logger.error(`Solicitud ${id}: ${err}`),
    );
    await Promise.race([
      run,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, INLINE_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async processDue() {
    if (this.running || !this.gateway.enabled) return;
    this.running = true;
    try {
      const now = new Date();
      const due = await this.prisma.partnerBookingRequest.findMany({
        where: {
          gatewayState: { in: ['CREATE', 'CANCEL'] },
          OR: [
            { gatewayNextAttemptAt: null },
            { gatewayNextAttemptAt: { lte: now } },
          ],
        },
        orderBy: { createdAt: 'asc' },
        take: BATCH_SIZE,
        select: { id: true },
      });
      // De a una: el gateway igual las procesa en serie.
      for (const { id } of due) {
        await this.process(id).catch((err) =>
          this.logger.error(`Solicitud ${id}: ${err}`),
        );
      }
    } finally {
      this.running = false;
    }
  }

  /** Un intento. Reserva la solicitud para que no la procese otro a la vez. */
  async process(id: string) {
    if (!this.gateway.enabled) return;
    const now = new Date();
    const { count } = await this.prisma.partnerBookingRequest.updateMany({
      where: {
        id,
        gatewayState: { in: ['CREATE', 'CANCEL'] },
        OR: [
          { gatewayNextAttemptAt: null },
          { gatewayNextAttemptAt: { lte: now } },
        ],
      },
      data: {
        gatewayAttempts: { increment: 1 },
        gatewayNextAttemptAt: new Date(now.getTime() + LEASE_MS),
      },
    });
    if (count === 0) return; // no la gestiona el gateway, ya terminó o está en curso

    const booking = await this.prisma.partnerBookingRequest.findUniqueOrThrow({
      where: { id },
    });
    try {
      if (booking.gatewayState === 'CREATE' && booking.status === 'PENDING') {
        await this.create(booking);
      } else if (
        booking.gatewayState === 'CANCEL' &&
        booking.status === 'CANCELLATION_REQUESTED'
      ) {
        await this.cancel(booking);
      } else {
        // El estado ya no requiere nada del gateway.
        await this.update(id, {
          gatewayState: 'DONE',
          gatewayNextAttemptAt: null,
        });
      }
    } catch (err) {
      await this.handleError(booking, err);
    }
  }

  // ─── Operaciones ────────────────────────────────────────────────────────────

  private async create(b: PartnerBookingRequest) {
    const code = b.gatewayPropertyCode ?? (await this.resolveProperty(b));

    const room = await this.gateway.resolveRoomType(code, b.roomName ?? '');
    if (!room.name) {
      throw new ManualReviewError(
        `La categoría «${b.roomName ?? b.roomTypeId}» no existe en la propiedad ${code} del gateway (categorías: ${room.available.join(', ') || 'ninguna'}).`,
      );
    }
    const input = {
      checkIn: toDate(b.checkin),
      checkOut: toDate(b.checkout),
      roomType: room.name,
      adults: b.adults,
      kids: b.children,
      source: await this.sourceFor(b.clientId),
      // El plan que eligió el partner (No Reembolsable, con desayuno…)
      rateId: b.rateId ?? undefined,
    };

    // Antes del primer envío: no crear con otro plan ni con un precio distinto al
    // que cobró el partner. Si el admin ya revisó el precio (priceMismatch) y
    // reintenta, el precio no frena, pero el plan sí.
    let flagged = b.priceMismatch;
    if (!b.gatewaySubmittedAt) {
      const quote = await this.gateway.quote(code, input);
      if (input.rateId && quote.rateId !== input.rateId) {
        throw new ManualReviewError(
          `El gateway no cotizó el plan de tarifa pedido (${input.rateId}). Puede ser una versión del gateway que no admite planes.`,
        );
      }
      const differs =
        quote.total != null &&
        Math.abs(quote.total - Number(b.finalPrice)) > PRICE_TOLERANCE;
      if (flagged && quote.total != null && !differs) {
        // El precio ya coincide (p. ej. ahora se cotizó el plan correcto)
        flagged = false;
        await this.update(b.id, { priceMismatch: false });
      }
      if (!flagged && differs) {
        await this.update(b.id, { priceMismatch: true });
        throw new ManualReviewError(
          `Cloudbeds cotiza ${quote.currency} ${quote.total} y el partner informó ${b.currency} ${Number(b.finalPrice)}. Revisá el precio y reintentá o creala a mano.`,
        );
      }
    }

    // Desde acá el resultado puede quedar incierto: los reintentos concilian.
    if (!b.gatewaySubmittedAt) {
      await this.update(b.id, { gatewaySubmittedAt: new Date() });
    }
    const res = await this.gateway.createReservation(code, b.id, {
      ...input,
      guest: {
        firstName: b.guestFirstName,
        lastName: b.guestLastName,
        email: b.guestEmail,
        phone: b.guestPhone,
        country: b.guestNationality || this.gateway.defaultCountry,
      },
    });

    const total = res.quote?.total ?? null;
    const priceMismatch =
      flagged ||
      (total != null &&
        Math.abs(total - Number(b.finalPrice)) > PRICE_TOLERANCE);
    const updated = await this.bookings.transition(
      b.id,
      'PENDING',
      {
        status: 'CONFIRMED',
        cloudbedsReservationId: res.reservationNumber ?? res.reservationId,
        gatewayReservationId: res.reservationId,
        gatewayTotal: total,
        priceMismatch,
        confirmedAt: new Date(),
        gatewayState: 'DONE',
        gatewayNextAttemptAt: null,
        gatewayLastError: null,
      },
      'La solicitud cambió de estado mientras se creaba en Cloudbeds',
    );
    await this.bookings.afterGatewayAction(
      updated,
      'PARTNER_BOOKING_CONFIRMED',
      { gatewayTotal: total, reconciled: res.reconciled === true },
    );
  }

  private async cancel(b: PartnerBookingRequest) {
    if (!b.gatewayPropertyCode || !b.gatewayReservationId) {
      throw new ManualReviewError(
        'Falta el ID de Cloudbeds de la reserva para cancelarla por el gateway.',
      );
    }
    if (!b.gatewaySubmittedAt) {
      await this.update(b.id, { gatewaySubmittedAt: new Date() });
    }
    const res = await this.gateway.cancelReservation(
      b.gatewayPropertyCode,
      b.gatewayReservationId,
    );
    const updated = await this.bookings.transition(
      b.id,
      'CANCELLATION_REQUESTED',
      {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        gatewayState: 'DONE',
        gatewayNextAttemptAt: null,
        gatewayLastError: null,
      },
      'La solicitud cambió de estado mientras se cancelaba en Cloudbeds',
    );
    await this.bookings.afterGatewayAction(
      updated,
      'PARTNER_BOOKING_CANCELLATION_CONFIRMED',
      {
        cancellationNumber: res.cancellationNumber,
        alreadyCancelled: res.alreadyCancelled,
      },
    );
  }

  /**
   * Fuente con la que la reserva figura en Cloudbeds: la de la organización
   * y, si no tiene, la general del gateway (o la predeterminada de la propiedad).
   */
  private async sourceFor(clientId: string) {
    const client = await this.prisma.apiClient.findUnique({
      where: { id: clientId },
      select: { cloudbedsSource: true },
    });
    return client?.cloudbedsSource?.trim() || this.gateway.source;
  }

  private async resolveProperty(b: PartnerBookingRequest) {
    const property = await this.prisma.property.findUnique({
      where: { id: b.propertyId },
      select: { cloudbedsWidgetPropertyId: true },
    });
    const code = property?.cloudbedsWidgetPropertyId
      ? await this.gateway.resolvePropertyCode(
          property.cloudbedsWidgetPropertyId,
        )
      : null;
    if (!code) {
      throw new ManualReviewError(
        'La propiedad no está en el gateway o no tiene habilitada la creación de reservas.',
      );
    }
    await this.update(b.id, { gatewayPropertyCode: code });
    return code;
  }

  // ─── Errores ────────────────────────────────────────────────────────────────

  private async handleError(b: PartnerBookingRequest, err: unknown) {
    const detail =
      err instanceof GatewayError
        ? `${err.code}: ${err.message}`
        : err instanceof Error
          ? err.message
          : String(err);
    this.logger.warn(
      `Solicitud ${b.id} (${b.gatewayState}, intento ${b.gatewayAttempts}): ${detail}`,
    );

    // El pedido del partner no se puede cumplir (sin lugar, ocupación…): se rechaza.
    if (
      err instanceof GatewayError &&
      isPartnerError(err) &&
      b.gatewayState === 'CREATE'
    ) {
      const updated = await this.bookings.transition(
        b.id,
        'PENDING',
        {
          status: 'REJECTED',
          rejectionReason: PARTNER_MESSAGES[err.code] ?? err.message,
          rejectedAt: new Date(),
          gatewayState: 'DONE',
          gatewayNextAttemptAt: null,
          gatewayLastError: detail,
        },
        'La solicitud cambió de estado mientras se creaba en Cloudbeds',
      );
      await this.bookings.afterGatewayAction(
        updated,
        'PARTNER_BOOKING_REJECTED',
        { error: err.code },
      );
      return;
    }

    const retryable =
      !(err instanceof ManualReviewError) &&
      (!(err instanceof GatewayError) || isRetryable(err));
    const delay = RETRY_DELAYS_MS[b.gatewayAttempts - 1];
    if (retryable && delay !== undefined) {
      await this.update(b.id, {
        gatewayNextAttemptAt: new Date(Date.now() + delay),
        gatewayLastError: detail,
      });
      return;
    }

    await this.update(b.id, {
      gatewayState: 'FAILED',
      gatewayNextAttemptAt: null,
      gatewayLastError: detail,
    });
    await this.bookings.notifyGatewayFailure(b.id);
  }

  private update(id: string, data: Prisma.PartnerBookingRequestUpdateInput) {
    return this.prisma.partnerBookingRequest.update({ where: { id }, data });
  }
}
