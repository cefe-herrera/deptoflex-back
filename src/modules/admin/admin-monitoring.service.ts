import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { isParkingOnlyRoom } from '../cloudbeds/cloudbeds.service';
import { MonitoringPeriod } from './dto/admin-monitoring-query.dto';

const TIMEZONE = 'America/Argentina/Buenos_Aires';

/** Llamadas a Cloudbeds por hora a partir de las cuales se avisa: su firewall bloquea por volumen. */
const HOURLY_CALLS_WARN = Number(
  process.env.MONITORING_CLOUDBEDS_HOURLY_WARN ?? 1000,
);
/** Tasa de error de la última hora a partir de la cual se avisa. */
const ERROR_RATE_WARN = 0.2;
/** Mínimo de llamadas en la última hora para que la tasa de error sea significativa. */
const ERROR_RATE_MIN_CALLS = 10;
/** Últimas búsquedas que se miran para detectar un corte total. */
const STREAK_WINDOW = 10;
/** Mínimo de búsquedas fallidas seguidas para darlo por corte. */
const STREAK_MIN = 3;
/** Noches hacia adelante en las que se buscan anomalías de disponibilidad. */
const ANOMALY_NIGHTS = 7;
/** Intentos a partir de los cuales una operación pendiente se considera trabada. */
const STUCK_ATTEMPTS = 3;

export type IssueSeverity = 'critical' | 'warning';

export interface MonitoringIssue {
  code: string;
  severity: IssueSeverity;
  title: string;
  detail: string;
}

export type AvailabilityAnomalyKind = 'NO_ROOMS' | 'ONLY_PARKING';

export interface AvailabilityAnomaly {
  propertyId: string;
  propertyName: string;
  /** YYYY-MM-DD */
  checkin: string;
  totalAvailable: number;
  kind: AvailabilityAnomalyKind;
  capturedAt: string;
}

export interface RecentSearch {
  success: boolean;
  httpStatus: number | null;
  createdAt: Date;
}

export interface IssueInputs {
  /** Últimas búsquedas de disponibilidad, la más reciente primero. */
  recentSearches: RecentSearch[];
  lastHour: { calls: number; failed: number };
  rateLimited: number;
  peakHour: { calls: number; hour: string | null };
  tonight: string;
  anomalies: AvailabilityAnomaly[];
  gatewayFailed: number;
  gatewayStuck: number;
  webhooksFailed: number;
  webhooksStuck: number;
  hourlyCallsWarn?: number;
}

const plural = (n: number, one: string, many: string) =>
  n === 1 ? `${n} ${one}` : `${n} ${many}`;

/**
 * Traduce las métricas a problemas concretos. Función pura: toda la lógica de
 * "qué es un problema" vive acá, separada de las consultas.
 */
