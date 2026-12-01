/**
 * Fase 7a — SEO, carga diferida del carrito y analítica:
 *   - /sitemap.xml y /robots.txt responden con lo indexable y lo bloqueado.
 *   - Ficha: Open Graph y Twitter completos con su foto, precio en og, JSON-LD Product con su oferta.
 *   - Home: Organization y WebSite (con el buscador) en JSON-LD, imagen OG de la marca 1200×630.
 *   - Canonical sin query salvo la paginación; noindex en filtros y páginas privadas; títulos únicos.
 *   - El carrito (React) no se baja hasta usarlo, y agregar funciona igual.
 *   - Analítica: sin herramientas ni consentimiento no sale ningún pedido a terceros; los eventos llevan ids y
 *     montos, nada personal.
 */
import { expect, test, type Page } from '@playwright/test';
import { catalogoLocal, slugColor, varianteConStock } from './datos';

const SITIO = 'http://localhost:4321';

const metas = (page: Page) =>
  page.evaluate(() =>
    Object.fromEntries(
      [...document.querySelectorAll<HTMLMetaElement>('meta[property], meta[name]')].map((m) => [m.getAttribute('property') ?? m.name, m.content]),
    ),
  );
const jsonLd = (page: Page) =>
  page.evaluate(() => [...document.querySelectorAll('script[type="application/ld+json"]')].map((s) => JSON.parse(s.textContent ?? '{}') as Record<string, unknown>));
const canonical = (page: Page) => page.locator('link[rel="canonical"]').getAttribute('href');

test.describe('sitemap y robots', () => {
  test('sitemap.xml: home, categorías, colecciones, productos y páginas; nada privado', async ({ request }) => {
    const r = await request.get('/sitemap.xml');
    expect(r.status()).toBe(200);
    expect(r.headers()['content-type']).toContain('application/xml');
    const xml = await r.text();
    const catalogo = await catalogoLocal();
    expect(xml).toContain(`<loc>${SITIO}/</loc>`);
    expect(xml).toContain(`<loc>${SITIO}/categoria/calzas/largas</loc>`);
    expect(xml).toContain(`<loc>${SITIO}/coleccion/drop-verano</loc>`);
    expect(xml).toContain(`<loc>${SITIO}/preguntas-frecuentes</loc>`);
    for (const p of catalogo.productos) expect(xml).toContain(`<loc>${SITIO}/producto/${p.slug}</loc>`);
    expect(xml).not.toContain('top-borrador');
    expect(xml).not.toMatch(/\/(admin|api|checkout|pedido|pago|seguimiento|favoritos|newsletter|avisos-stock|buscar)\b/);
  });

  test('robots.txt: bloquea lo privado y apunta al sitemap', async ({ request }) => {
    const r = await request.get('/robots.txt');
    expect(r.status()).toBe(200);
    const texto = await r.text();
    for (const ruta of ['/admin', '/api/', '/checkout', '/pedido/', '/pago/', '/seguimiento', '/favoritos', '/newsletter', '/avisos-stock']) {
      expect(texto).toContain(`Disallow: ${ruta}\n`);
    }
    expect(texto).toContain(`Sitemap: ${SITIO}/sitemap.xml`);
  });
});

