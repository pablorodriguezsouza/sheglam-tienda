/**
 * POST /api/admin/productos/masivo — { ids, accion, porcentaje?, aplicar?, esperados? } →
 * admin_productos_masivo (publicar / pasar a borrador / archivar / cambiar precio por %, con vista previa).
 * Protección: src/middleware.ts (sesión de admin, mismo origen, no-store) + la base con el JWT de la admin.
 */
import type { APIRoute } from 'astro';
import { MasivoEntradaSchema, MasivoSalidaSchema, mensajeZod, respuestaDeErrorRpc } from '../../../../lib/admin/productos';
import { leerJson, respuestaJson, verificarSolicitud } from '../../../../lib/pedidos/http';

export const prerender = false;

const MAX_BYTES = 32 * 1024;

export const POST: APIRoute = async ({ locals, request, url }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'json', maxBytes: MAX_BYTES });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, error: 'solicitud', mensaje: rechazo.motivo });
  const cuerpo = await leerJson(request, MAX_BYTES);
  if (!cuerpo.ok) return respuestaJson(cuerpo.status, { ok: false, error: 'solicitud', mensaje: 'No pudimos leer los datos.' });
  const entrada = MasivoEntradaSchema.safeParse(cuerpo.valor);
  if (!entrada.success) return respuestaJson(422, { ok: false, error: 'validacion', mensaje: mensajeZod(entrada.error) });

  const { ids, accion, porcentaje, aplicar, esperados } = entrada.data;
  const { data, error } = await admin.supabase.rpc('admin_productos_masivo', {
    p_ids: ids,
    p_accion: accion,
    p_porcentaje: porcentaje ?? null,
    p_aplicar: aplicar ?? false,
    p_esperados: esperados ?? null,
  });
  if (error) {
    const r = respuestaDeErrorRpc(error);
    if (r.status === 503) console.error(`api/admin/productos/masivo: rpc falló (${String(error.code)})`);
    return respuestaJson(r.status, r.cuerpo);
  }
  const salida = MasivoSalidaSchema.safeParse(data);
  if (!salida.success) {
    console.error('api/admin/productos/masivo: respuesta inesperada');
    return respuestaJson(503, { ok: false, error: 'no_disponible', mensaje: 'No pudimos leer el resultado. Recargá la página.' });
  }
  return respuestaJson(200, salida.data);
};
