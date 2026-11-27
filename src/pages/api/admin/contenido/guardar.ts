/**
 * POST /api/admin/contenido/guardar — { seccion, datos } → admin_guardar_contenido (crear o editar un banner,
 * anuncio, look, cupón, promo…). Zod generado de los campos (src/lib/admin/contenido.ts) y otra vez en la
 * base. Las imágenes que dejaron de usarse se borran de Storage. → { ok, id, creado }
 * Protección: src/middleware.ts (sesión de admin, mismo origen, no-store) + la base con el JWT de la admin.
 */
import type { APIRoute } from 'astro';
import { GuardadoContenidoSchema, MAX_BYTES_CONTENIDO, validarGuardarContenido } from '../../../../lib/admin/contenido';
import { borrarImagenesContenido } from '../../../../lib/admin/fotos-servidor';
import { respuestaDeErrorRpc } from '../../../../lib/admin/productos';
import { leerJson, respuestaJson, verificarSolicitud } from '../../../../lib/pedidos/http';

export const prerender = false;

const ORIGEN = 'api/admin/contenido/guardar';

export const POST: APIRoute = async ({ locals, request, url }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'json', maxBytes: MAX_BYTES_CONTENIDO });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, error: 'solicitud', mensaje: rechazo.motivo });
  const cuerpo = await leerJson(request, MAX_BYTES_CONTENIDO);
  if (!cuerpo.ok) return respuestaJson(cuerpo.status, { ok: false, error: 'solicitud', mensaje: 'No pudimos leer los datos.' });
  const entrada = validarGuardarContenido(cuerpo.valor);
  if (!entrada.ok) return respuestaJson(422, { ok: false, error: 'validacion', mensaje: entrada.mensaje });

  const { data, error } = await admin.supabase.rpc('admin_guardar_contenido', { p_seccion: entrada.seccion, p_datos: entrada.datos });
  if (error) {
    if (error.code === '23505') {
      return respuestaJson(409, { ok: false, error: 'duplicado', mensaje: 'Ya hay otro igual (código o dirección repetidos). Revisá y probá de nuevo.' });
    }
    const r = respuestaDeErrorRpc(error);
    if (r.status === 503) console.error(`${ORIGEN}: rpc falló (${String(error.code)})`);
    return respuestaJson(r.status, r.cuerpo);
  }
  const salida = GuardadoContenidoSchema.safeParse(data);
  if (!salida.success) {
    console.error(`${ORIGEN}: respuesta inesperada`);
    return respuestaJson(503, { ok: false, error: 'no_disponible', mensaje: 'No pudimos leer el resultado. Recargá la página.' });
  }
  await borrarImagenesContenido(admin.supabase, salida.data.archivos_borrar, ORIGEN);
  return respuestaJson(200, { ok: true, id: salida.data.id, creado: salida.data.creado });
};
