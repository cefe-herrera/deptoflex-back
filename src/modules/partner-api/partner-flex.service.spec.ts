import { BadRequestException, NotFoundException } from '@nestjs/common';
import { FlexPricingService } from '../property-flex/flex-pricing.service';
import {
  addMonthsISO,
  findNextAvailableStart,
  freeWindows,
  toDateOnly,
} from '../property-flex/flex-availability.util';
import { PartnerFlexService } from './partner-flex.service';

const today = toDateOnly(new Date());
const inMonths = (n: number) => addMonthsISO(today, n);
const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

const rule = (mode: string, extra: Record<string, unknown> = {}) => ({
  mode,
  numerator: null,
  denominator: null,
  fixedAmount: null,
  ...extra,
});

const plan = (overrides: Record<string, unknown> = {}) => ({
  id: 'plan-3',
  code: 'MONTH_3',
  label: '3 meses',
  minMonths: 3,
  maxMonths: 5,
  monthlyRent: 1000,
  currency: 'ARS',
  rentIncludesExpenses: true,
  rentIncludesUtilities: false,
  includesLinens: true,
  depositRule: rule('RENT_FRACTION', { numerator: 1, denominator: 1 }),
  entryCommissionRule: rule('FIXED', { fixedAmount: 200 }),
  conditionsText: null,
  isActive: true,
  ...overrides,
});

const property = (overrides: Record<string, unknown> = {}) => ({
  id: 'flex-1',
  name: 'Depto Palermo',
  description: null,
  type: 'APARTMENT',
  floor: 3,
  bedrooms: 1,
  bathrooms: 1,
  maxOccupancy: 2,
  sizeM2: null,
  monthlyRate: 900,
  currency: 'ARS',
  minMonths: 1,
  maxMonths: null,
  depositAmount: null,
  reservationPaymentAmount: 50,
  address: {
    neighborhood: 'Palermo',
    city: 'Buenos Aires',
    state: null,
    country: 'AR',
    latitude: null,
    longitude: null,
  },
  images: [{ mediaFile: { url: 'https://img/1.jpg' } }],
  amenities: [{ amenity: { name: 'Wifi', category: 'GENERAL' } }],
  pricingPlans: [
    plan(),
    plan({
      id: 'plan-6',
      code: 'MONTH_6',
      label: '6 meses',
      minMonths: 6,
      maxMonths: null,
      monthlyRent: 800,
    }),
  ],
  ...overrides,
});

function makeService(rows: unknown[], bookings: unknown[] = []) {
  const prisma = {
    propertyFlex: {
      findMany: jest.fn().mockResolvedValue(rows),
      findFirst: jest.fn().mockResolvedValue(rows[0] ?? null),
    },
    flexBooking: { findMany: jest.fn().mockResolvedValue(bookings) },
  };
  const pricing = new FlexPricingService(prisma as never, {} as never);
  return { service: new PartnerFlexService(prisma as never, pricing), prisma };
}

describe('flex-availability util', () => {
  const periods = [
    { startDate: '2027-02-01', endDate: '2027-04-01' },
    { startDate: '2027-06-01', endDate: '2027-07-01' },
  ];

  it('calcula los tramos libres con fin exclusivo', () => {
    expect(freeWindows(periods, '2027-01-01', '2027-12-01')).toEqual([
      { startDate: '2027-01-01', endDate: '2027-02-01' },
      { startDate: '2027-04-01', endDate: '2027-06-01' },
      { startDate: '2027-07-01', endDate: '2027-12-01' },
    ]);
  });

  it('no devuelve tramos si el rango está todo ocupado', () => {
    expect(freeWindows(periods, '2027-02-10', '2027-03-10')).toEqual([]);
  });

  it('busca la próxima fecha a partir de una fecha dada', () => {
    const start = addMonthsISO(today, 1);
    const booked = [{ startDate: start, endDate: addMonthsISO(start, 2) }];
    expect(findNextAvailableStart(booked, 1, 18, start)).toBe(
      addMonthsISO(start, 2),
    );
  });
});

