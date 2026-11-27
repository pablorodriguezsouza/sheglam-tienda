import { defineMiddleware } from 'astro:middleware';
import type { APIContext, MiddlewareNext } from 'astro';
import { HEADERS_ADMIN, decidirAcceso, rechazoOrigenApi, zonaAdmin } from './lib/admin/acceso';
import { crearClienteSesion, estadoSesionDe } from './lib/admin/sesion';

/**
 * Headers de seguridad base. La CSP estricta y HSTS se ajustan en la fase 7
 * (cuando estén definidos todos los orígenes: Supabase, Mercado Pago, analítica).
 */
export const HEADERS_SEGURIDAD: Readonly<Record<string, string>> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

const json = (status: number, cuerpo: unknown) =>
  new Response(JSON.stringify(cuerpo), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

const texto = (status: number, mensaje: string) =>
  new Response(mensaje, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });

const MENSAJE_503 = 'El panel no está disponible en este momento. Probá de nuevo en un rato.';

/**
 * Panel de la admin (fase 5), EN EL SERVIDOR, antes de renderizar nada:
 *   - /admin/** (salvo login, recuperar y salir) y /api/admin/**: sesión verificada contra Supabase Auth
 *     (auth.getUser(), nunca solo el JWT) + rol admin en la base (RPC admin_yo con el JWT de la usuaria).
 *     Sin sesión → página: 303 a /admin/login?volver=<ruta del panel validada>; API: 401.
 *     Con sesión sin rol → página: 404; API: 403. Auth o la base caídos → 503.
 *   - /api/admin/**: además, mismo Origin (y Sec-Fetch-Site) antes de mirar la sesión.
 * Todo /admin y /api/admin sale con Cache-Control: no-store y X-Robots-Tag: noindex.
 */
async function protegerAdmin(context: APIContext, next: MiddlewareNext, zona: 'pagina' | 'api'): Promise<Response> {
  if (zona === 'api') {
    const motivo = rechazoOrigenApi(context.request, context.url.origin);
    if (motivo) return json(403, { ok: false, error: 'origen', mensaje: motivo });
  }
  const cliente = crearClienteSesion(context);
  if (!cliente) {
    console.error('admin: faltan PUBLIC_SUPABASE_URL / PUBLIC_SUPABASE_ANON_KEY');
    return zona === 'api' ? json(503, { ok: false, error: 'no_disponible' }) : texto(503, MENSAJE_503);
  }
  const estado = await estadoSesionDe(cliente);
  const decision = decidirAcceso(zona, estado, context.url.pathname + context.url.search);
  if (decision.tipo === 'permitir' && estado.tipo === 'admin') {
    context.locals.admin = { id: estado.id, email: estado.email, supabase: cliente };
    return next();
  }
  if (decision.tipo === 'redirigir') {
    return new Response(null, { status: 303, headers: { location: decision.destino } });
  }
  const status = decision.tipo === 'rechazar' ? decision.status : 503;
  if (status === 503) console.error(`admin: no se pudo verificar la sesión (${context.url.pathname})`);
  if (zona === 'api') {
    const error = { 401: 'sin_sesion', 403: 'prohibido', 404: 'prohibido', 503: 'no_disponible' }[status];
    return json(status, { ok: false, error });
  }
  if (status === 404) {
    // Para quien no es admin, el panel no existe: la misma página 404 de la tienda.
    if (context.request.method === 'GET' || context.request.method === 'HEAD') {
      const pagina = await next('/404');
      return new Response(pagina.body, { status: 404, statusText: 'Not Found', headers: pagina.headers });
    }
    return texto(404, 'No encontramos esta página.');
  }
  return texto(status, status === 503 ? MENSAJE_503 : 'No autorizado.');
}

export const onRequest = defineMiddleware(async (context, next) => {
  const zona = zonaAdmin(context.url.pathname);
  const respuesta = zona === null || zona === 'publica' ? await next() : await protegerAdmin(context, next, zona);
  if (zona !== null) {
    for (const [nombre, valor] of Object.entries(HEADERS_ADMIN)) respuesta.headers.set(nombre, valor);
  }
  for (const [nombre, valor] of Object.entries(HEADERS_SEGURIDAD)) {
    if (!respuesta.headers.has(nombre)) respuesta.headers.set(nombre, valor);
  }
  return respuesta;
});