export function deriveIssues(input: IssueInputs): MonitoringIssue[] {
  const issues: MonitoringIssue[] = [];

  // Corte total: las últimas búsquedas fallaron todas.
  let streak = 0;
  for (const s of input.recentSearches) {
    if (s.success) break;
    streak += 1;
  }
  const outage = streak >= STREAK_MIN && streak === input.recentSearches.length;
  if (outage || streak >= STREAK_WINDOW) {
    const failed = input.recentSearches.slice(0, streak);
    const blocked = failed.filter((s) => s.httpStatus === 403).length;
    const since = failed[failed.length - 1].createdAt.toISOString();
    if (blocked > failed.length / 2) {
      issues.push({
        code: 'CLOUDBEDS_BLOCKED',
        severity: 'critical',
        title: 'Cloudbeds está bloqueando las consultas (403)',
        detail:
          `Las últimas ${streak} búsquedas de disponibilidad fueron rechazadas por el firewall de Cloudbeds desde ${since}. ` +
          'Suele pasar por exceso de consultas desde la misma IP. Mientras dure, se muestra disponibilidad vieja o ninguna.',
      });
    } else {
      issues.push({
        code: 'CLOUDBEDS_DOWN',
        severity: 'critical',
        title: 'Cloudbeds no está respondiendo',
        detail: `Las últimas ${streak} búsquedas de disponibilidad fallaron desde ${since}. Se está mostrando disponibilidad vieja o ninguna.`,
      });
    }
  } else if (
    input.lastHour.calls >= ERROR_RATE_MIN_CALLS &&
    input.lastHour.failed / input.lastHour.calls > ERROR_RATE_WARN
  ) {
    const pct = Math.round(
      (input.lastHour.failed / input.lastHour.calls) * 100,
    );
    issues.push({
      code: 'CLOUDBEDS_ERROR_RATE',
      severity: 'warning',
      title: `${pct}% de las llamadas a Cloudbeds fallaron en la última hora`,
      detail: `${input.lastHour.failed} de ${input.lastHour.calls} llamadas con error.`,
    });
  }

  if (input.rateLimited > 0) {
    issues.push({
      code: 'CLOUDBEDS_RATE_LIMITED',
      severity: 'warning',
      title: 'Cloudbeds limitó la cantidad de consultas (429)',
      detail: `${plural(input.rateLimited, 'llamada rechazada', 'llamadas rechazadas')} por exceso de consultas en el período.`,
    });
  }

  const warnAt = input.hourlyCallsWarn ?? HOURLY_CALLS_WARN;
  if (input.peakHour.calls > warnAt) {
    issues.push({
      code: 'CLOUDBEDS_HIGH_VOLUME',
      severity: 'warning',
      title: 'Volumen alto de consultas a Cloudbeds',
      detail:
        `Pico de ${input.peakHour.calls} llamadas en una hora` +
        (input.peakHour.hour ? ` (${input.peakHour.hour})` : '') +
        `, por encima del umbral de ${warnAt}. Un volumen sostenido puede terminar en un bloqueo.`,
    });
  }

  const tonight = input.anomalies.filter((a) => a.checkin === input.tonight);
  if (tonight.length > 0) {
    const names = tonight.map((a) => a.propertyName).join(', ');
    issues.push({
      code: 'AVAILABILITY_WITHOUT_LODGING',
      severity: 'warning',
      title: `${plural(tonight.length, 'propiedad informa', 'propiedades informan')} disponibilidad esta noche sin alojamiento para reservar`,
      detail:
        `Cloudbeds devuelve unidades disponibles pero ningún departamento (solo cocheras o nada): ${names}. ` +
        'Suele ser una estadía mínima o restricción cargada en Cloudbeds. Las tarjetas quedan sin foto ni precio de alojamiento.',
    });
  }

  if (input.gatewayFailed > 0) {
    issues.push({
      code: 'GATEWAY_BOOKINGS_FAILED',
      severity: 'critical',
      title: `${plural(input.gatewayFailed, 'reserva de partner no se pudo', 'reservas de partners no se pudieron')} procesar en Cloudbeds`,
      detail:
        'El gateway dejó de reintentar. Hay que crearlas o cancelarlas a mano desde Reservas API.',
    });
  }
  if (input.gatewayStuck > 0) {
    issues.push({
      code: 'GATEWAY_BOOKINGS_STUCK',
      severity: 'warning',
      title: `${plural(input.gatewayStuck, 'reserva de partner sigue', 'reservas de partners siguen')} reintentando contra el gateway`,
      detail: `Llevan ${STUCK_ATTEMPTS} intentos o más sin éxito.`,
    });
  }
  if (input.webhooksFailed > 0) {
    issues.push({
      code: 'WEBHOOKS_FAILED',
      severity: 'warning',
      title: `${plural(input.webhooksFailed, 'aviso a partners no se entregó', 'avisos a partners no se entregaron')}`,
      detail:
        'El webhook del partner rechazó el evento y se agotaron los reintentos.',
    });
  }
  if (input.webhooksStuck > 0) {
    issues.push({
      code: 'WEBHOOKS_STUCK',
      severity: 'warning',
      title: `${plural(input.webhooksStuck, 'aviso a partners sigue', 'avisos a partners siguen')} reintentando`,
      detail: `Llevan ${STUCK_ATTEMPTS} intentos o más sin que el partner responda bien.`,
    });
  }

  const order: Record<IssueSeverity, number> = { critical: 0, warning: 1 };
  return issues.sort((a, b) => order[a.severity] - order[b.severity]);
}

