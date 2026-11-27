/**
 * POST /api/admin/pedidos/limpiar-comprobantes — "Borrar comprobantes de pedidos cancelados hace más de 30
 * días": la base los desvincula y los anota en la cola comprobantes_por_borrar; se borran de Storage con la
 * sesión de la admin (la política solo deja borrar lo que está en la cola) y recién entonces se confirman. Lo
 * que no se pudo borrar queda anotado para la próxima. → 303 al listado con ?aviso=. Protección:
 * src/middleware.ts + la base con el JWT de la admin.
 */
import type { APIRoute } from 'astro';
import { almacenDesdeSupabase, limpiarComprobantesViejos, rpcComprobantesDesdeSupabase } from '../../../../lib/admin/comprobantes';
import { describirError } from '../../../../lib/pedidos/seguridad';
import { leerFormulario, respuestaJson, verificarSolicitud } from '../../../../lib/pedidos/http';

export const prerender = false;

const MAX_BYTES = 1024;
const redirigir = (aviso: string) => new Response(null, { status: 303, headers: { location: `/admin/pedidos?vista=todos&aviso=${aviso}` } });

export const POST: APIRoute = async ({ locals, request, url }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'formulario', maxBytes: MAX_BYTES });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, error: 'solicitud', mensaje: rechazo.motivo });
  const leido = await leerFormulario(request, MAX_BYTES);
  if (!leido.ok) return respuestaJson(leido.status, { ok: false, error: 'solicitud', mensaje: 'No pudimos leer los datos.' });
  try {
    const r = await limpiarComprobantesViejos(rpcComprobantesDesdeSupabase(admin.supabase), almacenDesdeSupabase(admin.supabase));
    if (r.pendientes > 0) {
      console.warn(`api/admin/pedidos/limpiar-comprobantes: quedan ${String(r.pendientes)} comprobantes en la cola de borrado`);
      return redirigir('comprobantes-pendientes');
    }
    return redirigir(r.borrados > 0 ? 'comprobantes-limpiados' : 'comprobantes-nada');
  } catch (error) {
    const mensaje = describirError(error);
    if (mensaje.includes('42501')) return respuestaJson(403, { ok: false, error: 'prohibido' });
    console.error(`api/admin/pedidos/limpiar-comprobantes: ${mensaje}`);
    return redirigir('pedido-error');
  }
};
