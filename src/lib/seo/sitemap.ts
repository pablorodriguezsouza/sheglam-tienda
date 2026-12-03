/**
 * sitemap.xml y robots.txt (los sirven src/pages/sitemap.xml.ts y src/pages/robots.txt.ts).
 *
 * El sitemap lista solo lo indexable: home, "Ver todo", lo nuevo y promo (si hay), categorías, colecciones, productos publicados (el
 * catálogo público ya trae solo esos) y páginas de contenido. Nada del panel, checkout, pedidos, pagos,
 * seguimiento, favoritos, newsletter ni avisos de stock (esas rutas, además, las bloquea robots.txt).
 */
import type { Catalogo } from '../catalogo/tipos';
import { novedades, productosEnPromo, urlCategoria } from '../catalogo/consultas';

/** Rutas que los buscadores no tienen que recorrer (prefijos). */
export const RUTAS_BLOQUEADAS = [
  '/admin',
  '/api/',
  '/checkout',
  '/pedido/',
  '/pago/',
  '/seguimiento',
  '/favoritos',
  '/newsletter',
  '/avisos-stock',
] as const;

/** Rutas (paths) del sitemap, sin repetir y en un orden estable. */
export function rutasDelSitemap(catalogo: Catalogo, paginasContenido: readonly string[]): string[] {
  const rutas = [
    '/',
    '/productos',
    ...(novedades(catalogo.productos).length > 0 ? ['/nuevo'] : []),
    ...catalogo.categorias.map((c) => urlCategoria(catalogo, c)),
    ...catalogo.colecciones.map((c) => `/coleccion/${c.slug}`),
    ...(productosEnPromo(catalogo).length > 0 ? ['/promo'] : []),
    ...catalogo.productos.map((p) => `/producto/${p.slug}`),
    ...paginasContenido.map((slug) => `/${slug}`),
  ];
  return [...new Set(rutas)].filter((ruta) => !RUTAS_BLOQUEADAS.some((b) => ruta === b || ruta.startsWith(b.endsWith('/') ? b : `${b}/`)));
}

const escaparXml = (texto: string) =>
  texto.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export function sitemapXml(rutas: readonly string[], sitio: URL | string): string {
  const urls = rutas.map((ruta) => `  <url><loc>${escaparXml(new URL(ruta, sitio).href)}</loc></url>`);
  return ['<?xml version="1.0" encoding="UTF-8"?>', '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">', ...urls, '</urlset>', ''].join('\n');
}

export function robotsTxt(sitio: URL | string): string {
  return [
    'User-agent: *',
    'Allow: /',
    ...RUTAS_BLOQUEADAS.map((ruta) => `Disallow: ${ruta}`),
    '',
    `Sitemap: ${new URL('/sitemap.xml', sitio).href}`,
    '',
  ].join('\n');
}

/** Slugs de las páginas de contenido a partir de las rutas de sus .md (src/content/paginas/<slug>.md). */
export function slugsDePaginas(rutasArchivos: readonly string[]): string[] {
  return rutasArchivos
    .map((ruta) => /\/([a-z0-9-]+)\.md$/.exec(ruta)?.[1])
    .filter((slug): slug is string => Boolean(slug))
    .sort();
}
