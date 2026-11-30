import { createHmac } from 'node:crypto';

/**
 * Firma de los webhooks salientes de la Partner API.
 * Entrada firmada: `<timestamp>.<body HTTP crudo>`; header `v1=<hex HMAC-SHA256>`.
 */
export function signWebhook(
  secret: string,
  timestamp: string,
  body: string,
): string {
  const hex = createHmac('sha256', secret)
    .update(`${timestamp}.${body}`, 'utf8')
    .digest('hex');
  return `v1=${hex}`;
}

/** Headers de un intento de envío: timestamp y firma nuevos en cada intento. */
export function webhookHeaders(
  secret: string,
  body: string,
  now = Date.now(),
): Record<string, string> {
  const timestamp = String(Math.floor(now / 1000));
  return {
    'Content-Type': 'application/json',
    'User-Agent': 'Weflex-Webhooks/1.0',
    'X-Weflex-Timestamp': timestamp,
    'X-Weflex-Signature': signWebhook(secret, timestamp, body),
  };
}
