import { createHmac } from 'node:crypto';
import { TokenCipher } from '../../assistant-chat/token-cipher';
import {
  PartnerWebhooksService,
  RETRY_DELAYS_MS,
} from './partner-webhooks.service';
import { signWebhook, webhookHeaders } from './webhook-signature';

// Sin DNS real en los tests: toda URL cuenta como pública.
jest.mock('./webhook-url-guard', () => ({
  checkWebhookUrl: jest.fn().mockResolvedValue({ ok: true }),
}));

const JWT_SECRET ='jwt-secret-de-prueba-0123456789abcdef';
const SECRET = 'secreto-compartido-de-prueba-0123456789';
const URL = 'https://partner.example.com/api/weflex-webhook';
const PAYLOAD =
  '{"event":"booking.status_changed","data":{"id":"b1","status":"CONFIRMED"},"timestamp":"2026-11-21T14:00:00.000Z"}';

describe('firma del webhook', () => {
  it('coincide con el vector de prueba del contrato', () => {
    expect(
      signWebhook(
        'ejemplo-solo-para-pruebas-0123456789abcdef',
        '1795269605',
        '{"event":"booking.status_changed","data":{"id":"7c0e6b1a-2f4d-4b8e-9a61-5d3c2b1a0f99","status":"PENDING"}}',
      ),
    ).toBe(
      'v1=1f3db5cb31e459b1e9b77f83daca22879aebdbe1a7399cd271b690f9524226cc',
    );
  });

  it('firma `<timestamp>.<body>` con el timestamp del header', () => {
    const headers = webhookHeaders(SECRET, PAYLOAD, 1_795_269_605_123);
    expect(headers['X-Weflex-Timestamp']).toBe('1795269605');
    const expected = createHmac('sha256', SECRET)
      .update(`1795269605.${PAYLOAD}`)
      .digest('hex');
    expect(headers['X-Weflex-Signature']).toBe(`v1=${expected}`);
  });
});

function makeService(opts: { attempts?: number; enabled?: boolean } = {}) {
  const cipher = new TokenCipher(JWT_SECRET, 'partner-webhook-secret');
  const delivery = {
    id: 'd1',
    clientId: 'c1',
    bookingId: 'b1',
    bookingStatus: 'CONFIRMED',
    payload: PAYLOAD,
    attempts: opts.attempts ?? 1,
    client: {
      name: 'Acme',
      webhook: {
        url: URL,
        secretEnc: cipher.encrypt(SECRET),
        enabled: opts.enabled ?? true,
      },
    },
    booking: { externalReference: 'DEP-1' },
  };
  const prisma = {
    partnerWebhookDelivery: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: jest.fn().mockResolvedValue(delivery),
      update: jest.fn().mockResolvedValue({}),
      create: jest.fn().mockResolvedValue({ id: 'd1' }),
    },
    apiClientWebhook: { findUnique: jest.fn() },
  };
  const notifications = { sendToRole: jest.fn().mockResolvedValue([]) };
  const audit = { log: jest.fn() };
  const config = {
    get: (k: string) => (k === 'JWT_SECRET' ? JWT_SECRET : ''),
  };
  const service = new PartnerWebhooksService(
    prisma as never,
    notifications as never,
    audit as never,
    config as never,
  );
  const updateData = () =>
    (
      prisma.partnerWebhookDelivery.update.mock.calls[0] as [
        { data: Record<string, unknown> },
      ]
    )[0].data;
  return { service, prisma, notifications, updateData };
}

const mockFetch = (status: number, body = '') =>
  jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(new Response(body || null, { status }));