test.describe('metadatos', () => {
  test('ficha: Open Graph y Twitter con su foto y precio; JSON-LD Product con oferta en UYU', async ({ page }) => {
    const catalogo = await catalogoLocal();
    const producto = catalogo.productos.find((p) => p.slug === 'calza-scrunch')!;
    await page.goto('/producto/calza-scrunch?color=negro&utm_source=instagram');
    expect(await canonical(page)).toBe(`${SITIO}/producto/calza-scrunch`);
    const m = await metas(page);
    expect(m['og:type']).toBe('product');
    expect(m['og:title']).toBe(`${producto.nombre} | SHE GLAM`);
    expect(m['og:description']?.length).toBeGreaterThan(20);
    expect(m['og:url']).toBe(`${SITIO}/producto/calza-scrunch`);
    expect(m['og:locale']).toBe('es_UY');
    // Las fotos del catálogo demo son SVG (WhatsApp no los muestra): va la imagen de la marca.
    expect(m['og:image']).toMatch(/^http:\/\/localhost:4321\/(og-default\.jpg|.+\.(webp|jpe?g|png))$/);
    expect(m['og:image:alt']).toBeTruthy();
    expect(m['product:price:amount']).toBe(producto.precio_lista.toFixed(2));
    expect(m['product:price:currency']).toBe('UYU');
    expect(m['twitter:card']).toBe('summary_large_image');
    expect(m['twitter:title']).toBe(m['og:title']);
    expect(m['twitter:image']).toBe(m['og:image']);
    expect(m['robots']).toBeUndefined();

    const datos = await jsonLd(page);
    const ld = datos.find((d) => d['@type'] === 'Product');
    expect(ld).toMatchObject({
      name: producto.nombre,
      url: `${SITIO}/producto/calza-scrunch`,
      brand: { name: 'SHE GLAM' },
      offers: { '@type': 'Offer', priceCurrency: 'UYU', price: producto.precio_lista.toFixed(2), availability: 'https://schema.org/InStock' },
    });
    expect((ld?.['image'] as string[])[0]).toMatch(/^http:\/\/localhost:4321\//);
    expect(datos.some((d) => d['@type'] === 'BreadcrumbList')).toBe(true);
    expect(await page.locator('html').getAttribute('lang')).toBe('es-UY');
  });

  test('home: Organization y WebSite con buscador; imagen OG de la marca 1200×630', async ({ page, request }) => {
    await page.goto('/');
    const m = await metas(page);
    expect(m['og:type']).toBe('website');
    expect(m['og:image']).toBe(`${SITIO}/og-default.jpg`);
    expect([m['og:image:width'], m['og:image:height']]).toEqual(['1200', '630']);
    const imagen = await request.get('/og-default.jpg');
    expect(imagen.status()).toBe(200);
    expect(imagen.headers()['content-type']).toContain('image/jpeg');

    const datos = await jsonLd(page);
    expect(datos.find((d) => d['@type'] === 'Organization')).toMatchObject({ name: 'SHE GLAM', url: `${SITIO}/`, logo: `${SITIO}/logo-512.png` });
    expect(datos.find((d) => d['@type'] === 'WebSite')).toMatchObject({
      potentialAction: { '@type': 'SearchAction', target: { urlTemplate: `${SITIO}/buscar?q={search_term_string}` } },
    });
    expect((await request.get('/logo-512.png')).status()).toBe(200);
  });

  test('canonical sin query salvo la paginación; filtros y páginas privadas con noindex', async ({ page }) => {
    await page.goto('/categoria/calzas?talle=M&orden=precio-asc');
    expect(await canonical(page)).toBe(`${SITIO}/categoria/calzas`);
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex');

    await page.goto('/categoria/calzas?pagina=2');
    expect(await canonical(page)).toBe(`${SITIO}/categoria/calzas?pagina=2`);
    await expect(page.locator('meta[name="robots"]')).toHaveCount(0);
    await expect(page).toHaveTitle(/página 2/);

    for (const ruta of ['/checkout', '/favoritos', '/seguimiento', '/newsletter', '/buscar?q=calza']) {
      await page.goto(ruta);
      await expect(page.locator('meta[name="robots"]'), ruta).toHaveAttribute('content', /noindex/);
    }
  });

  test('títulos y descripciones únicos en las páginas indexables', async ({ page }) => {
    const titulos = new Map<string, string>();
    const descripciones = new Map<string, string>();
    for (const ruta of ['/', '/categoria/calzas', '/categoria/calzas/largas', '/categoria/tops', '/producto/calza-scrunch', '/producto/calza-capri', '/coleccion/drop-verano', '/promo', '/envios', '/privacidad']) {
      await page.goto(ruta);
      const titulo = await page.title();
      const descripcion = (await page.locator('meta[name="description"]').getAttribute('content')) ?? '';
      expect(titulos.get(titulo), `título repetido en ${ruta}`).toBeUndefined();
      expect(descripcion.length, ruta).toBeGreaterThan(30);
      titulos.set(titulo, ruta);
      descripciones.set(descripcion, ruta);
    }
    expect(descripciones.size).toBeGreaterThanOrEqual(8);
  });
});

test.describe('carga diferida del carrito y analítica', () => {
  test('el carrito no baja React hasta usarlo, y agregar lo abre igual', async ({ page }) => {
    const react: string[] = [];
    page.on('request', (r) => {
      if (/react-dom|montarCarrito/.test(r.url())) react.push(r.url());
    });
    const catalogo = await catalogoLocal();
    const { producto, variante } = varianteConStock(catalogo, 'calza-scrunch', 1);
    await page.goto(`/producto/${producto.slug}?color=${slugColor(variante.color)}`, { waitUntil: 'networkidle' });
    expect(react, 'React se bajó sin usar el carrito').toEqual([]);

    await page.locator(`[data-selector-variante] [data-opcion-talle="${variante.talle}"]`).click();
    await page.locator('[data-selector-variante] [data-agregar]').click();
    const carrito = page.getByRole('dialog', { name: /Tu carrito/ });
    await expect(carrito).toBeVisible();
    await expect(carrito.locator(`[data-linea-carrito="${variante.id}"]`)).toContainText(producto.nombre);
    expect(react.length).toBeGreaterThan(0);
  });

  test('sin herramientas activadas ni consentimiento: ningún pedido a terceros; eventos sin datos personales', async ({ page }) => {
    const externos: string[] = [];
    page.on('request', (r) => {
      if (!/^(http:\/\/localhost|data:|blob:)/.test(r.url())) externos.push(r.url());
    });
    await page.addInitScript(() => {
      const w = window as unknown as { __eventos: unknown[] };
      w.__eventos = [];
      document.addEventListener('sheglam:analitica', (e) => w.__eventos.push((e as CustomEvent).detail));
    });
    const catalogo = await catalogoLocal();
    const { producto, variante } = varianteConStock(catalogo, 'calza-scrunch', 1);
    await page.goto(`/producto/${producto.slug}?color=${slugColor(variante.color)}`);
    await page.locator(`[data-selector-variante] [data-opcion-talle="${variante.talle}"]`).click();
    await page.locator('[data-selector-variante] [data-agregar]').click();
    await expect(page.getByRole('dialog', { name: /Tu carrito/ })).toBeVisible();

    const eventos = await page.evaluate(() => (window as unknown as { __eventos: Record<string, unknown>[] }).__eventos);
    expect(eventos.map((e) => e['tipo'])).toEqual(['ver_producto', 'agregar_al_carrito']);
    expect(eventos[1]).toMatchObject({
      items: [{ id: producto.id, nombre: producto.nombre, precio: producto.precio_lista, cantidad: 1, variante: `${variante.talle} / ${variante.color}` }],
    });
    expect(JSON.stringify(eventos)).not.toMatch(/@|email|telefono|cedula|direccion/i);
    expect(await page.evaluate(() => 'fbq' in window || 'gtag' in window)).toBe(false);
    expect(externos).toEqual([]);
  });
});
