/**
 * POST /admin/salir — cierra la sesión de ESTE dispositivo (scope 'local': las otras siguen abiertas) y vuelve
 * al login con un aviso. Mismo Origin obligatorio (un formulario de otra página no puede cerrarle la sesión).
 * Las cookies se borran aunque Supabase Auth no responda.
 */
import type { APIRoute } from 'astro';
import { MAX_BYTES_FORMULARIO_ADMIN } from '../../lib/admin/formularios';
import { borrarCookiesSesion, crearClienteSesion, tieneCookieSesion } from '../../lib/admin/sesion';
import { verificarSolicitud } from '../../lib/pedidos/http';

export const prerender = false;

export const POST: APIRoute = async (context) => {
  const rechazo = verificarSolicitud(context.request, context.url.origin, {
    tipo: 'formulario',
    maxBytes: MAX_BYTES_FORMULARIO_ADMIN,
  });
  if (rechazo) {
    return new Response(rechazo.motivo, { status: rechazo.status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
  }
  if (tieneCookieSesion(context.request)) {
    const cliente = crearClienteSesion(context);
    if (cliente) {
      const { error } = await cliente.auth.signOut({ scope: 'local' });
      if (error) console.warn(`admin/salir: Supabase Auth respondió ${error.name}`);
    }
    borrarCookiesSesion(context);
  }
  return new Response(null, { status: 303, headers: { location: '/admin/login?aviso=sesion-cerrada' } });
};
