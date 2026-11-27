/**
 * Firma de las notificaciones (webhooks) de Mercado Pago. Sin SDK: Web Crypto (anda igual en Workers y Node).
 *
 * Header `x-signature: ts=<timestamp>,v1=<hmac>` y header `x-request-id`. El manifest que se firma es
 *
 *   id:<data.id>;request-id:<x-request-id>;ts:<ts>;
 *
 * con `data.id` el del query string de la notificación (?data.id=ORD…), en minúsculas (la doc lo pide para
 * los alfanuméricos; en uno numérico no cambia nada). Si falta `x-request-id`, esa parte no va. HMAC-SHA256
 * con la "firma secreta" del webhook (Tus integraciones → Webhooks), en hex.
 *
 * La comparación es en tiempo constante (crypto.subtle.verify). `ts` viene en milisegundos (el ejemplo de
 * la doc: 1742505638683); uno de 10 dígitos se toma como segundos. Contra el replay, se rechaza una firma
 * con `ts` a más de TOLERANCIA_FIRMA_MS de la hora del servidor. Igual, repetir una notificación no hace
 * daño: el servidor nunca usa el cuerpo (consulta la order a Mercado Pago) y todo es idempotente.
 */

/** Diferencia máxima entre `ts` y la hora del servidor (en los dos sentidos). */
export const TOLERANCIA_FIRMA_MS = 10 * 60 * 1000;

export interface FirmaWebhook {
  ts: string;
  /** HMAC en hex, en minúsculas. */
  v1: string;
}

const MAX_HEADER = 512;
/** x-request-id: un UUID en la práctica. Se acota para que no entre cualquier cosa al manifest. */
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** data.id de una order (ORD…) o de otro recurso (numérico). */
export const DATA_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function parsearFirma(header: string | null | undefined): FirmaWebhook | null {
  if (!header || header.length > MAX_HEADER) return null;
  let ts: string | undefined;
  let v1: string | undefined;
  for (const parte of header.split(',')) {
    const i = parte.indexOf('=');
    if (i < 0) continue;
    const clave = parte.slice(0, i).trim();
    const valor = parte.slice(i + 1).trim();
    if (clave === 'ts') ts = valor;
    else if (clave === 'v1') v1 = valor;
  }
  if (!ts || !/^\d{1,16}$/.test(ts) || !v1 || !/^[0-9a-f]{64}$/i.test(v1)) return null;
  return { ts, v1: v1.toLowerCase() };
}

export function manifiestoFirma({ dataId, requestId, ts }: { dataId: string; requestId: string | null; ts: string }): string {
  return `id:${dataId.toLowerCase()};${requestId ? `request-id:${requestId};` : ''}ts:${ts};`;
}

const codificar = (texto: string) => new TextEncoder().encode(texto);

function claveHmac(secreto: string, uso: KeyUsage): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', codificar(secreto), { name: 'HMAC', hash: 'SHA-256' }, false, [uso]);
}

function bytesDeHex(hex: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

/** `ts` → milisegundos (10 dígitos o menos: segundos). */
export function tsEnMs(ts: string): number {
  const n = Number(ts);
  return ts.length <= 10 ? n * 1000 : n;
}

export type VerificacionFirma = { ok: true } | { ok: false; motivo: 'formato' | 'firma' | 'vencida' };

export interface EntradaFirma {
  /** Header x-signature. */
  firma: string | null | undefined;
  /** Header x-request-id. */
  requestId: string | null | undefined;
  /** data.id del query string (el que después se consulta a Mercado Pago). */
  dataId: string | null | undefined;
  secreto: string;
  ahora?: Date | undefined;
  toleranciaMs?: number | undefined;
}

export async function verificarFirmaWebhook(e: EntradaFirma): Promise<VerificacionFirma> {
  const firma = parsearFirma(e.firma);
  const requestId = e.requestId?.trim() || null;
  if (!firma || !e.dataId || !DATA_ID.test(e.dataId) || (requestId !== null && !REQUEST_ID.test(requestId)) || !e.secreto) {
    return { ok: false, motivo: 'formato' };
  }
  const clave = await claveHmac(e.secreto, 'verify');
  const valida = await crypto.subtle.verify(
    'HMAC',
    clave,
    bytesDeHex(firma.v1),
    codificar(manifiestoFirma({ dataId: e.dataId, requestId, ts: firma.ts })),
  );
  if (!valida) return { ok: false, motivo: 'firma' };
  const ahora = (e.ahora ?? new Date()).getTime();
  if (Math.abs(ahora - tsEnMs(firma.ts)) > (e.toleranciaMs ?? TOLERANCIA_FIRMA_MS)) return { ok: false, motivo: 'vencida' };
  return { ok: true };
}

/** Lo que firma Mercado Pago (para el MP falso de los tests y los vectores de prueba). */
export async function firmarWebhook({
  dataId,
  requestId,
  ts,
  secreto,
}: {
  dataId: string;
  requestId: string | null;
  ts: string;
  secreto: string;
}): Promise<string> {
  const clave = await claveHmac(secreto, 'sign');
  const firma = new Uint8Array(await crypto.subtle.sign('HMAC', clave, codificar(manifiestoFirma({ dataId, requestId, ts }))));
  return Array.from(firma, (b) => b.toString(16).padStart(2, '0')).join('');
}
