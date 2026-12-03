/**
 * Panel de búsqueda del header (la lupa), en mobile y desktop: abrir sin cambiar de página, accesos rápidos,
 * resultados mientras se escribe, Enter, cerrar (Escape, botón, clic afuera), sin resultados, sin JavaScript,
 * accesibilidad, CSP y sin scroll horizontal en 390 / 1024 / 1366.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { formatearPrecio } from '../../src/lib/formato/moneda';
import { catalogoLocal } from './datos';

const lupa = (page: Page) => page.locator('[data-header] [data-abrir-buscador]');
const panel = (page: Page) => page.getByRole('dialog', { name: 'Buscar en la tienda' });
const campo = (page: Page) => panel(page).getByRole('searchbox', { name: '¿Qué estás buscando?' });
const resultados = (page: Page) => panel(page).locator('[data-sugerencia]');

async function abrir(page: Page) {
  // aria-haspopup lo pone el script del header: recién ahí el click abre el panel.
  await expect(lupa(page)).toHaveAttribute('aria-haspopup', 'dialog');
  await lupa(page).click();
  await expect(panel(page)).toBeVisible();
  await expect(campo(page)).toBeFocused();
}

async function sinViolacionesSerias(page: Page, contexto: string) {
  // Con la animación terminada: a mitad de camino axe mediría contrastes que no existen.
  await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished)));
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const serias = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serias, `${contexto}\n${JSON.stringify(serias.map((v) => ({ id: v.id, nodos: v.nodes.map((n) => n.target) })), null, 2)}`).toEqual([]);
}

test('abre sin cambiar de página, muestra resultados al escribir y Enter lleva a /buscar', async ({ page }) => {
  const violaciones: string[] = [];
  page.on('console', (m) => {
    if (/Content.Security.Policy|Refused to/i.test(m.text())) violaciones.push(m.text());
  });
  const pedidos: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/buscar/sugerencias')) pedidos.push(new URL(r.url()).searchParams.get('q') ?? '');
  });
  await page.goto('/');
  await abrir(page);
  await expect(page).toHaveURL(/\/$/);

  // El panel baja justo debajo del menú.
  const header = (await page.locator('[data-header]').boundingBox())!;
  await expect.poll(async () => Math.round((await panel(page).locator('[data-buscador-panel]').boundingBox())!.y)).toBe(Math.round(header.y + header.height));

  // Antes de escribir: accesos rápidos.
  const accesos = panel(page).getByRole('navigation', { name: 'Accesos rápidos' });
  for (const [nombre, href] of [['Nuevo ✨', '/nuevo'], ['Calzas', '/categoria/calzas'], ['Promo 💘', '/promo']] as const) {
    await expect(accesos.getByRole('link', { name: nombre, exact: true })).toHaveAttribute('href', href);
  }
  await expect(accesos.getByRole('link', { name: 'Todo', exact: true })).toHaveCount(0);
  await sinViolacionesSerias(page, 'panel recién abierto');

  await campo(page).pressSequentially('CALZAS', { delay: 30 });
  await expect(resultados(page).first()).toContainText('Calza');
  const cantidad = await resultados(page).count();
  expect(cantidad).toBeGreaterThan(0);
  expect(cantidad).toBeLessThanOrEqual(5);
  await expect(accesos).toBeHidden();
  // Debounce: no se pide una vez por tecla.
  expect(pedidos.length).toBeLessThan(5);
  expect(pedidos.at(-1)).toBe('CALZAS');
  // Foto, nombre y el mismo precio que la ficha.
  const catalogo = await catalogoLocal();
  const scrunch = catalogo.productos.find((p) => p.slug === 'calza-scrunch')!;
  const fila = panel(page).locator('a[data-sugerencia][href="/producto/calza-scrunch"]');
  await expect(fila.locator('img')).toBeVisible();
  await expect(fila.locator('[data-sugerencia-precio]')).toContainText(formatearPrecio(scrunch.precio_lista));
  await expect(panel(page).getByRole('status')).toContainText(/resultado/);
  await expect(panel(page).getByRole('link', { name: 'Ver todos los resultados' })).toHaveAttribute('href', '/buscar?q=CALZAS');
  await sinViolacionesSerias(page, 'panel con resultados');

  await campo(page).press('Enter');
  await expect(page).toHaveURL(/\/buscar\?q=CALZAS$/);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('CALZAS');
  await expect(panel(page)).toBeHidden();
  expect(violaciones).toEqual([]);
});

test('un resultado lleva a la ficha y al volver el panel está cerrado', async ({ page }) => {
  await page.goto('/');
  await abrir(page);
  await campo(page).fill('calza scrunch');
  await panel(page).locator('a[data-sugerencia][href="/producto/calza-scrunch"]').click();
  await expect(page).toHaveURL(/\/producto\/calza-scrunch$/);
  await page.goBack();
  await expect(panel(page)).toBeHidden();
});

test('Escape (aun con texto), el botón y el clic afuera cierran, y el foco vuelve a la lupa', async ({ page }) => {
  await page.goto('/productos');
  await abrir(page);
  await campo(page).fill('top');
  await expect(resultados(page).first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden();
  await expect(lupa(page)).toBeFocused();

  // Al reabrir arranca limpio.
  await abrir(page);
  await expect(campo(page)).toHaveValue('');
  await expect(panel(page).getByRole('navigation', { name: 'Accesos rápidos' })).toBeVisible();
  await panel(page).getByRole('button', { name: 'Cerrar la búsqueda' }).click();
  await expect(panel(page)).toBeHidden();
  await expect(lupa(page)).toBeFocused();

  await abrir(page);
  const { width, height } = page.viewportSize()!;
  await page.mouse.click(width / 2, height - 20);
  await expect(panel(page)).toBeHidden();
  await expect(lupa(page)).toBeFocused();
  await expect(page).toHaveURL(/\/productos$/);
});

test('con teclado: se abre con Enter y el foco queda adentro', async ({ page }) => {
  await page.goto('/');
  await expect(lupa(page)).toHaveAttribute('aria-haspopup', 'dialog');
  await lupa(page).focus();
  await page.keyboard.press('Enter');
  await expect(campo(page)).toBeFocused();
  // Enter sin nada escrito no navega.
  await page.keyboard.press('Enter');
  await expect(panel(page)).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  for (let i = 0; i < 14; i++) {
    await page.keyboard.press('Tab');
    const afuera = await panel(page).evaluate((el) => document.activeElement !== null && document.activeElement !== document.body && !el.contains(document.activeElement));
    expect(afuera, `Tab ${i + 1} sacó el foco del panel`).toBe(false);
  }
});

test('sin resultados: mensaje amable y link a todos los productos', async ({ page }) => {
  await page.goto('/');
  await abrir(page);
  await campo(page).fill('zapatillas');
  await expect(panel(page).getByText('No encontramos nada para “zapatillas”.')).toBeVisible();
  await expect(panel(page).getByRole('status')).toContainText('No encontramos productos');
  await sinViolacionesSerias(page, 'sin resultados');
  await panel(page).getByRole('link', { name: 'Ver todos los productos' }).click();
  await expect(page).toHaveURL(/\/productos$/);
});

test('si las sugerencias fallan, ofrece ir a los resultados', async ({ page }) => {
  await page.route('**/buscar/sugerencias*', (r) => r.fulfill({ status: 500, body: 'error' }));
  await page.goto('/');
  await abrir(page);
  await campo(page).fill('top');
  await expect(panel(page).getByRole('link', { name: 'Ver los resultados' })).toHaveAttribute('href', '/buscar?q=top');
});

