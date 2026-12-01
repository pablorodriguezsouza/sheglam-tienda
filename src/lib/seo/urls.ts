/**
 * URLs absolutas para SEO (canonical, Open Graph, JSON-LD, sitemap). La base es `site` de astro.config.mjs,
 * que sale de PUBLIC_SITE_URL al hacer el build.
 */
import { fuenteImagen } from '../catalogo/imagenes';

/** Une la base del sitio con una ruta ("/producto/x") o devuelve tal cual una URL que ya es absoluta. */
export function urlAbsoluta(ruta: string, sitio: URL | string): string {
  return new URL(ruta, sitio).href;
}

/**
 * Canonical: el path limpio, sin query (filtros, orden, ?color=, utm_*, fbclid…). La única excepción es la
 * paginación de los listados (?pagina=N con N > 1): cada página muestra productos que la primera no tiene.
 */
export function urlCanonica(pathname: string, sitio: URL | string, pagina: number | null = null): string {
  const url = new URL(pathname, sitio);
  if (pagina !== null && Number.isInteger(pagina) && pagina > 1) url.searchParams.set('pagina', String(pagina));
  return url.href;
}

/**
 * Imagen para compartir (Open Graph) o para datos estructurados: las de Storage, en su versión de 960 px
 * (WebP, liviana para WhatsApp); los placeholders y las rutas de public/, absolutas sobre el sitio.
 */
export function imagenAbsoluta(path: string, sitio: URL | string, supabaseUrl: string | undefined, bucket = 'productos'): string {
  return urlAbsoluta(fuenteImagen(path, supabaseUrl, bucket).src, sitio);
}
