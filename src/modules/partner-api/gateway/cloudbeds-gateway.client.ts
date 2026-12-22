import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * El gateway corta cada operación a los 120 s y recomienda un timeout de
 * cliente de al menos 150 s (las operaciones se encolan de a una).
 */
const REQUEST_TIMEOUT_MS = 150_000;
const PROPERTIES_TTL_MS = 5 * 60_000;
/** El listado no usa el navegador del gateway: si tarda más, se lo da por caído. */
const PROPERTIES_TIMEOUT_MS = 10_000;
/** Después de una falla, cuánto seguir con el último listado antes de volver a pedirlo. */
const PROPERTIES_RETRY_MS = 30_000;
const CATALOG_TTL_MS = 10 * 60_000;

export interface GatewayProperty {
  code: string;
  name: string;
  currency: string;
  writesEnabled: boolean;
  isDefault: boolean;
  active: boolean;
  /** ID de la propiedad en Cloudbeds. Las versiones viejas del gateway no lo mandan. */
  cloudbedsId?: string;
  cloudbedsUrl?: string | null;
}

export interface GatewayCatalog {
  property: string;
  roomTypes: {
    name: string;
    maxAdults: number;
    maxChildren: number;
    maxGuests: number;
  }[];
  sources: string[];
}

export interface GatewayQuote {
  roomType: string;
  /** Plan cotizado: el gateway lo devuelve solo si se pidió uno. */
  rateId?: string;
  total: number | null;
  currency: string;
}

export interface GatewayReservation {
  reservationId: string;
  reservationNumber: string | null;
  url: string | null;
  quote: GatewayQuote | null;
  reconciled?: boolean;
}

export interface GatewayCancellation {
  reservationId: string;
  status: string;
  cancellationNumber: string | null;
  alreadyCancelled: boolean;
}

export interface GatewayGuest {
  firstName: string;
  lastName: string;
  email: string;
  country: string;
  phone?: string;
}

export interface GatewayBookingInput {
  checkIn: string;
  checkOut: string;
  roomType: string;
  adults: number;
  kids: number;
  source?: string;
  /** rate_id del plan de tarifa; sin él, el gateway usa la tarifa estándar. */
  rateId?: string;
}

/**
 * Error del gateway. `code` es el `error` de su respuesta (NOT_AVAILABLE,
 * RESULT_UNKNOWN, …) o NETWORK si no hubo respuesta.
 */
export class GatewayError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}

/** Errores después de los cuales hay que reintentar (con la misma idempotency-key). */
const RETRYABLE = new Set([
  'NETWORK',
  'IDEMPOTENCY_IN_PROGRESS',
  'RESULT_UNKNOWN',
  'AUTH_REQUIRED',
  'TIMEOUT',
  'INTERNAL',
]);

/** Errores atribuibles al pedido del partner: la reserva se rechaza. */
const PARTNER_ERRORS = new Set([
  'INVALID_INPUT',
  'NOT_AVAILABLE',
  'OCCUPANCY_EXCEEDED',
  'REJECTED',
]);

export function isRetryable(err: GatewayError) {
  return (
    RETRYABLE.has(err.code) ||
    err.status === 429 ||
    // 5xx sin código conocido (p. ej. un proxy caído). UI_CHANGED no se reintenta.
    (err.status >= 500 && err.code !== 'UI_CHANGED')
  );
}

export function isPartnerError(err: GatewayError) {
  return PARTNER_ERRORS.has(err.code);
}

const normalize = (s: string) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase();

const cloudbedsIdOf = (p: GatewayProperty) =>
  p.cloudbedsId ?? p.cloudbedsUrl?.match(/\/connect\/(\d+)/)?.[1];

/**
 * Cliente HTTP del gateway de Cloudbeds (`/v1`). Weflex lo usa como
 * intermediario de la Partner API para crear y cancelar reservas.
 * Si faltan `CLOUDBEDS_GATEWAY_URL` o `CLOUDBEDS_GATEWAY_API_KEY` queda
 * deshabilitado y las reservas siguen el flujo manual.
 */
@Injectable()
export class CloudbedsGatewayClient {
  private readonly logger = new Logger(CloudbedsGatewayClient.name);
  private readonly baseUrl: string;
  private readonly apiKey: string;
  readonly source: string | undefined;
  readonly defaultCountry: string;

  private properties: { at: number; value: GatewayProperty[] } | null = null;
  private readonly catalogs = new Map<
    string,
    { at: number; value: GatewayCatalog }
  >();

  constructor(config: ConfigService) {
    this.baseUrl = (config.get<string>('CLOUDBEDS_GATEWAY_URL') ?? '')
      .trim()
      .replace(/\/+$/, '');
    this.apiKey = (
      config.get<string>('CLOUDBEDS_GATEWAY_API_KEY') ?? ''
    ).trim();
    this.source =
      (config.get<string>('CLOUDBEDS_GATEWAY_SOURCE') ?? '').trim() ||
      undefined;
    this.defaultCountry =
      (config.get<string>('CLOUDBEDS_GATEWAY_DEFAULT_COUNTRY') ?? '').trim() ||
      'Argentina';
  }

  get enabled() {
    return !!this.baseUrl && !!this.apiKey;
  }

