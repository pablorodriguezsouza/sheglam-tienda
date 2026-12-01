/**
 * Aviso de privacidad / consentimiento. Hoy la tienda solo usa almacenamiento NECESARIO (carrito,
 * favoritos, sesión del panel, Turnstile) y, más adelante, Cloudflare Web Analytics (sin cookies):
 * alcanza con un aviso informativo que se cierra y se recuerda en este navegador.
 *
 * Fase 7: si se activan Meta Pixel o GA4 (cookies de terceros), poner PEDIR_CONSENTIMIENTO en true.
 * El aviso pasa a mostrar "Aceptar" / "Rechazar" y esas herramientas se cargan SOLO si
 * consentimientoOtorgado() da true. Cambiar CLAVE_AVISO (p. ej. "-v2") vuelve a mostrar el aviso a todas.
 */

export const PEDIR_CONSENTIMIENTO = false;
export const CLAVE_AVISO = 'sg-aviso-privacidad';

export type EstadoAviso = 'visto' | 'aceptado' | 'rechazado';
const ESTADOS: readonly string[] = ['visto', 'aceptado', 'rechazado'];

type Almacen = Pick<Storage, 'getItem' | 'setItem'>;

/** localStorage o null si el navegador lo bloquea (modo privado, cookies deshabilitadas…). */
export function almacenLocal(): Almacen | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function leerEstadoAviso(almacen: Almacen | null): EstadoAviso | null {
  try {
    const valor = almacen?.getItem(CLAVE_AVISO) ?? null;
    return valor !== null && ESTADOS.includes(valor) ? (valor as EstadoAviso) : null;
  } catch {
    return null;
  }
}

/** Guarda la respuesta; si no se puede (almacenamiento bloqueado) devuelve false y el aviso se cierra igual. */
export function guardarEstadoAviso(almacen: Almacen | null, estado: EstadoAviso): boolean {
  try {
    if (!almacen) return false;
    almacen.setItem(CLAVE_AVISO, estado);
    return true;
  } catch {
    return false;
  }
}

/** ¿Hay que mostrar el aviso? Informativo: si nunca se cerró. Con consentimiento: si no respondió aceptar/rechazar. */
export function debeMostrarAviso(estado: EstadoAviso | null, pedirConsentimiento = PEDIR_CONSENTIMIENTO): boolean {
  if (estado === null) return true;
  return pedirConsentimiento && estado === 'visto';
}

/** Para cargar herramientas NO necesarias (fase 7): solo con un "Aceptar" explícito. */
export function consentimientoOtorgado(almacen: Almacen | null = almacenLocal()): boolean {
  return leerEstadoAviso(almacen) === 'aceptado';
}
