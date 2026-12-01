import { describe, expect, it } from 'vitest';
import demo from '../../src/data/catalogo-demo.json';
import { CatalogoSchema } from '../../src/lib/catalogo/tipos';
import { urlCategoria } from '../../src/lib/catalogo/consultas';
import { RUTAS_BLOQUEADAS, robotsTxt, rutasDelSitemap, sitemapXml, slugsDePaginas } from '../../src/lib/seo/sitemap';
import { jsonLdMigas, jsonLdOrganizacion, jsonLdProducto, jsonLdSitioWeb, serializarJsonLd } from '../../src/lib/seo/jsonld';
import { imagenAbsoluta, urlAbsoluta, urlCanonica } from '../../src/lib/seo/urls';

const catalogo = CatalogoSchema.parse(demo);
const SITIO = 'https://sheglam.uy';
const PAGINAS = ['envios', 'privacidad', 'terminos-y-condiciones'];

describe('sitemap.xml', () => {
  const rutas = rutasDelSitemap(catalogo, PAGINAS);

  it('lista home, categorías (también las hijas), colecciones, promo, productos publicados y páginas de contenido', () => {
    expect(rutas[0]).toBe('/');
    for (const c of catalogo.categorias) expect(rutas).toContain(urlCategoria(catalogo, c));
    expect(rutas).toContain('/categoria/calzas/largas');
    for (const c of catalogo.colecciones) expect(rutas).toContain(`/coleccion/${c.slug}`);
    expect(rutas).toContain('/promo');
    for (const p of catalogo.productos) expect(rutas).toContain(`/producto/${p.slug}`);
    for (const slug of PAGINAS) expect(rutas).toContain(`/${slug}`);
    expect(new Set(rutas).size).toBe(rutas.length);
  });

  it('nunca incluye panel, checkout, pedidos, pagos, seguimiento, favoritos, newsletter ni avisos de stock', () => {
    const conPrivadas = rutasDelSitemap(catalogo, [...PAGINAS, 'favoritos', 'checkout', 'newsletter', 'seguimiento']);
    for (const ruta of conPrivadas) {
      expect(ruta).not.toMatch(/^\/(admin|api|checkout|pedido|pago|seguimiento|favoritos|newsletter|avisos-stock)(\/|$)/);
    }
    expect(rutas).not.toContain('/buscar');
  });

  it('sin productos en promo no lista /promo', () => {
    const sinPromo = { ...catalogo, promociones: [], productos: catalogo.productos.map((p) => ({ ...p, precio_anterior: null })) };
    expect(rutasDelSitemap(sinPromo, [])).not.toContain('/promo');
  });

  it('XML válido con URLs absolutas y caracteres escapados', () => {
    const xml = sitemapXml(['/', '/producto/a&b'], SITIO);
    expect(xml).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
    expect(xml).toContain('<url><loc>https://sheglam.uy/</loc></url>');
    expect(xml).toContain('<loc>https://sheglam.uy/producto/a&amp;b</loc>');
    expect(xml.trimEnd().endsWith('</urlset>')).toBe(true);
  });

  it('slugs de las páginas de contenido desde las rutas de los .md', () => {
    expect(slugsDePaginas(['../content/paginas/privacidad.md', '../content/paginas/envios.md', '../content/x/README.txt'])).toEqual([
      'envios',
      'privacidad',
    ]);
  });
});

describe('robots.txt', () => {
  const robots = robotsTxt(SITIO);

  it('bloquea las rutas privadas y apunta al sitemap con la URL del sitio', () => {
    for (const ruta of ['/admin', '/api/', '/checkout', '/pedido/', '/pago/', '/seguimiento', '/favoritos', '/newsletter', '/avisos-stock']) {
      expect(robots).toContain(`Disallow: ${ruta}\n`);
    }
    expect(RUTAS_BLOQUEADAS).toHaveLength(9);
    expect(robots).toContain('User-agent: *\nAllow: /\n');
    expect(robots).toContain('Sitemap: https://sheglam.uy/sitemap.xml');
  });

  it('no bloquea la tienda', () => {
    expect(robots).not.toMatch(/Disallow: \/(\n|$)/);
    expect(robots).not.toMatch(/Disallow: \/(producto|categoria|coleccion)/);
  });
});

