/**
 * Cloudflare Turnstile en el checkout: el servidor verifica el token contra siteverify antes de tocar el
 * stock. Obligatorio en producción (falla cerrada; las claves de prueba de Cloudflare no se aceptan); si
 * existe TURNSTILE_SECRET_KEY el token se exige en cualquier entorno. Cuándo se activa: resolverTurnstile
 * en src/lib/pedidos/config.ts.
 *
 * Además de `success`, se exige que la respuesta sea para ESTE sitio (`hostname` = host de la request) y
 * para ESTA acción (`action` = 'checkout', la que pone el widget): un token resuelto en otro sitio con la
 * misma site key, o en otro widget, no sirve.
 *
 * Los tokens son de un solo uso y duran 5 minutos: el navegador pide uno nuevo en cada intento.
 */
import { z } from 'zod';
import { esClavePruebaTurnstile } from './config';
import { describirError } from './seguridad';

export const URL_SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
/** La acción del widget del checkout (data-action / opción `action` de turnstile.render). */
export const ACCION_TURNSTILE = 'checkout';
/**
 * Acciones de los widgets de la tienda: cada formulario pone la suya y el servidor exige ESA (un token del
 * widget de la newsletter no sirve para el checkout ni para el seguimiento).
 */
export const ACCIONES_TURNSTILE = ['checkout', 'newsletter', 'aviso_stock', 'seguimiento'] as const;
export type AccionTurnstile = (typeof ACCIONES_TURNSTILE)[number];
export const MENSAJE_TURNSTILE =
  'No pudimos verificar que sos una persona. Esperá a que termine la verificación y probá de nuevo.';

export interface ConfigTurnstile {
  /** TURNSTILE_SECRET_KEY. */
  secreto: string;
  /** Para tests. */
  fetch?: typeof fetch | undefined;
  /** Corte de la consulta a Cloudflare (ms). */
  timeoutMs?: number | undefined;
}

export interface ContextoTurnstile {
  /** IP de la clienta (se manda como remoteip). */
  ip: string;
  /** Host de la request ('sheglam.uy'): tiene que coincidir con el `hostname` de siteverify. */
  hostname: string;
  /** Acción del widget que se exige (de fábrica ACCION_TURNSTILE: el checkout). */
  accion?: AccionTurnstile | undefined;
}

const RespuestaSiteverify = z.object({
  success: z.boolean(),
  'error-codes': z.array(z.string()).optional(),
  hostname: z.string().optional(),
  action: z.string().optional(),
});

/** true solo si Cloudflare confirma el token para este host y esta acción. Cualquier error es false. */
export async function verificarTurnstile(
  token: string | undefined,
  contexto: ContextoTurnstile,
  config: ConfigTurnstile,
): Promise<boolean> {
  if (!token) return false;
  const cuerpo = new URLSearchParams({ secret: config.secreto, response: token });
  if (contexto.ip && contexto.ip !== '0.0.0.0') cuerpo.set('remoteip', contexto.ip);
  const hacerFetch = config.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
  try {
    const respuesta = await hacerFetch(URL_SITEVERIFY, {
      method: 'POST',
      body: cuerpo,
      signal: AbortSignal.timeout(config.timeoutMs ?? 8000),
    });
    if (!respuesta.ok) {
      console.warn(`turnstile: siteverify respondió ${String(respuesta.status)}`);
      return false;
    }
    const datos = RespuestaSiteverify.safeParse(await respuesta.json());
    if (!datos.success) return false;
    if (!datos.data.success) {
      console.warn(`turnstile: token rechazado (${(datos.data['error-codes'] ?? []).join(', ').slice(0, 100)})`);
      return false;
    }
    // Con las claves de prueba (solo fuera de producción: config.ts las rechaza ahí) Cloudflare responde un
    // hostname y una acción ficticios: no se pueden comparar.
    if (esClavePruebaTurnstile(config.secreto)) return true;
    const host = contexto.hostname.trim().toLowerCase();
    if (!host || datos.data.hostname?.toLowerCase() !== host) {
      console.warn('turnstile: el token es de otro sitio (hostname no coincide)');
      return false;
    }
    if (datos.data.action !== (contexto.accion ?? ACCION_TURNSTILE)) {
      console.warn('turnstile: el token es de otra acción (action no coincide)');
      return false;
    }
    return true;
  } catch (error) {
    console.warn(`turnstile: no se pudo verificar (${describirError(error)})`);
    return false;
  }
}