test('con "reducir movimiento" se abre y se cierra sin animación', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await abrir(page);
  const duracion = await panel(page).locator('[data-buscador-panel]').evaluate((el) => parseFloat(getComputedStyle(el).animationDuration));
  expect(duracion).toBeLessThan(0.001);
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden();
});

test('sin scroll horizontal en 390, 1024 y 1366 (también scrolleada)', async ({ page }) => {
  for (const ancho of [390, 1024, 1366]) {
    await page.setViewportSize({ width: ancho, height: 800 });
    await page.goto('/productos');
    await page.evaluate(() => window.scrollTo({ top: 600, behavior: 'instant' }));
    await expect(page.locator('[data-header]')).toHaveAttribute('data-compacto', 'true');
    await abrir(page);
    await campo(page).fill('conjunto top calza');
    await expect(resultados(page).first()).toBeVisible();
    const medidas = await page.evaluate(() => ({
      ancho: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
      dialogo: document.querySelector('[data-buscador-panel]')!.scrollWidth - document.querySelector('[data-buscador-panel]')!.clientWidth,
    }));
    expect(medidas.scroll, `página a ${ancho}`).toBeLessThanOrEqual(medidas.ancho);
    expect(medidas.dialogo, `panel a ${ancho}`).toBeLessThanOrEqual(0);
  }
});

test('el fragmento de sugerencias no se indexa, acota la consulta y con una letra no devuelve nada', async ({ request }) => {
  const r = await request.get('/buscar/sugerencias?q=top');
  expect(r.status()).toBe(200);
  expect(r.headers()['x-robots-tag']).toBe('noindex');
  expect(await r.text()).toContain('data-sugerencia');
  expect((await (await request.get('/buscar/sugerencias?q=t')).text()).trim()).toBe('');
  const larga = await (await request.get(`/buscar/sugerencias?q=${'z'.repeat(500)}`)).text();
  expect(larga).toContain(`“${'z'.repeat(80)}”`);
  const html = await (await request.get('/buscar/sugerencias?q=%3Cscript%3Ealert(1)%3C%2Fscript%3E')).text();
  expect(html).toContain('&lt;script&gt;alert');
  // Dentro de un atributo entre comillas "<" es inofensivo; fuera de atributos no puede aparecer.
  expect(html.replace(/="[^"]*"/g, '')).not.toContain('<script');
});

test.describe('sin JavaScript', () => {
  test.use({ javaScriptEnabled: false });

  test('la lupa lleva a /buscar', async ({ page }) => {
    await page.goto('/');
    await lupa(page).click();
    await expect(page).toHaveURL(/\/buscar$/);
    await expect(page.locator('main').getByRole('searchbox', { name: 'Buscar productos' })).toBeVisible();
  });
});
