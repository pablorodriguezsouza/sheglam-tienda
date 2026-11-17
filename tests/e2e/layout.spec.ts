import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

test.describe('layout base', () => {
  test('la home carga con header, footer y WhatsApp', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveTitle(/SHE GLAM/);
    await expect(page.getByRole('link', { name: 'SHE GLAM, ir al inicio' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Tu ropa deportiva favorita');
    await expect(page.getByRole('contentinfo')).toContainText('Hecho en Uruguay');
    const whatsapp = page.getByRole('link', { name: /Escribinos por WhatsApp/ });
    await expect(whatsapp).toHaveAttribute('href', /^https:\/\/wa\.me\/\d+\?text=/);
  });

  test('envía headers de seguridad', async ({ request }) => {
    const respuesta = await request.get('/');
    expect(respuesta.headers()['x-content-type-options']).toBe('nosniff');
    expect(respuesta.headers()['x-frame-options']).toBe('DENY');
    expect(respuesta.headers()['referrer-policy']).toBe('strict-origin-when-cross-origin');
  });

  test('menú: drawer en mobile, navegación en desktop', async ({ page, isMobile }) => {
    await page.goto('/');
    if (isMobile) {
      await page.getByRole('button', { name: 'Abrir menú' }).click();
      const menu = page.getByRole('dialog', { name: 'Menú' });
      await expect(menu).toBeVisible();
      await expect(menu.getByRole('link', { name: 'Calzas' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(page.getByRole('button', { name: 'Abrir menú' })).toBeFocused();
    } else {
      const nav = page.getByRole('navigation', { name: 'Principal', exact: true });
      await expect(nav.getByRole('link', { name: 'Tops' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Abrir menú' })).toBeHidden();
    }
  });

  test('el header se compacta al hacer scroll', async ({ page }) => {
    await page.goto('/');
    const header = page.locator('[data-header]');
    await expect(header).toHaveAttribute('data-compacto', 'false');
    await page.mouse.wheel(0, 600);
    await expect(header).toHaveAttribute('data-compacto', 'true');
    // Histéresis: entre 24 y 72 px conserva el estado (si no, al cambiar de alto el header "tiembla").
    await page.evaluate(() => window.scrollTo({ top: 50, behavior: 'instant' }));
    await expect(header).toHaveAttribute('data-compacto', 'true');
    await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
    await expect(header).toHaveAttribute('data-compacto', 'false');
    await page.evaluate(() => window.scrollTo({ top: 50, behavior: 'instant' }));
    await expect(header).toHaveAttribute('data-compacto', 'false');
  });

  test('la barra de anuncios se puede pausar', async ({ page }) => {
    await page.goto('/');
    const boton = page.getByRole('button', { name: 'Pausar anuncios' });
    await boton.click();
    await expect(page.getByRole('button', { name: 'Reanudar anuncios' })).toHaveAttribute('aria-pressed', 'true');
  });

  test('404 con link al inicio', async ({ page }) => {
    const respuesta = await page.goto('/no-existe-esta-pagina');
    expect(respuesta?.status()).toBe(404);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('No encontramos esta página');
  });

  for (const ruta of ['/', '/no-existe-esta-pagina']) {
    test(`sin violaciones de accesibilidad serias en ${ruta}`, async ({ page }) => {
      await page.goto(ruta);
      const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
      const serias = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
      expect(serias, JSON.stringify(serias.map((v) => ({ id: v.id, nodos: v.nodes.map((n) => n.target) })), null, 2)).toEqual([]);
    });
  }
});
