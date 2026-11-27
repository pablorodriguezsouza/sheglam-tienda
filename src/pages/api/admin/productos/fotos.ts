/**
 * Fotos de productos (bucket "productos"), con la sesión de la admin (su JWT: las políticas de Storage exigen
 * es_admin()). Protección de la ruta: src/middleware.ts (sesión de admin, mismo origen, no-store).
 *
 * POST (multipart): producto=<uuid>, f480, f960, f1600 = los 3 tamaños que comprimió el navegador. El
 *   servidor NO confía en ellos: comprueba por la cabecera que sean WebP o JPEG de verdad, con las medidas
 *   exactas (480×600, 960×1200, 1600×2000) y ≤ 2 MB, arma el path ('<producto>/<uuid nuevo>') y los sube.
 *   → { ok, path, ancho: 1600, alto: 2000 }. La foto queda en el producto recién al guardarlo.
 * DELETE (JSON): { id } (foto guardada) o { path } (subida que no se guardó) → admin_borrar_imagen; los
 *   archivos se borran de Storage solo si ningún otro producto los usa (p. ej. una copia).
 */
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { borrarFotos, subirFoto } from '../../../../lib/admin/fotos-servidor';
import { ANCHOS_FOTO, MAX_BYTES_ARCHIVO, altoDe, validarArchivoSubido, type AnchoFoto, type TipoFoto } from '../../../../lib/admin/imagenes';
import { BorrarFotoEntradaSchema, mensajeZod, respuestaDeErrorRpc } from '../../../../lib/admin/productos';
import { leerFormulario, leerJson, respuestaJson, verificarSolicitud } from '../../../../lib/pedidos/http';

export const prerender = false;

const ORIGEN = 'api/admin/productos/fotos';
const MAX_BYTES_SUBIDA = ANCHOS_FOTO.length * MAX_BYTES_ARCHIVO + 64 * 1024;

const MENSAJES: Record<string, string> = {
  vacio: 'La foto llegó vacía. Probá de nuevo.',
  muy_grande: 'La foto quedó demasiado pesada. Probá con otra.',
  tipo: 'El archivo no es una foto válida.',
  medidas: 'La foto no tiene las medidas esperadas. Volvé a subirla.',
};

export const POST: APIRoute = async ({ locals, request, url }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'multipart', maxBytes: MAX_BYTES_SUBIDA });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, error: 'solicitud', mensaje: rechazo.motivo });
  const lectura = await leerFormulario(request, MAX_BYTES_SUBIDA);
  if (!lectura.ok) {
    return respuestaJson(lectura.status, { ok: false, error: 'solicitud', mensaje: lectura.status === 413 ? MENSAJES['muy_grande'] : 'No pudimos leer la foto.' });
  }
  const producto = z.uuid().safeParse(lectura.formulario.get('producto'));
  if (!producto.success) return respuestaJson(422, { ok: false, error: 'validacion', mensaje: 'Falta el producto de la foto.' });

  const archivos: { ancho: AnchoFoto; bytes: Uint8Array; tipo: TipoFoto }[] = [];
  for (const ancho of ANCHOS_FOTO) {
    const archivo = lectura.formulario.get(`f${String(ancho)}`);
    if (!(archivo instanceof File)) return respuestaJson(422, { ok: false, error: 'validacion', mensaje: 'Faltan tamaños de la foto. Volvé a subirla.' });
    const bytes = new Uint8Array(await archivo.arrayBuffer());
    const validacion = validarArchivoSubido(bytes, ancho);
    if (!validacion.ok) return respuestaJson(422, { ok: false, error: 'validacion', mensaje: MENSAJES[validacion.motivo] ?? MENSAJES['tipo'] });
    archivos.push({ ancho, bytes, tipo: validacion.tipo });
  }
  // Todos del mismo formato (el navegador codifica los 3 igual).
  if (new Set(archivos.map((a) => a.tipo)).size !== 1) {
    return respuestaJson(422, { ok: false, error: 'validacion', mensaje: MENSAJES['tipo'] });
  }

  const path = `${producto.data}/${crypto.randomUUID()}`;
  const subida = await subirFoto(admin.supabase, path, archivos, ORIGEN);
  if (!subida.ok) {
    return respuestaJson(subida.status, {
      ok: false,
      error: subida.status === 403 ? 'prohibido' : 'no_disponible',
      mensaje: subida.status === 403 ? 'No tenés permiso para subir fotos.' : 'No pudimos subir la foto. Probá de nuevo en un rato.',
    });
  }
  const mayor = ANCHOS_FOTO[ANCHOS_FOTO.length - 1] ?? 1600;
  return respuestaJson(200, { ok: true, path, ancho: mayor, alto: altoDe(mayor) });
};

const BorradoSchema = z.object({ path: z.string(), borrar_archivos: z.boolean() });

export const DELETE: APIRoute = async ({ locals, request, url }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'json', maxBytes: 1024 });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, error: 'solicitud', mensaje: rechazo.motivo });
  const cuerpo = await leerJson(request, 1024);
  if (!cuerpo.ok) return respuestaJson(cuerpo.status, { ok: false, error: 'solicitud', mensaje: 'No pudimos leer los datos.' });
  const entrada = BorrarFotoEntradaSchema.safeParse(cuerpo.valor);
  if (!entrada.success) return respuestaJson(422, { ok: false, error: 'validacion', mensaje: mensajeZod(entrada.error) });

  const args = 'id' in entrada.data ? { p_imagen_id: entrada.data.id } : { p_path: entrada.data.path };
  const { data, error } = await admin.supabase.rpc('admin_borrar_imagen', args);
  if (error) {
    const r = respuestaDeErrorRpc(error);
    if (r.status === 503) console.error(`${ORIGEN}: rpc falló (${String(error.code)})`);
    return respuestaJson(r.status, r.cuerpo);
  }
  const borrado = BorradoSchema.safeParse(data);
  if (!borrado.success) return respuestaJson(503, { ok: false, error: 'no_disponible', mensaje: 'No pudimos leer el resultado.' });
  if (borrado.data.borrar_archivos) await borrarFotos(admin.supabase, [borrado.data.path], ORIGEN);
  return respuestaJson(200, { ok: true, path: borrado.data.path });
};