  /**
   * Código de la propiedad del gateway que corresponde a una propiedad de
   * Weflex. Se cruza por el ID de Cloudbeds: el `cloudbedsWidgetPropertyId`
   * de Weflex es el `cloudbedsId` del gateway (o, si no viene, el número de
   * `cloudbedsUrl`: `…/connect/179484`). null si no está, está inactiva o es de solo lectura.
   */
  async resolvePropertyCode(
    cloudbedsPropertyId: string,
  ): Promise<string | null> {
    const id = cloudbedsPropertyId.trim();
    const match = (await this.listProperties()).find(
      (p) => p.active && cloudbedsIdOf(p) === id,
    );
    return match?.writesEnabled ? match.code : null;
  }

  /**
   * Propiedades activas del gateway, con su ID de Cloudbeds: son las que se
   * ofrecen a los partners. Si el gateway no responde devuelve el último
   * listado conocido; si no hay ninguno, lanza el error.
   */
  async activeProperties() {
    return (await this.listProperties()).flatMap((p) => {
      const cloudbedsId = cloudbedsIdOf(p);
      return p.active && cloudbedsId
        ? [{ cloudbedsId, name: p.name, currency: p.currency }]
        : [];
    });
  }

  /** Nombre exacto de la categoría en el gateway (ignora mayúsculas y acentos). */
  async resolveRoomType(code: string, roomName: string) {
    const catalog = await this.catalog(code);
    const wanted = normalize(roomName);
    const found = catalog.roomTypes.find((r) => normalize(r.name) === wanted);
    return {
      name: found?.name ?? null,
      available: catalog.roomTypes.map((r) => r.name),
    };
  }

  quote(code: string, input: GatewayBookingInput) {
    const qs = new URLSearchParams({
      checkIn: input.checkIn,
      checkOut: input.checkOut,
      roomType: input.roomType,
      adults: String(input.adults),
      kids: String(input.kids),
    });
    if (input.source) qs.set('source', input.source);
    if (input.rateId) qs.set('rateId', input.rateId);
    return this.request<GatewayQuote>(
      'GET',
      `${this.propertyPath(code)}/quote?${qs.toString()}`,
    );
  }

  /** Crea la reserva; Cloudbeds le manda la confirmación al huésped. Reintentar siempre con la misma `idempotencyKey`. */
  createReservation(
    code: string,
    idempotencyKey: string,
    input: GatewayBookingInput & { guest: GatewayGuest },
  ) {
    return this.request<GatewayReservation>(
      'POST',
      `${this.propertyPath(code)}/reservations`,
      { ...input, sendConfirmationEmail: true },
      { 'idempotency-key': idempotencyKey },
    );
  }

  /** Cancela la reserva; Cloudbeds le avisa al huésped. Es seguro reintentar (`alreadyCancelled: true`). */
  cancelReservation(code: string, reservationId: string) {
    return this.request<GatewayCancellation>(
      'POST',
      `${this.propertyPath(code)}/reservations/${encodeURIComponent(reservationId)}/cancel`,
      { sendEmail: true },
    );
  }

  // ─── Internos ───────────────────────────────────────────────────────────────

  private async listProperties() {
    if (
      this.properties &&
      Date.now() - this.properties.at < PROPERTIES_TTL_MS
    ) {
      return this.properties.value;
    }
    try {
      const res = await this.request<{ properties: GatewayProperty[] }>(
        'GET',
        '/v1/properties',
        undefined,
        {},
        PROPERTIES_TIMEOUT_MS,
      );
      // Sin `properties` no es el listado (un proxy, p. ej.): no darlas todas de baja.
      if (!Array.isArray(res?.properties)) {
        throw new GatewayError(
          502,
          'INVALID_RESPONSE',
          'El gateway no devolvió el listado de propiedades',
        );
      }
      this.properties = { at: Date.now(), value: res.properties };
    } catch (err) {
      if (!this.properties) throw err;
      this.logger.warn(
        `No se pudo actualizar el listado de propiedades; se usa el último conocido: ${err}`,
      );
      this.properties.at = Date.now() - PROPERTIES_TTL_MS + PROPERTIES_RETRY_MS;
    }
    return this.properties.value;
  }

  private async catalog(code: string) {
    const cached = this.catalogs.get(code);
    if (cached && Date.now() - cached.at < CATALOG_TTL_MS) return cached.value;
    const value = await this.request<GatewayCatalog>(
      'GET',
      `${this.propertyPath(code)}/catalog`,
    );
    this.catalogs.set(code, { at: Date.now(), value });
    return value;
  }

  private propertyPath(code: string) {
    return `/v1/properties/${encodeURIComponent(code)}`;
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    if (!this.enabled) {
      throw new GatewayError(0, 'DISABLED', 'El gateway no está configurado');
    }
    const started = Date.now();
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          'x-api-key': this.apiKey,
          accept: 'application/json',
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...headers,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      const timeout =
        err instanceof Error &&
        (err.name === 'TimeoutError' || err.name === 'AbortError');
      throw new GatewayError(
        0,
        timeout ? 'TIMEOUT' : 'NETWORK',
        timeout
          ? 'El gateway no respondió a tiempo'
          : `No se pudo conectar con el gateway: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      // respuesta no JSON (proxy, HTML de error): se informa como texto
    }
    this.logger.log(
      `${method} ${path.split('?')[0]} → ${res.status} (${Date.now() - started} ms)`,
    );

    if (!res.ok) {
      const data = (json ?? {}) as { error?: string; message?: string };
      throw new GatewayError(
        res.status,
        data.error ?? `HTTP_${res.status}`,
        data.message ?? (text.slice(0, 300) || res.statusText),
      );
    }
    return json as T;
  }
}
