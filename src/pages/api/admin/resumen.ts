/**
 * GET /api/admin/resumen — el mismo resumen de /admin en JSON (para las islas de las fases siguientes).
 * La protección (sesión de admin, mismo origen, no-store) la hace src/middleware.ts; además, admin_resumen()
 * vuelve a chequear el rol en la base con el JWT de la admin.
 */
import type { APIRoute } from 'astro';
import { ResumenSchema } from '../../../lib/admin/resumen';
import { respuestaJson } from '../../../lib/pedidos/http';

export const prerender = false;

export const GET: APIRoute = async ({ locals }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const { data, error } = await admin.supabase.rpc('admin_resumen');
  if (error) {
    console.error(`api/admin/resumen: rpc falló (${error.code})`);
    return respuestaJson(error.code === '42501' ? 403 : 503, { ok: false, error: error.code === '42501' ? 'prohibido' : 'no_disponible' });
  }
  const resumen = ResumenSchema.safeParse(data);
  if (!resumen.success) {
    console.error('api/admin/resumen: respuesta inesperada de admin_resumen');
    return respuestaJson(503, { ok: false, error: 'no_disponible' });
  }
  return respuestaJson(200, { ok: true, resumen: resumen.data });
};
