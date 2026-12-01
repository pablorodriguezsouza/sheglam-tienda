import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { enlacesFooter } from '../../src/config/site';
import { formatearPrecio } from '../../src/lib/formato/moneda';
import { catalogoLocal } from './datos';

const PAGINAS = [
  { ruta: '/sobre-nosotras', titulo: 'Sobre nosotras' },
  { ruta: '/contacto', titulo: 'Contacto' },
  { ruta: '/envios', titulo: 'Envíos y entregas' },
  { ruta: '/preguntas-frecuentes', titulo: 'Preguntas frecuentes' },
  { ruta: '/cambios-y-devoluciones', titulo: 'Cambios y devoluciones', legal: true },
  { ruta: '/terminos-y-condiciones', titulo: 'Términos y condiciones', legal: true },
  { ruta: '/privacidad', titulo: 'Privacidad', legal: true },
] as const;

async function sinViolacionesSerias(page: Page) {
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const serias = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serias, JSON.stringify(serias.map((v) => ({ id: v.id, nodos: v.nodes.map((n) => n.target) })), null, 2)).toEqual([]);
}

test.describe('páginas de contenido', () => {
  test('todos los links del footer llevan a una página que existe', async ({ page }) => {
    await page.goto('/');
    const footer = page.getByRole('contentinfo');
    for (const { nombre, href } of [...enlacesFooter.ayuda, ...enlacesFooter.marca, ...enlacesFooter.legal]) {
      const respuesta = await page.request.get(href);
      expect(respuesta.status(), href).toBe(200);
      await expect(footer.getByRole('link', { name: nombre, exact: true })).toHaveAttribute('href', href);
    }
    // Y se navega de verdad desde el footer (fase 6b: "Seguí tu pedido" es /seguimiento).
    await footer.getByRole('link', { name: 'Seguí tu pedido', exact: true }).click();
    await expect(page).toHaveURL(/\/seguimiento$/);
    await expect(page.getByRole('heading', { name: 'Seguí tu pedido', level: 1 })).toBeVisible();
  });

  for (const { ruta, titulo, ...resto } of PAGINAS) {
    test(`${ruta}: responde 200 con título, description y sin violaciones de accesibilidad`, async ({ page }) => {
      const respuesta = await page.goto(ruta);
      expect(respuesta?.status()).toBe(200);
      await expect(page).toHaveTitle(`${titulo} | SHE GLAM`);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(titulo);
      await expect(page.locator('meta[name="description"]')).toHaveAttribute('content', /.{40,}/);
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', new RegExp(`${ruta}$`));
      await expect(page.locator('meta[name="robots"]')).toHaveCount(0);
      const aviso = page.getByRole('note').filter({ hasText: 'Borrador — revisar con un profesional antes de publicar' });
      await expect(aviso).toHaveCount('legal' in resto ? 1 : 0);
      await sinViolacionesSerias(page);
    });
  }

  test('/envios muestra el umbral de envío gratis y los plazos de reserva de settings', async ({ page }) => {
    const { config } = await catalogoLocal();
    await page.goto('/envios');
    const contenido = page.locator('main');
    if (config.envio_gratis_umbral !== null) await expect(contenido).toContainText(`Envío gratis en compras desde ${formatearPrecio(config.envio_gratis_umbral)}`);
    await expect(contenido).toContainText(`${String(config.horas_reserva_con_comprobante)} horas`);
    await expect(page.getByRole('heading', { level: 2, name: 'Retiro en Salinas' })).toBeVisible();
  });

  test('/preguntas-frecuentes: acordeones accesibles', async ({ page }) => {
    await page.goto('/preguntas-frecuentes');
    const pregunta = page.locator('details#como-se-que-talle-me-queda');
    await expect(pregunta).not.toHaveAttribute('open');
    await pregunta.locator('summary').click();
    await expect(pregunta).toHaveAttribute('open', '');
    await expect(pregunta).toContainText('guía de talles');
  });

  test('/contacto tiene el botón de WhatsApp', async ({ page }) => {
    await page.goto('/contacto');
    await expect(page.getByRole('link', { name: /Chateá con nosotras por WhatsApp/ })).toHaveAttribute('href', /^https:\/\/wa\.me\/\d+\?text=/);
  });

  test('404: estado 404, buscador y productos sugeridos', async ({ page }) => {
    const respuesta = await page.goto('/esta-pagina-no-existe');
    expect(respuesta?.status()).toBe(404);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('No encontramos esta página');
    await expect(page.locator('[data-sugeridos] > li')).toHaveCount(4);
    await sinViolacionesSerias(page);
    const buscador = page.locator('main').getByRole('searchbox', { name: 'Buscar productos' });
    await buscador.fill('calza');
    await buscador.press('Enter');
    await expect(page).toHaveURL(/\/buscar\?q=calza$/);
  });
});

test.describe('aviso de privacidad', () => {
  // Navegador limpio: el resto de los tests arranca con el aviso ya cerrado (playwright.config.ts).
  test.use({ storageState: { cookies: [], origins: [] } });

  test('se muestra, se cierra y no vuelve a aparecer al recargar', async ({ page }) => {
    await page.goto('/');
    const aviso = page.getByRole('region', { name: 'Aviso de privacidad' });
    await expect(aviso).toBeVisible();
    await expect(aviso.getByRole('link', { name: 'Privacidad' })).toHaveAttribute('href', '/privacidad');
    await sinViolacionesSerias(page);
    await aviso.getByRole('button', { name: /Entendido/ }).click();
    await expect(aviso).toBeHidden();
    await page.reload({ waitUntil: 'load' }); // los scripts de módulo ya corrieron
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(aviso).toBeHidden();
    expect(await page.evaluate(() => localStorage.getItem('sg-aviso-privacidad'))).toBe('visto');
  });
});
