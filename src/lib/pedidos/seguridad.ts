/**
 * Tokens, hashes y claves con Web Crypto (funciona igual en Workers, Node y el navegador).
 *
 * Claves del servidor: se derivan con HKDF-SHA256 de PEDIDOS_HMAC_SECRET (obligatorio en producción;
 * en desarrollo, si falta, de SUPABASE_SERVICE_ROLE_KEY: ver src/lib/pedidos/config.ts), con un salt
 * fijo por uso, así una clave filtrada de un uso no sirve para los otros:
 *   - 'sg-rate-limit'   → HMAC de IPs (claves de rate limit y orders.ip_hashes). Un SHA-256 de una IP
 *                          se revierte probando las 2³² IPv4; un HMAC sin la clave, no.
 *   - 'sg-token-pedido' → token del link del pedido derivado de la clave de idempotencia, para poder
 *                          devolver el mismo pedido en un reintento sin guardar el token en la base.
 *   - 'sg-idempotencia' → HMAC de la clave de idempotencia (orders.clave_idempotencia_hash).
 * Si se rota el secreto cambian las claves: los rate limits arrancan de cero, un reintento de una compra
 * en curso crea otro pedido y los links ya enviados siguen andando (en la base está el hash del token).
 */
import {
  NIVELES_IP,
  esNivelIndividual,
  type ClaveNivelIndividual,
  type ClaveNivelIp,
  type LimiteIndividual,
  type LimitePorNivel,
  type NivelIp,
} from '../checkout/limites';

/** 32 bytes en base64url sin padding = 43 caracteres. */
export const LARGO_TOKEN = 43;
/** Formato aceptado al recibir un token (se valida antes de hashear o consultar la base). */
export const TOKEN_VALIDO = /^[A-Za-z0-9_-]{32,128}$/;

const codificar = (texto: string) => new TextEncoder().encode(texto);

function base64url(bytes: Uint8Array): string {
  let binario = '';
  for (const byte of bytes) binario += String.fromCharCode(byte);
  return btoa(binario).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

/** Token aleatorio de 256 bits. */
export function generarToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** SHA-256 en hex (64 caracteres). En la base se guarda SOLO esto, nunca el token. */
export async function sha256Hex(texto: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', codificar(texto))));
}

// ---------------------------------------------------------------------------
// Claves derivadas (HKDF) y HMAC
// ---------------------------------------------------------------------------
export interface ClavesServidor {
  /** HMAC-SHA256 para IPs (rate limit y límite de pendientes). */
  readonly tasa: CryptoKey;
  /** HMAC-SHA256 para el token del link del pedido. */
  readonly token: CryptoKey;
  /** HMAC-SHA256 para la clave de idempotencia. */
  readonly idempotencia: CryptoKey;
}

export const SAL_RATE_LIMIT = 'sg-rate-limit';
export const SAL_TOKEN_PEDIDO = 'sg-token-pedido';
export const SAL_IDEMPOTENCIA = 'sg-idempotencia';

async function derivarHmac(base: CryptoKey, sal: string): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: codificar(sal), info: new Uint8Array(0) },
    base,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign'],
  );
}

async function derivarClaves(secreto: string): Promise<ClavesServidor> {
  const base = await crypto.subtle.importKey('raw', codificar(secreto), 'HKDF', false, ['deriveKey']);
  const [tasa, token, idempotencia] = await Promise.all([
    derivarHmac(base, SAL_RATE_LIMIT),
    derivarHmac(base, SAL_TOKEN_PEDIDO),
    derivarHmac(base, SAL_IDEMPOTENCIA),
  ]);
  return { tasa, token, idempotencia };
}

const cache = new Map<string, Promise<ClavesServidor>>();

/** Claves derivadas del secreto del servidor (se calculan una vez por isolate). */
export function clavesServidor(secreto: string): Promise<ClavesServidor> {
  if (!secreto) return Promise.reject(new Error('clavesServidor: falta el secreto del servidor'));
  let claves = cache.get(secreto);
  if (!claves) {
    if (cache.size >= 4) cache.clear();
    claves = derivarClaves(secreto);
    cache.set(secreto, claves);
  }
  return claves;
}

async function hmac(clave: CryptoKey, texto: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.sign('HMAC', clave, codificar(texto)));
}

