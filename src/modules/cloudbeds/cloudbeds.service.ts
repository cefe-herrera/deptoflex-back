import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AvailabilityCacheService } from './availability-cache.service';
import { AvailabilitySnapshotsService } from './availability-snapshots.service';
import { SearchAvailabilityDto } from './dto/search-availability.dto';
import {
  BOOKING_PROVIDER,
  type AvailabilityResult,
  type AvailableRoom,
  type BookingProvider,
  type CalculateTotalsResult,
  type PrepareBookingResult,
} from './providers/booking-provider.interface';
import { CalculateTotalsDto } from './dto/calculate-totals.dto';
import { PrepareBookingDto } from './dto/prepare-booking.dto';
import type { ExternalRequestLogContext } from './external-request.types';

/** Estado de una cotización del carrito (compartida entre búsquedas concurrentes). */
interface QuoteEntry {
  promise: Promise<CalculateTotalsResult | null>;
  /** true cuando el carrito ya respondió (bien o mal). */
  settled: boolean;
  result: CalculateTotalsResult | null;
  expiresAt: number;
}

const PARKING_NAME_PATTERN = /\b(cocheras?|estacionamientos?|garages?|parking|box(es)?)\b/i;
const LODGING_NAME_PATTERN =
  /\b(depto|departamento|mono\s*ambiente|ambientes?|amb|studio|suite|habitaci[oó]n|dormitorio|loft|casa)\b/i;

/**
 * Habitación que es sólo una cochera, según su nombre (mismo criterio que el
 * front, que las saca de los resultados de alojamiento). No vale la pena
 * gastar cupo del carrito en cotizarlas.
 */
export function isParkingOnlyRoom(room: Pick<AvailableRoom, 'name' | 'title'>): boolean {
  const text = [room.name, room.title].filter(Boolean).join(' ');
  return PARKING_NAME_PATTERN.test(text) && !LODGING_NAME_PATTERN.test(text);
}

/**
 * Precio de la estadía para una unidad del plan, según el carrito de Cloudbeds
 * (`calculateTotals`) con la ocupación de la búsqueda.
 */
export interface RoomStayPrice {
  /** FINAL: `finalAmount` confirmado por el carrito. SUBTOTAL: sólo hay subtotal. */
  priceStatus: 'FINAL' | 'SUBTOTAL';
  /** Subtotal + impuestos y tasas cobrados aparte. null si no se pudo confirmar. */
  finalAmount: number | null;
  /** Impuestos + tasas que el carrito suma al subtotal. null si no se pudo confirmar. */
  taxesAndFeesAmount: number | null;
  /** Desglose por impuesto/tasa tal como lo devuelve Cloudbeds. */
  taxesAndFees: Array<{ name: string; amount: number }>;
}

export interface EnrichedRoom extends AvailableRoom, RoomStayPrice {
  /** Local Units that match this Cloudbeds room_type. */
  localUnits: Array<{
    id: string;
    name: string;
    description: string | null;
    bedrooms: number;
    bathrooms: number;
    maxOccupancy: number;
  }>;
}

export interface SearchAvailabilityOptions {
  /**
   * Esperar a todas las cotizaciones del carrito antes de responder (clientes
   * máquina como la Partner API, que no pueden volver a consultar). Por
   * defecto la búsqueda responde enseguida y marca `meta.quotesPending`.
   */
  waitForQuotes?: boolean;
}

export interface EnrichedAvailabilityResult {
  propertyId: string;
  propertyName: string;
  propertyExternalId: string;
  checkin: string;
  checkout: string;
  currencyCode: string;
  lang: string;
  totalAvailable: number;
  rooms: EnrichedRoom[];
  meta?: Record<string, unknown>;
}

@Injectable()
export class CloudbedsService {
  private readonly logger = new Logger(CloudbedsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: AvailabilityCacheService,
    private readonly snapshots: AvailabilitySnapshotsService,
    @Inject(BOOKING_PROVIDER) private readonly provider: BookingProvider,
  ) {}

  /** Búsquedas a Cloudbeds en curso por clave de caché (dedup de concurrentes). */
  private readonly inflightSearches = new Map<string, Promise<AvailabilityResult>>();

