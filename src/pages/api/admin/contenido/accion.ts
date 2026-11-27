/**
 * POST /api/admin/contenido/accion — formulario de la lista de una sección: { seccion, id, accion: subir |
 * bajar | activar | desactivar | borrar } → admin_mover_contenido / admin_activar_contenido /
 * admin_borrar_contenido con el JWT de la admin → 303 a la lista con ?aviso=<código> (toast). Al borrar, las
 * imágenes que ya nadie usa se borran de Storage.
 * Protección: src/middleware.ts (sesión de admin, mismo origen, no-store) + la base (es_admin y sus reglas:
 * una categoría con productos o un cupón usado no se borran).
 */
import type { APIRoute } from 'astro';
import { AccionContenidoEntradaSchema, BorradoContenidoSchema, avisoDeErrorContenido, esSeccionContenido } from '../../../../lib/admin/contenido';
import { camposDe } from '../../../../lib/admin/formularios';
import { borrarImagenesContenido } from '../../../../lib/admin/fotos-servidor';
import { leerFormulario, respuestaJson, verificarSolicitud } from '../../../../lib/pedidos/http';

export const prerender = false;

const ORIGEN = 'api/admin/contenido/accion';
const MAX_BYTES = 2 * 1024;
const redirigir = (seccion: string, aviso: string) =>
  new Response(null, { status: 303, headers: { location: `/admin/contenido/${seccion}?aviso=${aviso}` } });

export const POST: APIRoute = async ({ locals, request, url }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'formulario', maxBytes: MAX_BYTES });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, error: 'solicitud', mensaje: rechazo.motivo });
  const leido = await leerFormulario(request, MAX_BYTES);
  if (!leido.ok) return respuestaJson(leido.status, { ok: false, error: 'solicitud', mensaje: 'No pudimos leer los datos.' });
  const campos = camposDe(leido.formulario);
  const entrada = AccionContenidoEntradaSchema.safeParse(campos);
  if (!entrada.success) {
    const seccion = campos['seccion'];
    return esSeccionContenido(seccion) ? redirigir(seccion, 'datos-invalidos') : new Response(null, { status: 303, headers: { location: '/admin/contenido?aviso=datos-invalidos' } });
  }
  const { seccion, id, accion } = entrada.data;

  const llamada =
    accion === 'subir' || accion === 'bajar'
      ? admin.supabase.rpc('admin_mover_contenido', { p_seccion: seccion, p_id: id, p_direccion: accion === 'subir' ? -1 : 1 })
      : accion === 'borrar'
        ? admin.supabase.rpc('admin_borrar_contenido', { p_seccion: seccion, p_id: id })
        : admin.supabase.rpc('admin_activar_contenido', { p_seccion: seccion, p_id: id, p_activo: accion === 'activar' });
  const { data, error } = await llamada;
  if (error) {
    if (error.code === '42501') return respuestaJson(403, { ok: false, error: 'prohibido' });
    if (error.code !== '22023') console.error(`${ORIGEN}: rpc falló (${String(error.code)})`);
    return redirigir(seccion, error.code === '22023' ? avisoDeErrorContenido(error.message) : 'contenido-error');
  }
  if (accion === 'borrar') {
    const borrado = BorradoContenidoSchema.safeParse(data);
    if (borrado.success) await borrarImagenesContenido(admin.supabase, borrado.data.archivos_borrar, ORIGEN);
    return redirigir(seccion, 'contenido-borrado');
  }
  if (accion === 'subir' || accion === 'bajar') {
    return redirigir(seccion, (data as { movido?: unknown } | null)?.movido === false ? 'contenido-sin-mover' : 'contenido-movido');
  }
  return redirigir(seccion, accion === 'activar' ? 'contenido-activado' : 'contenido-desactivado');
};