describe('URLs canónicas', () => {
  it('sin query (filtros, orden, color, utm), salvo la paginación', () => {
    expect(urlCanonica('/categoria/calzas', SITIO)).toBe('https://sheglam.uy/categoria/calzas');
    expect(urlCanonica('/categoria/calzas', SITIO, 1)).toBe('https://sheglam.uy/categoria/calzas');
    expect(urlCanonica('/categoria/calzas', SITIO, 3)).toBe('https://sheglam.uy/categoria/calzas?pagina=3');
    expect(urlCanonica('/categoria/calzas', SITIO, 2.5)).toBe('https://sheglam.uy/categoria/calzas');
    expect(urlAbsoluta('/producto/calza-scrunch', SITIO)).toBe('https://sheglam.uy/producto/calza-scrunch');
  });

  it('imágenes: Storage en 960 px; placeholders y public/ absolutas sobre el sitio', () => {
    expect(imagenAbsoluta('prod/abc', SITIO, 'https://x.supabase.co')).toBe('https://x.supabase.co/storage/v1/object/public/productos/prod/abc-960.webp');
    expect(imagenAbsoluta('banner/1', SITIO, 'https://x.supabase.co', 'contenido')).toContain('/public/contenido/banner/1-960.webp');
    expect(imagenAbsoluta('/og-default.jpg', SITIO, 'https://x.supabase.co')).toBe('https://sheglam.uy/og-default.jpg');
  });
});

describe('JSON-LD', () => {
  const producto = catalogo.productos.find((p) => p.slug === 'calza-scrunch')!;
  const datos = {
    producto,
    descripcion: 'Calza con frunce.',
    url: `${SITIO}/producto/calza-scrunch`,
    imagenes: [`${SITIO}/placeholders/calza-scrunch-1-a.svg`],
    agotado: false,
    marca: 'SHE GLAM',
    categoria: 'Calzas',
  };

  it('Product con Offer: precio de lista, moneda UYU, disponibilidad y URL', () => {
    const ld = jsonLdProducto(datos);
    expect(ld).toMatchObject({
      '@context': 'https://schema.org',
      '@type': 'Product',
      name: producto.nombre,
      description: 'Calza con frunce.',
      url: datos.url,
      image: datos.imagenes,
      category: 'Calzas',
      brand: { '@type': 'Brand', name: 'SHE GLAM' },
      offers: {
        '@type': 'Offer',
        price: producto.precio_lista.toFixed(2),
        priceCurrency: 'UYU',
        availability: 'https://schema.org/InStock',
        itemCondition: 'https://schema.org/NewCondition',
        url: datos.url,
      },
    });
    // Varias variantes: sin sku (sería el de una sola); con una sola, el suyo.
    expect(ld).not.toHaveProperty('sku');
    const unica = jsonLdProducto({ ...datos, producto: { ...producto, variantes: producto.variantes.slice(0, 1) } });
    expect(unica['sku']).toBe(producto.variantes[0]!.sku);
  });

  it('agotado → OutOfStock; sin fotos no lleva image', () => {
    const ld = jsonLdProducto({ ...datos, agotado: true, imagenes: [], categoria: null });
    expect((ld['offers'] as Record<string, unknown>)['availability']).toBe('https://schema.org/OutOfStock');
    expect(ld).not.toHaveProperty('image');
    expect(ld).not.toHaveProperty('category');
  });

  it('se serializa sin poder cerrar el <script> y vuelve a parsear igual', () => {
    const ld = jsonLdProducto({ ...datos, descripcion: 'Ojo </script><script>alert(1)</script> & más' });
    const texto = serializarJsonLd(ld);
    expect(texto).not.toMatch(/[<>&]/);
    expect(JSON.parse(texto)).toEqual(ld);
  });

  it('Organization y WebSite con SearchAction a /buscar', () => {
    expect(jsonLdOrganizacion({ nombre: 'SHE GLAM', url: `${SITIO}/`, logo: `${SITIO}/logo-512.png`, redes: ['https://www.instagram.com/sheglam.uy/'] })).toEqual({
      '@context': 'https://schema.org',
      '@type': 'Organization',
      name: 'SHE GLAM',
      url: `${SITIO}/`,
      logo: `${SITIO}/logo-512.png`,
      sameAs: ['https://www.instagram.com/sheglam.uy/'],
    });
    const web = jsonLdSitioWeb({ nombre: 'SHE GLAM', url: `${SITIO}/`, idioma: 'es-UY' });
    expect(web).toMatchObject({ '@type': 'WebSite', inLanguage: 'es-UY', url: `${SITIO}/` });
    expect(web['potentialAction']).toEqual({
      '@type': 'SearchAction',
      target: { '@type': 'EntryPoint', urlTemplate: `${SITIO}/buscar?q={search_term_string}` },
      'query-input': 'required name=search_term_string',
    });
  });

  it('BreadcrumbList con posiciones y la página actual sin URL', () => {
    expect(jsonLdMigas([{ nombre: 'Inicio', url: `${SITIO}/` }, { nombre: 'Calzas', url: `${SITIO}/categoria/calzas` }, { nombre: 'Calza Scrunch' }])).toEqual({
      '@context': 'https://schema.org',
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Inicio', item: `${SITIO}/` },
        { '@type': 'ListItem', position: 2, name: 'Calzas', item: `${SITIO}/categoria/calzas` },
        { '@type': 'ListItem', position: 3, name: 'Calza Scrunch' },
      ],
    });
  });
});
