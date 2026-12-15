import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, PropertyStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { FlexPricingService } from '../property-flex/flex-pricing.service';
import { computeFeeAmount } from '../property-flex/flex-fee-rule.util';
import {
  addMonthsISO,
  findNextAvailableStart,
  freeWindows,
  isRangeAvailable,
  toDateOnly,
  type FlexBookedPeriodLike,
} from '../property-flex/flex-availability.util';
import type {
  PartnerFlexCalendarQueryDto,
  PartnerFlexListQueryDto,
  PartnerFlexSearchQueryDto,
} from './dto/partner-flex.dto';

/** Meses hacia adelante en los que se busca la próxima fecha de ingreso. */
const SEARCH_HORIZON_MONTHS = 18;
/** Rango máximo del calendario. */
const MAX_CALENDAR_MONTHS = 24;
/** Las reservas canceladas liberan el período; el resto (incl. PENDING) lo ocupa. */
const OCCUPYING_STATUS = {
  notIn: ['CANCELLED'],
} as Prisma.EnumFlexBookingStatusFilter;

const FLEX_SELECT = {
  id: true,
  name: true,
  description: true,
  type: true,
  floor: true,
  bedrooms: true,
  bathrooms: true,
  maxOccupancy: true,
  sizeM2: true,
  monthlyRate: true,
  currency: true,
  minMonths: true,
  maxMonths: true,
  depositAmount: true,
  reservationPaymentAmount: true,
  address: {
    select: {
      neighborhood: true,
      city: true,
      state: true,
      country: true,
      latitude: true,
      longitude: true,
    },
  },
  images: {
    orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }],
    take: 10,
    select: { mediaFile: { select: { url: true } } },
  },
  amenities: {
    select: { amenity: { select: { name: true, category: true } } },
  },
  pricingPlans: {
    where: { isActive: true },
    orderBy: [{ sortOrder: 'asc' }, { minMonths: 'asc' }],
    include: { depositRule: true, entryCommissionRule: true },
  },
} satisfies Prisma.PropertyFlexSelect;

type FlexRow = Prisma.PropertyFlexGetPayload<{ select: typeof FLEX_SELECT }>;

/** Plan mensual tal como lo ve el partner (contrato público). */
export interface PartnerFlexPlan {
  /** null cuando la propiedad no tiene planes y se usa su tarifa base. */
  id: string | null;
  code: string | null;
  label: string;
  minMonths: number;
  maxMonths: number | null;
  monthlyRent: number;
  currency: string;
  depositAmount: number;
  entryCommissionAmount: number;
  reservationPaymentAmount: number;
  includes: { expenses: boolean; utilities: boolean; linens: boolean };
  conditionsText: string | null;
}

const num = (v: Prisma.Decimal | null | undefined) =>
  v == null ? null : Number(v);
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Propiedades flex (alquiler mensualizado) para la Partner API. Solo lectura:
 * catálogo, búsqueda por fecha de ingreso + meses y calendario. Contrato
 * estable: no expone dirección exacta, comisiones internas ni datos de reservas.
 */
