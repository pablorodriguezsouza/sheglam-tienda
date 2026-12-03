import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import type { Catalogo } from '../../src/lib/catalogo/tipos';
import { catalogoLocal } from './datos';

let catalogo: Catalogo;
test.beforeAll(async () => {
  catalogo = await catalogoLocal();
});
const calzaScrunch = () => catalogo.productos.find((p) => p.slug === 'calza-scrunch')!;
// Un producto con alguna variante agotada y otra con stock en el mismo color (sale del seed)
const conAgotadaDe = () =>
  catalogo.productos
    .flatMap((p) => p.variantes.filter((v) => v.disponible === 0).map((v) => ({ p, v })))
    .find(({ p, v }) => p.variantes.some((x) => x.color === v.color && x.disponible > 0))!;

const tarjetas = (page: Page) => page.locator('[data-grilla] [data-item]');

test.describe('home', () => {
  test('muestra las secciones de la marca y precios calculados', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Elegí tu categoría' })).toBeVisible();
    await expect(page.getByRole('heading', { name: /Promos que te encantan/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Drop Verano' })).toBeVisible();
    await expect(page.locator('[data-cuenta-regresiva]')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Conjuntos', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: /Ustedes/ })).toBeVisible();

    const card = page.locator('[data-producto="calza-scrunch"]').first();
    await expect(card).toContainText('$ 1.490');
    await expect(card).toContainText('6 cuotas sin interés de $ 249');
    await expect(card).toContainText('$ 1.341 con transferencia o efectivo (−10%)');
  });

  test('las fotos de clientas cargan al llegar a la sección', async ({ page }) => {
    await page.goto('/');
    const foto = page.getByRole('img', { name: /Clienta con/ }).first();
    await foto.scrollIntoViewIfNeeded();
    await expect.poll(() => foto.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  });
});

test.describe('listado', () => {
  test('tabs de subcategorías', async ({ page }) => {
    await page.goto('/categoria/calzas');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Calzas');
    await expect(tarjetas(page)).toHaveCount(3);
    await page.getByRole('navigation', { name: 'Subcategorías' }).getByRole('link', { name: 'Largas' }).click();
    await expect(page).toHaveURL(/\/categoria\/calzas\/largas$/);
    await expect(tarjetas(page)).toHaveCount(2);
  });

  test('filtros y orden se reflejan en la URL y el link se puede compartir', async ({ page, isMobile, context }) => {
    await page.goto('/categoria/calzas');

    if (isMobile) {
      await page.getByRole('button', { name: 'Filtrar' }).click();
      const dialogo = page.getByRole('dialog', { name: 'Filtrar productos' });
      await dialogo.getByText('Bordó').click();
      await dialogo.getByRole('button', { name: 'Ver resultados' }).click();
    } else {
      await page.getByRole('complementary', { name: 'Filtros' }).getByText('Bordó').click();
    }
    await expect(page).toHaveURL(/color=bordo/);
    await expect(tarjetas(page)).toHaveCount(1);
    await expect(tarjetas(page).first()).toContainText('Calza Scrunch');

    // Quitar el filtro con el chip
    await page.getByRole('list', { name: 'Filtros activos' }).getByRole('link', { name: /Bordó/ }).click();
    await expect(tarjetas(page)).toHaveCount(3);

    // Ordenar por precio
    await page.waitForLoadState('load'); // el script del orden se engancha al cargar
    await page.getByLabel('Ordenar por').selectOption('precio-asc');
    await expect(page).toHaveURL(/orden=precio-asc/);
    const precios = await tarjetas(page).locator('[data-precios] p:first-child').allInnerTexts();
    const numeros = precios.map((t) => Number(t.replace(/\D/g, '').slice(0, 4)));
    expect(numeros).toEqual([...numeros].sort((a, b) => a - b));

    // El mismo link en otra pestaña reproduce el resultado
    const compartida = await context.newPage();
    await compartida.goto('/categoria/calzas?talle=XL&color=bordo&orden=precio-asc');
    await expect(tarjetas(compartida)).toHaveCount(1);
    await expect(compartida.getByRole('list', { name: 'Filtros activos' })).toContainText('Talle XL');
  });

  test('parámetros inválidos no rompen la página', async ({ page }) => {
    const r = await page.goto('/categoria/calzas?talle=<script>&min=abc&orden=hack&pagina=-1');
    expect(r?.status()).toBe(200);
    await expect(tarjetas(page)).toHaveCount(3);
  });

  test('"Ver todo" junta todos los productos, con accesos por categoría y filtros', async ({ page }) => {
    await page.goto('/productos');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Todos los productos');
    // Sin número exacto: otros specs en paralelo publican y archivan productos. El seed trae 12 publicados.
    expect(Number((await page.locator('[data-contador] span').innerText()).trim())).toBeGreaterThanOrEqual(12);
    const accesos = page.getByRole('navigation', { name: 'Categorías' });
    await expect(accesos.getByRole('link', { name: 'Todo', exact: true })).toHaveAttribute('aria-current', 'page');
    await accesos.getByRole('link', { name: 'Calzas', exact: true }).click();
    await expect(page).toHaveURL(/\/categoria\/calzas$/);
  });

  test('promo y colección', async ({ page }) => {
    await page.goto('/promo');
    await expect(page.getByText('2 x $ 1.250').first()).toBeVisible();
    await expect(tarjetas(page).first()).toBeVisible();
    await page.goto('/coleccion/drop-verano');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Drop Verano');
  });

  test('categoría o colección inexistente da 404', async ({ page }) => {
    expect((await page.goto('/categoria/nada'))?.status()).toBe(404);
    expect((await page.goto('/coleccion/nada'))?.status()).toBe(404);
  });
});

test.describe('búsqueda', () => {
  test('busca sin importar tildes ni plurales', async ({ page }) => {
    await page.goto('/buscar');
    await page.getByRole('searchbox', { name: 'Buscar productos' }).fill('CALZAS bordo');
    await page.getByRole('searchbox', { name: 'Buscar productos' }).press('Enter');
    await expect(page).toHaveURL(/q=CALZAS\+bordo/);
    await expect(tarjetas(page)).toHaveCount(2);
    await expect(tarjetas(page).first()).toContainText('Calza Scrunch');
  });

  test('sin resultados muestra ayuda', async ({ page }) => {
    await page.goto('/buscar?q=zapatillas');
    await expect(page.getByText(/No encontramos productos/)).toBeVisible();
  });
});

test.describe('ficha de producto', () => {
  test('precios, migas, datos estructurados y guía de talles', async ({ page }) => {
    await page.goto('/producto/calza-scrunch');
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Calza Scrunch');
    await expect(page.getByRole('navigation', { name: 'Migas de pan' })).toContainText('Largas');
    const precios = page.locator('main [data-precios]').first();
    await expect(precios).toContainText('$ 1.490');
    await expect(precios).toContainText('$ 1.341 con transferencia o efectivo (−10%)');

    const jsonLd = await page.locator('script[type="application/ld+json"]').allTextContents();
    const producto = jsonLd.map((t) => JSON.parse(t)).find((d) => d['@type'] === 'Product');
    expect(producto.offers.priceCurrency).toBe('UYU');
    // Fase 7a: una Offer al precio de lista (los descuentos por medio de pago no son otra oferta).
    expect(producto.offers).toMatchObject({ '@type': 'Offer', price: '1490.00', availability: 'https://schema.org/InStock' });

    await page.getByRole('button', { name: 'Guía de talles' }).click();
    const guia = page.getByRole('dialog', { name: /Guía de talles/ });
    await expect(guia.getByRole('table')).toContainText('Cintura');
    await page.keyboard.press('Escape');
    await expect(guia).toBeHidden();
  });

  test('cambiar de color cambia las fotos y la URL', async ({ page }) => {
    await page.goto('/producto/calza-scrunch');
    const visibles = () => page.locator('[data-pista-galeria] > li:not([hidden])');
    await expect(visibles().first()).toHaveAttribute('data-color', 'Negro');
    await page.locator('[data-selector-variante] label[title="Bordó"]').click();
    await expect(page.locator('[data-color-elegido]')).toHaveText('Bordó');
    await expect(visibles().first()).toHaveAttribute('data-color', 'Bordó');
    await expect(page).toHaveURL(/color=bordo/);
  });

  test('talle sin stock se ve tachado y no se puede agregar; con stock sí', async ({ page }) => {
    const { p, v } = conAgotadaDe();
    const colorSlug = v.color.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-');
    await page.goto(`/producto/${p.slug}?color=${colorSlug}`);
    const selector = page.locator('[data-selector-variante]');
    const boton = selector.locator('[data-agregar]');
    await expect(boton).toBeDisabled();
    await expect(boton).toHaveText('Elegí tu talle');

    const opcionAgotada = selector.locator(`[data-opcion-talle="${v.talle}"]`);
    await expect(opcionAgotada.locator('[data-sin-stock]')).toHaveAttribute('data-sin-stock', 'true');
    await opcionAgotada.click();
    await expect(boton).toBeDisabled();
    await expect(boton).toHaveText('Sin stock en este talle');

    const conStock = p.variantes.find((x) => x.color === v.color && x.disponible > 0)!;
    await selector.locator(`[data-opcion-talle="${conStock.talle}"]`).click();
    await expect(boton).toBeEnabled();
    await expect(boton).toHaveText('Agregar al carrito');

    // El botón avisa al carrito (fase 3) con la variante correcta
    await page.evaluate(() => {
      document.addEventListener('sheglam:agregar', (e) => ((window as unknown as { _agregado: unknown })._agregado = (e as CustomEvent).detail), {
        once: true,
      });
    });
    await boton.click();
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { _agregado?: unknown })._agregado))
      .toMatchObject({ varianteId: conStock.id, cantidad: 1, item: { id: p.id, nombre: p.nombre, precio: p.precio_lista } });

    // WhatsApp con producto, talle y color (un solo link en la ficha, en la ayuda de talle)
    await expect(page.locator('[data-whatsapp-producto]')).toHaveCount(1);
    const href = await selector.locator('[data-whatsapp-producto]').getAttribute('href');
    const texto = decodeURIComponent(new URL(href!).searchParams.get('text')!);
    expect(texto).toContain(p.nombre);
    expect(texto).toContain(`talle ${conStock.talle}`);
    expect(texto).toContain(`color ${v.color.toLowerCase()}`);
  });

  test('ayuda de talle junto al selector: nombra la prenda y el color, y la barra de agregar no la tapa', async ({ page }) => {
    await page.goto('/producto/calza-scrunch');
    const ayuda = page.locator('[data-selector-variante] [data-ayuda-talle]');
    await expect(ayuda).toContainText('¿No sabés qué talle sos?');
    const link = ayuda.getByRole('link', { name: /Preguntar por WhatsApp/ });
    const mensaje = async () => new URL((await link.getAttribute('href'))!).searchParams.get('text');
    await expect.poll(mensaje).toBe('¡Hola SHEGLAM! No sé qué talle soy para Calza Scrunch (color negro), ¿me ayudan a elegir? 🤎');
    await page.locator('[data-selector-variante] label[title="Bordó"]').click();
    await expect.poll(mensaje).toContain('(color bordó)');

    // Enfocado con teclado o llevado a la vista, queda arriba de la barra fija (y se puede tocar).
    await link.evaluate((el) => el.scrollIntoView({ block: 'end', behavior: 'instant' }));
    const libre = () =>
      link.evaluate((el) => {
        const c = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(c.left + c.width / 2, c.bottom - 4));
      });
    await expect.poll(libre).toBe(true);
    for (const ancho of [390, 1024, 1366]) {
      await page.setViewportSize({ width: ancho, height: 800 });
      const { visible, scroll } = await page.evaluate(() => ({ visible: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
      expect(scroll, `ficha a ${ancho}`).toBeLessThanOrEqual(visible);
    }
  });

  test('producto inexistente da 404', async ({ page }) => {
    expect((await page.goto('/producto/no-existe'))?.status()).toBe(404);
  });

  test('un producto en borrador no se puede ver', async ({ page }) => {
    expect((await page.goto('/producto/top-borrador'))?.status()).toBe(404);
  });

  test('variantes y precios de la ficha salen del catálogo', async ({ page }) => {
    await page.goto('/producto/calza-scrunch');
    const talles = await page.locator('[data-opcion-talle]').evaluateAll((els) => els.map((e) => e.getAttribute('data-opcion-talle')));
    expect(talles).toEqual([...new Set(calzaScrunch().variantes.map((v) => v.talle))]);
  });
});

test.describe('accesibilidad', () => {
  for (const ruta of ['/productos', '/categoria/calzas', '/producto/calza-scrunch', '/buscar?q=calza', '/promo', '/coleccion/drop-verano']) {
    test(`sin violaciones serias en ${ruta}`, async ({ page }) => {
      await page.goto(ruta);
      const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      const serias = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
      expect(serias, JSON.stringify(serias.map((v) => ({ id: v.id, nodos: v.nodes.map((n) => n.target) })), null, 2)).toEqual([]);
    });
  }
});
