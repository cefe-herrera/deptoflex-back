import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { NotificationType, PartnerBookingStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../../notifications/notifications.service';
import { AuditService } from '../../../common/services/audit.service';
import { TokenCipher } from '../../assistant-chat/token-cipher';
import { webhookHeaders } from './webhook-signature';
import { checkWebhookUrl } from './webhook-url-guard';
import type { UpsertPartnerWebhookDto } from './partner-webhook.dto';

export const BOOKING_STATUS_CHANGED = 'booking.status_changed';

/** Espera antes de cada reintento (después del 1.º, 2.º, … intento fallido). */
export const RETRY_DELAYS_MS = [
  60_000, // 1 min
  5 * 60_000, // 5 min
  30 * 60_000, // 30 min
  2 * 3_600_000, // 2 h
  6 * 3_600_000, // 6 h
];
const REQUEST_TIMEOUT_MS = 15_000;
/** Mientras un intento está en curso, la entrega queda reservada este tiempo (evita envíos dobles). */
const CLAIM_LEASE_MS = 2 * 60_000;
const BATCH_SIZE = 50;
const MAX_STORED_RESPONSE = 2_000;
const ADMIN_URL = '/admin/api-reservas';

/** Vista de una entrega para el admin (sin el body). */
const DELIVERY_SELECT = {
  id: true,
  bookingId: true,
  event: true,
  bookingStatus: true,
  state: true,
  attempts: true,
  nextAttemptAt: true,
  lastAttemptAt: true,
  lastStatusCode: true,
  lastError: true,
  lastResponse: true,
  deliveredAt: true,
  createdAt: true,
  booking: { select: { externalReference: true } },
} satisfies Prisma.PartnerWebhookDeliverySelect;

type AttemptResult =
  | { kind: 'delivered'; status: number; response: string }
  | { kind: 'retry'; status?: number; response?: string; error: string }
  | { kind: 'fail'; status?: number; response?: string; error: string };

/**
 * Webhooks salientes de la Partner API: avisa a la organización cada cambio
 * de estado de sus solicitudes (`booking.status_changed`).
 *
 * Patrón outbox: el evento se guarda en la misma transacción que el cambio de
 * estado, se intenta enviar enseguida y un cron reintenta los pendientes con
 * espera creciente (1 min, 5 min, 30 min, 2 h, 6 h).
 */
@Injectable()
export class PartnerWebhooksService {
  private readonly logger = new Logger(PartnerWebhooksService.name);
  private readonly cipher: TokenCipher;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    config: ConfigService,
  ) {
    this.cipher = new TokenCipher(
      config.get<string>('PARTNER_WEBHOOK_KEY') ||
        config.get<string>('JWT_SECRET') ||
        '',
      'partner-webhook-secret',
    );
  }

  // ─── Configuración (admin) ──────────────────────────────────────────────────

  async getConfig(clientId: string) {
    await this.assertClient(clientId);
    const webhook = await this.prisma.apiClientWebhook.findUnique({
      where: { clientId },
    });
    return webhook ? this.toConfigView(webhook) : null;
  }

  async upsertConfig(
    clientId: string,
    dto: UpsertPartnerWebhookDto,
    actorId: string,
  ) {
    await this.assertClient(clientId);
    const existing = await this.prisma.apiClientWebhook.findUnique({
      where: { clientId },
      select: { clientId: true },
    });
    if (!existing && !dto.secret) {
      throw new BadRequestException(
        'El secreto es obligatorio al configurar el webhook',
      );
    }
    const check = await checkWebhookUrl(dto.url);
    if (!check.ok) throw new BadRequestException(check.reason);
    const secretEnc = dto.secret ? this.cipher.encrypt(dto.secret) : undefined;
    const webhook = await this.prisma.apiClientWebhook.upsert({
      where: { clientId },
      create: {
        clientId,
        url: dto.url,
        secretEnc: secretEnc!,
        enabled: dto.enabled ?? true,
      },
      update: { url: dto.url, secretEnc, enabled: dto.enabled },
    });
    await this.audit.log({
      actorId,
      entityType: 'ApiClient',
      entityId: clientId,
      action: existing
        ? 'API_CLIENT_WEBHOOK_UPDATED'
        : 'API_CLIENT_WEBHOOK_CREATED',
      metadata: {
        url: dto.url,
        enabled: webhook.enabled,
        secretChanged: Boolean(dto.secret),
      },
    });
    return this.toConfigView(webhook);
  }

  async removeConfig(clientId: string, actorId: string) {
    await this.assertClient(clientId);
    const { count } = await this.prisma.apiClientWebhook.deleteMany({
      where: { clientId },
    });
    if (count === 0) throw new NotFoundException('El cliente no tiene webhook');
    await this.audit.log({
      actorId,
      entityType: 'ApiClient',
      entityId: clientId,
      action: 'API_CLIENT_WEBHOOK_DELETED',
    });
    return { deleted: true };
  }

  async listDeliveries(clientId: string, limit = 50) {
    await this.assertClient(clientId);
    return this.prisma.partnerWebhookDelivery.findMany({
      where: { clientId },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: DELIVERY_SELECT,
    });
  }

  /** Vuelve a encolar una entrega fallida (o adelanta una pendiente). */
  async retry(clientId: string, deliveryId: string) {
    const delivery = await this.prisma.partnerWebhookDelivery.findFirst({
      where: { id: deliveryId, clientId },
      select: { id: true, state: true },
    });
    if (!delivery) throw new NotFoundException('Entrega no encontrada');
    if (delivery.state === 'DELIVERED') {
      throw new ConflictException('La entrega ya fue recibida');
    }
    await this.prisma.partnerWebhookDelivery.update({
      where: { id: deliveryId },
      data: { state: 'PENDING', attempts: 0, nextAttemptAt: new Date() },
    });
    await this.deliver(deliveryId);
    return this.prisma.partnerWebhookDelivery.findUniqueOrThrow({
      where: { id: deliveryId },
      select: DELIVERY_SELECT,
    });
  }

  // ─── Outbox ─────────────────────────────────────────────────────────────────

  /**
   * Registra el evento dentro de la transacción del cambio de estado.
   * Devuelve el id de la entrega, o null si la organización no tiene webhook activo.
   */
  async enqueue(
    tx: Prisma.TransactionClient,
    input: {
      clientId: string;
      bookingId: string;
      status: PartnerBookingStatus;
      data: Record<string, unknown>;
      changedAt: Date;
    },
  ): Promise<string | null> {
    const webhook = await tx.apiClientWebhook.findUnique({
      where: { clientId: input.clientId },
      select: { enabled: true },
    });
    if (!webhook?.enabled) return null;

    const payload = JSON.stringify({
      event: BOOKING_STATUS_CHANGED,
      data: input.data,
      timestamp: input.changedAt.toISOString(),
    });
    const delivery = await tx.partnerWebhookDelivery.create({
      data: {
        clientId: input.clientId,
        bookingId: input.bookingId,
        event: BOOKING_STATUS_CHANGED,
        bookingStatus: input.status,
        payload,
      },
      select: { id: true },
    });
    return delivery.id;
  }

  /** Primer intento inmediato, sin bloquear a quien cambió el estado. */
  dispatch(deliveryId: string | null) {
    if (!deliveryId) return;
    this.deliver(deliveryId).catch((err) =>
      this.logger.error(`Webhook ${deliveryId}: ${err}`),
    );
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async processDue() {
    if (this.running) return;
    this.running = true;
    try {
      const due = await this.prisma.partnerWebhookDelivery.findMany({
        where: { state: 'PENDING', nextAttemptAt: { lte: new Date() } },
        orderBy: { createdAt: 'asc' },
        take: BATCH_SIZE,
        select: { id: true },
      });
      for (const { id } of due) {
        await this.deliver(id).catch((err) =>
          this.logger.error(`Webhook ${id}: ${err}`),
        );
      }
    } finally {
      this.running = false;
    }
  }

  /** Un intento de envío. Reserva la entrega para que no la mande otro proceso a la vez. */
  async deliver(deliveryId: string) {
    const now = new Date();
    const { count } = await this.prisma.partnerWebhookDelivery.updateMany({
      where: { id: deliveryId, state: 'PENDING', nextAttemptAt: { lte: now } },
      data: {
        attempts: { increment: 1 },
        lastAttemptAt: now,
        nextAttemptAt: new Date(now.getTime() + CLAIM_LEASE_MS),
      },
    });
    if (count === 0) return; // ya entregada, reservada por otro intento o no vence todavía

    const delivery = await this.prisma.partnerWebhookDelivery.findUniqueOrThrow(
      {
        where: { id: deliveryId },
        include: {
          client: { select: { name: true, webhook: true } },
          booking: { select: { externalReference: true } },
        },
      },
    );
    const webhook = delivery.client.webhook;
    const secret = webhook ? this.cipher.decrypt(webhook.secretEnc) : null;

    let result: AttemptResult;
    if (!webhook || !webhook.enabled) {
      result = {
        kind: 'fail',
        error: 'La organización no tiene webhook activo',
      };
    } else if (!secret) {
      result = {
        kind: 'fail',
        error:
          'No se pudo descifrar el secreto del webhook (¿cambió PARTNER_WEBHOOK_KEY?)',
      };
    } else {
      result = await this.send(webhook.url, secret, delivery.payload);
    }

    const attempts = delivery.attempts;
    const canRetry =
      result.kind === 'retry' && attempts <= RETRY_DELAYS_MS.length;
    const finalFail =
      result.kind === 'fail' || (result.kind === 'retry' && !canRetry);

    await this.prisma.partnerWebhookDelivery.update({
      where: { id: deliveryId },
      data: {
        state:
          result.kind === 'delivered'
            ? 'DELIVERED'
            : finalFail
              ? 'FAILED'
              : 'PENDING',
        nextAttemptAt: canRetry
          ? new Date(Date.now() + RETRY_DELAYS_MS[attempts - 1])
          : null,
        deliveredAt: result.kind === 'delivered' ? new Date() : undefined,
        lastStatusCode: result.status ?? null,
        lastResponse: result.response ?? null,
        lastError: result.kind === 'delivered' ? null : result.error,
      },
    });

    const ref = delivery.booking.externalReference ?? delivery.bookingId;
    if (result.kind === 'delivered') {
      this.logger.log(
        `Webhook ${delivery.bookingStatus} de ${ref} entregado a ${delivery.client.name} (${result.status})`,
      );
    } else if (finalFail) {
      this.logger.error(
        `Webhook ${delivery.bookingStatus} de ${ref} a ${delivery.client.name} falló definitivamente: ${result.error}`,
      );
      this.notifyAdminsFailed(
        delivery.client.name,
        ref,
        delivery.bookingId,
        delivery.bookingStatus,
        result.error,
      );
    } else {
      this.logger.warn(
        `Webhook ${delivery.bookingStatus} de ${ref} a ${delivery.client.name}: intento ${attempts} falló (${result.error}), se reintenta`,
      );
    }
  }

  // ─── Internos ───────────────────────────────────────────────────────────────

  private async send(
    url: string,
    secret: string,
    body: string,
  ): Promise<AttemptResult> {
    // Se vuelve a verificar en cada envío: el DNS pudo cambiar desde que se guardó.
    const check = await checkWebhookUrl(url);
    if (!check.ok) {
      return { kind: check.transient ? 'retry' : 'fail', error: check.reason };
    }

    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: webhookHeaders(secret, body),
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const msg =
        err instanceof Error && err.name === 'TimeoutError'
          ? `Sin respuesta en ${REQUEST_TIMEOUT_MS / 1000} s`
          : `Error de red: ${err instanceof Error ? err.message : String(err)}`;
      return { kind: 'retry', error: msg };
    }

    const response = (await res.text().catch(() => '')).slice(
      0,
      MAX_STORED_RESPONSE,
    );
    const status = res.status;
    if (status >= 200 && status < 300) {
      return { kind: 'delivered', status, response };
    }
    const error = `HTTP ${status}${this.errorCode(response)}`;
    // Reintentar ante 429 y 5xx; el resto de 4xx (y redirecciones) va a fallar igual.
    if (status === 429 || status >= 500) {
      return { kind: 'retry', status, response, error };
    }
    return { kind: 'fail', status, response, error };
  }

  private errorCode(response: string) {
    try {
      const body = JSON.parse(response) as { code?: unknown; reason?: unknown };
      const parts = [body.code, body.reason].filter(
        (v): v is string => typeof v === 'string',
      );
      return parts.length ? ` ${parts.join(' / ')}` : '';
    } catch {
      return '';
    }
  }

  private notifyAdminsFailed(
    org: string,
    ref: string,
    bookingId: string,
    status: PartnerBookingStatus,
    error: string,
  ) {
    this.notifications
      .sendToRole('ADMIN', {
        type: NotificationType.GENERIC,
        title: `No se pudo avisar a ${org} un cambio de estado`,
        body: `El webhook ${status} de la solicitud ${ref} no se entregó: ${error}. Revisalo y reintentalo desde el detalle de la organización.`,
        data: {
          partnerBookingId: bookingId,
          url: `${ADMIN_URL}?id=${bookingId}`,
        },
      })
      .catch((err) =>
        this.logger.error(`No se pudo notificar a los admins: ${err}`),
      );
  }

  private async assertClient(clientId: string) {
    const client = await this.prisma.apiClient.findFirst({
      where: { id: clientId, deletedAt: null },
      select: { id: true },
    });
    if (!client) throw new NotFoundException('Cliente de API no encontrado');
  }

  private toConfigView(w: {
    url: string;
    enabled: boolean;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      url: w.url,
      enabled: w.enabled,
      hasSecret: true,
      events: [BOOKING_STATUS_CHANGED],
      createdAt: w.createdAt,
      updatedAt: w.updatedAt,
    };
  }
}