describe('PartnerWebhooksService', () => {
  afterEach(() => jest.restoreAllMocks());

  describe('enqueue', () => {
    it('sin webhook activo no encola nada', async () => {
      const { service, prisma } = makeService();
      prisma.apiClientWebhook.findUnique.mockResolvedValue(null);
      const id = await service.enqueue(prisma as never, {
        clientId: 'c1',
        bookingId: 'b1',
        status: 'CONFIRMED',
        data: { id: 'b1' },
        changedAt: new Date(),
      });
      expect(id).toBeNull();
      expect(prisma.partnerWebhookDelivery.create).not.toHaveBeenCalled();
    });

    it('guarda el body con event, data y timestamp del cambio', async () => {
      const { service, prisma } = makeService();
      prisma.apiClientWebhook.findUnique.mockResolvedValue({ enabled: true });
      await service.enqueue(prisma as never, {
        clientId: 'c1',
        bookingId: 'b1',
        status: 'REJECTED',
        data: { id: 'b1', status: 'REJECTED' },
        changedAt: new Date('2026-11-21T14:00:00.000Z'),
      });
      const { data } = (
        prisma.partnerWebhookDelivery.create.mock.calls[0] as [
          { data: { payload: string; bookingStatus: string } },
        ]
      )[0];
      expect(data.bookingStatus).toBe('REJECTED');
      expect(JSON.parse(data.payload)).toEqual({
        event: 'booking.status_changed',
        data: { id: 'b1', status: 'REJECTED' },
        timestamp: '2026-11-21T14:00:00.000Z',
      });
    });
  });

  describe('deliver', () => {
    it('2xx: entregado, envía los mismos bytes firmados', async () => {
      const { service, updateData } = makeService();
      const fetch = mockFetch(
        200,
        '{"received":true,"outcome":"applied","status":"CONFIRMED"}',
      );
      await service.deliver('d1');

      const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(URL);
      expect(init.body).toBe(PAYLOAD);
      const headers = init.headers as Record<string, string>;
      expect(headers['X-Weflex-Signature']).toBe(
        signWebhook(SECRET, headers['X-Weflex-Timestamp'], PAYLOAD),
      );
      expect(updateData()).toMatchObject({
        state: 'DELIVERED',
        nextAttemptAt: null,
        lastStatusCode: 200,
        lastError: null,
      });
    });

    it('5xx: queda pendiente y reintenta en 1 minuto', async () => {
      const { service, updateData } = makeService({ attempts: 1 });
      mockFetch(503, '{"code":"processing_unavailable","retryable":true}');
      const before = Date.now();
      await service.deliver('d1');
      const data = updateData();
      expect(data.state).toBe('PENDING');
      expect(data.lastError).toBe('HTTP 503 processing_unavailable');
      const next = (data.nextAttemptAt as Date).getTime();
      expect(next).toBeGreaterThanOrEqual(before + RETRY_DELAYS_MS[0]);
    });

    it('error de red: reintenta', async () => {
      const { service, updateData } = makeService({ attempts: 2 });
      jest
        .spyOn(global, 'fetch')
        .mockRejectedValue(new TypeError('fetch failed'));
      await service.deliver('d1');
      expect(updateData().state).toBe('PENDING');
    });

    it('409: no reintenta y avisa a los admins', async () => {
      const { service, updateData, notifications } = makeService();
      mockFetch(
        409,
        '{"code":"booking_conflict","reason":"confirmation_code_mismatch"}',
      );
      await service.deliver('d1');
      expect(updateData()).toMatchObject({
        state: 'FAILED',
        nextAttemptAt: null,
        lastStatusCode: 409,
        lastError: 'HTTP 409 booking_conflict / confirmation_code_mismatch',
      });
      expect(notifications.sendToRole).toHaveBeenCalledWith(
        'ADMIN',
        expect.objectContaining({ type: 'GENERIC' }),
      );
    });

    it('agotados los reintentos queda FAILED', async () => {
      const { service, updateData } = makeService({
        attempts: RETRY_DELAYS_MS.length + 1,
      });
      mockFetch(500);
      await service.deliver('d1');
      expect(updateData().state).toBe('FAILED');
    });

    it('webhook desactivado: no envía', async () => {
      const { service, updateData } = makeService({ enabled: false });
      const fetch = mockFetch(200);
      await service.deliver('d1');
      expect(fetch).not.toHaveBeenCalled();
      expect(updateData().state).toBe('FAILED');
    });

    it('si otro proceso ya la tomó, no hace nada', async () => {
      const { service, prisma } = makeService();
      prisma.partnerWebhookDelivery.updateMany.mockResolvedValue({ count: 0 });
      const fetch = mockFetch(200);
      await service.deliver('d1');
      expect(fetch).not.toHaveBeenCalled();
    });
  });
});
