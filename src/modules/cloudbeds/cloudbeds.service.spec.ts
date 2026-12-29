import { BadRequestException, NotFoundException } from '@nestjs/common';
import { CloudbedsService } from './cloudbeds.service';
import type { AvailabilitySnapshotsService } from './availability-snapshots.service';
import type { AvailabilityCacheService } from './availability-cache.service';
import type { BookingProvider, AvailabilityResult } from './providers/booking-provider.interface';
import type { PrismaService } from '../prisma/prisma.service';

const futureDate = (offsetDays: number): string => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
};

/** Deja correr las promesas en segundo plano (cotizaciones, revalidación). */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

const fakeProvider = (): jest.Mocked<BookingProvider> => ({
  providerName: 'fake',
  searchAvailability: jest.fn(),
  calculateTotals: jest.fn(),
  prepareBooking: jest.fn(),
  buildReservationRedirectUrl: jest.fn(),
  getConfirmation: jest.fn(),
});

const fakeSnapshots = (): jest.Mocked<AvailabilitySnapshotsService> =>
  ({
    record: jest.fn().mockResolvedValue(undefined),
    findLatestForSearch: jest.fn().mockResolvedValue(null),
  }) as unknown as jest.Mocked<AvailabilitySnapshotsService>;

const fakeCache = (): jest.Mocked<AvailabilityCacheService> =>
  ({
    buildKey: jest.fn().mockReturnValue('cache-key'),
    get: jest.fn().mockReturnValue(null),
    getStale: jest.fn().mockReturnValue(null),
    set: jest.fn(),
    invalidate: jest.fn(),
    prune: jest.fn(),
  }) as unknown as jest.Mocked<AvailabilityCacheService>;

const fakePrisma = (
  property: { id: string; name: string; cloudbedsWidgetPropertyId: string | null } | null,
  units: Array<{ id: string; name: string; description: string | null; bedrooms: number; bathrooms: number; maxOccupancy: number; cloudbedsRoomTypeId: string | null }> = [],
) =>
  ({
    property: { findFirst: jest.fn().mockResolvedValue(property) },
    unit: { findMany: jest.fn().mockResolvedValue(units) },
  }) as unknown as PrismaService;

const buildResult = (overrides: Partial<AvailabilityResult> = {}): AvailabilityResult => ({
  propertyExternalId: '179484',
  checkin: futureDate(7),
  checkout: futureDate(9),
  currencyCode: 'ARS',
  totalAvailable: 1,
  rooms: [
    {
      roomTypeId: '249030',
      rateId: '551718',
      ratePlan: { isPackage: false, packageId: null, name: 'Tarifa estándar', descriptionHtml: null, termsHtml: null, imageUrl: null, baseTotalAmount: null },
      name: 'Mono',
      title: 'Mono',
      descriptionHtml: null,
      maxGuests: 2,
      maxAdults: 2,
      maxChildren: 0,
      remaining: 5,
      totalRooms: 10,
      totalAmount: 95000,
      minNightlyRate: 45000,
      maxNightlyRate: 50000,
      detailedRates: [],
      photos: [],
      featuredPhoto: null,
      features: [],
      unitIds: [],
    },
  ],
  raw: {},
  httpStatus: 200,
  durationMs: 50,
  ...overrides,
});

