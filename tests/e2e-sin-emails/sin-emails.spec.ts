/**
 * Sin RESEND_API_KEY (playwright.sin-emails.config.ts): la newsletter y "Avisame cuando vuelva" no se muestran,
 * sus endpoints no dan altas, ningún texto promete un email y los links de baja y confirmación siguen andando.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { claveLinks, firmarLink } from '../../src/lib/clientas/firmas';
import { catalogoLocal, ipUnica, sqlLocal } from '../e2e/datos';

const SITIO = 'http://localhost:4321';
/** Igual que PEDIDOS_HMAC_SECRET en playwright.config.ts. */
const SECRETO = 'e2e-secreto-hmac-de-pedidos-solo-para-pruebas';
const PROMESAS = /suscrib|newsletter|enterate primero|avisame cuando|te avisamos cuando vuelva|dejanos tu email|te mandamos (un|la) |avisamos por email/i;

const unico = () => `${String(Date.now())}-${String(Math.floor(Math.random() * 1e6))}`;

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'cf-connecting-ip': ipUnica() });
});

test('sin formularios de newsletter ni textos que prometan emails', async ({ page }) => {
  for (const ruta of ['/', '/productos', '/producto/calza-scrunch', '/preguntas-frecuentes', '/contacto', '/envios', '/seguimiento']) {
    await page.goto(ruta);
    await expect(page.locator('form[data-newsletter]'), ruta).toHaveCount(0);
    await expect(page.locator('a[href="/newsletter"]'), ruta).toHaveCount(0);
    expect(await page.locator('body').innerText(), ruta).not.toMatch(PROMESAS);
  }
});

test('/newsletter muestra un aviso amable, sin formulario', async ({ page }) => {
  await page.goto('/newsletter?r=ok');
  await expect(page.locator('[data-newsletter-cerrada]')).toBeVisible();
  await expect(page.locator('form[data-newsletter]')).toHaveCount(0);
  await expect(page.locator('[data-resultado-newsletter]')).toHaveCount(0);
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  expect(violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);
});

test('la ficha con un talle agotado no ofrece avisar, y el selector sigue andando', async ({ page }) => {
  const errores: string[] = [];
  page.on('pageerror', (e) => errores.push(e.message));
  const caso = (await catalogoLocal()).productos
    .flatMap((p) => p.variantes.filter((v) => v.disponible === 0).map((v) => ({ p, v })))
    .find(({ p, v }) => p.variantes.some((x) => x.color === v.color && x.disponible > 0))!;
  await page.goto(`/producto/${caso.p.slug}`);
  const selector = page.locator('[data-selector-variante]');
  await selector.locator(`label[title="${caso.v.color}"]`).click();
  await selector.locator(`[data-opcion-talle="${caso.v.talle}"]`).click();
  await expect(selector.locator('[data-agregar]')).toHaveText('Sin stock en este talle');
  await expect(selector.locator('[data-estado-stock]')).toHaveText('Este talle está agotado en este color.');
  await expect(page.locator('[data-aviso-stock]')).toHaveCount(0);
  const conStock = caso.p.variantes.find((x) => x.color === caso.v.color && x.disponible > 0)!;
  await selector.locator(`[data-opcion-talle="${conStock.talle}"]`).click();
  await expect(selector.locator('[data-agregar]')).toHaveText('Agregar al carrito');
  expect(errores).toEqual([]);
});

test('los endpoints no dan altas', async ({ request }) => {
  const email = `cerrado-${unico()}@test.uy`;
  const headers = { origin: SITIO, 'cf-connecting-ip': ipUnica() };
  const news = await request.post('/api/newsletter', { headers, data: { email, consentimiento: true, origen: 'footer' } });
  expect(news.status()).toBe(404);
  const comun = await request.post('/api/newsletter', { headers, form: { email, consentimiento: 'on', origen: 'footer' }, maxRedirects: 0 });
  expect(comun.status()).toBe(303);
  expect(comun.headers()['location']).toBe('/newsletter');
  const variante = (await catalogoLocal()).productos.flatMap((p) => p.variantes).find((v) => v.disponible === 0)!;
  const aviso = await request.post('/api/avisos-stock', { headers, data: { varianteId: variante.id, email, consentimiento: true } });
  expect(aviso.status()).toBe(404);
  expect(await sqlLocal(`select 1 from public.newsletter_subscribers where email = '${email}'`)).toEqual([]);
  expect(await sqlLocal(`select 1 from public.stock_alerts where email = '${email}'`)).toEqual([]);
});

test('un link de baja existente sigue funcionando, sin invitar a suscribirse', async ({ page }) => {
  const email = `baja-${unico()}@test.uy`;
  const [fila] = await sqlLocal<{ id: string }>(
    `insert into public.newsletter_subscribers (email, consentimiento_origen, confirmado_at) values ('${email}', 'footer', now()) returning id`,
  );
  const firma = await firmarLink(await claveLinks(SECRETO), 'baja-newsletter', fila!.id);
  await page.goto(`/newsletter/baja?id=${fila!.id}&f=${firma}`);
  await page.getByRole('button', { name: 'Darme de baja' }).click();
  await expect(page.getByRole('heading', { name: 'Listo, te diste de baja', level: 1 })).toBeVisible();
  await expect(page.locator('main')).not.toContainText(/suscrib/i);
  const [baja] = await sqlLocal<{ baja_at: string | null }>(`select baja_at from public.newsletter_subscribers where id = '${fila!.id}'`);
  expect(baja!.baja_at).not.toBeNull();
});

test('el checkout no promete la confirmación por email', async ({ page }) => {
  const variante = (await catalogoLocal()).productos.find((p) => p.slug === 'calza-scrunch')!.variantes.find((v) => v.disponible > 0)!;
  await page.addInitScript((id) => localStorage.setItem('sg-carrito-v1', JSON.stringify([{ varianteId: id, cantidad: 1 }])), variante.id);
  await page.goto('/checkout');
  await expect(page.getByLabel('Email', { exact: true })).toBeVisible();
  await expect(page.locator('main')).toContainText('Lo vas a usar para seguir tu pedido');
  await expect(page.locator('main')).not.toContainText('Te mandamos la confirmación');
});
