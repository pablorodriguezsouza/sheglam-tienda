/**
 * POST /api/admin/configuracion/guardar — { seccion, valores, version } → admin_guardar_configuracion (una
 * sección de Configuración por vez, toda junta; si otra pestaña guardó antes, 409). Zod acá
 * (src/lib/admin/configuracion.ts) y otra vez en la base (reglas y CHECKs). Queda en admin_eventos.
 * → { ok, version, cambiados }
 * Protección: src/middleware.ts (sesión de admin, mismo origen, no-store) + la base con el JWT de la admin.
 */
import type { APIRoute } from 'astro';
import { GuardadoConfiguracionSchema, MAX_BYTES_CONFIGURACION, validarGuardarConfiguracion } from '../../../../lib/admin/configuracion';
import { respuestaDeErrorRpc } from '../../../../lib/admin/productos';
import { leerJson, respuestaJson, verificarSolicitud } from '../../../../lib/pedidos/http';

export const prerender = false;

const ORIGEN = 'api/admin/configuracion/guardar';

export const POST: APIRoute = async ({ locals, request, url }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'json', maxBytes: MAX_BYTES_CONFIGURACION });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, error: 'solicitud', mensaje: rechazo.motivo });
  const cuerpo = await leerJson(request, MAX_BYTES_CONFIGURACION);
  if (!cuerpo.ok) return respuestaJson(cuerpo.status, { ok: false, error: 'solicitud', mensaje: 'No pudimos leer los datos.' });
  const entrada = validarGuardarConfiguracion(cuerpo.valor);
  if (!entrada.ok) return respuestaJson(422, { ok: false, error: 'validacion', mensaje: entrada.mensaje });

  const { data, error } = await admin.supabase.rpc('admin_guardar_configuracion', {
    p_seccion: entrada.seccion,
    p_valores: entrada.valores,
    p_version: entrada.version,
  });
  if (error) {
    const r = respuestaDeErrorRpc(error);
    if (r.status === 503) console.error(`${ORIGEN}: rpc falló (${String(error.code)})`);
    return respuestaJson(r.status, r.status === 422 && error.code === '23514' ? { ...r.cuerpo, mensaje: 'Algún dato no es válido. Revisalo y probá de nuevo.' } : r.cuerpo);
  }
  const salida = GuardadoConfiguracionSchema.safeParse(data);
  if (!salida.success) {
    console.error(`${ORIGEN}: respuesta inesperada`);
    return respuestaJson(503, { ok: false, error: 'no_disponible', mensaje: 'No pudimos leer el resultado. Recargá la página.' });
  }
  return respuestaJson(200, salida.data);
};
