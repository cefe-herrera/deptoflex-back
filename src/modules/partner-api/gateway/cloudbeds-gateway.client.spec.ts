import {
  CloudbedsGatewayClient,
  GatewayError,
  isPartnerError,
  isRetryable,
} from './cloudbeds-gateway.client';

const config = (values: Record<string, string>) =>
  ({ get: (k: string) => values[k] }) as never;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('CloudbedsGatewayClient', () => {
  const fetchMock = jest.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as never;
  });

  const client = () =>
    new CloudbedsGatewayClient(
      config({
        CLOUDBEDS_GATEWAY_URL: 'https://gw.test/',
        CLOUDBEDS_GATEWAY_API_KEY: 'cbgw_x',
      }),
    );

  it('queda deshabilitado sin URL o sin clave', () => {
    expect(new CloudbedsGatewayClient(config({})).enabled).toBe(false);
    expect(client().enabled).toBe(true);
  });

  it('cruza la propiedad por el ID de Cloudbeds y solo si admite escrituras', async () => {
    fetchMock.mockResolvedValue(
      json(200, {
        properties: [
          {
            code: 'RO',
            active: true,
            writesEnabled: false,
            cloudbedsId: '111',
          },
          {
            code: 'DFC',
            active: true,
            writesEnabled: true,
            cloudbedsId: '179484',
          },
        ],
      }),
    );
    const c = client();
    await expect(c.resolvePropertyCode('179484')).resolves.toBe('DFC');
    await expect(c.resolvePropertyCode('111')).resolves.toBeNull();
    await expect(c.resolvePropertyCode('999')).resolves.toBeNull();
    // cacheado
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://gw.test/v1/properties');
    expect((init.headers as Record<string, string>)['x-api-key']).toBe(
      'cbgw_x',
    );
  });

  it('sin cloudbedsId (gateway viejo) cruza por cloudbedsUrl', async () => {
    fetchMock.mockResolvedValue(
      json(200, {
        properties: [
          {
            code: 'DFC',
            active: true,
            writesEnabled: true,
            cloudbedsUrl: 'https://hotels.cloudbeds.com/connect/179484',
          },
        ],
      }),
    );
    await expect(client().resolvePropertyCode('179484')).resolves.toBe('DFC');
  });

  it('lista las activas y, si el gateway se cae, sigue con el último listado', async () => {
    jest.useFakeTimers();
    try {
      const c = client();
      fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
      await expect(c.activeProperties()).rejects.toMatchObject({
        code: 'NETWORK',
      });

      fetchMock.mockResolvedValueOnce(
        json(200, {
          properties: [
            {
              code: 'A',
              name: 'A',
              currency: 'ARS',
              active: true,
              cloudbedsId: '1',
            },
            {
              code: 'B',
              name: 'B',
              currency: 'ARS',
              active: false,
              cloudbedsId: '2',
            },
          ],
        }),
      );
      const expected = [{ cloudbedsId: '1', name: 'A', currency: 'ARS' }];
      await expect(c.activeProperties()).resolves.toEqual(expected);

      jest.advanceTimersByTime(6 * 60_000);
      fetchMock.mockResolvedValueOnce(json(200, { ok: true }));
      await expect(c.activeProperties()).resolves.toEqual(expected);
      // no vuelve a pedirlo enseguida
      await c.activeProperties();
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it('encuentra la categoría ignorando mayúsculas y acentos', async () => {
    fetchMock.mockResolvedValue(
      json(200, {
        property: 'DFC',
        roomTypes: [{ name: 'Habitación Doble' }],
        sources: [],
      }),
    );
    await expect(
      client().resolveRoomType('DFC', 'habitacion doble'),
    ).resolves.toEqual({
      name: 'Habitación Doble',
      available: ['Habitación Doble'],
    });
  });

  it('crea con idempotency-key y Cloudbeds le manda la confirmación al huésped', async () => {
    fetchMock.mockResolvedValue(
      json(201, { reservationId: '1', reservationNumber: '2' }),
    );
    await client().createReservation('DFC', 'b1', {
      checkIn: '2026-12-15',
      checkOut: '2026-12-17',
      roomType: 'Monoambientes',
      adults: 2,
      kids: 0,
      guest: {
        firstName: 'A',
        lastName: 'B',
        email: 'a@b.c',
        country: 'Argentina',
      },
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://gw.test/v1/properties/DFC/reservations');
    expect((init.headers as Record<string, string>)['idempotency-key']).toBe(
      'b1',
    );
    expect(JSON.parse(init.body as string)).toMatchObject({
      sendConfirmationEmail: true,
    });
  });

  it('convierte las respuestas de error en GatewayError', async () => {
    fetchMock.mockResolvedValue(
      json(409, { error: 'NOT_AVAILABLE', message: 'Sin disponibilidad' }),
    );
    const err = (await client()
      .quote('DFC', {
        checkIn: 'a',
        checkOut: 'b',
        roomType: 'x',
        adults: 1,
        kids: 0,
      })
      .catch((e: unknown) => e)) as GatewayError;
    expect(err).toBeInstanceOf(GatewayError);
    expect(err).toMatchObject({ status: 409, code: 'NOT_AVAILABLE' });
    expect(isPartnerError(err)).toBe(true);
    expect(isRetryable(err)).toBe(false);
  });

  it('un error de red se puede reintentar', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const err = (await client()
      .cancelReservation('DFC', '1')
      .catch((e: unknown) => e)) as GatewayError;
    expect(err.code).toBe('NETWORK');
    expect(isRetryable(err)).toBe(true);
  });

  it('clasifica los errores del gateway', () => {
    const e = (status: number, code: string) =>
      new GatewayError(status, code, '');
    expect(isRetryable(e(502, 'RESULT_UNKNOWN'))).toBe(true);
    expect(isRetryable(e(504, 'TIMEOUT'))).toBe(true);
    expect(isRetryable(e(409, 'IDEMPOTENCY_IN_PROGRESS'))).toBe(true);
    expect(isRetryable(e(503, 'AUTH_REQUIRED'))).toBe(true);
    expect(isRetryable(e(502, 'UI_CHANGED'))).toBe(false);
    expect(isRetryable(e(403, 'WRITES_DISABLED'))).toBe(false);
    expect(isRetryable(e(422, 'IDEMPOTENCY_MISMATCH'))).toBe(false);
    expect(isPartnerError(e(422, 'OCCUPANCY_EXCEEDED'))).toBe(true);
    expect(isPartnerError(e(404, 'ROOM_TYPE_NOT_FOUND'))).toBe(false);
  });
});
