/**
 * POST /api/admin/productos/guardar — { producto } → admin_guardar_producto (crear o editar con variantes y
 * fotos, en una transacción). Sesión de admin, mismo origen y no-store: src/middleware.ts. Se valida con Zod
 * acá y la base vuelve a validar todo (y el rol) con el JWT de la admin. Las fotos que quedaron sin usar se
 * borran de Storage.
 */
import type { APIRoute } from 'astro';
import { borrarFotos } from '../../../../lib/admin/fotos-servidor';
import { GuardadoSchema, MAX_BYTES_PRODUCTO, ProductoEntradaSchema, mensajeZod, respuestaDeErrorRpc } from '../../../../lib/admin/productos';
import { leerJson, respuestaJson, verificarSolicitud } from '../../../../lib/pedidos/http';

export const prerender = false;

const ORIGEN = 'api/admin/productos/guardar';

export const POST: APIRoute = async ({ locals, request, url }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'json', maxBytes: MAX_BYTES_PRODUCTO });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, error: 'solicitud', mensaje: rechazo.motivo });
  const cuerpo = await leerJson(request, MAX_BYTES_PRODUCTO);
  if (!cuerpo.ok) return respuestaJson(cuerpo.status, { ok: false, error: 'solicitud', mensaje: 'No pudimos leer los datos.' });

  const producto = typeof cuerpo.valor === 'object' && cuerpo.valor !== null ? (cuerpo.valor as { producto?: unknown }).producto : undefined;
  const entrada = ProductoEntradaSchema.safeParse(producto);
  if (!entrada.success) return respuestaJson(422, { ok: false, error: 'validacion', mensaje: mensajeZod(entrada.error) });

  const { data, error } = await admin.supabase.rpc('admin_guardar_producto', { p_producto: entrada.data });
  if (error) {
    const r = respuestaDeErrorRpc(error);
    if (r.status === 503) console.error(`${ORIGEN}: rpc falló (${String(error.code)})`);
    return respuestaJson(r.status, r.cuerpo);
  }
  const guardado = GuardadoSchema.safeParse(data);
  if (!guardado.success) {
    console.error(`${ORIGEN}: respuesta inesperada de admin_guardar_producto`);
    return respuestaJson(503, { ok: false, error: 'no_disponible', mensaje: 'Se guardó, pero no pudimos leer el resultado. Recargá la página.' });
  }
  await borrarFotos(admin.supabase, guardado.data.archivos_borrar, ORIGEN);
  const { producto: guardadoProducto, creado, ajustes_stock, variantes_quitadas } = guardado.data;
  return respuestaJson(200, { ok: true, creado, producto: guardadoProducto, ajustes_stock, variantes_quitadas });
};