describe('CloudbedsService', () => {
  describe('date validation', () => {
    it('rejects past checkin', async () => {
      const svc = new CloudbedsService(
        fakePrisma({ id: 'p1', name: 'P', cloudbedsWidgetPropertyId: '179484' }),
        fakeCache(),
        fakeSnapshots(),
        fakeProvider(),
      );
      await expect(
        svc.searchAvailability({
          propertyId: 'p1',
          checkin: futureDate(-1),
          checkout: futureDate(1),
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects checkout <= checkin', async () => {
      const svc = new CloudbedsService(
        fakePrisma({ id: 'p1', name: 'P', cloudbedsWidgetPropertyId: '179484' }),
        fakeCache(),
        fakeSnapshots(),
        fakeProvider(),
      );
      await expect(
        svc.searchAvailability({
          propertyId: 'p1',
          checkin: futureDate(2),
          checkout: futureDate(2),
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('property lookup', () => {
    it('throws NotFound when property does not exist', async () => {
      const svc = new CloudbedsService(
        fakePrisma(null),
        fakeCache(),
        fakeSnapshots(),
        fakeProvider(),
      );
      await expect(
        svc.searchAvailability({
          propertyId: 'p1',
          checkin: futureDate(1),
          checkout: futureDate(2),
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws BadRequest when property has no cloudbedsWidgetPropertyId', async () => {
      const svc = new CloudbedsService(
        fakePrisma({ id: 'p1', name: 'P', cloudbedsWidgetPropertyId: null }),
        fakeCache(),
        fakeSnapshots(),
        fakeProvider(),
      );
      await expect(
        svc.searchAvailability({
          propertyId: 'p1',
          checkin: futureDate(1),
          checkout: futureDate(2),
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('search flow', () => {
    it('returns enriched result and persists snapshot', async () => {
      const provider = fakeProvider();
      provider.searchAvailability.mockResolvedValue(buildResult());
      const snapshots = fakeSnapshots();
      const prisma = fakePrisma(
        { id: 'p1', name: 'Prop', cloudbedsWidgetPropertyId: '179484' },
        [
          {
            id: 'u1',
            name: 'Unit 1',
            description: null,
            bedrooms: 1,
            bathrooms: 1,
            maxOccupancy: 2,
            cloudbedsRoomTypeId: '249030',
          },
        ],
      );

      const svc = new CloudbedsService(prisma, fakeCache(), snapshots, provider);
      const out = await svc.searchAvailability({
        propertyId: 'p1',
        checkin: futureDate(7),
        checkout: futureDate(9),
      });

      expect(out.rooms).toHaveLength(1);
      expect(out.rooms[0].localUnits).toHaveLength(1);
      expect(out.rooms[0].localUnits[0].id).toBe('u1');
      // snapshots are fire-and-forget; verify it was scheduled.
      expect(snapshots.record).toHaveBeenCalled();
    });

    it('hides rooms with remaining <= 0', async () => {
      const provider = fakeProvider();
      provider.searchAvailability.mockResolvedValue(
        buildResult({
          rooms: [
            { ...buildResult().rooms[0], remaining: 0 },
            { ...buildResult().rooms[0], roomTypeId: '999', remaining: 3 },
          ],
        }),
      );
      const svc = new CloudbedsService(
        fakePrisma({ id: 'p1', name: 'P', cloudbedsWidgetPropertyId: '179484' }),
        fakeCache(),
        fakeSnapshots(),
        provider,
      );
      const out = await svc.searchAvailability({
        propertyId: 'p1',
        checkin: futureDate(7),
        checkout: futureDate(9),
      });
      expect(out.rooms).toHaveLength(1);
      expect(out.rooms[0].roomTypeId).toBe('999');
    });

    it('sirve el caché vencido hace poco y revalida en segundo plano', async () => {
      const provider = fakeProvider();
      const fresh = buildResult({ totalAvailable: 7 });
      provider.searchAvailability.mockResolvedValue(fresh);
      const cache = fakeCache();
      cache.getStale.mockReturnValue(buildResult({ totalAvailable: 3 }));
      const snapshots = fakeSnapshots();

      const svc = new CloudbedsService(
        fakePrisma({ id: 'p1', name: 'P', cloudbedsWidgetPropertyId: '179484' }),
        cache,
        snapshots,
        provider,
      );
      const out = await svc.searchAvailability({
        propertyId: '179484',
        checkin: futureDate(7),
        checkout: futureDate(9),
      });

      expect(out.totalAvailable).toBe(3);
      expect(out.meta).toMatchObject({ fromCache: true, revalidating: true });
      expect(out.meta?.stale).toBeUndefined();

      await flush();
      expect(provider.searchAvailability).toHaveBeenCalledTimes(1);
      expect(cache.set).toHaveBeenCalledWith('cache-key', fresh);
      expect(snapshots.record).toHaveBeenCalled();
    });

    it('deduplica búsquedas idénticas concurrentes en una sola llamada a Cloudbeds', async () => {
      const provider = fakeProvider();
      let resolve!: (r: AvailabilityResult) => void;
      provider.searchAvailability.mockReturnValue(
        new Promise<AvailabilityResult>((r) => { resolve = r; }),
      );
      const svc = new CloudbedsService(
        fakePrisma({ id: 'p1', name: 'P', cloudbedsWidgetPropertyId: '179484' }),
        fakeCache(),
        fakeSnapshots(),
        provider,
      );
      const dto = { propertyId: '179484', checkin: futureDate(7), checkout: futureDate(9) };
      const a = svc.searchAvailability(dto);
      const b = svc.searchAvailability(dto);
      await flush();
      resolve(buildResult());
      const [outA, outB] = await Promise.all([a, b]);

      expect(provider.searchAvailability).toHaveBeenCalledTimes(1);
      expect(outA.totalAvailable).toBe(1);
      expect(outB.totalAvailable).toBe(1);
    });
  });

  describe('precio final por tarifa', () => {
    // Estos casos verifican el mapeo del carrito: se espera a las cotizaciones.
    beforeAll(() => { process.env.CLOUDBEDS_QUOTE_WAIT_MS = '2000'; });
    afterAll(() => { delete process.env.CLOUDBEDS_QUOTE_WAIT_MS; });

    const totals = (over: Record<string, unknown> = {}) => ({
      subtotal: 57000,
      taxesTotal: 14250,
      feesTotal: 0,
      grandTotal: 71250,
      priceStatus: 'FINAL',
      taxes: [
        { id: '1', name: 'IVA', amount: 11970 },
        { id: '2', name: 'Impuesto Municipal', amount: 2280 },
      ],
      fees: [],
      ...over,
    });

    const run = async (provider: jest.Mocked<BookingProvider>, dto: Record<string, unknown> = {}) => {
      provider.searchAvailability.mockResolvedValue(
        buildResult({ rooms: [{ ...buildResult().rooms[0], rateId: '3280330', totalAmount: 57000 }] }),
      );
      const svc = new CloudbedsService(
        fakePrisma({ id: 'p1', name: 'P', cloudbedsWidgetPropertyId: '256637' }),
        fakeCache(),
        fakeSnapshots(),
        provider,
      );
      return svc.searchAvailability({
        propertyId: '256637',
        checkin: futureDate(7),
        checkout: futureDate(8),
        ...dto,
      });
    };

    it('agrega el grandTotal del carrito como finalAmount con la ocupación de la búsqueda', async () => {
      const provider = fakeProvider();
      provider.calculateTotals.mockResolvedValue(totals() as never);
      const out = await run(provider, { adults: 3, children: 1 });
      expect(out.rooms[0]).toMatchObject({
        totalAmount: 57000,
        priceStatus: 'FINAL',
        finalAmount: 71250,
        taxesAndFeesAmount: 14250,
        taxesAndFees: [
          { name: 'IVA', amount: 11970 },
          { name: 'Impuesto Municipal', amount: 2280 },
        ],
      });
      expect(provider.calculateTotals).toHaveBeenCalledWith(
        expect.objectContaining({
          propertyExternalId: '256637',
          rates: [{ rateId: '3280330', adults: 3, kids: 1 }],
        }),
      );
    });

    it('queda como SUBTOTAL si el carrito no confirma', async () => {
      const provider = fakeProvider();
      provider.calculateTotals.mockResolvedValue(totals({ priceStatus: 'SUBTOTAL' }) as never);
      const out = await run(provider);
      expect(out.rooms[0]).toMatchObject({ priceStatus: 'SUBTOTAL', finalAmount: null, totalAmount: 57000 });
    });

    it('priceQuotes=cheapest cotiza sólo la tarifa más barata de cada tipo de unidad', async () => {
      const provider = fakeProvider();
      provider.calculateTotals.mockResolvedValue(totals() as never);
      const base = buildResult().rooms[0];
      provider.searchAvailability.mockResolvedValue(
        buildResult({
          rooms: [
            { ...base, rateId: 'std', totalAmount: 60000 },
            { ...base, rateId: 'nr', totalAmount: 57000 },
            { ...base, rateId: 'bk', totalAmount: 80000 },
          ],
        }),
      );
      const svc = new CloudbedsService(
        fakePrisma({ id: 'p1', name: 'P', cloudbedsWidgetPropertyId: '256637' }),
        fakeCache(),
        fakeSnapshots(),
        provider,
      );
      const out = await svc.searchAvailability({
        propertyId: '256637',
        checkin: futureDate(7),
        checkout: futureDate(8),
        priceQuotes: 'cheapest',
      });
      expect(provider.calculateTotals).toHaveBeenCalledTimes(1);
      expect(provider.calculateTotals.mock.calls[0][0].rates[0].rateId).toBe('nr');
      expect(out.rooms.map((r) => [r.rateId, r.priceStatus])).toEqual([
        ['std', 'SUBTOTAL'],
        ['nr', 'FINAL'],
        ['bk', 'SUBTOTAL'],
      ]);
    });

    it('queda como SUBTOTAL si el carrito falla', async () => {
      const provider = fakeProvider();
      provider.calculateTotals.mockRejectedValue(new Error('upstream'));
      const out = await run(provider);
      expect(out.rooms[0]).toMatchObject({ priceStatus: 'SUBTOTAL', finalAmount: null });
      expect(out.meta?.quotesPending).toBe(false);
    });

    it('no cotiza las cocheras', async () => {
      const provider = fakeProvider();
      provider.calculateTotals.mockResolvedValue(totals() as never);
      const base = buildResult().rooms[0];
      provider.searchAvailability.mockResolvedValue(
        buildResult({
          rooms: [
            { ...base, roomTypeId: 'c', rateId: 'cochera', name: 'Cochera', title: 'Cochera', totalAmount: 5000 },
            { ...base, roomTypeId: 'm', rateId: 'mono', name: 'Monoambiente + cochera', title: 'Monoambiente + cochera', totalAmount: 57000 },
          ],
        }),
      );
      const svc = new CloudbedsService(
        fakePrisma({ id: 'p1', name: 'P', cloudbedsWidgetPropertyId: '256637' }),
        fakeCache(),
        fakeSnapshots(),
        provider,
      );
      const out = await svc.searchAvailability({
        propertyId: '256637',
        checkin: futureDate(7),
        checkout: futureDate(8),
      });
      expect(provider.calculateTotals).toHaveBeenCalledTimes(1);
      expect(provider.calculateTotals.mock.calls[0][0].rates[0].rateId).toBe('mono');
      expect(out.rooms.map((r) => [r.rateId, r.priceStatus])).toEqual([
        ['cochera', 'SUBTOTAL'],
        ['mono', 'FINAL'],
      ]);
    });
  });

  describe('cotizaciones sin bloquear la respuesta', () => {
    const totals = {
      subtotal: 57000, taxesTotal: 14250, feesTotal: 0, grandTotal: 71250,
      priceStatus: 'FINAL', taxes: [{ id: '1', name: 'IVA', amount: 14250 }], fees: [],
    };

    const build = (provider: jest.Mocked<BookingProvider>) => {
      provider.searchAvailability.mockResolvedValue(
        buildResult({ rooms: [{ ...buildResult().rooms[0], rateId: 'r1', totalAmount: 57000 }] }),
      );
      return new CloudbedsService(
        fakePrisma({ id: 'p1', name: 'P', cloudbedsWidgetPropertyId: '256637' }),
        fakeCache(),
        fakeSnapshots(),
        provider,
      );
    };
    const dto = { propertyId: '256637', checkin: futureDate(7), checkout: futureDate(8) };

    it('responde con SUBTOTAL y quotesPending mientras el carrito no contestó; la siguiente búsqueda trae el precio final', async () => {
      const provider = fakeProvider();
      let resolve!: (v: unknown) => void;
      provider.calculateTotals.mockReturnValue(new Promise((r) => { resolve = r; }) as never);
      const svc = build(provider);

      const first = await svc.searchAvailability(dto);
      expect(first.rooms[0]).toMatchObject({ priceStatus: 'SUBTOTAL', finalAmount: null });
      expect(first.meta?.quotesPending).toBe(true);

      resolve(totals);
      await flush();

      const second = await svc.searchAvailability(dto);
      expect(second.rooms[0]).toMatchObject({ priceStatus: 'FINAL', finalAmount: 71250 });
      expect(second.meta?.quotesPending).toBe(false);
      // La cotización salió del caché: una sola ida al carrito.
      expect(provider.calculateTotals).toHaveBeenCalledTimes(1);
    });

    it('con waitForQuotes espera al carrito y devuelve el precio final en la misma respuesta', async () => {
      const provider = fakeProvider();
      provider.calculateTotals.mockImplementation(
        () => new Promise((r) => setTimeout(() => r(totals as never), 20)),
      );
      const svc = build(provider);

      const out = await svc.searchAvailability(dto, undefined, { waitForQuotes: true });
      expect(out.rooms[0]).toMatchObject({ priceStatus: 'FINAL', finalAmount: 71250 });
      expect(out.meta?.quotesPending).toBe(false);
    });

    it('una cotización fallida no queda pendiente ni se reintenta en cada búsqueda', async () => {
      const provider = fakeProvider();
      provider.calculateTotals.mockRejectedValue(new Error('upstream'));
      const svc = build(provider);

      const first = await svc.searchAvailability(dto);
      expect(first.meta?.quotesPending).toBe(true);
      await flush();

      const second = await svc.searchAvailability(dto);
      expect(second.rooms[0].priceStatus).toBe('SUBTOTAL');
      expect(second.meta?.quotesPending).toBe(false);
      expect(provider.calculateTotals).toHaveBeenCalledTimes(1);
    });

    it('no cotiza ni marca pendiente cuando se sirve un resultado stale', async () => {
      const provider = fakeProvider();
      provider.searchAvailability.mockRejectedValue(new Error('down'));
      provider.calculateTotals.mockResolvedValue(totals as never);
      const cache = fakeCache();
      // Vencido hace más que la ventana SWR pero dentro de las 24 h de emergencia.
      cache.getStale.mockImplementation((_key: string, maxStaleMs?: number) =>
        maxStaleMs == null ? buildResult() : null,
      );
      const svc = new CloudbedsService(
        fakePrisma({ id: 'p1', name: 'P', cloudbedsWidgetPropertyId: '179484' }),
        cache,
        fakeSnapshots(),
        provider,
      );
      const out = await svc.searchAvailability({ propertyId: '179484', checkin: futureDate(7), checkout: futureDate(9) });
      expect(out.meta).toMatchObject({ fromCache: true, stale: true, quotesPending: false });
      expect(provider.calculateTotals).not.toHaveBeenCalled();
    });
  });
});