/** HMAC-SHA256 en hex (64 caracteres). */
export async function hmacHex(clave: CryptoKey, texto: string): Promise<string> {
  return hex(await hmac(clave, texto));
}

/**
 * Clave de rate limit sin datos personales (Ley 18.331: minimizar datos): HMAC del valor, no reversible
 * sin la clave del servidor. Ej. claveTasa(claves, 'checkout-v4-32', '190.64.1.2') → 'checkout-v4-32:3f2a…'
 * (32 hex).
 */
export async function claveTasa(claves: ClavesServidor, prefijo: string, valor: string): Promise<string> {
  return `${prefijo}:${(await hmacHex(claves.tasa, `${prefijo}:${valor}`)).slice(0, 32)}`;
}

/** HMAC (hex) de un nivel de la IP (nivelesIp), para orders.ip_hashes. */
export function hashIp(claves: ClavesServidor, nivel: string, bloque: string): Promise<string> {
  return hmacHex(claves.tasa, `ip:${nivel}:${bloque}`);
}

/**
 * Token del link del pedido: base64url(HMAC-SHA256(claveToken, 'pedido:' + claveIdempotencia)).
 * Es determinístico para poder devolver la misma URL en un reintento idempotente; sin la clave del
 * servidor no se puede calcular, y la clave de idempotencia (UUID v4, 122 bits) solo la conoce el navegador.
 */
export async function tokenDePedido(claves: ClavesServidor, claveIdempotencia: string): Promise<string> {
  return base64url(await hmac(claves.token, `pedido:${claveIdempotencia.toLowerCase()}`));
}

/** HMAC (hex) de la clave de idempotencia, para orders.clave_idempotencia_hash. */
export function hashClaveIdempotencia(claves: ClavesServidor, claveIdempotencia: string): Promise<string> {
  return hmacHex(claves.idempotencia, `idempotencia:${claveIdempotencia.toLowerCase()}`);
}

/** JSON con las claves ordenadas (para hashear objetos de forma estable). */
export function jsonCanonico(valor: unknown): string {
  return JSON.stringify(valor, (_clave, v: unknown) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)));
    }
    return v;
  });
}

// ---------------------------------------------------------------------------
// IPs
// ---------------------------------------------------------------------------
function ipv4(texto: string): string | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(texto);
  if (!m) return null;
  const partes = m.slice(1).map(Number);
  return partes.every((n) => n <= 255) ? partes.join('.') : null;
}

