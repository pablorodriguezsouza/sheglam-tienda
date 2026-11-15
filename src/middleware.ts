import { defineMiddleware } from 'astro:middleware';

/**
 * Headers de seguridad base. La CSP estricta y HSTS se ajustan en la fase 7
 * (cuando estén definidos todos los orígenes: Supabase, Mercado Pago, analítica).
 * La protección de /admin y /api/admin se agrega en la fase 5.
 */
export const HEADERS_SEGURIDAD: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

export const onRequest = defineMiddleware(async (_context, next) => {
  const respuesta = await next();
  for (const [nombre, valor] of Object.entries(HEADERS_SEGURIDAD)) {
    if (!respuesta.headers.has(nombre)) respuesta.headers.set(nombre, valor);
  }
  return respuesta;
});
