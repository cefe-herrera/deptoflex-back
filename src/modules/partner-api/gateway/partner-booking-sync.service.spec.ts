import { Prisma } from '@prisma/client';
import {
  PartnerBookingSyncService,
  RETRY_DELAYS_MS,
} from './partner-booking-sync.service';
import { GatewayError } from './cloudbeds-gateway.client';

const booking = (over: Record<string, unknown> = {}) => ({
  id: 'b1',
  clientId: 'c1',
  propertyId: 'p1',
  status: 'PENDING',
  roomTypeId: 'rt1',
  roomName: 'monoambientes',
  checkin: new Date('2026-12-15'),
  checkout: new Date('2026-12-17'),
  adults: 2,
  children: 0,
  guestFirstName: 'Ana',
  guestLastName: 'Pérez',
  guestEmail: 'ana@example.com',
  guestPhone: '+54 11 5555-5555',
  guestNationality: null,
  currency: 'ARS',
  finalPrice: new Prisma.Decimal(121000),
  priceMismatch: false,
  gatewayState: 'CREATE',
  gatewayPropertyCode: 'DFC',
  gatewayReservationId: null,
  gatewayAttempts: 1,
  gatewaySubmittedAt: null,
  ...over,
});

const reservation = {
  reservationId: '987654321',
  reservationNumber: '7445637666655',
  url: null,
  quote: { roomType: 'Monoambientes', total: 121000, currency: 'ARS' },
};

function setup(
  row = booking(),
  claimed = 1,
  cloudbedsSource: string | null = null,
) {
  const prisma = {
    apiClient: {
      findUnique: jest.fn().mockResolvedValue({ cloudbedsSource }),
    },
    partnerBookingRequest: {
      updateMany: jest.fn().mockResolvedValue({ count: claimed }),
      findUniqueOrThrow: jest.fn().mockResolvedValue(row),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
    },
    property: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ cloudbedsWidgetPropertyId: '179484' }),
    },
  };
  const gateway = {
    enabled: true,
    source: undefined,
    defaultCountry: 'Argentina',
    resolvePropertyCode: jest.fn().mockResolvedValue('DFC'),
    resolveRoomType: jest.fn().mockResolvedValue({
      name: 'Monoambientes',
      available: ['Monoambientes'],
    }),
    quote: jest.fn().mockResolvedValue({
      roomType: 'Monoambientes',
      total: 121000,
      currency: 'ARS',
    }),
    createReservation: jest.fn().mockResolvedValue(reservation),
    cancelReservation: jest.fn().mockResolvedValue({
      reservationId: '987654321',
      status: 'CANCELLED',
      cancellationNumber: '37370311304',
      alreadyCancelled: false,
    }),
  };
  const bookings = {
    transition: jest.fn(
      (_id: string, _from: string, data: Record<string, unknown>) =>
        Promise.resolve({ ...row, ...data }),
    ),
    afterGatewayAction: jest.fn(),
    notifyGatewayFailure: jest.fn(),
  };
  const service = new PartnerBookingSyncService(
    prisma as never,
    gateway as never,
    bookings as never,
  );
  const updates = () =>
    prisma.partnerBookingRequest.update.mock.calls.map(
      (c) => (c as [{ data: Record<string, unknown> }])[0].data,
    );
  return { service, prisma, gateway, bookings, updates };
}

