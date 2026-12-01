/**
 * Piezas comunes de los formularios de clientas (newsletter, "Avisame cuando vuelva", seguimiento): el email
 * normalizado, las dependencias del servidor, el captcha (Turnstile) con sus contadores y el tiempo mínimo de
 * respuesta (anti-enumeración). Sin dependencias de Astro (tests/unit/clientas.test.ts).
 */
import { z } from 'zod';
import {
  CLAVE_SITEVERIFY_GLOBAL,
  LIMITES_IP,
  MAX_SITEVERIFY_POR_MINUTO,
  VENTANA_SITEVERIFY_SEGUNDOS,
  mensajeMuchosIntentos,
  type LimiteIndividual,
} from '../checkout/limites';
import type { EnviadorEmail } from '../email/resend';
import { avisarAlerta } from '../pedidos/avisos';
import type { RepositorioPedidos } from '../pedidos/repositorio';
import { clavesServidor, limitesPorIp, type ClavesServidor } from '../pedidos/seguridad';
import { MENSAJE_TURNSTILE, verificarTurnstile, type AccionTurnstile, type ConfigTurnstile } from '../pedidos/turnstile';
import type { RepositorioClientas } from './repositorio';

/**
 * Versión del texto del consentimiento que se muestra junto al checkbox (se guarda con cada alta). Si cambia
 * el texto (TEXTO_CONSENTIMIENTO_NEWSLETTER), cambiá también esta versión.
 */
export const VERSION_CONSENTIMIENTO = '2026-11';
export const TEXTO_CONSENTIMIENTO_NEWSLETTER =
  'Acepto recibir emails de SHE GLAM con novedades y promos. Me puedo dar de baja cuando quiera.';
export const TEXTO_CONSENTIMIENTO_AVISO = 'Acepto que me escriban a este email solo para avisarme cuando vuelva este talle.';

/**
 * Email como lo escribe la clienta → como se guarda: sin espacios alrededor, NFKC (letras "de ancho completo"
 * y similares a su forma común) y en minúsculas. La base compara además NORMALIZADO (sin "+etiqueta", Gmail
 * sin puntos: normalizar_email) para los topes por buzón y el seguimiento.
 */
export function normalizarEmailClienta(texto: string): string {
  return texto.normalize('NFKC').trim().toLowerCase();
}

export const MENSAJE_EMAIL_INVALIDO = 'Revisá el email: parece que le falta algo.';

export const EmailClientaSchema = z
  .string(MENSAJE_EMAIL_INVALIDO)
  .max(320, MENSAJE_EMAIL_INVALIDO)
  .transform(normalizarEmailClienta)
  .pipe(z.email(MENSAJE_EMAIL_INVALIDO).max(120, MENSAJE_EMAIL_INVALIDO));

/** Token de Turnstile tal como llega (Cloudflare los genera de hasta ~2 KB). */
export const TokenTurnstileSchema = z.string().min(1).max(2048);

/** "on" (checkbox de un formulario común), "1", "true" o true (JSON). */
export function marcado(valor: unknown): boolean {
  return valor === true || valor === 'on' || valor === '1' || valor === 'true';
}

export interface DepsClientas {
  /** Rate limit (limitar_tasas) y las alertas a la admin (cuota de emails, Turnstile). */
  repo: RepositorioPedidos;
  clientas: RepositorioClientas;
  /** Secreto del servidor (PEDIDOS_HMAC_SECRET): claves del rate limit y de los links firmados. */
  secreto: string;
  /** IP de la clienta (ipDe). */
  ip: string;
  /** Host de la request: Turnstile exige que el token sea de este sitio. */
  hostname: string;
  /** Origen absoluto del sitio (https://sheglam.uy) para los links de los emails. */
  origen: string;
  /** Link de WhatsApp de la tienda para los 429. */
  whatsapp: string;
  /** Si está, se exige un token de Turnstile válido. */
  turnstile?: ConfigTurnstile | null | undefined;
  /** Sin enviador (falta RESEND_API_KEY) no sale ningún email. */
  email?: EnviadorEmail | null | undefined;
  /** ctx.waitUntil: los emails salen después de responder; si no está, se esperan. */
  enSegundoPlano?: ((tarea: Promise<unknown>) => void) | undefined;
  /**
   * SOLO DESARROLLO: sin enviador de emails, recibe los links que se habrían mandado (el endpoint los deja en
   * el log). En producción nunca se pasa.
   */
  linkDesarrollo?: ((descripcion: string, url: string) => void) | undefined;
  /** Para tests. */
  ahora?: (() => number) | undefined;
  esperar?: ((ms: number) => Promise<void>) | undefined;
  maxSiteverifyMinuto?: number | undefined;
}