describe('PartnerFlexService', () => {
  it('lista con planes cotizados y sin datos internos', async () => {
    const { service } = makeService([property()]);
    const [item] = await service.listProperties({});
    expect(item).toMatchObject({
      id: 'flex-1',
      minMonths: 3,
      maxMonths: null,
      availableFrom: today,
      images: ['https://img/1.jpg'],
      amenities: [{ name: 'Wifi', category: 'GENERAL' }],
    });
    expect(item.plans[0]).toMatchObject({
      id: 'plan-3',
      monthlyRent: 1000,
      depositAmount: 1000,
      entryCommissionAmount: 200,
      reservationPaymentAmount: 50,
      includes: { expenses: true, utilities: false, linens: true },
    });
    expect(item).not.toHaveProperty('commissionRate');
    expect(item).not.toHaveProperty('companyId');
  });

  it('sin planes usa la tarifa base como único plan', async () => {
    const { service } = makeService([
      property({
        pricingPlans: [],
        minMonths: 2,
        maxMonths: 12,
        monthlyRate: 900,
      }),
    ]);
    const [item] = await service.listProperties({});
    expect(item.plans).toEqual([
      expect.objectContaining({
        id: null,
        minMonths: 2,
        maxMonths: 12,
        monthlyRent: 900,
        depositAmount: 300,
      }),
    ]);
  });

  it('busca: elige el plan que cubre los meses y cotiza', async () => {
    const { service } = makeService([property()]);
    const res = await service.search({ startDate: inMonths(1), months: 7 });
    expect(res.endDate).toBe(addMonthsISO(inMonths(1), 7));
    expect(res.results).toHaveLength(1);
    expect(res.results[0]).toMatchObject({
      available: true,
      reason: null,
      quote: { planId: 'plan-6', monthlyRent: 800, totalRent: 5600 },
    });
  });

  it('busca: ocupada → con onlyAvailable=false trae motivo y próxima fecha', async () => {
    const start = inMonths(1);
    const busyUntil = addMonthsISO(start, 2);
    const { service } = makeService(
      [property()],
      [
        {
          propertyFlexId: 'flex-1',
          startDate: d(start),
          endDate: d(busyUntil),
        },
      ],
    );

    const onlyFree = await service.search({ startDate: start, months: 3 });
    expect(onlyFree.results).toEqual([]);

    const all = await service.search({
      startDate: start,
      months: 3,
      onlyAvailable: false,
    });
    expect(all.results[0]).toMatchObject({
      available: false,
      reason: 'OCCUPIED',
      nextAvailableFrom: busyUntil,
    });
  });

  it('busca: estadía que ningún plan ofrece', async () => {
    const { service } = makeService([property()]);
    const res = await service.search({
      startDate: inMonths(1),
      months: 2,
      onlyAvailable: false,
    });
    expect(res.results[0]).toMatchObject({
      available: false,
      reason: 'STAY_LENGTH_NOT_OFFERED',
      quote: null,
    });
  });

  it('rechaza una fecha de ingreso pasada', async () => {
    const { service } = makeService([property()]);
    await expect(
      service.search({ startDate: '2020-01-01', months: 3 }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('calendario: ocupados, tramos libres y próxima fecha por plan', async () => {
    const start = inMonths(1);
    const end = inMonths(3);
    const { service } = makeService(
      [property()],
      [{ propertyFlexId: 'flex-1', startDate: d(start), endDate: d(end) }],
    );
    const cal = await service.calendar('flex-1', {});
    expect(cal.from).toBe(today);
    expect(cal.to).toBe(inMonths(12));
    expect(cal.occupied).toEqual([{ startDate: start, endDate: end }]);
    expect(cal.freeWindows).toEqual([
      { startDate: today, endDate: start },
      { startDate: end, endDate: inMonths(12) },
    ]);
    expect(cal.stays).toEqual([
      {
        planId: 'plan-3',
        planCode: 'MONTH_3',
        months: 3,
        nextAvailableFrom: end,
      },
      {
        planId: 'plan-6',
        planCode: 'MONTH_6',
        months: 6,
        nextAvailableFrom: end,
      },
    ]);
  });

  it('calendario: rango inválido o demasiado largo', async () => {
    const { service } = makeService([property()]);
    await expect(
      service.calendar('flex-1', { to: today }),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.calendar('flex-1', { to: inMonths(30) }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('404 si la propiedad no está publicada', async () => {
    const { service } = makeService([]);
    await expect(service.getProperty('nope')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });
});
