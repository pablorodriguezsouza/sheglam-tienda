/**
 * Links firmados de los emails a clientas (newsletter y avisos de stock): confirmar la suscripción y darse
 * de baja SIN login. La firma es un HMAC-SHA256 con una clave propia derivada (HKDF, sal 'sg-links-clientas')
 * de PEDIDOS_HMAC_SECRET: una clave filtrada de otro uso (rate limit, tokens de pedidos) no sirve para esto.
 *
 *   confirmar newsletter  /newsletter/confirmar?id=<uuid>&v=<vence, epoch s>&c=<consentimiento, epoch µs>&f=<firma>
 *                                                                                       (vence a los 7 días)
 *   baja newsletter       /newsletter/baja?id=<uuid>&f=<firma>                          (no vence)
 *   baja avisos de stock  /avisos-stock/baja?id=<uuid>&f=<firma>                        (no vence)
 *
 * El id es el uuid de la fila (no el email: nada personal en la URL). Cada propósito firma un texto distinto
 * ('confirmar:…', 'baja-newsletter:…', 'baja-aviso:…'): una firma de baja no confirma nada y viceversa.
 * La confirmación firma además QUÉ consentimiento confirma (`c`: consentimiento_at de la fila, como lo devuelve
 * suscribir_newsletter): con una baja registrada, confirmar_newsletter solo la levanta con el link de un
 * consentimiento posterior a la baja, así que un link viejo no la revive aunque alguien haya vuelto a anotar
 * el email.
 * La verificación usa crypto.subtle.verify (comparación en tiempo constante). Web Crypto: anda igual en
 * Workers, Node y los tests.
 */

export type PropositoLink = 'confirmar' | 'baja-newsletter' | 'baja-aviso';
export type PropositoBaja = Exclude<PropositoLink, 'confirmar'>;

/** Lo que firma (y lleva) el link de confirmación, además del id. */
export interface DatosConfirmacion {
  /** Vencimiento, epoch en segundos. */
  vence: number;
  /** consentimiento_at de la fila, epoch en microsegundos. */
  consentimiento: number;
}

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

// Las bajas firman 'proposito:id:' (como siempre); la confirmación, 'confirmar:id:vence:consentimiento'.
const mensaje = (proposito: PropositoLink, id: string, confirmacion: DatosConfirmacion | null) =>
  `${proposito}:${id.toLowerCase()}:${confirmacion === null ? '' : `${String(confirmacion.vence)}:${String(confirmacion.consentimiento)}`}`;

const VENCE = /^\d{1,12}$/;
const CONSENTIMIENTO = /^\d{1,16}$/;
const enteroPositivo = (n: number) => Number.isSafeInteger(n) && n > 0;

async function firmar(clave: CryptoKey, proposito: PropositoLink, id: string, confirmacion: DatosConfirmacion | null): Promise<string> {
  if ((proposito === 'confirmar') !== (confirmacion !== null)) {
    throw new Error('firmarLink: la confirmación lleva vencimiento y consentimiento; las bajas, no');
  }
  if (confirmacion && (!enteroPositivo(confirmacion.vence) || !enteroPositivo(confirmacion.consentimiento))) {
    throw new Error('firmarLink: vencimiento o consentimiento inválido');
  }
  return base64url(new Uint8Array(await crypto.subtle.sign('HMAC', clave, codificar(mensaje(proposito, id, confirmacion)))));
}

export function firmarLink(clave: CryptoKey, proposito: 'confirmar', id: string, confirmacion: DatosConfirmacion): Promise<string>;
export function firmarLink(clave: CryptoKey, proposito: PropositoBaja, id: string): Promise<string>;
export function firmarLink(clave: CryptoKey, proposito: PropositoLink, id: string, confirmacion: DatosConfirmacion | null = null): Promise<string> {
  return firmar(clave, proposito, id, confirmacion);
}

export interface LinkRecibido {
  id: string | null | undefined;
  firma: string | null | undefined;
  /** Solo la confirmación: vencimiento en segundos (epoch). */
  vence?: string | null | undefined;
  /** Solo la confirmación: el consentimiento que confirma (consentimiento_at, microsegundos epoch). */
  consentimiento?: string | null | undefined;
}

const presente = (valor: string | null | undefined) => valor !== undefined && valor !== null && valor !== '';

async function verificar(
  clave: CryptoKey,
  proposito: PropositoLink,
  recibido: LinkRecibido,
  ahoraMs: number,
): Promise<{ id: string; confirmacion: DatosConfirmacion | null } | null> {
  const id = recibido.id?.trim().toLowerCase() ?? '';
  const firma = recibido.firma?.trim() ?? '';
  if (!UUID.test(id) || !FIRMA.test(firma)) return null;
  let confirmacion: DatosConfirmacion | null = null;
  if (proposito === 'confirmar') {
    if (!VENCE.test(recibido.vence ?? '') || !CONSENTIMIENTO.test(recibido.consentimiento ?? '')) return null;
    confirmacion = { vence: Number(recibido.vence), consentimiento: Number(recibido.consentimiento) };
    if (!enteroPositivo(confirmacion.consentimiento)) return null;
    if (confirmacion.vence * 1000 < ahoraMs) return null;
  } else if (presente(recibido.vence) || presente(recibido.consentimiento)) {
    return null;
  }
  const valida = await crypto.subtle.verify('HMAC', clave, desdeBase64url(firma), codificar(mensaje(proposito, id, confirmacion)));
  return valida ? { id, confirmacion } : null;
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
  return (await verificar(clave, proposito, recibido, ahoraMs))?.id ?? null;
}

/** Como verificarLink('confirmar'), con el consentimiento que firmó el link (para confirmar_newsletter). */
export async function verificarConfirmacion(
  clave: CryptoKey,
  recibido: LinkRecibido,
  ahoraMs: number = Date.now(),
): Promise<{ id: string; consentimiento: number } | null> {
  const r = await verificar(clave, 'confirmar', recibido, ahoraMs);
  return r?.confirmacion ? { id: r.id, consentimiento: r.confirmacion.consentimiento } : null;
}

const RUTAS: Readonly<Record<PropositoLink, string>> = {
  confirmar: '/newsletter/confirmar',
  'baja-newsletter': '/newsletter/baja',
  'baja-aviso': '/avisos-stock/baja',
};

/** URL absoluta del link firmado (`origen`: https://sheglam.uy). */
export function urlFirmada(clave: CryptoKey, origen: string, proposito: 'confirmar', id: string, confirmacion: DatosConfirmacion): Promise<string>;
export function urlFirmada(clave: CryptoKey, origen: string, proposito: PropositoBaja, id: string): Promise<string>;
export async function urlFirmada(
  clave: CryptoKey,
  origen: string,
  proposito: PropositoLink,
  id: string,
  confirmacion: DatosConfirmacion | null = null,
): Promise<string> {
  const parametros = new URLSearchParams({ id: id.toLowerCase() });
  if (confirmacion !== null) {
    parametros.set('v', String(confirmacion.vence));
    parametros.set('c', String(confirmacion.consentimiento));
  }
  parametros.set('f', await firmar(clave, proposito, id, confirmacion));
  return `${origen}${RUTAS[proposito]}?${parametros.toString()}`;
}
