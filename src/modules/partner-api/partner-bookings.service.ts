import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { NotificationType, PartnerBookingStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../email/email.service';
import { AuditService } from '../../common/services/audit.service';
import type { ExternalRequestLogContext } from '../cloudbeds/external-request.types';
import { PartnerApiService } from './partner-api.service';
import { PartnerWebhooksService } from './webhooks/partner-webhooks.service';
import { CloudbedsGatewayClient } from './gateway/cloudbeds-gateway.client';
import type { ApiClientContext, ApiUsageMeta } from './partner-api.types';
import type {
  AdminListPartnerBookingsQueryDto,
  CreatePartnerBookingDto,
  ListPartnerBookingsQueryDto,
} from './dto/partner-booking.dto';

/**
 * Modelo de precio: `finalPrice` es el total de la reserva y tiene que ser
 * nuestra cotización (`totalAmount` de /partner/availability). El partner le
 * cobra al huésped su comisión como seña y se la queda; nosotros creamos la
 * reserva y cobramos el resto (`finalPrice - partnerCommission`).
 * Ej.: reserva 100, comisión 15% → el partner cobra 15, nosotros 85.
 */
/** Diferencia tolerada entre el precio final y nuestra cotización (redondeos). */
export const PRICE_TOLERANCE = 1;
const ADMIN_URL = '/admin/api-reservas';

const WITH_RELATIONS = {
  property: { select: { id: true, name: true } },
  client: { select: { id: true, name: true, contactEmail: true } },
} satisfies Prisma.PartnerBookingRequestInclude;

export type BookingWithRelations = Prisma.PartnerBookingRequestGetPayload<{
  include: typeof WITH_RELATIONS;
}>;

const STATUS_LABEL: Record<PartnerBookingStatus, string> = {
  PENDING: 'pendiente',
  CONFIRMED: 'confirmada',
  REJECTED: 'rechazada',
  CANCELLATION_REQUESTED: 'cancelación solicitada',
  CANCELLED: 'cancelada',
};

const toDate = (d: Date) => d.toISOString().slice(0, 10);
const money = (v: Prisma.Decimal | null) => (v == null ? null : Number(v));
const commissionRate = (total: Prisma.Decimal, commission: Prisma.Decimal) =>
  Number(total) > 0
    ? Math.round((Number(commission) / Number(total)) * 10000) / 100
    : null;

/**
 * La gestiona el admin a mano (no hay operación del gateway en curso). Las que
 * están en CREATE/CANCEL las está procesando `PartnerBookingSyncService`.
 */
const NOT_IN_GATEWAY: Prisma.PartnerBookingRequestWhereInput = {
  OR: [{ gatewayState: null }, { gatewayState: { in: ['DONE', 'FAILED'] } }],
};
const IN_GATEWAY = new Set(['CREATE', 'CANCEL']);

/**
 * Solicitudes de reserva y cancelación de partners.
 *
 * Si la propiedad está en el gateway de Cloudbeds, Weflex crea y cancela la
 * reserva ahí (`PartnerBookingSyncService`, campo `gatewayState`). Si no, o
 * si el gateway falla de forma definitiva, se notifica al admin, que la
 * gestiona a mano y registra el resultado acá.
 */
@Injectable()
export class PartnerBookingsService {
  private readonly logger = new Logger(PartnerBookingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly partner: PartnerApiService,
    private readonly notifications: NotificationsService,
    private readonly email: EmailService,
    private readonly audit: AuditService,
    private readonly webhooks: PartnerWebhooksService,
    private readonly gateway: CloudbedsGatewayClient,
  ) {}

  // ─── Partner ────────────────────────────────────────────────────────────────

  async create(
    client: ApiClientContext,
    dto: CreatePartnerBookingDto,
    logContext: ExternalRequestLogContext,
    usage: ApiUsageMeta,
  ) {
    const { pricing } = dto;
    if (pricing.partnerCommission > pricing.finalPrice) {
      throw new BadRequestException(
        'La comisión no puede ser mayor que el precio final',
      );
    }

    if (dto.externalReference) {
      const existing = await this.prisma.partnerBookingRequest.findUnique({
        where: {
          clientId_externalReference: {
            clientId: client.clientId,
            externalReference: dto.externalReference,
          },
        },
        include: WITH_RELATIONS,
      });
      if (existing) return this.toPartner(existing);
    }

    // Verifica disponibilidad real y toma nuestra cotización para esa habitación.
    const availability = await this.partner.availability(
      {
        propertyId: dto.propertyId,
        checkin: dto.checkin,
        checkout: dto.checkout,
        adults: dto.adults,
        children: dto.children,
        currency: pricing.currency,
      },
      logContext,
      usage,
    );
    if (availability.currency !== pricing.currency) {
      throw new BadRequestException(
        `La moneda debe ser ${availability.currency}`,
      );
    }
    const room = availability.rooms.find(
      (r) =>
        r.roomTypeId === dto.roomTypeId &&
        (!dto.rateId || r.rateId === dto.rateId),
    );
    if (!room || room.remaining < 1) {
      throw new ConflictException(
        'La habitación no tiene disponibilidad para esas fechas. Volvé a consultar /partner/availability.',
      );
    }

    const netPrice =
      Math.round((pricing.finalPrice - pricing.partnerCommission) * 100) / 100;
    const quotedPrice = room.totalAmount;
    const priceMismatch =
      quotedPrice != null &&
      Math.abs(pricing.finalPrice - quotedPrice) > PRICE_TOLERANCE;
    // Con el precio en duda no se crea sola: la revisa el admin.
    const gateway = priceMismatch
      ? null
      : await this.gatewayPropertyFor(dto.propertyId);

    let booking: BookingWithRelations;
    try {
      booking = await this.prisma.partnerBookingRequest.create({
        data: {
          clientId: client.clientId,
          apiKeyId: client.apiKeyId,
          externalReference: dto.externalReference,
          propertyId: dto.propertyId,
          roomTypeId: dto.roomTypeId,
          roomName: room.name,
          rateId: dto.rateId ?? room.rateId,
          checkin: new Date(dto.checkin),
          checkout: new Date(dto.checkout),
          nights: availability.nights,
          adults: dto.adults,
          children: dto.children ?? 0,
          guestFirstName: dto.guest.firstName,
          guestLastName: dto.guest.lastName,
          guestEmail: dto.guest.email.toLowerCase(),
          guestPhone: dto.guest.phone,
          guestDocument: dto.guest.document,
          guestNationality: dto.guest.nationality,
          notes: dto.notes,
          currency: pricing.currency,
          finalPrice: pricing.finalPrice,
          partnerCommission: pricing.partnerCommission,
          netPrice,
          quotedPrice,
          priceMismatch,
          ...(gateway && {
            gatewayState: 'CREATE',
            gatewayPropertyCode: gateway.code,
            gatewayNextAttemptAt: new Date(),
          }),
        },
        include: WITH_RELATIONS,
      });
    } catch (err) {
      // Carrera con la misma externalReference: devolver la existente.
      if (
        dto.externalReference &&
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const existing =
          await this.prisma.partnerBookingRequest.findUniqueOrThrow({
            where: {
              clientId_externalReference: {
                clientId: client.clientId,
                externalReference: dto.externalReference,
              },
            },
            include: WITH_RELATIONS,
          });
        return this.toPartner(existing);
      }
      throw err;
    }

    // Las que gestiona el gateway se avisan al admin cuando se crean (o fallan).
    if (!booking.gatewayState) this.notifyAdmins(booking, 'created');
    return this.toPartner(booking);
  }

  async listForClient(clientId: string, q: ListPartnerBookingsQueryDto) {
    const rows = await this.prisma.partnerBookingRequest.findMany({
      where: {
        clientId,
        status: q.status,
        externalReference: q.externalReference,
      },
      orderBy: { createdAt: 'desc' },
      take: q.limit ?? 50,
      include: WITH_RELATIONS,
    });
    return rows.map((b) => this.toPartner(b));
  }

  async getForClient(clientId: string, id: string) {
    return this.toPartner(await this.findForClient(clientId, id));
  }

  async requestCancellation(clientId: string, id: string, reason: string) {
    const booking = await this.findForClient(clientId, id);
    const now = new Date();

    switch (booking.status) {
      case 'CANCELLATION_REQUESTED':
      case 'CANCELLED':
        return this.toPartner(booking); // idempotente
      case 'REJECTED':
        throw new ConflictException(
          'La solicitud fue rechazada: no hay nada que cancelar',
        );
      case 'PENDING': {
        if (booking.gatewayState === 'CREATE') {
          // Se cancela solo si el gateway todavía no empezó a crearla.
          const updated = await this.transition(
            booking.id,
            'PENDING',
            {
              status: 'CANCELLED',
              cancellationReason: reason,
              cancellationRequestedAt: now,
              cancelledAt: now,
              gatewayState: 'DONE',
              gatewayNextAttemptAt: null,
            },
            'La reserva se está creando en Cloudbeds. Consultá su estado en unos segundos y, si quedó confirmada, volvé a pedir la cancelación.',
            {
              gatewayState: 'CREATE',
              gatewaySubmittedAt: null,
              OR: [
                { gatewayNextAttemptAt: null },
                { gatewayNextAttemptAt: { lte: now } },
              ],
            },
          );
          return this.toPartner(updated);
        }
        // Todavía no se creó en Cloudbeds: se cancela directo y se avisa al admin.
        const updated = await this.transition(
          booking.id,
          'PENDING',
          {
            status: 'CANCELLED',
            cancellationReason: reason,
            cancellationRequestedAt: now,
            cancelledAt: now,
          },
          'La solicitud cambió de estado; volvé a consultarla',
        );
        this.notifyAdmins(updated, 'cancelledBeforeConfirm');
        return this.toPartner(updated);
      }
      case 'CONFIRMED': {
        if (
          booking.gatewayState === 'DONE' &&
          booking.gatewayReservationId &&
          booking.gatewayPropertyCode
        ) {
          // La creó el gateway: también la cancela el gateway.
          const updated = await this.transition(
            booking.id,
            'CONFIRMED',
            {
              status: 'CANCELLATION_REQUESTED',
              cancellationReason: reason,
              cancellationRequestedAt: now,
              gatewayState: 'CANCEL',
              gatewayAttempts: 0,
              gatewayNextAttemptAt: now,
              gatewaySubmittedAt: null,
              gatewayLastError: null,
            },
            'La solicitud cambió de estado; volvé a consultarla',
          );
          return this.toPartner(updated);
        }
        const updated = await this.transition(
          booking.id,
          'CONFIRMED',
          {
            status: 'CANCELLATION_REQUESTED',
            cancellationReason: reason,
            cancellationRequestedAt: now,
          },
          'La solicitud cambió de estado; volvé a consultarla',
        );
        this.notifyAdmins(updated, 'cancellationRequested');
        return this.toPartner(updated);
      }
    }
  }

  // ─── Admin ──────────────────────────────────────────────────────────────────

  async adminList(q: AdminListPartnerBookingsQueryDto) {
    const [rows, counts] = await Promise.all([
      this.prisma.partnerBookingRequest.findMany({
        where: {
          status: q.status,
          clientId: q.clientId,
          externalReference: q.externalReference,
        },
        orderBy: { createdAt: 'desc' },
        take: q.limit ?? 50,
        include: WITH_RELATIONS,
      }),
      this.prisma.partnerBookingRequest.groupBy({
        by: ['status'],
        where: { clientId: q.clientId },
        _count: { _all: true },
      }),
    ]);
    return {
      items: rows.map((b) => this.toAdmin(b)),
      counts: Object.fromEntries(
        counts.map((c) => [c.status, c._count._all]),
      ) as Partial<Record<PartnerBookingStatus, number>>,
    };
  }

  async adminGet(id: string) {
    const booking = await this.prisma.partnerBookingRequest.findUnique({
      where: { id },
      include: WITH_RELATIONS,
    });
    if (!booking) throw new NotFoundException('Solicitud no encontrada');
    return this.toAdmin(booking);
  }

  async confirm(
    id: string,
    cloudbedsReservationId: string,
    adminNotes: string | undefined,
    actorId: string,
  ) {
    await this.assertNotInGateway(id);
    const updated = await this.transition(
      id,
      'PENDING',
      {
        status: 'CONFIRMED',
        cloudbedsReservationId,
        adminNotes,
        confirmedAt: new Date(),
        handledById: actorId,
      },
      'Solo se pueden confirmar solicitudes pendientes',
      NOT_IN_GATEWAY,
    );
    await this.afterAdminAction(updated, actorId, 'PARTNER_BOOKING_CONFIRMED');
    return this.toAdmin(updated);
  }

  async reject(id: string, reason: string, actorId: string) {
    await this.assertNotInGateway(id);
    const updated = await this.transition(
      id,
      'PENDING',
      {
        status: 'REJECTED',
        rejectionReason: reason,
        rejectedAt: new Date(),
        handledById: actorId,
      },
      'Solo se pueden rechazar solicitudes pendientes',
      NOT_IN_GATEWAY,
    );
    await this.afterAdminAction(updated, actorId, 'PARTNER_BOOKING_REJECTED');
    return this.toAdmin(updated);
  }

  async confirmCancellation(
    id: string,
    adminNotes: string | undefined,
    actorId: string,
  ) {
    await this.assertNotInGateway(id);
    const updated = await this.transition(
      id,
      'CANCELLATION_REQUESTED',
      {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        adminNotes,
        handledById: actorId,
      },
      'No hay una cancelación pendiente para esta solicitud',
      NOT_IN_GATEWAY,
    );
    await this.afterAdminAction(
      updated,
      actorId,
      'PARTNER_BOOKING_CANCELLATION_CONFIRMED',
    );
    return this.toAdmin(updated);
  }

  /**
   * Pide al gateway que (re)intente la operación pendiente: crear una
   * solicitud `PENDING` (la que falló, o una manual que el admin ya revisó) o
   * cancelar una `CANCELLATION_REQUESTED` que había creado el gateway.
   * Usa el mismo `idempotency-key` (el ID de la solicitud): no duplica.
   */
  async retryGateway(id: string, actorId: string) {
    if (!this.gateway.enabled) {
      throw new BadRequestException(
        'El gateway de Cloudbeds no está configurado',
      );
    }
    const booking = await this.prisma.partnerBookingRequest.findUnique({
      where: { id },
      select: {
        status: true,
        gatewayState: true,
        gatewayPropertyCode: true,
        gatewayReservationId: true,
      },
    });
    if (!booking) throw new NotFoundException('Solicitud no encontrada');
    if (booking.gatewayState && IN_GATEWAY.has(booking.gatewayState)) {
      throw new ConflictException('Ya se está procesando en el gateway');
    }

    let operation: 'CREATE' | 'CANCEL';
    if (booking.status === 'PENDING') {
      operation = 'CREATE';
    } else if (
      booking.status === 'CANCELLATION_REQUESTED' &&
      booking.gatewayReservationId &&
      booking.gatewayPropertyCode
    ) {
      operation = 'CANCEL';
    } else {
      throw new ConflictException(
        booking.status === 'CANCELLATION_REQUESTED'
          ? 'La reserva se creó a mano: cancelala en Cloudbeds y confirmá la cancelación'
          : 'No hay nada para enviar al gateway en este estado',
      );
    }

    const { count } = await this.prisma.partnerBookingRequest.updateMany({
      where: { ...NOT_IN_GATEWAY, id, status: booking.status },
      data: {
        gatewayState: operation,
        gatewayAttempts: 0,
        gatewayNextAttemptAt: new Date(),
        gatewayLastError: null,
      },
    });
    if (count === 0) {
      throw new ConflictException('La solicitud cambió; volvé a consultarla');
    }
    await this.audit.log({
      actorId,
      entityType: 'PartnerBookingRequest',
      entityId: id,
      action: 'PARTNER_BOOKING_GATEWAY_RETRY',
      metadata: { operation },
    });
  }

  // ─── Gateway (los usa PartnerBookingSyncService) ────────────────────────────

  /** Después de que el gateway creó, rechazó o canceló la reserva. */
  async afterGatewayAction(
    booking: BookingWithRelations,
    action: string,
    metadata: Record<string, string | number | boolean | null> = {},
  ) {
    await this.audit.log({
      actorId: null,
      entityType: 'PartnerBookingRequest',
      entityId: booking.id,
      action,
      metadata: {
        via: 'cloudbeds-gateway',
        clientId: booking.clientId,
        cloudbedsReservationId: booking.cloudbedsReservationId,
        gatewayReservationId: booking.gatewayReservationId,
        ...metadata,
      },
    });
    this.notifyOrganization(booking);
    if (booking.status === 'CONFIRMED') {
      this.notifyAdmins(booking, 'gatewayCreated');
    } else if (booking.status === 'CANCELLED') {
      this.notifyAdmins(booking, 'gatewayCancelled');
    }
  }

  /** El gateway no pudo de forma definitiva: sigue el admin a mano. */
  async notifyGatewayFailure(id: string) {
    const booking = await this.prisma.partnerBookingRequest.findUnique({
      where: { id },
      include: WITH_RELATIONS,
    });
    if (booking) this.notifyAdmins(booking, 'gatewayFailed');
  }

  // ─── Internos ───────────────────────────────────────────────────────────────

  /**
   * Propiedad del gateway donde crear la reserva, o null si va por el flujo
   * manual (gateway sin configurar, propiedad no cargada o de solo lectura).
   * Si el gateway no responde se encola igual con `code: null`: el proceso
   * la resuelve en el próximo intento.
   */
  private async gatewayPropertyFor(
    propertyId: string,
  ): Promise<{ code: string | null } | null> {
    if (!this.gateway.enabled) return null;
    const property = await this.prisma.property.findUnique({
      where: { id: propertyId },
      select: { cloudbedsWidgetPropertyId: true },
    });
    if (!property?.cloudbedsWidgetPropertyId) return null;
    try {
      const code = await this.gateway.resolvePropertyCode(
        property.cloudbedsWidgetPropertyId,
      );
      return code ? { code } : null;
    } catch (err) {
      this.logger.warn(
        `No se pudieron leer las propiedades del gateway: ${err}`,
      );
      return { code: null };
    }
  }

  private async assertNotInGateway(id: string) {
    const booking = await this.prisma.partnerBookingRequest.findUnique({
      where: { id },
      select: { gatewayState: true },
    });
    if (booking?.gatewayState && IN_GATEWAY.has(booking.gatewayState)) {
      throw new ConflictException(
        'Weflex la está procesando en Cloudbeds a través del gateway; esperá el resultado',
      );
    }
  }

  /**
   * Cambio de estado atómico: solo aplica si la solicitud sigue en `from`.
   * En la misma transacción encola el webhook `booking.status_changed` para
   * la organización (si tiene uno configurado) y lo envía al confirmar.
   */
  async transition(
    id: string,
    from: PartnerBookingStatus,
    data: Prisma.PartnerBookingRequestUpdateManyMutationInput,
    conflictMessage: string,
    extraWhere: Prisma.PartnerBookingRequestWhereInput = {},
  ): Promise<BookingWithRelations> {
    const exists = await this.prisma.partnerBookingRequest.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!exists) throw new NotFoundException('Solicitud no encontrada');
    const { booking, deliveryId } = await this.prisma.$transaction(
      async (tx) => {
        const { count } = await tx.partnerBookingRequest.updateMany({
          where: { ...extraWhere, id, status: from },
          data,
        });
        if (count === 0) throw new ConflictException(conflictMessage);
        const booking = await tx.partnerBookingRequest.findUniqueOrThrow({
          where: { id },
          include: WITH_RELATIONS,
        });
        const deliveryId = await this.webhooks.enqueue(tx, {
          clientId: booking.clientId,
          bookingId: booking.id,
          status: booking.status,
          data: this.toWebhook(booking),
          changedAt: booking.updatedAt,
        });
        return { booking, deliveryId };
      },
    );
    this.webhooks.dispatch(deliveryId);
    return booking;
  }

  private async findForClient(clientId: string, id: string) {
    const booking = await this.prisma.partnerBookingRequest.findFirst({
      where: { id, clientId },
      include: WITH_RELATIONS,
    });
    if (!booking) throw new NotFoundException('Solicitud no encontrada');
    return booking;
  }

  private async afterAdminAction(
    booking: BookingWithRelations,
    actorId: string,
    action: string,
  ) {
    await this.audit.log({
      actorId,
      entityType: 'PartnerBookingRequest',
      entityId: booking.id,
      action,
      metadata: {
        clientId: booking.clientId,
        cloudbedsReservationId: booking.cloudbedsReservationId,
      },
    });
    this.notifyOrganization(booking);
  }

  private describe(b: BookingWithRelations) {
    return `${b.guestFirstName} ${b.guestLastName} · ${b.property.name} · ${toDate(b.checkin)} al ${toDate(b.checkout)}`;
  }

  /** Aviso a todos los admins (in-app, push y email según preferencias). */
  private notifyAdmins(
    b: BookingWithRelations,
    kind:
      | 'created'
      | 'cancellationRequested'
      | 'cancelledBeforeConfirm'
      | 'gatewayCreated'
      | 'gatewayCancelled'
      | 'gatewayFailed',
  ) {
    const org = b.client.name;
    const payload = {
      created: {
        type: NotificationType.BOOKING_CREATED,
        title: `Nueva reserva de ${org} para crear en Cloudbeds`,
        body: `${this.describe(b)}. Reserva ${b.currency} ${Number(b.finalPrice)}, comisión del partner ${Number(b.partnerCommission)} (ya cobrada por el partner), a cobrar al huésped ${Number(b.netPrice)}${b.priceMismatch ? ' — revisar precio: no coincide con la cotización' : ''}.`,
      },
      cancellationRequested: {
        type: NotificationType.BOOKING_CANCELLATION_REQUESTED,
        title: `${org} pidió cancelar una reserva en Cloudbeds`,
        body: `${this.describe(b)} (Cloudbeds #${b.cloudbedsReservationId ?? '—'}). Motivo: ${b.cancellationReason ?? ''}`,
      },
      cancelledBeforeConfirm: {
        type: NotificationType.BOOKING_CANCELLED,
        title: `${org} canceló una solicitud pendiente`,
        body: `${this.describe(b)}. Si ya la habías creado en Cloudbeds, cancelala allá.`,
      },
      gatewayCreated: {
        type: NotificationType.BOOKING_CONFIRMED,
        title: `Reserva de ${org} creada en Cloudbeds`,
        body: `${this.describe(b)} (Cloudbeds #${b.cloudbedsReservationId ?? '—'}). A cobrar al huésped ${b.currency} ${Number(b.netPrice)}${b.priceMismatch ? ' — revisar precio: Cloudbeds la creó con un total distinto al informado por el partner' : ''}.`,
      },
      gatewayCancelled: {
        type: NotificationType.BOOKING_CANCELLED,
        title: `Reserva de ${org} cancelada en Cloudbeds`,
        body: `${this.describe(b)} (Cloudbeds #${b.cloudbedsReservationId ?? '—'}). Motivo: ${b.cancellationReason ?? ''}`,
      },
      gatewayFailed:
        b.status === 'CANCELLATION_REQUESTED'
          ? {
              type: NotificationType.BOOKING_CANCELLATION_REQUESTED,
              title: `No se pudo cancelar en Cloudbeds una reserva de ${org}`,
              body: `${this.describe(b)} (Cloudbeds #${b.cloudbedsReservationId ?? '—'}). ${b.gatewayLastError ?? ''} Cancelala a mano y confirmá la cancelación, o reintentá desde el panel.`,
            }
          : {
              type: NotificationType.BOOKING_CREATED,
              title: `No se pudo crear en Cloudbeds una reserva de ${org}`,
              body: `${this.describe(b)}. ${b.gatewayLastError ?? ''} Creala a mano y confirmala, o reintentá desde el panel.`,
            },
    }[kind];

    this.notifications
      .sendToRole('ADMIN', {
        ...payload,
        data: { partnerBookingId: b.id, url: `${ADMIN_URL}?id=${b.id}` },
      })
      .catch((err) =>
        this.logger.error(`No se pudo notificar a los admins: ${err}`),
      );
  }

  /** Email a la cuenta principal de la organización con el nuevo estado. */
  private notifyOrganization(b: BookingWithRelations) {
    const status = STATUS_LABEL[b.status];
    const lines = [
      `La solicitud de reserva ${b.externalReference ? `${b.externalReference} ` : ''}(${this.describe(b)}) está ${status}.`,
    ];
    if (b.status === 'CONFIRMED' && b.cloudbedsReservationId) {
      lines.push(`Código de reserva: ${b.cloudbedsReservationId}.`);
      lines.push(
        `Weflex le cobrará al huésped ${b.currency} ${Number(b.netPrice)} (total ${Number(b.finalPrice)} menos tu comisión de ${Number(b.partnerCommission)}).`,
      );
    }
    if (b.status === 'REJECTED' && b.rejectionReason) {
      lines.push(`Motivo: ${b.rejectionReason}`);
    }
    this.email
      .sendNotificationEmail(
        b.client.contactEmail,
        `Weflex - Reserva ${status}`,
        lines.join('\n'),
      )
      .catch((err) =>
        this.logger.error(`No se pudo avisar a la organización: ${err}`),
      );
  }

  /** Forma pública para el partner (sin datos internos de cotización). */
  private toPartner(b: BookingWithRelations) {
    return {
      id: b.id,
      externalReference: b.externalReference,
      status: b.status,
      confirmationCode: b.cloudbedsReservationId,
      property: b.property,
      room: { roomTypeId: b.roomTypeId, rateId: b.rateId, name: b.roomName },
      checkin: toDate(b.checkin),
      checkout: toDate(b.checkout),
      nights: b.nights,
      adults: b.adults,
      children: b.children,
      guest: {
        firstName: b.guestFirstName,
        lastName: b.guestLastName,
        email: b.guestEmail,
        phone: b.guestPhone,
        document: b.guestDocument,
        nationality: b.guestNationality,
      },
      pricing: {
        currency: b.currency,
        /** Total de la reserva. */
        finalPrice: money(b.finalPrice),
        /** Lo que el partner cobró al huésped como reserva y se queda. */
        partnerCommission: money(b.partnerCommission),
        /** Porcentaje de comisión sobre el total. */
        commissionRate: commissionRate(b.finalPrice, b.partnerCommission),
        /** Lo que Weflex le cobra al huésped (total - comisión). */
        amountToCollect: money(b.netPrice),
      },
      notes: b.notes,
      rejectionReason: b.rejectionReason,
      cancellationReason: b.cancellationReason,
      createdAt: b.createdAt,
      confirmedAt: b.confirmedAt,
      cancelledAt: b.cancelledAt,
      updatedAt: b.updatedAt,
    };
  }

  /**
   * `data` del webhook: lo mismo que GET /partner/bookings/{id}, sin los datos
   * del huésped (el partner ya los tiene y no los necesita en cada evento).
   */
  private toWebhook(b: BookingWithRelations) {
    const data: Record<string, unknown> = { ...this.toPartner(b) };
    delete data.guest;
    delete data.notes;
    return data;
  }

  private toAdmin(b: BookingWithRelations) {
    return {
      ...this.toPartner(b),
      organization: b.client,
      pricing: {
        ...this.toPartner(b).pricing,
        quotedPrice: money(b.quotedPrice),
        priceMismatch: b.priceMismatch,
      },
      adminNotes: b.adminNotes,
      /** Gestión automática vía el gateway de Cloudbeds (null = manual). */
      gateway: b.gatewayState
        ? {
            state: b.gatewayState,
            propertyCode: b.gatewayPropertyCode,
            reservationId: b.gatewayReservationId,
            total: money(b.gatewayTotal),
            attempts: b.gatewayAttempts,
            nextAttemptAt: b.gatewayNextAttemptAt,
            submittedAt: b.gatewaySubmittedAt,
            lastError: b.gatewayLastError,
          }
        : null,
      rejectedAt: b.rejectedAt,
      cancellationRequestedAt: b.cancellationRequestedAt,
    };
  }
}
