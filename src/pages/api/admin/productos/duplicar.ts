/**
 * POST /api/admin/productos/duplicar — { id } → admin_duplicar_producto: copia en borrador ("-copia", stock 0).
 * Protección: src/middleware.ts + la base con el JWT de la admin.
 */
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { IdEntradaSchema, mensajeZod, respuestaDeErrorRpc } from '../../../../lib/admin/productos';
import { leerJson, respuestaJson, verificarSolicitud } from '../../../../lib/pedidos/http';

export const prerender = false;

const MAX_BYTES = 1024;
const SalidaSchema = z.object({ id: z.uuid(), slug: z.string() });

export const POST: APIRoute = async ({ locals, request, url }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'json', maxBytes: MAX_BYTES });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, error: 'solicitud', mensaje: rechazo.motivo });
  const cuerpo = await leerJson(request, MAX_BYTES);
  if (!cuerpo.ok) return respuestaJson(cuerpo.status, { ok: false, error: 'solicitud', mensaje: 'No pudimos leer los datos.' });
  const entrada = IdEntradaSchema.safeParse(cuerpo.valor);
  if (!entrada.success) return respuestaJson(422, { ok: false, error: 'validacion', mensaje: mensajeZod(entrada.error) });

  const { data, error } = await admin.supabase.rpc('admin_duplicar_producto', { p_id: entrada.data.id });
  if (error) {
    const r = respuestaDeErrorRpc(error);
    if (r.status === 503) console.error(`api/admin/productos/duplicar: rpc falló (${String(error.code)})`);
    return respuestaJson(r.status, r.cuerpo);
  }
  const salida = SalidaSchema.safeParse(data);
  if (!salida.success) return respuestaJson(503, { ok: false, error: 'no_disponible', mensaje: 'No pudimos leer el resultado. Recargá la página.' });
  return respuestaJson(200, { ok: true, ...salida.data });
};
