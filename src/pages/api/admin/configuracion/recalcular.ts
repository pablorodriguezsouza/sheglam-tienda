/**
 * POST /api/admin/configuracion/recalcular — { config, categorias, aplicar?, esperados? } →
 * admin_recalcular_precios: vista previa (aplicar falso) o aplicar con lo que se vio (p_esperados; si algo
 * cambió desde la vista previa, 409). Guarda los insumos nuevos de "Pagos y precios" y los precios de lista
 * recalculados manteniendo el neto de cada producto, en una sola transacción.
 * Protección: src/middleware.ts (sesión de admin, mismo origen, no-store) + la base con el JWT de la admin.
 */
import type { APIRoute } from 'astro';
import { RecalculoSalidaSchema, RecalcularEntradaSchema } from '../../../../lib/admin/configuracion';
import { mensajeZod, respuestaDeErrorRpc } from '../../../../lib/admin/productos';
import { leerJson, respuestaJson, verificarSolicitud } from '../../../../lib/pedidos/http';

export const prerender = false;

const ORIGEN = 'api/admin/configuracion/recalcular';
const MAX_BYTES = 64 * 1024;

export const POST: APIRoute = async ({ locals, request, url }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'json', maxBytes: MAX_BYTES });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, error: 'solicitud', mensaje: rechazo.motivo });
  const cuerpo = await leerJson(request, MAX_BYTES);
  if (!cuerpo.ok) return respuestaJson(cuerpo.status, { ok: false, error: 'solicitud', mensaje: 'No pudimos leer los datos.' });
  const entrada = RecalcularEntradaSchema.safeParse(cuerpo.valor);
  if (!entrada.success) return respuestaJson(422, { ok: false, error: 'validacion', mensaje: mensajeZod(entrada.error) });

  const { config, categorias, aplicar, esperados } = entrada.data;
  const { data, error } = await admin.supabase.rpc('admin_recalcular_precios', {
    p_config: config,
    p_categorias: categorias,
    p_aplicar: aplicar ?? false,
    p_esperados: esperados ?? null,
  });
  if (error) {
    const r = respuestaDeErrorRpc(error);
    if (r.status === 503) console.error(`${ORIGEN}: rpc falló (${String(error.code)})`);
    return respuestaJson(r.status, r.cuerpo);
  }
  const salida = RecalculoSalidaSchema.safeParse(data);
  if (!salida.success) {
    console.error(`${ORIGEN}: respuesta inesperada`);
    return respuestaJson(503, { ok: false, error: 'no_disponible', mensaje: 'No pudimos leer el resultado. Recargá la página.' });
  }
  return respuestaJson(200, salida.data);
};