describe('PartnerBookingSyncService', () => {
  it('cotiza y crea con la fuente de Cloudbeds de la organización', async () => {
    const { service, gateway, prisma } = setup(booking(), 1, ' DEPPTO ');
    await service.process('b1');

    expect(prisma.apiClient.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'c1' } }),
    );
    const withSource = expect.objectContaining({ source: 'DEPPTO' }) as unknown;
    expect(gateway.quote).toHaveBeenCalledWith('DFC', withSource);
    expect(gateway.createReservation).toHaveBeenCalledWith(
      'DFC',
      'b1',
      withSource,
    );
  });

  it('sin fuente propia usa la general del gateway', async () => {
    const { service, gateway } = setup();
    await service.process('b1');
    expect(gateway.quote).toHaveBeenCalledWith(
      'DFC',
      expect.objectContaining({ source: undefined }),
    );
  });

  it('crea la reserva con el ID de la solicitud como idempotency-key y la confirma', async () => {
    const { service, gateway, bookings, updates } = setup();
    await service.process('b1');

    expect(gateway.quote).toHaveBeenCalledWith(
      'DFC',
      expect.objectContaining({
        roomType: 'Monoambientes',
        checkIn: '2026-12-15',
        checkOut: '2026-12-17',
      }),
    );
    expect(updates()[0]).toHaveProperty('gatewaySubmittedAt');
    expect(gateway.createReservation).toHaveBeenCalledWith(
      'DFC',
      'b1',
      expect.objectContaining({
        roomType: 'Monoambientes',
        adults: 2,
        kids: 0,
        guest: expect.objectContaining({
          email: 'ana@example.com',
          country: 'Argentina',
        }) as unknown,
      }),
    );
    expect(bookings.transition).toHaveBeenCalledWith(
      'b1',
      'PENDING',
      expect.objectContaining({
        status: 'CONFIRMED',
        cloudbedsReservationId: '7445637666655',
        gatewayReservationId: '987654321',
        gatewayState: 'DONE',
        priceMismatch: false,
      }),
      expect.any(String),
    );
    expect(bookings.afterGatewayAction).toHaveBeenCalled();
  });

  it('no hace nada si no consigue reservar la solicitud (en curso o terminada)', async () => {
    const { service, gateway } = setup(booking(), 0);
    await service.process('b1');
    expect(gateway.createReservation).not.toHaveBeenCalled();
  });

  it('si Cloudbeds cotiza otro precio no la crea y pasa al admin', async () => {
    const { service, gateway, bookings, updates } = setup();
    gateway.quote.mockResolvedValue({
      roomType: 'Monoambientes',
      total: 150000,
      currency: 'ARS',
    });
    await service.process('b1');
    expect(gateway.createReservation).not.toHaveBeenCalled();
    expect(updates()).toContainEqual({ priceMismatch: true });
    expect(updates()).toContainEqual(
      expect.objectContaining({ gatewayState: 'FAILED' }),
    );
    expect(bookings.notifyGatewayFailure).toHaveBeenCalledWith('b1');
  });

  it('cotiza y crea con el plan de tarifa que eligió el partner', async () => {
    const { service, gateway } = setup(booking({ rateId: '3280332' }));
    gateway.quote.mockResolvedValue({
      roomType: 'Monoambientes',
      rateId: '3280332',
      total: 121000,
      currency: 'ARS',
    });
    await service.process('b1');
    const withPlan = expect.objectContaining({ rateId: '3280332' }) as unknown;
    expect(gateway.quote).toHaveBeenCalledWith('DFC', withPlan);
    expect(gateway.createReservation).toHaveBeenCalledWith(
      'DFC',
      'b1',
      withPlan,
    );
  });

  it('al reintentar, si el precio ya coincide, quita la marca de revisar precio', async () => {
    const { service, bookings, updates } = setup(
      booking({ priceMismatch: true }),
    );
    await service.process('b1');
    expect(updates()).toContainEqual({ priceMismatch: false });
    expect(bookings.transition).toHaveBeenCalledWith(
      'b1',
      'PENDING',
      expect.objectContaining({ status: 'CONFIRMED', priceMismatch: false }),
      expect.any(String),
    );
  });

  it('si el gateway ignora el plan no la crea, ni al reintentar con el precio revisado', async () => {
    const { service, gateway, updates } = setup(
      booking({ rateId: '3280332', priceMismatch: true }),
    );
    await service.process('b1');
    expect(gateway.createReservation).not.toHaveBeenCalled();
    expect(updates()).toContainEqual(
      expect.objectContaining({ gatewayState: 'FAILED' }),
    );
  });

  it('en un reintento después de enviar no vuelve a cotizar: concilia con la misma clave', async () => {
    const { service, gateway } = setup(
      booking({ gatewaySubmittedAt: new Date(), gatewayAttempts: 2 }),
    );
    await service.process('b1');
    expect(gateway.quote).not.toHaveBeenCalled();
    expect(gateway.createReservation).toHaveBeenCalledWith(
      'DFC',
      'b1',
      expect.anything(),
    );
  });

  it('sin disponibilidad la rechaza con el motivo para el partner', async () => {
    const { service, gateway, bookings } = setup();
    gateway.createReservation.mockRejectedValue(
      new GatewayError(
        409,
        'NOT_AVAILABLE',
        'Sin disponibilidad para Monoambientes',
      ),
    );
    await service.process('b1');
    expect(bookings.transition).toHaveBeenCalledWith(
      'b1',
      'PENDING',
      expect.objectContaining({
        status: 'REJECTED',
        rejectionReason: 'Sin disponibilidad para esas fechas en Cloudbeds',
        gatewayState: 'DONE',
      }),
      expect.any(String),
    );
  });

  it('ante RESULT_UNKNOWN programa un reintento', async () => {
    const { service, gateway, bookings, updates } = setup();
    gateway.createReservation.mockRejectedValue(
      new GatewayError(502, 'RESULT_UNKNOWN', 'No se pudo leer el resultado'),
    );
    const before = Date.now();
    await service.process('b1');
    const retry = updates().find((u) => 'gatewayLastError' in u)!;
    expect(retry.gatewayState).toBeUndefined();
    expect(
      (retry.gatewayNextAttemptAt as Date).getTime(),
    ).toBeGreaterThanOrEqual(before + RETRY_DELAYS_MS[0]);
    expect(bookings.notifyGatewayFailure).not.toHaveBeenCalled();
  });

  it('agotados los reintentos pasa al admin', async () => {
    const { service, gateway, bookings, updates } = setup(
      booking({
        gatewaySubmittedAt: new Date(),
        gatewayAttempts: RETRY_DELAYS_MS.length + 1,
      }),
    );
    gateway.createReservation.mockRejectedValue(
      new GatewayError(503, 'AUTH_REQUIRED', 'La sesión venció'),
    );
    await service.process('b1');
    expect(updates()).toContainEqual(
      expect.objectContaining({ gatewayState: 'FAILED' }),
    );
    expect(bookings.notifyGatewayFailure).toHaveBeenCalled();
  });

  it('un error de configuración (UI_CHANGED, WRITES_DISABLED…) pasa al admin sin reintentar', async () => {
    const { service, gateway, updates } = setup();
    gateway.createReservation.mockRejectedValue(
      new GatewayError(403, 'WRITES_DISABLED', 'Escrituras deshabilitadas'),
    );
    await service.process('b1');
    expect(updates()).toContainEqual(
      expect.objectContaining({ gatewayState: 'FAILED' }),
    );
  });

  it('si la categoría no existe en el gateway pasa al admin', async () => {
    const { service, gateway, updates } = setup();
    gateway.resolveRoomType.mockResolvedValue({
      name: null,
      available: ['Suite'],
    });
    await service.process('b1');
    expect(gateway.createReservation).not.toHaveBeenCalled();
    expect(updates()).toContainEqual(
      expect.objectContaining({
        gatewayState: 'FAILED',
        gatewayLastError: expect.stringContaining('Suite') as unknown,
      }),
    );
  });

  it('resuelve la propiedad si al crear la solicitud el gateway no respondió', async () => {
    const { service, gateway, updates } = setup(
      booking({ gatewayPropertyCode: null }),
    );
    await service.process('b1');
    expect(gateway.resolvePropertyCode).toHaveBeenCalledWith('179484');
    expect(updates()).toContainEqual({ gatewayPropertyCode: 'DFC' });
    expect(gateway.createReservation).toHaveBeenCalled();
  });

  it('cancela en Cloudbeds una reserva creada por el gateway', async () => {
    const { service, gateway, bookings } = setup(
      booking({
        status: 'CANCELLATION_REQUESTED',
        gatewayState: 'CANCEL',
        gatewayReservationId: '987654321',
      }),
    );
    await service.process('b1');
    expect(gateway.cancelReservation).toHaveBeenCalledWith('DFC', '987654321');
    expect(bookings.transition).toHaveBeenCalledWith(
      'b1',
      'CANCELLATION_REQUESTED',
      expect.objectContaining({ status: 'CANCELLED', gatewayState: 'DONE' }),
      expect.any(String),
    );
  });

  it('si no se puede cancelar en Cloudbeds pasa al admin', async () => {
    const { service, gateway, updates } = setup(
      booking({
        status: 'CANCELLATION_REQUESTED',
        gatewayState: 'CANCEL',
        gatewayReservationId: '987654321',
      }),
    );
    gateway.cancelReservation.mockRejectedValue(
      new GatewayError(409, 'NOT_CANCELLABLE', 'La reserva está hospedada'),
    );
    await service.process('b1');
    expect(updates()).toContainEqual(
      expect.objectContaining({ gatewayState: 'FAILED' }),
    );
  });
});
