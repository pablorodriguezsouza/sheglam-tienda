/**
 * URLs de imágenes. En Storage cada imagen se guarda en 3 anchos WebP
 * (`{path}-480.webp`, `-960.webp`, `-1600.webp`), generados en el navegador al subirla.
 * Las rutas absolutas ("/..." o "http...") se usan tal cual (placeholders, contenido externo).
 */
export const ANCHOS = [480, 960, 1600] as const;

export interface FuenteImagen {
  src: string;
  srcset?: string;
}

export function fuenteImagen(path: string, supabaseUrl: string | undefined, bucket = 'productos'): FuenteImagen {
  if (path.startsWith('/') || /^https?:\/\//.test(path) || !supabaseUrl) return { src: path };
  const base = `${supabaseUrl.replace(/\/$/, '')}/storage/v1/object/public/${bucket}/${path
    .split('/')
    .map(encodeURIComponent)
    .join('/')}`;
  return {
    src: `${base}-960.webp`,
    srcset: ANCHOS.map((w) => `${base}-${w}.webp ${w}w`).join(', '),
  };
}