/** Clasifica una respuesta de disponibilidad: null si ofrece algún alojamiento. */
export function classifyAvailability(
  totalAvailable: number,
  rooms: Array<{ name?: string | null; title?: string | null }>,
): AvailabilityAnomalyKind | null {
  if (totalAvailable <= 0) return null;
  if (rooms.length === 0) return 'NO_ROOMS';
  const lodging = rooms.some(
    (r) => !isParkingOnlyRoom({ name: r.name ?? '', title: r.title ?? '' }),
  );
  return lodging ? null : 'ONLY_PARKING';
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const rate = (failed: number, calls: number) =>
  calls > 0 ? failed / calls : null;

@Injectable()
export class AdminMonitoringService {
  constructor(private readonly prisma: PrismaService) {}

  async getMonitoring(period: MonitoringPeriod = MonitoringPeriod['24h']) {
    const hours = period === MonitoringPeriod['7d'] ? 24 * 7 : 24;
    const since = new Date(Date.now() - hours * 3_600_000);
    const lastHourSince = new Date(Date.now() - 3_600_000);
    // 24 h se grafica por hora; 7 días, por día.
    const bucket =
      period === MonitoringPeriod['7d']
        ? Prisma.sql`'day'`
        : Prisma.sql`'hour'`;

    const [
      totalsRows,
      byType,
      errors,
      timeline,
      peakRows,
      lastHourRows,
      lastRows,
      recentSearches,
      properties,
      anomalyRows,
      todayRows,
      gatewayFailed,
      gatewayStuck,
      webhooksFailed,
      webhooksStuck,
      gatewayItems,
      webhookItems,
    ] = await Promise.all([
      this.prisma.$queryRaw<
        {
          calls: number;
          failed: number;
          blocked: number;
          rate_limited: number;
          no_response: number;
          avg_ms: number | null;
          p95_ms: number | null;
        }[]
      >`
        SELECT
          COUNT(*)::int                                            AS calls,
          COUNT(*) FILTER (WHERE NOT success)::int                 AS failed,
          COUNT(*) FILTER (WHERE http_status = 403)::int           AS blocked,
          COUNT(*) FILTER (WHERE http_status = 429)::int           AS rate_limited,
          COUNT(*) FILTER (WHERE NOT success AND http_status IS NULL)::int AS no_response,
          AVG(duration_ms)::float                                  AS avg_ms,
          PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms)::float AS p95_ms
        FROM external_requests
        WHERE created_at >= ${since}
      `,
      this.prisma.$queryRaw<
        { type: string; calls: number; failed: number; avg_ms: number | null }[]
      >`
        SELECT type::text AS type,
               COUNT(*)::int AS calls,
               COUNT(*) FILTER (WHERE NOT success)::int AS failed,
               AVG(duration_ms)::float AS avg_ms
        FROM external_requests
        WHERE created_at >= ${since}
        GROUP BY 1
        ORDER BY 2 DESC
      `,
      this.prisma.$queryRaw<
        {
          type: string;
          http_status: number | null;
          count: number;
          last_at: Date;
          message: string | null;
        }[]
      >`
        SELECT type::text AS type,
               http_status,
               COUNT(*)::int AS count,
               MAX(created_at) AS last_at,
               MAX(LEFT(error_message, 200)) AS message
        FROM external_requests
        WHERE created_at >= ${since} AND NOT success
        GROUP BY 1, 2
        ORDER BY 3 DESC
        LIMIT 20
      `,
      this.prisma.$queryRaw<{ bucket: Date; calls: number; failed: number }[]>`
        SELECT date_trunc(${bucket}, created_at AT TIME ZONE ${TIMEZONE}) AS bucket,
               COUNT(*)::int AS calls,
               COUNT(*) FILTER (WHERE NOT success)::int AS failed
        FROM external_requests
        WHERE created_at >= ${since}
        GROUP BY 1
        ORDER BY 1
      `,
      this.prisma.$queryRaw<{ hour: Date; calls: number }[]>`
        SELECT date_trunc('hour', created_at AT TIME ZONE ${TIMEZONE}) AS hour,
               COUNT(*)::int AS calls
        FROM external_requests
        WHERE created_at >= ${since}
        GROUP BY 1
        ORDER BY 2 DESC
        LIMIT 1
      `,
      this.prisma.$queryRaw<{ calls: number; failed: number }[]>`
        SELECT COUNT(*)::int AS calls,
               COUNT(*) FILTER (WHERE NOT success)::int AS failed
        FROM external_requests
        WHERE created_at >= ${lastHourSince}
      `,
      // Sin filtro de período: "última vez que anduvo" tiene que verse aunque sea vieja.
      this.prisma.$queryRaw<
        {
          last_call: Date | null;
          last_success: Date | null;
          last_failure: Date | null;
        }[]
      >`
        SELECT
          (SELECT created_at FROM external_requests ORDER BY created_at DESC LIMIT 1) AS last_call,
          (SELECT created_at FROM external_requests WHERE success ORDER BY created_at DESC LIMIT 1) AS last_success,
          (SELECT created_at FROM external_requests WHERE NOT success ORDER BY created_at DESC LIMIT 1) AS last_failure
      `,
      this.prisma.externalRequest.findMany({
        where: { type: 'ROOM' },
        orderBy: { createdAt: 'desc' },
        take: STREAK_WINDOW,
        select: { success: true, httpStatus: true, createdAt: true },
      }),
      this.prisma.$queryRaw<
        {
          property_id: string;
          name: string;
          calls: number;
          failed: number;
          last_success: Date | null;
          last_failure: Date | null;
        }[]
      >`
        SELECT p.id AS property_id,
               p.name,
               COUNT(e.id)::int AS calls,
               COUNT(e.id) FILTER (WHERE NOT e.success)::int AS failed,
               MAX(e.created_at) FILTER (WHERE e.success) AS last_success,
               MAX(e.created_at) FILTER (WHERE NOT e.success) AS last_failure
        FROM properties p
        LEFT JOIN external_requests e
          ON e.property_id = p.id AND e.type = 'ROOM' AND e.created_at >= ${since}
        WHERE p.deleted_at IS NULL
          AND p.status = 'ACTIVE'
          AND p.cloudbeds_widget_property_id IS NOT NULL
        GROUP BY p.id, p.name
        ORDER BY p.name
      `,
      // Última respuesta guardada por propiedad y noche (estadías de 1 noche),
      // para las próximas noches: detecta "hay disponibilidad pero no hay qué reservar".
      this.prisma.$queryRaw<
        {
          property_id: string;
          name: string;
          checkin: string;
          total_available: number;
          captured_at: Date;
          rooms: Array<{ name: string | null; title: string | null }> | null;
        }[]
      >`
        SELECT DISTINCT ON (s.property_id, s.checkin)
               s.property_id,
               p.name,
               s.checkin::text AS checkin,
               s.total_available,
               s.created_at AS captured_at,
               (SELECT jsonb_agg(jsonb_build_object('name', r->>'name', 'title', r->>'title'))
                  FROM jsonb_array_elements(
                    CASE WHEN jsonb_typeof(s.normalized_response_json->'rooms') = 'array'
                         THEN s.normalized_response_json->'rooms' ELSE '[]'::jsonb END
                  ) r) AS rooms
        FROM availability_snapshots s
        JOIN properties p ON p.id = s.property_id
        WHERE p.deleted_at IS NULL
          AND p.status = 'ACTIVE'
          AND s.checkout = s.checkin + 1
          AND s.checkin >= (now() AT TIME ZONE ${TIMEZONE})::date
          AND s.checkin < (now() AT TIME ZONE ${TIMEZONE})::date + ${ANOMALY_NIGHTS}::int
        ORDER BY s.property_id, s.checkin, s.created_at DESC
      `,
      this.prisma.$queryRaw<{ today: string }[]>`
        SELECT ((now() AT TIME ZONE ${TIMEZONE})::date)::text AS today
      `,
      this.prisma.partnerBookingRequest.count({
        where: { gatewayState: 'FAILED' },
      }),
      this.prisma.partnerBookingRequest.count({
        where: {
          gatewayState: { in: ['CREATE', 'CANCEL'] },
          gatewayAttempts: { gte: STUCK_ATTEMPTS },
        },
      }),
      this.prisma.partnerWebhookDelivery.count({
        where: { state: 'FAILED', createdAt: { gte: since } },
      }),
      this.prisma.partnerWebhookDelivery.count({
        where: { state: 'PENDING', attempts: { gte: STUCK_ATTEMPTS } },
      }),
      this.prisma.partnerBookingRequest.findMany({
        where: {
          OR: [
            { gatewayState: 'FAILED' },
            {
              gatewayState: { in: ['CREATE', 'CANCEL'] },
              gatewayAttempts: { gte: STUCK_ATTEMPTS },
            },
          ],
        },
        orderBy: { updatedAt: 'desc' },
        take: 20,
        select: {
          id: true,
          gatewayState: true,
          gatewayAttempts: true,
          gatewayLastError: true,
          checkin: true,
          updatedAt: true,
          client: { select: { name: true } },
          property: { select: { name: true } },
        },
      }),
      this.prisma.partnerWebhookDelivery.findMany({
        where: {
          OR: [
            { state: 'FAILED', createdAt: { gte: since } },
            { state: 'PENDING', attempts: { gte: STUCK_ATTEMPTS } },
          ],
        },
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: {
          id: true,
          state: true,
          attempts: true,
          lastStatusCode: true,
          lastError: true,
          lastAttemptAt: true,
          bookingId: true,
          client: { select: { name: true } },
        },
      }),
    ]);

    const totals = totalsRows[0];
    const lastHour = lastHourRows[0] ?? { calls: 0, failed: 0 };
    const last = lastRows[0];
    const today = todayRows[0].today;
    const peak = peakRows[0];

    const anomalies: AvailabilityAnomaly[] = [];
    for (const row of anomalyRows) {
      const kind = classifyAvailability(row.total_available, row.rooms ?? []);
      if (!kind) continue;
      anomalies.push({
        propertyId: row.property_id,
        propertyName: row.name,
        checkin: row.checkin,
        totalAvailable: row.total_available,
        kind,
        capturedAt: row.captured_at.toISOString(),
      });
    }
    anomalies.sort(
      (a, b) =>
        a.checkin.localeCompare(b.checkin) ||
        a.propertyName.localeCompare(b.propertyName),
    );

    const issues = deriveIssues({
      recentSearches,
      lastHour,
      rateLimited: totals.rate_limited,
      peakHour: {
        calls: peak?.calls ?? 0,
        hour: peak ? this.formatHour(peak.hour) : null,
      },
      tonight: today,
      anomalies,
      gatewayFailed,
      gatewayStuck,
      webhooksFailed,
      webhooksStuck,
    });

    return {
      generatedAt: new Date().toISOString(),
      period,
      timezone: TIMEZONE,
      today,
      issues,
      cloudbeds: {
        totals: {
          calls: totals.calls,
          failed: totals.failed,
          errorRate: rate(totals.failed, totals.calls),
          blocked: totals.blocked,
          rateLimited: totals.rate_limited,
          noResponse: totals.no_response,
          avgDurationMs:
            totals.avg_ms == null ? null : Math.round(totals.avg_ms),
          p95DurationMs:
            totals.p95_ms == null ? null : Math.round(totals.p95_ms),
        },
        lastHour: {
          ...lastHour,
          errorRate: rate(lastHour.failed, lastHour.calls),
        },
        peakHour: {
          calls: peak?.calls ?? 0,
          hour: peak ? this.localIso(peak.hour) : null,
        },
        hourlyCallsWarn: HOURLY_CALLS_WARN,
        lastCallAt: iso(last?.last_call),
        lastSuccessAt: iso(last?.last_success),
        lastFailureAt: iso(last?.last_failure),
        byType: byType.map((t) => ({
          type: t.type,
          calls: t.calls,
          failed: t.failed,
          avgDurationMs: t.avg_ms == null ? null : Math.round(t.avg_ms),
        })),
        errors: errors.map((e) => ({
          type: e.type,
          httpStatus: e.http_status,
          count: e.count,
          lastAt: e.last_at.toISOString(),
          message: e.message,
        })),
        timeline: {
          granularity: period === MonitoringPeriod['7d'] ? 'day' : 'hour',
          buckets: timeline.map((b) => ({
            bucket: this.localIso(b.bucket),
            calls: b.calls,
            failed: b.failed,
          })),
        },
        properties: properties.map((p) => ({
          propertyId: p.property_id,
          name: p.name,
          calls: p.calls,
          failed: p.failed,
          lastSuccessAt: iso(p.last_success),
          lastFailureAt: iso(p.last_failure),
        })),
      },
      availability: { nights: ANOMALY_NIGHTS, anomalies },
      partner: {
        gatewayFailed,
        gatewayStuck,
        webhooksFailed,
        webhooksStuck,
        bookings: gatewayItems.map((b) => ({
          id: b.id,
          state: b.gatewayState,
          attempts: b.gatewayAttempts,
          lastError: b.gatewayLastError,
          checkin: b.checkin.toISOString().slice(0, 10),
          clientName: b.client?.name ?? null,
          propertyName: b.property?.name ?? null,
          updatedAt: b.updatedAt.toISOString(),
        })),
        webhooks: webhookItems.map((w) => ({
          id: w.id,
          state: w.state,
          attempts: w.attempts,
          lastStatusCode: w.lastStatusCode,
          lastError: w.lastError,
          lastAttemptAt: iso(w.lastAttemptAt),
          bookingId: w.bookingId,
          clientName: w.client?.name ?? null,
        })),
      },
    };
  }

  /**
   * `date_trunc(... AT TIME ZONE tz)` devuelve un timestamp sin zona que el
   * driver lee como UTC: sus componentes UTC ya son la hora local de Argentina.
   */
  private localIso(d: Date): string {
    return d.toISOString().slice(0, 19);
  }

  private formatHour(d: Date): string {
    const s = this.localIso(d);
    return `${s.slice(8, 10)}/${s.slice(5, 7)} ${s.slice(11, 13)} h`;
  }
}
