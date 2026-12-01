/**
 * Aviso de privacidad / consentimiento. Sin Meta Pixel ni GA4 la tienda solo usa almacenamiento NECESARIO
 * (carrito, favoritos, sesión del panel, Turnstile) y Cloudflare Web Analytics (sin cookies): alcanza con un
 * aviso informativo que se cierra y se recuerda en este navegador.
 *
 * Si se activa Meta Pixel o GA4 (PUBLIC_META_PIXEL_ID / PUBLIC_GA4_ID: cookies de terceros), el aviso pasa solo
 * a pedir consentimiento (requiereConsentimiento): muestra "Aceptar" / "Rechazar", vuelve a aparecer a
 * quien solo lo había cerrado, y esas herramientas se cargan SOLO si consentimientoOtorgado() da true
 * (src/lib/analitica.ts). Cambiar CLAVE_AVISO (p. ej. "-v2") vuelve a mostrar el aviso a todas.
 */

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
export function debeMostrarAviso(estado: EstadoAviso | null, pedirConsentimiento = false): boolean {
  if (estado === null) return true;
  return pedirConsentimiento && estado === 'visto';
}

/** Para cargar herramientas NO necesarias (Meta Pixel, GA4): solo con un "Aceptar" explícito. */
export function consentimientoOtorgado(almacen: Almacen | null = almacenLocal()): boolean {
  return leerEstadoAviso(almacen) === 'aceptado';
}

/** ¿Hay que pedir consentimiento? Solo si hay herramientas con cookies de terceros activadas. */
export function requiereConsentimiento(config: { metaPixelId: string | null; ga4Id: string | null }): boolean {
  return Boolean(config.metaPixelId || config.ga4Id);
}

/**
 * CSS del `<noscript><style>` del layout: sin JavaScript el aviso no aparece (no se podría cerrar). Va en una
 * constante porque la CSP lleva su hash (src/lib/seguridad/csp.ts): si cambia una coma acá, cambia solo.
 */
export const ESTILO_AVISO_SIN_JS = '[data-aviso-privacidad]{display:none}';

/**
 * Script en línea para el <head> (chico, sin dependencias). La CSP lleva el hash de sus dos variantes
 * (src/lib/seguridad/csp.ts → configCspAstro): cualquier cambio acá se refleja solo en el próximo build.
 *   - marca <html data-aviso-cerrado> ANTES del primer pintado si el aviso no se tiene que mostrar (global.css lo
 *     oculta con ese atributo). Así el aviso viene en el HTML y se ve enseguida, sin esperar al JavaScript de la
 *     página, y a quien ya lo cerró no le aparece ni un instante. Misma regla que debeMostrarAviso.
 *   - atiende los botones del aviso desde el principio (delegado en document): como el aviso se ve antes de que
 *     carguen los módulos, un toque temprano no se pierde. Guarda la respuesta, cierra el aviso y avisa con
 *     'sheglam:aviso' (AvisoPrivacidad.astro carga la analítica si fue "aceptado").
 * Lo verifica tests/unit/consentimiento.test.ts.
 */
export function scriptAvisoEnLinea(pedirConsentimiento: boolean): string {
  const cerrados = pedirConsentimiento ? ESTADOS.filter((e) => e !== 'visto') : ESTADOS;
  const clave = JSON.stringify(CLAVE_AVISO);
  return (
    `(function(){var h=document.documentElement;` +
    `try{if(${JSON.stringify(cerrados)}.indexOf(localStorage.getItem(${clave}))>=0)h.setAttribute('data-aviso-cerrado','')}catch(e){}` +
    `document.addEventListener('click',function(e){var b=e.target&&e.target.closest&&e.target.closest('[data-aviso-respuesta]');if(!b)return;` +
    `var r=b.getAttribute('data-aviso-respuesta');if(${JSON.stringify(ESTADOS)}.indexOf(r)<0)return;` +
    `try{localStorage.setItem(${clave},r)}catch(e){}h.setAttribute('data-aviso-cerrado','');` +
    `document.dispatchEvent(new CustomEvent('sheglam:aviso',{detail:r}))})})()`
  );
}