/** Los 8 grupos de 16 bits de una IPv6 (acepta '::' y una IPv4 al final), o null si no es válida. */
function gruposIpv6(texto: string): number[] | null {
  if (!/^[0-9a-f:.]+$/.test(texto)) return null;
  let t = texto;
  const ultimo = t.lastIndexOf(':');
  if (ultimo < 0) return null;
  const cola = t.slice(ultimo + 1);
  if (cola.includes('.')) {
    const v4 = ipv4(cola);
    if (!v4) return null;
    const [a = 0, b = 0, c = 0, d = 0] = v4.split('.').map(Number);
    t = `${t.slice(0, ultimo + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const mitades = t.split('::');
  if (mitades.length > 2) return null;
  const separar = (s: string | undefined) => (s ? s.split(':') : []);
  const izquierda = separar(mitades[0]);
  const derecha = separar(mitades[1]);
  const faltan = 8 - izquierda.length - derecha.length;
  if (mitades.length === 1 ? faltan !== 0 : faltan < 1) return null;
  const grupos = [...izquierda, ...Array.from({ length: mitades.length === 2 ? faltan : 0 }, () => '0'), ...derecha];
  if (grupos.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return grupos.map((g) => parseInt(g, 16));
}

type IpLeida =
  | { familia: 'ipv4'; octetos: number[] }
  | { familia: 'ipv6'; grupos: number[] }
  | { familia: 'invalida'; texto: string };

function leerIp(ip: string): IpLeida {
  const texto = ip
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
    .replace(/%.*$/, '');
  const v4 = ipv4(texto);
  if (v4) return { familia: 'ipv4', octetos: v4.split('.').map(Number) };
  const grupos = gruposIpv6(texto);
  if (!grupos) return { familia: 'invalida', texto: texto.slice(0, 64) };
  const [g0, g1, g2, g3, g4, g5, g6 = 0, g7 = 0] = grupos;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return { familia: 'ipv4', octetos: [g6 >> 8, g6 & 255, g7 >> 8, g7 & 255] };
  }
  return { familia: 'ipv6', grupos };
}

/** Bloque IPv6 de `prefijo` bits (múltiplo de 8, entre 8 y 64): '2001:db8:1:200::/56'. */
function bloqueIpv6(grupos: readonly number[], prefijo: number): string {
  const completos = Math.floor(prefijo / 16);
  const partes = grupos.slice(0, completos).map((g) => g.toString(16));
  const resto = prefijo % 16;
  if (resto > 0) partes.push((((grupos[completos] ?? 0) >> (16 - resto)) << (16 - resto)).toString(16));
  return `${partes.join(':')}::/${String(prefijo)}`;
}

/** Bloque IPv4 de `prefijo` bits (8, 16, 24 o 32): '190.64.1.2' (/32) o '190.64.1.0/24'. */
function bloqueIpv4(octetos: readonly number[], prefijo: number): string {
  const enteros = prefijo / 8;
  const partes = octetos.map((o, i) => (i < enteros ? o : 0)).join('.');
  return prefijo === 32 ? partes : `${partes}/${String(prefijo)}`;
}

/**
 * IP agrupada en su nivel más específico (es el bloque del primer nivel de nivelesIp):
 *   - IPv4 completa ('190.064.1.2' → '190.64.1.2').
 *   - IPv6 agrupada por /64 ('2001:db8:1:2:aaaa::1' → '2001:db8:1:2::/64'): a una casa o a un celular
 *     le dan un /64 entero, así que contar la IP exacta se esquiva cambiando los últimos 64 bits.
 *   - IPv4 mapeada en IPv6 ('::ffff:1.2.3.4') → como IPv4.
 * Algo que no es una IP queda marcado (no debería pasar detrás de Cloudflare).
 */
export function normalizarIp(ip: string): string {
  const leida = leerIp(ip);
  if (leida.familia === 'ipv4') return bloqueIpv4(leida.octetos, 32);
  if (leida.familia === 'ipv6') return bloqueIpv6(leida.grupos, 64);
  return `invalida:${leida.texto}`;
}

export interface NivelDeIp extends NivelIp {
  /** Bloque de la IP en este nivel ('2001:db8:1::/48', '190.64.1.0/24'). */
  bloque: string;
}

/**
 * Todos los niveles de la IP (NIVELES_IP), del más específico al menos:
 *   '2001:db8:1:2::9' → /64 '2001:db8:1:2::/64', /56 '2001:db8:1:0::/56', /48 '2001:db8:1::/48'
 *   '190.64.1.2'      → /32 '190.64.1.2', /24 '190.64.1.0/24'
 * Algo que no es una IP cuenta como un solo bloque con los topes de una IPv4 /32.
 */
export function nivelesIp(ip: string): NivelDeIp[] {
  const leida = leerIp(ip);
  if (leida.familia === 'ipv6') {
    return NIVELES_IP.ipv6.map((n) => ({ ...n, bloque: bloqueIpv6(leida.grupos, n.prefijo) }));
  }
  if (leida.familia === 'ipv4') {
    return NIVELES_IP.ipv4.map((n) => ({ ...n, bloque: bloqueIpv4(leida.octetos, n.prefijo) }));
  }
  const [masEspecifico] = NIVELES_IP.ipv4;
  return masEspecifico ? [{ ...masEspecifico, bloque: `invalida:${leida.texto}` }] : [];
}

/** Forma de RepositorioPedidos.limitarTasas (sin importar el repositorio). */
export interface LimiteTasaIp {
  clave: string;
  max: number;
  ventanaSegundos: number;
  /** Red compartida: si ya está bloqueada, limitar_tasas no le suma (suma en la conexión individual). */
  amplio: boolean;
}

/**
 * Qué niveles de la IP cuentan:
 *   'individual' → solo la conexión individual (/64 o /32): para lo que todavía no costó nada (ni captcha ni
 *                  token de pedido). Una request basura no puede bloquear a una red compartida entera.
 *   'amplios'    → solo las redes amplias (/56, /48; /24), para una segunda pasada después de algo que ya
 *                  costó (la conexión individual ya contó). Hoy no la usa ningún endpoint (B6: sesión,
 *                  cancelar y comprobante quedaron solo con la conexión individual).
 *   'todos'      → todos los niveles: el checkout después de Turnstile (o sin Turnstile, en desarrollo).
 */
export type AlcanceIp = 'individual' | 'amplios' | 'todos';

/** La conexión individual de la IP (el primer nivel de nivelesIp: /64 o /32). */
export function nivelIndividual(ip: string): NivelDeIp & { nivel: ClaveNivelIndividual } {
  const [primero] = nivelesIp(ip);
  if (!primero || !esNivelIndividual(primero.nivel)) throw new Error('nivelIndividual: la IP no tiene conexión individual');
  return { ...primero, nivel: primero.nivel };
}

/** Clave HMAC '<prefijo>-<nivel>:…' de la conexión individual (p. ej. 'cupon-checkout-v4-32:3f2a…'). */
export function claveTasaIndividual(claves: ClavesServidor, prefijo: string, ip: string): Promise<string> {
  const n = nivelIndividual(ip);
  return claveTasa(claves, `${prefijo}-${n.nivel}`, n.bloque);
}

/**
 * Rate limits de un endpoint para los niveles de la IP (del más específico al menos), para
 * repo.limitarTasas, que corta en el primero bloqueado. Claves HMAC '<prefijo>-<nivel>:…'
 * (p. ej. 'cupon-v6-48:3f2a…'): la IP no queda en claro. Los niveles amplios van marcados (`amplio`).
 */
export function limitesPorIp(
  claves: ClavesServidor,
  prefijo: string,
  ip: string,
  limite: LimiteIndividual,
  alcance: 'individual',
): Promise<LimiteTasaIp[]>;
export function limitesPorIp(
  claves: ClavesServidor,
  prefijo: string,
  ip: string,
  limite: LimitePorNivel,
  alcance?: AlcanceIp,
): Promise<LimiteTasaIp[]>;
export function limitesPorIp(
  claves: ClavesServidor,
  prefijo: string,
  ip: string,
  limite: LimitePorNivel | LimiteIndividual,
  alcance: AlcanceIp = 'todos',
): Promise<LimiteTasaIp[]> {
  const max = limite.max as Readonly<Partial<Record<ClaveNivelIp, number>>>;
  const niveles =
    alcance === 'individual'
      ? [nivelIndividual(ip)]
      : nivelesIp(ip).filter((n) => alcance === 'todos' || !esNivelIndividual(n.nivel));
  return Promise.all(
    niveles.map(async (n) => {
      const tope = max[n.nivel];
      if (tope === undefined) throw new Error(`limitesPorIp: falta el tope de ${n.nivel} para ${prefijo}`);
      return {
        clave: await claveTasa(claves, `${prefijo}-${n.nivel}`, n.bloque),
        max: tope,
        ventanaSegundos: limite.ventanaSegundos,
        amplio: !esNivelIndividual(n.nivel),
      };
    }),
  );
}

/** repo.limitarTasas sobre unos niveles; 0 si no hay ninguno (los amplios de algo que no es una IP). */
export function limitarEnNiveles(
  repo: { limitarTasas(limites: readonly LimiteTasaIp[]): Promise<number> },
  limites: readonly LimiteTasaIp[],
): Promise<number> {
  return limites.length > 0 ? repo.limitarTasas(limites) : Promise.resolve(0);
}

/**
 * `Authorization: Bearer <secreto>` de los crons (reconciliar Mercado Pago, avisos de stock). Compara los
 * SHA-256 (mismo largo siempre): el tiempo de comparación no filtra el secreto.
 */
export async function bearerValido(header: string | null, secreto: string): Promise<boolean> {
  const recibido = /^Bearer (.{1,512})$/.exec(header ?? '')?.[1] ?? '';
  const [a, b] = await Promise.all([sha256Hex(recibido), sha256Hex(secreto)]);
  let distinto = 0;
  for (let i = 0; i < a.length; i++) distinto |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return distinto === 0 && recibido.length > 0;
}

/** Error para logs: tipo y mensaje técnico, nunca el payload (que tiene datos de la clienta). */
export function describirError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 300);
  return 'error desconocido';
}