@Injectable()
export class PartnerFlexService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: FlexPricingService,
  ) {}

  async listProperties(query: PartnerFlexListQueryDto) {
    const rows = await this.findPublished(query.city);
    const periods = await this.loadPeriods(rows.map((r) => r.id));
    return rows.map((row) => this.withAvailableFrom(row, periods.get(row.id)));
  }

  async getProperty(id: string) {
    const row = await this.findPublishedOne(id);
    const periods = await this.loadPeriods([id]);
    return this.withAvailableFrom(row, periods.get(id));
  }

  async search(query: PartnerFlexSearchQueryDto) {
    const today = toDateOnly(new Date());
    if (query.startDate < today) {
      throw new BadRequestException('startDate no puede ser anterior a hoy');
    }
    const startDate = query.startDate;
    const endDate = addMonthsISO(startDate, query.months);
    const onlyAvailable = query.onlyAvailable ?? true;

    const rows = await this.findPublished(query.city, query.propertyId);
    const periodsById = await this.loadPeriods(rows.map((r) => r.id));

    const results = rows.map((row) => {
      const plans = this.plansOf(row);
      const plan = this.planFor(row, plans, query.months);
      const periods = periodsById.get(row.id) ?? [];
      const free = isRangeAvailable(startDate, endDate, periods);
      const available = free && plan != null;
      return {
        property: this.toProperty(row, plans),
        available,
        /** Motivo cuando `available = false`. */
        reason: available
          ? null
          : !plan
            ? ('STAY_LENGTH_NOT_OFFERED' as const)
            : ('OCCUPIED' as const),
        /** Próxima fecha (desde `startDate`) en la que entra la estadía pedida. */
        nextAvailableFrom: available
          ? startDate
          : plan
            ? findNextAvailableStart(
                periods,
                query.months,
                SEARCH_HORIZON_MONTHS,
                startDate,
              )
            : null,
        quote: plan ? this.quoteOf(plan, query.months) : null,
      };
    });

    const filtered = onlyAvailable
      ? results.filter((r) => r.available)
      : results;
    filtered.sort((a, b) => Number(b.available) - Number(a.available));

    return {
      startDate,
      endDate,
      months: query.months,
      total: filtered.length,
      results: filtered,
    };
  }

  async calendar(id: string, query: PartnerFlexCalendarQueryDto) {
    const today = toDateOnly(new Date());
    const from = query.from && query.from > today ? query.from : today;
    const to = query.to ?? addMonthsISO(from, 12);
    if (to <= from) {
      throw new BadRequestException(
        '`to` tiene que ser posterior a `from` (y a hoy)',
      );
    }
    if (to > addMonthsISO(from, MAX_CALENDAR_MONTHS)) {
      throw new BadRequestException(
        `El rango no puede superar ${MAX_CALENDAR_MONTHS} meses`,
      );
    }

    const row = await this.findPublishedOne(id);
    const periods = (await this.loadPeriods([id])).get(id) ?? [];
    const plans = this.plansOf(row);

    return {
      propertyId: row.id,
      from,
      to,
      /** Períodos ocupados que tocan el rango. `endDate` es exclusivo (día de salida). */
      occupied: periods.filter((p) => p.startDate < to && p.endDate > from),
      /** Tramos libres dentro del rango. `endDate` es exclusivo. */
      freeWindows: freeWindows(periods, from, to),
      /** Para cada plan: primer ingreso posible con su estadía mínima. */
      stays: plans.map((p) => ({
        planId: p.id,
        planCode: p.code,
        months: p.minMonths,
        nextAvailableFrom: findNextAvailableStart(
          periods,
          p.minMonths,
          SEARCH_HORIZON_MONTHS,
          from,
        ),
      })),
    };
  }

  // ─── internos ──────────────────────────────────────────────────────────────

  private withAvailableFrom(
    row: FlexRow,
    periods: FlexBookedPeriodLike[] = [],
  ) {
    const plans = this.plansOf(row);
    const property = this.toProperty(row, plans);
    return {
      ...property,
      /** Primer ingreso posible para la estadía mínima. */
      availableFrom: findNextAvailableStart(
        periods,
        property.minMonths,
        SEARCH_HORIZON_MONTHS,
      ),
    };
  }

  private findPublished(city?: string, id?: string) {
    return this.prisma.propertyFlex.findMany({
      where: {
        status: PropertyStatus.ACTIVE,
        deletedAt: null,
        ...(id && { id }),
        ...(city && {
          address: { city: { contains: city, mode: 'insensitive' as const } },
        }),
      },
      orderBy: { name: 'asc' },
      select: FLEX_SELECT,
    });
  }

  private async findPublishedOne(id: string): Promise<FlexRow> {
    const row = await this.prisma.propertyFlex.findFirst({
      where: { id, status: PropertyStatus.ACTIVE, deletedAt: null },
      select: FLEX_SELECT,
    });
    if (!row) throw new NotFoundException('Propiedad flex no encontrada');
    return row;
  }

  /** Reservas vigentes (no canceladas, que terminan después de hoy) por propiedad. */
  private async loadPeriods(ids: string[]) {
    const byId = new Map<string, FlexBookedPeriodLike[]>();
    if (ids.length === 0) return byId;
    const bookings = await this.prisma.flexBooking.findMany({
      where: {
        propertyFlexId: { in: ids },
        deletedAt: null,
        status: OCCUPYING_STATUS,
        endDate: { gt: new Date(toDateOnly(new Date())) },
      },
      select: { propertyFlexId: true, startDate: true, endDate: true },
      orderBy: { startDate: 'asc' },
    });
    for (const b of bookings) {
      const list = byId.get(b.propertyFlexId) ?? [];
      list.push({
        startDate: b.startDate.toISOString().slice(0, 10),
        endDate: b.endDate.toISOString().slice(0, 10),
      });
      byId.set(b.propertyFlexId, list);
    }
    return byId;
  }

  /**
   * Planes activos con montos ya calculados. Sin planes, la tarifa base de la
   * propiedad funciona como un único plan (mismo criterio que la cotización
   * del sitio).
   */
  private plansOf(row: FlexRow): PartnerFlexPlan[] {
    const reservationPaymentAmount =
      this.pricing.reservationPaymentFromProperty(row);
    if (row.pricingPlans.length === 0) {
      const monthlyRent = Number(row.monthlyRate);
      return [
        {
          id: null,
          code: null,
          label: 'Tarifa mensual',
          minMonths: row.minMonths > 0 ? row.minMonths : 1,
          maxMonths: row.maxMonths,
          monthlyRent,
          currency: row.currency,
          depositAmount:
            row.depositAmount != null
              ? Number(row.depositAmount)
              : round2(monthlyRent / 3),
          entryCommissionAmount: 0,
          reservationPaymentAmount,
          includes: { expenses: false, utilities: false, linens: false },
          conditionsText: null,
        },
      ];
    }
    return row.pricingPlans.map((p) => {
      const monthlyRent = Number(p.monthlyRent);
      return {
        id: p.id,
        code: p.code,
        label: p.label,
        minMonths: p.minMonths,
        maxMonths: p.maxMonths,
        monthlyRent,
        currency: p.currency,
        depositAmount: computeFeeAmount(p.depositRule, monthlyRent),
        entryCommissionAmount: computeFeeAmount(
          p.entryCommissionRule,
          monthlyRent,
        ),
        reservationPaymentAmount,
        includes: {
          expenses: p.rentIncludesExpenses,
          utilities: p.rentIncludesUtilities,
          linens: p.includesLinens,
        },
        conditionsText: p.conditionsText,
      };
    });
  }

  /** Plan que aplica a una estadía de N meses (el de mayor mínimo que la cubre). */
  private planFor(row: FlexRow, plans: PartnerFlexPlan[], months: number) {
    if (row.pricingPlans.length === 0) {
      const [base] = plans;
      return this.pricing.monthsFitPlan(months, base) ? base : null;
    }
    const match = this.pricing.resolvePlan(row.pricingPlans, months);
    return match ? (plans.find((p) => p.id === match.id) ?? null) : null;
  }

  private quoteOf(plan: PartnerFlexPlan, months: number) {
    return {
      planId: plan.id,
      planCode: plan.code,
      planLabel: plan.label,
      months,
      currency: plan.currency,
      monthlyRent: plan.monthlyRent,
      /** Alquiler de toda la estadía (monthlyRent × months). */
      totalRent: round2(plan.monthlyRent * months),
      depositAmount: plan.depositAmount,
      entryCommissionAmount: plan.entryCommissionAmount,
      reservationPaymentAmount: plan.reservationPaymentAmount,
      includes: plan.includes,
      conditionsText: plan.conditionsText,
    };
  }

  private toProperty(row: FlexRow, plans: PartnerFlexPlan[]) {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      type: row.type,
      floor: row.floor,
      bedrooms: row.bedrooms,
      bathrooms: row.bathrooms,
      maxOccupancy: row.maxOccupancy,
      sizeM2: num(row.sizeM2),
      currency: row.currency,
      minMonths: Math.min(...plans.map((p) => p.minMonths)),
      maxMonths: plans.some((p) => p.maxMonths == null)
        ? null
        : Math.max(...plans.map((p) => p.maxMonths!)),
      location: row.address
        ? {
            neighborhood: row.address.neighborhood,
            city: row.address.city,
            state: row.address.state,
            country: row.address.country,
            latitude: num(row.address.latitude),
            longitude: num(row.address.longitude),
          }
        : null,
      images: row.images.map((i) => i.mediaFile.url),
      amenities: row.amenities.map((a) => ({
        name: a.amenity.name,
        category: a.amenity.category,
      })),
      plans,
    };
  }
}
