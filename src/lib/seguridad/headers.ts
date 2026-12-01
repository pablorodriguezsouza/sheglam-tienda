/**
 * Headers de seguridad de TODAS las respuestas del Worker (páginas, APIs, redirecciones). Los aplica
 * src/middleware.ts; los archivos estáticos (public/ y /_astro/*) no pasan por el Worker: los suyos están en
 * public/_headers. README → Seguridad.
 */
import { CSP_NO_HTML, cspParaHtml, type OpcionesCsp } from './csp';

/**
 * Se ponen solo si la respuesta no trae el suyo (p. ej. la página del pedido y /pago/resultado mandan
 * `Referrer-Policy: same-origin`, que se respeta).
 *   - `Permissions-Policy`: sin cámara, micrófono, ubicación ni Payment Request. Mercado Pago es una
 *     redirección (Checkout Pro), no un iframe ni la Payment Request API, y Turnstile no usa ninguna.
 *   - `Cross-Origin-Opener-Policy: same-origin`: ninguna página abre ventanas que necesiten `window.opener`
 *     (Mercado Pago es una navegación en la misma pestaña; WhatsApp va con `noopener`).
 *   - `Cross-Origin-Resource-Policy: same-origin`: otro sitio no puede incrustar ni leer (Spectre) páginas ni
 *     JSON de la tienda. Las imágenes para compartir (og) son archivos estáticos o de Supabase: no les toca.
 *   - `X-Frame-Options`: lo mismo que `frame-ancestors 'none'` para navegadores viejos.
 */
export const HEADERS_SEGURIDAD: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

/**
 * HSTS (solo por https: en producción). Dos años e `includeSubDomains`, SIN `preload`: entrar a la lista de
 * precarga de los navegadores es una decisión del dominio (todos los subdominios para siempre con https, y
 * salir tarda meses). Cuando el dominio esté estable: agregar `; preload` acá, deployar y pedirlo en
 * https://hstspreload.org (README → Seguridad).
 */
export const HSTS = 'max-age=63072000; includeSubDomains';

/** ¿La respuesta es un documento HTML? (las de Astro traen `text/html`; las nuestras, `text/html; charset=utf-8`). */
export function esHtml(headers: Headers): boolean {
  return /^\s*text\/html\b/i.test(headers.get('content-type') ?? '');
}

/**
 * Pone la CSP (la de Astro con lo variable, o la completa / la de no-HTML), HSTS por https y el resto de
 * HEADERS_SEGURIDAD que falten. Modifica `headers`.
 */
export function aplicarHeadersSeguridad(headers: Headers, op: OpcionesCsp): void {
  const cspAstro = headers.get('content-security-policy');
  headers.set('content-security-policy', esHtml(headers) ? cspParaHtml(cspAstro, op) : (cspAstro ?? CSP_NO_HTML));
  if (op.https) headers.set('strict-transport-security', HSTS);
  for (const [nombre, valor] of Object.entries(HEADERS_SEGURIDAD)) {
    if (!headers.has(nombre)) headers.set(nombre, valor);
  }
}