export type RespuestaClientas = { status: 200 | 400 | 404 | 409 | 429 | 503; cuerpo: Record<string, unknown> };

export const MENSAJE_INTERNO = 'No pudimos hacerlo ahora. Probá de nuevo en un rato o escribinos por WhatsApp 🤎';

export const respuestaInterna = (): RespuestaClientas => ({ status: 503, cuerpo: { ok: false, error: 'interno', mensaje: MENSAJE_INTERNO } });
export const respuestaTurnstile = (): RespuestaClientas => ({ status: 400, cuerpo: { ok: false, error: 'turnstile', mensaje: MENSAJE_TURNSTILE } });
export function respuestaLimite(espera: number, whatsapp: string): RespuestaClientas {
  return {
    status: 429,
    cuerpo: { ok: false, error: 'limite', mensaje: mensajeMuchosIntentos(espera), reintentarEnSegundos: espera, whatsapp },
  };
}

/** Rate limit de la conexión individual (/64 o /32). 0 = permitido; si no, segundos para reintentar. */
export async function limitarConexion(
  deps: Pick<DepsClientas, 'repo' | 'ip'>,
  claves: ClavesServidor,
  prefijo: string,
  limite: LimiteIndividual,
): Promise<number> {
  return deps.repo.limitarTasas(await limitesPorIp(claves, prefijo, deps.ip, limite, 'individual'));
}

/**
 * Turnstile con los mismos contadores que el checkout: antes de siteverify, el tope de la conexión individual
 * ('turnstile', compartido con el checkout) y el contador GLOBAL de llamadas a siteverify (solo alerta, M2).
 * 'ok' | 'turnstile' (token inválido) | segundos de espera (429).
 */
export async function verificarCaptcha(
  deps: DepsClientas,
  claves: ClavesServidor,
  token: string | undefined,
  accion: AccionTurnstile,
): Promise<'ok' | 'turnstile' | number> {
  if (!deps.turnstile) return 'ok';
  if (!token) return 'turnstile';
  const espera = await limitarConexion(deps, claves, 'turnstile', LIMITES_IP.turnstile);
  if (espera > 0) return espera;
  const tope = deps.maxSiteverifyMinuto ?? MAX_SITEVERIFY_POR_MINUTO;
  const global = await deps.repo.limitarTasas([{ clave: CLAVE_SITEVERIFY_GLOBAL, max: tope, ventanaSegundos: VENTANA_SITEVERIFY_SEGUNDOS, amplio: false }]);
  if (global > 0) {
    console.error(`turnstile (${accion}): ALERTA más de ${String(tope)} verificaciones por minuto en toda la tienda (posible ataque repartido)`);
    await avisarAlerta({ repo: deps.repo, email: deps.email, origen: deps.origen, enSegundoPlano: deps.enSegundoPlano }, 'alerta-turnstile');
  }
  const valido = await verificarTurnstile(token, { ip: deps.ip, hostname: deps.hostname, accion }, deps.turnstile);
  return valido ? 'ok' : 'turnstile';
}

export function clavesDe(deps: Pick<DepsClientas, 'secreto'>): Promise<ClavesServidor> {
  return clavesServidor(deps.secreto);
}

const esperarReal = (ms: number) => new Promise<void>((resolver) => setTimeout(resolver, ms));

/**
 * Corre `tarea` y no responde antes de `minimoMs` desde que empezó (encuentre o no, falle o no): el tiempo
 * de respuesta no dice si un email o un pedido existen. Los errores se propagan después de la espera.
 */
export async function conTiempoMinimo<T>(deps: Pick<DepsClientas, 'ahora' | 'esperar'>, minimoMs: number, tarea: () => Promise<T>): Promise<T> {
  const ahora = deps.ahora ?? Date.now;
  const esperar = deps.esperar ?? esperarReal;
  const inicio = ahora();
  try {
    return await tarea();
  } finally {
    const falta = minimoMs - (ahora() - inicio);
    if (falta > 0) await esperar(falta);
  }
}

/** Corre la tarea de email en segundo plano (si se puede) y nunca deja que un error salga de acá. */
export async function enFondo(deps: Pick<DepsClientas, 'enSegundoPlano'>, descripcion: string, tarea: () => Promise<void>): Promise<void> {
  const promesa = tarea().catch((error: unknown) => {
    console.error(`${descripcion}: ${error instanceof Error ? `${error.name}: ${error.message}`.slice(0, 300) : 'error desconocido'}`);
  });
  if (deps.enSegundoPlano) deps.enSegundoPlano(promesa);
  else await promesa;
}
