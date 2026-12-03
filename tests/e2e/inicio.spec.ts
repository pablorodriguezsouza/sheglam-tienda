/**
 * Inicio con el diseño normal: la franja de ventajas debajo de la portada (desde la configuración), la fila "Lo
 * nuevo", el bloque de talles por WhatsApp y el acceso "Nuevo" de "Ver todo". Sin scroll horizontal en 390,
 * 1024 y 1366. Otros specs publican productos en paralelo: no se cuentan productos exactos.
 */
import { expect, test, type Page } from '@playwright/test';
import { MAX_LO_NUEVO } from '../../src/lib/catalogo/consultas';
import { ventajasDe } from '../../src/lib/catalogo/ventajas';
import { MENSAJE_CONSULTA_TALLE } from '../../src/lib/whatsapp';
import { catalogoLocal } from './datos';

async function sinScrollHorizontal(page: Page, contexto: string) {
  const { ancho, scroll } = await page.evaluate(() => ({ ancho: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
  expect(scroll, contexto).toBeLessThanOrEqual(ancho);
}

test('franja de ventajas pegada a la portada, con los valores de la configuración', async ({ page }) => {
  const catalogo = await catalogoLocal();
  await page.goto('/');
  const franja = page.locator('[data-franja]');
  const esperadas = ventajasDe(catalogo.config);
  await expect(franja.locator('[data-ventaja]')).toHaveCount(esperadas.length);
  for (const v of esperadas) await expect(franja.locator(`[data-ventaja="${v.id}"]`)).toContainText(v.texto);
  const portada = (await page.locator('[data-portada]').boundingBox())!;
  const caja = (await franja.boundingBox())!;
  expect(Math.abs(caja.y - (portada.y + portada.height))).toBeLessThan(1.5);
  // La franja reemplaza a la sección de beneficios que estaba abajo: una sola.
  await expect(page.getByRole('region', { name: 'Beneficios' })).toHaveCount(1);
});

test('"Lo nuevo": productos con stock debajo de la franja, con link a todos', async ({ page }) => {
  await page.goto('/');
  const fila = page.locator('[data-lo-nuevo]');
  await expect(fila.getByRole('heading', { name: /Lo nuevo/ })).toBeVisible();
  const tarjetas = fila.locator('article');
  const cantidad = await tarjetas.count();
  expect(cantidad).toBeGreaterThan(0);
  expect(cantidad).toBeLessThanOrEqual(MAX_LO_NUEVO);
  await expect(fila.getByText('AGOTADO')).toHaveCount(0);
  expect((await fila.boundingBox())!.y).toBeGreaterThan((await page.locator('[data-franja]').boundingBox())!.y);
  await fila.getByRole('link', { name: 'Ver todo lo nuevo' }).click();
  await expect(page).toHaveURL(/\/nuevo$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Lo nuevo ✨');
  await expect(page.locator('[data-grilla] [data-producto="campera-polar"]')).toHaveCount(1);
});

test('"Ver todo" tiene el acceso "Nuevo" junto a las categorías y Promo', async ({ page }) => {
  await page.goto('/productos');
  const accesos = page.getByRole('navigation', { name: 'Categorías' });
  await expect(accesos.getByRole('link', { name: /Promo/ })).toBeVisible();
  await accesos.getByRole('link', { name: /^Nuevo/ }).click();
  await expect(page).toHaveURL(/\/nuevo$/);
  await expect(page.getByRole('navigation', { name: 'Categorías' }).getByRole('link', { name: /^Nuevo/ })).toHaveAttribute('aria-current', 'page');
  await page.getByRole('navigation', { name: 'Categorías' }).getByRole('link', { name: 'Todo', exact: true }).click();
  await expect(page).toHaveURL(/\/productos$/);
});

test('"¿No sabés qué talle sos?" abre WhatsApp con el mensaje escrito', async ({ page }) => {
  await page.goto('/');
  const bloque = page.locator('[data-bloque-talle]');
  await expect(bloque.getByRole('heading', { name: '¿No sabés qué talle sos?' })).toBeVisible();
  const link = bloque.getByRole('link', { name: /Preguntar por WhatsApp/ });
  await expect(link).toHaveAttribute('href', new RegExp(`^https://wa\\.me/\\d+\\?text=`));
  expect(new URL((await link.getAttribute('href'))!).searchParams.get('text')).toBe(MENSAJE_CONSULTA_TALLE);
});

test('sin scroll horizontal en 390, 1024 y 1366', async ({ page }) => {
  for (const ancho of [390, 1024, 1366]) {
    await page.setViewportSize({ width: ancho, height: 800 });
    for (const ruta of ['/', '/productos', '/nuevo']) {
      await page.goto(ruta);
      await page.waitForLoadState('load');
      await sinScrollHorizontal(page, `${ruta} a ${String(ancho)}`);
    }
  }
});