  /**
   * Ventana en la que un resultado vencido se sirve igual mientras se refresca
   * en segundo plano (stale-while-revalidate). Evita que el primer usuario
   * después del TTL pague la ida a Cloudbeds.
   */
  private readonly staleServeMs = Number(
    process.env.CLOUDBEDS_CACHE_STALE_SERVE_MS ?? 30 * 60 * 1000,
  );

  async searchAvailability(
    dto: SearchAvailabilityDto,
    logContext?: ExternalRequestLogContext,
    options: SearchAvailabilityOptions = {},
  ): Promise<EnrichedAvailabilityResult> {
    const currencyCode = (dto.currencyCode ?? 'ARS').toUpperCase();
    const lang = (dto.lang ?? 'es').toLowerCase();

    this.assertDatesValid(dto.checkin, dto.checkout);

    const property = await this.prisma.property.findFirst({
      where: { cloudbedsWidgetPropertyId: dto.propertyId, deletedAt: null },
    });
    if (!property) throw new NotFoundException('Property not found');
    const widgetPropertyId = property.cloudbedsWidgetPropertyId;
    if (!widgetPropertyId) {
      throw new BadRequestException('Property has no Cloudbeds widget mapping');
    }

    const cacheKey = this.cache.buildKey({
      propertyId: widgetPropertyId,
      checkin: dto.checkin,
      checkout: dto.checkout,
      currencyCode,
      lang,
    });

    const cached = this.cache.get(cacheKey);
    if (cached) {
      this.logger.debug(`Availability cache hit for property ${property.id}`);
      return this.buildEnrichedResponse(property, dto, cached, { fromCache: true }, options);
    }

    // Stale-while-revalidate: si hay un resultado vencido hace poco se responde
    // con ese y se refresca en segundo plano para la próxima búsqueda.
    const recentlyExpired = this.cache.getStale(cacheKey, this.staleServeMs);
    if (recentlyExpired) {
      this.logger.debug(
        `Availability cache stale for property ${property.id}; serving it and revalidating`,
      );
      void this.fetchAndCache(cacheKey, property.id, widgetPropertyId, dto, currencyCode, lang, logContext)
        .catch((err) => {
          this.logger.warn(
            `Background revalidation failed for property ${property.id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        });
      return this.buildEnrichedResponse(
        property,
        dto,
        recentlyExpired,
        { fromCache: true, revalidating: true },
        options,
      );
    }

    this.logger.log(`Searching availability for property ${property.id}`);

    let result: AvailabilityResult;
    try {
      result = await this.fetchAndCache(
        cacheKey, property.id, widgetPropertyId, dto, currencyCode, lang, logContext,
      );
    } catch (err) {
      const staleCache = this.cache.getStale(cacheKey);
      if (staleCache) {
        this.logger.warn(
          `Cloudbeds unavailable for property ${property.id}; serving stale cache`,
        );
        return this.buildEnrichedResponse(
          property, dto, staleCache, { fromCache: true, stale: true }, options,
        );
      }

      const snapshot = await this.snapshots.findLatestForSearch({
        propertyId: property.id,
        checkin: dto.checkin,
        checkout: dto.checkout,
        currencyCode,
        lang,
      });
      if (snapshot) {
        this.logger.warn(
          `Cloudbeds unavailable for property ${property.id}; serving latest snapshot`,
        );
        return this.buildEnrichedResponse(
          property, dto, snapshot, { fromSnapshot: true, stale: true }, options,
        );
      }

      throw err instanceof ServiceUnavailableException
        ? err
        : new ServiceUnavailableException('Booking engine unreachable');
    }

    return this.buildEnrichedResponse(property, dto, result, undefined, options);
  }

  /**
   * Consulta Cloudbeds, guarda en caché y registra el snapshot. Si ya hay una
   * búsqueda idéntica en curso se reutiliza su promesa en vez de duplicar la
   * llamada (dos usuarios buscando lo mismo a la vez, o la revalidación en
   * segundo plano mientras llega otra búsqueda).
   */
  private fetchAndCache(
    cacheKey: string,
    propertyId: string,
    widgetPropertyId: string,
    dto: SearchAvailabilityDto,
    currencyCode: string,
    lang: string,
    logContext?: ExternalRequestLogContext,
  ): Promise<AvailabilityResult> {
    const inflight = this.inflightSearches.get(cacheKey);
    if (inflight) return inflight;

    const run = (async () => {
      const result = await this.provider.searchAvailability({
        propertyExternalId: widgetPropertyId,
        checkin: dto.checkin,
        checkout: dto.checkout,
        currencyCode,
        lang,
        adults: dto.adults,
        children: dto.children,
        logContext: { ...logContext, propertyId },
      });
      this.cache.set(cacheKey, result);
      void this.snapshots.record({
        propertyId,
        checkin: dto.checkin,
        checkout: dto.checkout,
        currencyCode,
        lang,
        result,
      });
      return result;
    })();

    this.inflightSearches.set(cacheKey, run);
    void run
      .finally(() => this.inflightSearches.delete(cacheKey))
      .catch(() => undefined);
    return run;
  }

  private async buildEnrichedResponse(
    property: { id: string; name: string; cloudbedsWidgetPropertyId: string | null },
    dto: SearchAvailabilityDto,
    result: AvailabilityResult,
    metaExtra?: Record<string, unknown>,
    options: SearchAvailabilityOptions = {},
  ): Promise<EnrichedAvailabilityResult> {
    const currencyCode = (dto.currencyCode ?? 'ARS').toUpperCase();
    const lang = (dto.lang ?? 'es').toLowerCase();
    const withUnits = await this.enrichWithLocalUnits(property.id, result.rooms);
    // Si Cloudbeds no respondió la búsqueda (stale/snapshot) no intentamos el
    // carrito: el precio queda como subtotal.
    const skipQuotes = metaExtra?.stale === true;
    const { rooms: enrichedRooms, quotesPending } = await this.attachStayPrices(
      property.cloudbedsWidgetPropertyId,
      dto,
      withUnits,
      skipQuotes,
      options.waitForQuotes === true,
    );

    return {
      propertyId: property.id,
      propertyName: property.name,
      propertyExternalId: result.propertyExternalId,
      checkin: dto.checkin,
      checkout: dto.checkout,
      currencyCode,
      lang,
      totalAvailable: result.totalAvailable,
      rooms: enrichedRooms,
      meta: {
        ...(result.meta ?? {}),
        ...(metaExtra ?? {}),
        // true: hay cotizaciones del carrito en curso; el front vuelve a
        // consultar y las toma del caché de cotizaciones.
        quotesPending,
      },
    };
  }

  /**
   * Price a selection of rates via Cloudbeds' `calculateTotals` endpoint.
   * Returns taxes/fees breakdown, grand total and the `cartToken` required
   * by downstream booking steps.
   */
  async calculateTotals(
    dto: CalculateTotalsDto,
    logContext?: ExternalRequestLogContext,
  ): Promise<CalculateTotalsResult> {
    const currencyCode = (dto.currencyCode ?? 'ARS').toUpperCase();
    const lang = (dto.lang ?? 'es').toLowerCase();

    this.assertDatesValid(dto.checkin, dto.checkout);

    const property = await this.prisma.property.findFirst({
      where: { cloudbedsWidgetPropertyId: dto.propertyId, deletedAt: null },
    });
    if (!property) throw new NotFoundException('Property not found');
    if (!property.cloudbedsWidgetPropertyId) {
      throw new BadRequestException('Property has no Cloudbeds widget_property mapping');
    }

    this.logger.log(`Calculating totals for property ${property.id}`);

    return this.provider.calculateTotals({
      propertyExternalId: property.cloudbedsWidgetPropertyId,
      checkin: dto.checkin,
      checkout: dto.checkout,
      currencyCode,
      lang,
      rates: dto.rates.map((r) => ({
        rateId: r.rateId,
        adults: r.adults,
        kids: r.kids ?? 0,
      })),
      logContext: { ...logContext, propertyId: property.id },
    });
  }

  /**
   * Prepare a Cloudbeds reservation using a previously calculated cart token.
   * This creates the upstream reservation shell and returns Cloudbeds ids/status.
   */
  async prepareBooking(
    dto: PrepareBookingDto,
    logContext?: ExternalRequestLogContext,
  ): Promise<PrepareBookingResult> {
    const currencyCode = (dto.currencyCode ?? 'ARS').toUpperCase();
    const lang = (dto.lang ?? 'es').toLowerCase();

    this.assertDatesValid(dto.checkin, dto.checkout);

    const property = await this.prisma.property.findFirst({
      where: { cloudbedsWidgetPropertyId: dto.propertyId, deletedAt: null },
    });
    if (!property) throw new NotFoundException('Property not found');
    if (!property.cloudbedsWidgetPropertyId) {
      throw new BadRequestException('Property has no Cloudbeds widget_property mapping');
    }

    this.logger.log(`Preparing booking for property ${property.id}`);

    return this.provider.prepareBooking({
      propertyExternalId: property.cloudbedsWidgetPropertyId,
      checkin: dto.checkin,
      checkout: dto.checkout,
      currencyCode,
      lang,
      cartToken: dto.cartToken,
      rooms: dto.rooms.map((r) => ({
        rateId: r.rateId,
        adults: r.adults,
        kids: r.kids ?? 0,
        addons: r.addons ?? [],
      })),
      firstName: dto.firstName,
      lastName: dto.lastName,
      email: dto.email,
      phone: dto.phone,
      country: dto.country.toUpperCase(),
      bookingEstimatedArrivalTime: dto.bookingEstimatedArrivalTime ?? 1,
      sessionId: dto.sessionId,
      paymentSdk: dto.paymentSdk ?? true,
      cfarOffersPresented: dto.cfarOffersPresented ?? false,
      bookingEngineSource: dto.bookingEngineSource ?? 'hosted',
      iframe: dto.iframe ?? false,
      logContext: { ...logContext, propertyId: property.id },
    });
  }

  // ── helpers ─────────────────────────────────────────────────────────────

  /** Cotizaciones del carrito por propiedad|rateId|fechas|moneda|ocupación. */
  private readonly quoteCache = new Map<string, QuoteEntry>();
  private readonly quoteTtlMs = Number(
    process.env.CLOUDBEDS_QUOTE_CACHE_TTL_MS ?? process.env.CLOUDBEDS_CACHE_TTL_MS ?? 5 * 60 * 1000,
  );
  /**
   * Una cotización fallida se recuerda poco tiempo: evita reintentarla en cada
   * refetch del front y deja que una búsqueda posterior la vuelva a pedir.
   */
  private readonly quoteFailTtlMs = Number(process.env.CLOUDBEDS_QUOTE_FAIL_TTL_MS ?? 60_000);
  /**
   * Tiempo máximo que la búsqueda espera a las cotizaciones antes de responder.
   * Con 0 responde enseguida: las tarifas sin cotizar salen como SUBTOTAL con
   * `meta.quotesPending=true` y el front vuelve a consultar; para entonces las
   * cotizaciones ya están en caché.
   */
  private readonly quoteWaitMs = Number(process.env.CLOUDBEDS_QUOTE_WAIT_MS ?? 0);

  /**
   * Agrega a cada tarifa su precio final según el carrito de Cloudbeds, para
   * una unidad y la ocupación de la búsqueda (default 2 adultos). Cloudbeds
   * aplica sus reglas de impuestos/tasas; acá no se recalcula nada. Si el
   * carrito falla o no confirma, la tarifa queda como SUBTOTAL.
   *
   * No bloquea la respuesta: dispara las cotizaciones que faltan y devuelve
   * las que ya estén resueltas (ver `quoteWaitMs`), salvo con `waitForAll`.
   */
  private async attachStayPrices(
    widgetPropertyId: string | null,
    dto: SearchAvailabilityDto,
    rooms: Array<AvailableRoom & Pick<EnrichedRoom, 'localUnits'>>,
    skipQuotes: boolean,
    waitForAll: boolean,
  ): Promise<{ rooms: EnrichedRoom[]; quotesPending: boolean }> {
    const subtotalOnly: RoomStayPrice = {
      priceStatus: 'SUBTOTAL',
      finalAmount: null,
      taxesAndFeesAmount: null,
      taxesAndFees: [],
    };
    if (skipQuotes || !widgetPropertyId) {
      return { rooms: rooms.map((r) => ({ ...r, ...subtotalOnly })), quotesPending: false };
    }

    const currencyCode = (dto.currencyCode ?? 'ARS').toUpperCase();
    const lang = (dto.lang ?? 'es').toLowerCase();
    const adults = dto.adults && dto.adults > 0 ? dto.adults : 2;
    const kids = dto.children ?? 0;

    const entries = new Map<AvailableRoom, QuoteEntry>();
    for (const room of this.selectRatesToQuote(rooms, dto.priceQuotes)) {
      const entry = this.quoteRate({
        propertyExternalId: widgetPropertyId,
        checkin: dto.checkin,
        checkout: dto.checkout,
        currencyCode,
        lang,
        rateId: room.rateId as string,
        adults,
        kids,
      });
      if (entry) entries.set(room, entry);
    }

    const unsettled = [...entries.values()].filter((e) => !e.settled);
    if (unsettled.length > 0) {
      const all = Promise.all(unsettled.map((e) => e.promise));
      if (waitForAll) await all;
      else if (this.quoteWaitMs > 0) await this.waitAtMost(all, this.quoteWaitMs);
    }

    let quotesPending = false;
    const enriched = rooms.map((room): EnrichedRoom => {
      const entry = entries.get(room);
      if (!entry) return { ...room, ...subtotalOnly };
      if (!entry.settled) {
        quotesPending = true;
        return { ...room, ...subtotalOnly };
      }
      const quote = entry.result;
      if (!quote || quote.priceStatus !== 'FINAL') return { ...room, ...subtotalOnly };
      return {
        ...room,
        priceStatus: 'FINAL' as const,
        finalAmount: quote.grandTotal,
        taxesAndFeesAmount: Math.round((quote.taxesTotal + quote.feesTotal) * 100) / 100,
        taxesAndFees: [...quote.taxes, ...quote.fees]
          .filter((t) => t.amount > 0)
          .map((t) => ({ name: t.name, amount: t.amount })),
      };
    });

    return { rooms: enriched, quotesPending };
  }

  /**
   * Tarifas a cotizar, en el orden en que se mandan al carrito. Se saltean las
   * cocheras y va primero la más barata de cada tipo de unidad: es la que
   * alimenta el precio «Desde», así llega antes. Con priceQuotes=cheapest sólo
   * se cotizan esas.
   */
  private selectRatesToQuote(
    rooms: AvailableRoom[],
    mode: SearchAvailabilityDto['priceQuotes'],
  ): AvailableRoom[] {
    const quotable = rooms.filter(
      (r) => r.rateId && r.totalAmount != null && !isParkingOnlyRoom(r),
    );
    const cheapest = new Map<string, AvailableRoom>();
    for (const r of quotable) {
      const prev = cheapest.get(r.roomTypeId);
      if (!prev || (r.totalAmount as number) < (prev.totalAmount ?? Infinity)) {
        cheapest.set(r.roomTypeId, r);
      }
    }
    const first = [...cheapest.values()];
    if (mode === 'cheapest') return first;
    const firstSet = new Set(first);
    return [...first, ...quotable.filter((r) => !firstSet.has(r))];
  }

  private waitAtMost(promise: Promise<unknown>, ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
    });
    return Promise.race([promise.then(() => undefined), timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  /**
   * Devuelve la cotización (en curso o resuelta) para una tarifa, disparándola
   * si no está en caché. null si no se puede cotizar ahora (pausa por 429 o
   * cupo por minuto agotado): la tarifa queda como SUBTOTAL.
   */
  private quoteRate(q: {
    propertyExternalId: string;
    checkin: string;
    checkout: string;
    currencyCode: string;
    lang: string;
    rateId: string;
    adults: number;
    kids: number;
  }): QuoteEntry | null {
    const key = [
      q.propertyExternalId, q.rateId, q.checkin, q.checkout, q.currencyCode, q.adults, q.kids,
    ].join('|');
    const now = Date.now();
    const hit = this.quoteCache.get(key);
    if (hit && hit.expiresAt > now) return hit;

    if (this.quoteCache.size > 5000) {
      for (const [k, v] of this.quoteCache) if (v.expiresAt <= now) this.quoteCache.delete(k);
    }

    // Cloudbeds aplica un rate limit compartido (búsqueda + carrito) por IP.
    // Las cotizaciones nunca deben dejar sin cupo a la búsqueda: si estamos en
    // pausa por un 429 o se agotó el cupo por minuto, la tarifa queda como
    // SUBTOTAL (sin cachear) y se reintenta en una búsqueda posterior.
    if (now < this.quotePausedUntil || !this.takeQuoteToken(now)) {
      return null;
    }

    const entry: QuoteEntry = {
      promise: Promise.resolve(null),
      settled: false,
      result: null,
      expiresAt: now + this.quoteTtlMs,
    };
    // Se guarda la promesa para deduplicar búsquedas concurrentes.
    entry.promise = (async (): Promise<CalculateTotalsResult | null> => {
      try {
        const res = await this.provider.calculateTotals({
          propertyExternalId: q.propertyExternalId,
          checkin: q.checkin,
          checkout: q.checkout,
          currencyCode: q.currencyCode,
          lang: q.lang,
          rates: [{ rateId: q.rateId, adults: q.adults, kids: q.kids }],
        });
        entry.result = res ?? null;
        if (!entry.result) entry.expiresAt = Date.now() + this.quoteFailTtlMs;
        return entry.result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/rate limited/i.test(message)) {
          this.quotePausedUntil = Date.now() + this.quotePauseMs;
          this.logger.warn(
            `Cloudbeds rate limit on quotes; pausing quotes for ${this.quotePauseMs / 1000}s`,
          );
        } else {
          this.logger.warn(
            `Quote failed for rate ${q.rateId} (property ${q.propertyExternalId}): ${message}`,
          );
        }
        entry.result = null;
        entry.expiresAt = Date.now() + this.quoteFailTtlMs;
        return null;
      } finally {
        entry.settled = true;
      }
    })();
    this.quoteCache.set(key, entry);
    return entry;
  }

  /** Pausa de cotizaciones tras un 429 de Cloudbeds. */
  private quotePausedUntil = 0;
  private readonly quotePauseMs = Number(process.env.CLOUDBEDS_QUOTE_PAUSE_MS ?? 60_000);
  /** Cupo de cotizaciones al carrito por minuto (ventana deslizante). */
  private readonly quoteMaxPerMinute = Number(process.env.CLOUDBEDS_QUOTE_MAX_PER_MIN ?? 30);
  private readonly quoteTimestamps: number[] = [];

  private takeQuoteToken(now: number): boolean {
    while (this.quoteTimestamps.length > 0 && this.quoteTimestamps[0] <= now - 60_000) {
      this.quoteTimestamps.shift();
    }
    if (this.quoteTimestamps.length >= this.quoteMaxPerMinute) return false;
    this.quoteTimestamps.push(now);
    return true;
  }

  /**
   * Enrich Cloudbeds rooms with local Unit data (description, bedrooms, etc.)
   * matched by `cloudbedsRoomTypeId`. Hides rooms with `remaining <= 0`.
   */
  private async enrichWithLocalUnits(
    propertyId: string,
    rooms: AvailableRoom[],
  ): Promise<Array<AvailableRoom & Pick<EnrichedRoom, 'localUnits'>>> {
    const reservableRooms = rooms.filter((r) => r.remaining > 0);
    const roomTypeIds = reservableRooms.map((r) => r.roomTypeId);
    if (roomTypeIds.length === 0) return [];

    const localUnits = await this.prisma.unit.findMany({
      where: {
        propertyId,
        deletedAt: null,
        cloudbedsRoomTypeId: { in: roomTypeIds },
      },
      select: {
        id: true,
        name: true,
        description: true,
        bedrooms: true,
        bathrooms: true,
        maxOccupancy: true,
        cloudbedsRoomTypeId: true,
      },
    });

    const byRoomType = new Map<string, typeof localUnits>();
    for (const u of localUnits) {
      if (!u.cloudbedsRoomTypeId) continue;
      const list = byRoomType.get(u.cloudbedsRoomTypeId) ?? [];
      list.push(u);
      byRoomType.set(u.cloudbedsRoomTypeId, list);
    }

    return reservableRooms.map((r) => ({
      ...r,
      localUnits: (byRoomType.get(r.roomTypeId) ?? []).map((u) => ({
        id: u.id,
        name: u.name,
        description: u.description,
        bedrooms: u.bedrooms,
        bathrooms: u.bathrooms,
        maxOccupancy: u.maxOccupancy,
      })),
    }));
  }

  private assertDatesValid(checkin: string, checkout: string): void {
    const ci = new Date(`${checkin}T00:00:00Z`);
    const co = new Date(`${checkout}T00:00:00Z`);
    if (Number.isNaN(ci.getTime()) || Number.isNaN(co.getTime())) {
      throw new BadRequestException('Invalid checkin/checkout date');
    }
    if (co.getTime() <= ci.getTime()) {
      throw new BadRequestException('checkout must be after checkin');
    }
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    if (ci.getTime() < today.getTime()) {
      throw new BadRequestException('checkin cannot be in the past');
    }
  }
}
