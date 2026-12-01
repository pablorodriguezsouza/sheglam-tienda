/**
 * Links firmados de los emails a clientas (newsletter y avisos de stock): confirmar la suscripción y darse
 * de baja SIN login. La firma es un HMAC-SHA256 con una clave propia derivada (HKDF, sal 'sg-links-clientas')
 * de PEDIDOS_HMAC_SECRET: una clave filtrada de otro uso (rate limit, tokens de pedidos) no sirve para esto.
 *
 *   confirmar newsletter  /newsletter/confirmar?id=<uuid>&v=<vence, epoch s>&f=<firma>   (vence a los 7 días)
 *   baja newsletter       /newsletter/baja?id=<uuid>&f=<firma>                          (no vence)
 *   baja avisos de stock  /avisos-stock/baja?id=<uuid>&f=<firma>                        (no vence)
 *
 * El id es el uuid de la fila (no el email: nada personal en la URL). Cada propósito firma un texto distinto
 * ('confirmar:…', 'baja-newsletter:…', 'baja-aviso:…'): una firma de baja no confirma nada y viceversa.
 * La verificación usa crypto.subtle.verify (comparación en tiempo constante). Web Crypto: anda igual en
 * Workers, Node y los tests.
 */

export type PropositoLink = 'confirmar' | 'baja-newsletter' | 'baja-aviso';

export const SAL_LINKS_CLIENTAS = 'sg-links-clientas';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** base64url de 32 bytes (43 caracteres). */
const FIRMA = /^[A-Za-z0-9_-]{43}$/;

const codificar = (texto: string) => new TextEncoder().encode(texto);

function base64url(bytes: Uint8Array): string {
  let binario = '';
  for (const byte of bytes) binario += String.fromCharCode(byte);
  return btoa(binario).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function desdeBase64url(texto: string): Uint8Array<ArrayBuffer> {
  const binario = atob(texto.replaceAll('-', '+').replaceAll('_', '/'));
  const bytes = new Uint8Array(binario.length);
  for (let i = 0; i < binario.length; i++) bytes[i] = binario.charCodeAt(i);
  return bytes;
}

const cache = new Map<string, Promise<CryptoKey>>();

/** Clave HMAC de los links (una vez por isolate y secreto). */
export function claveLinks(secreto: string): Promise<CryptoKey> {
  if (!secreto) return Promise.reject(new Error('claveLinks: falta el secreto del servidor'));
  let clave = cache.get(secreto);
  if (!clave) {
    if (cache.size >= 4) cache.clear();
    clave = crypto.subtle
      .importKey('raw', codificar(secreto), 'HKDF', false, ['deriveKey'])
      .then((base) =>
        crypto.subtle.deriveKey(
          { name: 'HKDF', hash: 'SHA-256', salt: codificar(SAL_LINKS_CLIENTAS), info: new Uint8Array(0) },
          base,
          { name: 'HMAC', hash: 'SHA-256', length: 256 },
          false,
          ['sign', 'verify'],
        ),
      );
    cache.set(secreto, clave);
  }
  return clave;
}

const mensaje = (proposito: PropositoLink, id: string, vence: number | null) =>
  `${proposito}:${id.toLowerCase()}:${vence === null ? '' : String(vence)}`;

export async function firmarLink(clave: CryptoKey, proposito: PropositoLink, id: string, vence: number | null = null): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.sign('HMAC', clave, codificar(mensaje(proposito, id, vence)))));
}

export interface LinkRecibido {
  id: string | null | undefined;
  firma: string | null | undefined;
  /** Solo la confirmación: vencimiento en segundos (epoch). */
  vence?: string | null | undefined;
}

/**
 * El id (en minúsculas) si la firma es válida para ese propósito y, en la confirmación, no venció; si no,
 * null (sin distinguir por qué). `ahoraMs` para tests.
 */
export async function verificarLink(
  clave: CryptoKey,
  proposito: PropositoLink,
  recibido: LinkRecibido,
  ahoraMs: number = Date.now(),
): Promise<string | null> {
  const id = recibido.id?.trim().toLowerCase() ?? '';
  const firma = recibido.firma?.trim() ?? '';
  if (!UUID.test(id) || !FIRMA.test(firma)) return null;
  let vence: number | null = null;
  if (proposito === 'confirmar') {
    if (!/^\d{1,12}$/.test(recibido.vence ?? '')) return null;
    vence = Number(recibido.vence);
    if (vence * 1000 < ahoraMs) return null;
  } else if (recibido.vence !== undefined && recibido.vence !== null && recibido.vence !== '') {
    return null;
  }
  const valida = await crypto.subtle.verify('HMAC', clave, desdeBase64url(firma), codificar(mensaje(proposito, id, vence)));
  return valida ? id : null;
}

const RUTAS: Readonly<Record<PropositoLink, string>> = {
  confirmar: '/newsletter/confirmar',
  'baja-newsletter': '/newsletter/baja',
  'baja-aviso': '/avisos-stock/baja',
};

/** URL absoluta del link firmado (`origen`: https://sheglam.uy). */
export async function urlFirmada(
  clave: CryptoKey,
  origen: string,
  proposito: PropositoLink,
  id: string,
  vence: number | null = null,
): Promise<string> {
  const parametros = new URLSearchParams({ id: id.toLowerCase() });
  if (vence !== null) parametros.set('v', String(vence));
  parametros.set('f', await firmarLink(clave, proposito, id, vence));
  return `${origen}${RUTAS[proposito]}?${parametros.toString()}`;
}
