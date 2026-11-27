/**
 * POST /api/admin/contenido/imagen (multipart) — imágenes del contenido (banners, looks, Instagram, "Ustedes",
 * colecciones) al bucket "contenido", con la sesión de la admin (las políticas de Storage exigen es_admin()).
 * carpeta, formato (horizontal 16:9 | vertical 4:5 | cuadrada 1:1), f480, f960, f1600 = los 3 tamaños que
 * comprimió el navegador. Igual que las fotos de productos (5b), el servidor NO confía en ellos: comprueba
 * por la cabecera que sean WebP o JPEG de verdad, con las medidas exactas de ese formato y ≤ 2 MB, arma el path
 * ('<carpeta>/<uuid nuevo>') y los sube. → { ok, path }. La imagen queda en el contenido recién al guardarlo.
 * Protección de la ruta: src/middleware.ts (sesión de admin, mismo origen, no-store).
 */
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { BUCKET_CONTENIDO, CARPETAS_CONTENIDO, FORMATOS_IMAGEN, type FormatoImagen } from '../../../../lib/admin/contenido';
import { subirFoto } from '../../../../lib/admin/fotos-servidor';
import { ANCHOS_FOTO, MAX_BYTES_ARCHIVO, validarArchivoSubido, type AnchoFoto, type TipoFoto } from '../../../../lib/admin/imagenes';
import { leerFormulario, respuestaJson, verificarSolicitud } from '../../../../lib/pedidos/http';

export const prerender = false;

const ORIGEN = 'api/admin/contenido/imagen';
const MAX_BYTES_SUBIDA = ANCHOS_FOTO.length * MAX_BYTES_ARCHIVO + 64 * 1024;
const MENSAJES: Record<string, string> = {
  vacio: 'La imagen llegó vacía. Probá de nuevo.',
  muy_grande: 'La imagen quedó demasiado pesada. Probá con otra.',
  tipo: 'El archivo no es una imagen válida.',
  medidas: 'La imagen no tiene las medidas esperadas. Volvé a subirla.',
};
const Entrada = z.object({
  carpeta: z.enum(CARPETAS_CONTENIDO),
  formato: z.enum(Object.keys(FORMATOS_IMAGEN) as [FormatoImagen, ...FormatoImagen[]]),
});

export const POST: APIRoute = async ({ locals, request, url }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'multipart', maxBytes: MAX_BYTES_SUBIDA });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, error: 'solicitud', mensaje: rechazo.motivo });
  const lectura = await leerFormulario(request, MAX_BYTES_SUBIDA);
  if (!lectura.ok) {
    return respuestaJson(lectura.status, { ok: false, error: 'solicitud', mensaje: lectura.status === 413 ? MENSAJES['muy_grande'] : 'No pudimos leer la imagen.' });
  }
  const entrada = Entrada.safeParse({ carpeta: lectura.formulario.get('carpeta'), formato: lectura.formulario.get('formato') });
  if (!entrada.success) return respuestaJson(422, { ok: false, error: 'validacion', mensaje: 'Falta dónde va la imagen. Recargá la página.' });
  const proporcion = FORMATOS_IMAGEN[entrada.data.formato];

  const archivos: { ancho: AnchoFoto; bytes: Uint8Array; tipo: TipoFoto }[] = [];
  for (const ancho of ANCHOS_FOTO) {
    const archivo = lectura.formulario.get(`f${String(ancho)}`);
    if (!(archivo instanceof File)) return respuestaJson(422, { ok: false, error: 'validacion', mensaje: 'Faltan tamaños de la imagen. Volvé a subirla.' });
    const bytes = new Uint8Array(await archivo.arrayBuffer());
    const validacion = validarArchivoSubido(bytes, ancho, proporcion);
    if (!validacion.ok) return respuestaJson(422, { ok: false, error: 'validacion', mensaje: MENSAJES[validacion.motivo] ?? MENSAJES['tipo'] });
    archivos.push({ ancho, bytes, tipo: validacion.tipo });
  }
  if (new Set(archivos.map((a) => a.tipo)).size !== 1) return respuestaJson(422, { ok: false, error: 'validacion', mensaje: MENSAJES['tipo'] });

  const path = `${entrada.data.carpeta}/${crypto.randomUUID()}`;
  const subida = await subirFoto(admin.supabase, path, archivos, ORIGEN, BUCKET_CONTENIDO);
  if (!subida.ok) {
    return respuestaJson(subida.status, {
      ok: false,
      error: subida.status === 403 ? 'prohibido' : 'no_disponible',
      mensaje: subida.status === 403 ? 'No tenés permiso para subir imágenes.' : 'No pudimos subir la imagen. Probá de nuevo en un rato.',
    });
  }
  return respuestaJson(200, { ok: true, path });
};
