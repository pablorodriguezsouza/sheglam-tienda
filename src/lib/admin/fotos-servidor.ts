/**
 * Fotos de productos en Storage, del lado del servidor, SIEMPRE con el cliente de la sesión de la admin (su
 * JWT): las políticas de storage.objects exigen es_admin() para escribir y borrar en el bucket "productos".
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { ANCHOS_FOTO, type AnchoFoto, type TipoFoto } from './imagenes';
import { BUCKET_CONTENIDO, PATH_CONTENIDO } from './contenido';
import { BUCKET_PRODUCTOS, PATH_FOTO, archivosDeFoto } from './productos';

/** Un año: cada foto tiene un path nuevo (uuid), nunca se reemplaza. */
const CACHE_FOTOS = '31536000';

/** Borra de Storage los 3 tamaños de cada foto (solo paths del panel; nunca placeholders). Best effort. */
export async function borrarFotos(supabase: SupabaseClient, paths: readonly string[], origen: string): Promise<void> {
  const archivos = paths.filter((p) => PATH_FOTO.test(p)).flatMap((p) => archivosDeFoto(p));
  if (archivos.length === 0) return;
  const { error } = await supabase.storage.from(BUCKET_PRODUCTOS).remove(archivos);
  // Si falla, quedan archivos huérfanos en Storage (no se ven en ningún lado): se loguea y sigue.
  if (error) console.error(`${origen}: no se pudieron borrar ${String(archivos.length)} archivos de fotos (${error.message})`);
}

/** Imágenes del contenido (bucket "contenido", fase 5d): los 3 tamaños de cada una. Best effort. */
export async function borrarImagenesContenido(supabase: SupabaseClient, paths: readonly string[], origen: string): Promise<void> {
  const archivos = paths.filter((p) => PATH_CONTENIDO.test(p)).flatMap((p) => archivosDeFoto(p));
  if (archivos.length === 0) return;
  const { error } = await supabase.storage.from(BUCKET_CONTENIDO).remove(archivos);
  if (error) console.error(`${origen}: no se pudieron borrar ${String(archivos.length)} archivos de contenido (${error.message})`);
}

/** Sube los 3 tamaños de una foto ya validada (al bucket de productos o de contenido). Si falla alguno, borra los que se subieron. */
export async function subirFoto(
  supabase: SupabaseClient,
  path: string,
  archivos: readonly { ancho: AnchoFoto; bytes: Uint8Array; tipo: TipoFoto }[],
  origen: string,
  bucket: string = BUCKET_PRODUCTOS,
): Promise<{ ok: true } | { ok: false; status: 403 | 503 }> {
  const subidos: string[] = [];
  for (const ancho of ANCHOS_FOTO) {
    const archivo = archivos.find((a) => a.ancho === ancho);
    if (!archivo) return { ok: false, status: 503 };
    const nombre = `${path}-${String(ancho)}.webp`;
    const { error } = await supabase.storage
      .from(bucket)
      .upload(nombre, archivo.bytes, { contentType: archivo.tipo, upsert: false, cacheControl: CACHE_FOTOS });
    if (error) {
      console.error(`${origen}: falló la subida de ${nombre} (${error.message})`);
      if (subidos.length > 0) await supabase.storage.from(bucket).remove(subidos);
      const status = 'statusCode' in error && String(error.statusCode) === '403' ? 403 : 503;
      return { ok: false, status };
    }
    subidos.push(nombre);
  }
  return { ok: true };
}
