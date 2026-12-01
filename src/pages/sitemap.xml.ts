/**
 * GET /sitemap.xml — dinámico, desde el catálogo público (cacheado en el Worker) y las páginas de contenido.
 * Qué entra y qué no: src/lib/seo/sitemap.ts. Si la base no responde: 503 con Retry-After (el buscador vuelve
 * a pedirlo; un sitemap vacío haría creer que la tienda no tiene productos).
 */
import type { APIRoute } from 'astro';
import { obtenerCatalogo } from '../lib/catalogo/fuente';
import { rutasDelSitemap, sitemapXml, slugsDePaginas } from '../lib/seo/sitemap';

export const prerender = false;

const paginas = slugsDePaginas(Object.keys(import.meta.glob('../content/paginas/*.md')));

export const GET: APIRoute = async ({ site, url }) => {
  let catalogo;
  try {
    catalogo = await obtenerCatalogo();
  } catch (error) {
    console.error(`sitemap: ${error instanceof Error ? error.message : 'error'}`);
    return new Response('Sitemap no disponible por un momento.', {
      status: 503,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '600' },
    });
  }
  return new Response(sitemapXml(rutasDelSitemap(catalogo, paginas), site ?? url.origin), {
    headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' },
  });
};
