import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/**
 * La URL del webhook la carga la propia organización, así que no puede apuntar
 * a la red interna: si no, el envío (y la respuesta que guardamos) serviría
 * para leer servicios privados desde nuestro servidor (SSRF).
 */
const PRIVATE = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  PRIVATE.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 127], // :: y ::1
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
] as const) {
  PRIVATE.addSubnet(net, prefix, 'ipv6');
}

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true; // no es una IP: no se envía
  return PRIVATE.check(address, family === 6 ? 'ipv6' : 'ipv4');
}

export type WebhookUrlCheck =
  | { ok: true }
  /** `transient`: falló la resolución DNS, puede andar más tarde. */
  | { ok: false; reason: string; transient: boolean };

/** Verifica que el host de la URL resuelva solo a direcciones públicas. */
export async function checkWebhookUrl(url: string): Promise<WebhookUrlCheck> {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return { ok: false, reason: 'La URL no es válida', transient: false };
  }

  let addresses: string[];
  if (isIP(host)) {
    addresses = [host];
  } else {
    try {
      addresses = (await lookup(host, { all: true })).map((a) => a.address);
    } catch {
      return {
        ok: false,
        reason: `No se pudo resolver el dominio ${host}`,
        transient: true,
      };
    }
  }

  if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
    return {
      ok: false,
      reason: 'La URL tiene que apuntar a un servidor público de internet',
      transient: false,
    };
  }
  return { ok: true };
}
