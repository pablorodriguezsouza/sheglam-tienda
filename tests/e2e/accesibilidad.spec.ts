/**
 * Fase 7a — Accesibilidad (WCAG 2.1 AA), en mobile y desktop (los dos proyectos de Playwright):
 *   - axe (wcag2a, wcag2aa, wcag21a, wcag21aa) en TODAS las páginas públicas y en las principales del panel:
 *     0 violaciones serias o críticas. Las moderadas y menores quedan como anotación del test (para revisarlas).
 *   - Teclado: salto al contenido, foco visible, menú, drawer del carrito, filtros, galería y modales (<dialog>
 *     con el foco adentro, Escape cierra y el foco vuelve al botón que lo abrió).
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { ADMIN_PRUEBA } from '../../scripts/supabase-local-auth';
import { catalogoLocal, ipUnica, slugColor, varianteConStock } from './datos';

type Violacion = { id: string; impact?: string | null | undefined; nodes: { target: unknown }[] };

async function revisarConAxe(page: Page, contexto: string): Promise<Violacion[]> {
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const otras = violations.filter((v) => v.impact !== 'serious' && v.impact !== 'critical');
  for (const v of otras) {
    test.info().annotations.push({ type: `axe ${v.impact ?? 'sin impacto'}`, description: `${contexto}: ${v.id} → ${JSON.stringify(v.nodes.map((n) => n.target))}` });
  }
  return violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
}

function sinSerias(serias: Violacion[], contexto: string) {
  expect(serias, `${contexto}\n${JSON.stringify(serias.map((v) => ({ id: v.id, nodos: v.nodes.map((n) => n.target) })), null, 2)}`).toEqual([]);
}

/** Todas las páginas públicas (con y sin datos). */
const PUBLICAS = [
  '/',
  '/productos',
  '/nuevo',
  '/categoria/calzas',
  '/categoria/calzas/largas',
  '/categoria/tops?talle=M',
  '/producto/calza-scrunch',
  '/coleccion/drop-verano',
  '/promo',
  '/buscar',
  '/buscar?q=calza',
  '/buscar?q=zzzzzz',
  '/favoritos',
  '/seguimiento',
  '/newsletter',
  '/newsletter/confirmar',
  '/newsletter/baja',
  '/avisos-stock/baja',
  '/pago/resultado',
  '/pedido/SG-000001',
  '/sobre-nosotras',
  '/contacto',
  '/envios',
  '/preguntas-frecuentes',
  '/cambios-y-devoluciones',
  '/terminos-y-condiciones',
  '/privacidad',
  '/no-existe-esta-pagina',
];

test.describe('axe en las páginas públicas', () => {
  for (const ruta of PUBLICAS) {
    test(`sin violaciones serias en ${ruta}`, async ({ page }) => {
      await page.goto(ruta);
      await expect(page.locator('main')).toBeVisible();
      sinSerias(await revisarConAxe(page, ruta), ruta);
    });
  }

  test('checkout con productos en el carrito', async ({ page }) => {
    const { variante } = varianteConStock(await catalogoLocal(), 'calza-scrunch', 1);
    await page.addInitScript((id) => localStorage.setItem('sg-carrito-v1', JSON.stringify([{ varianteId: id, cantidad: 1 }])), variante.id);
    await page.goto('/checkout');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByLabel('Nombre y apellido')).toBeVisible();
    sinSerias(await revisarConAxe(page, '/checkout'), '/checkout');
  });
});

test.describe('axe con el aviso de privacidad visible', () => {
  test.use({ storageState: { cookies: [], origins: [] } }); // navegador limpio

  test('ficha con el aviso abierto', async ({ page }) => {
    await page.goto('/producto/calza-scrunch');
    await expect(page.getByRole('region', { name: 'Aviso de privacidad' })).toBeVisible();
    sinSerias(await revisarConAxe(page, 'aviso de privacidad'), 'aviso de privacidad');
  });
});

test.describe('axe en el panel', () => {
  test('login y recuperar contraseña', async ({ page }) => {
    for (const ruta of ['/admin/login', '/admin/recuperar']) {
      await page.goto(ruta);
      sinSerias(await revisarConAxe(page, ruta), ruta);
    }
  });

  test('secciones principales (con sesión)', async ({ page }) => {
    await page.setExtraHTTPHeaders({ 'cf-connecting-ip': ipUnica() });
    await page.goto('/admin/login?volver=%2Fadmin');
    await page.getByLabel('Email').fill(ADMIN_PRUEBA.email);
    await page.getByLabel('Contraseña', { exact: true }).fill(ADMIN_PRUEBA.password);
    await page.getByRole('button', { name: 'Entrar' }).click();
    await expect(page).toHaveURL(/\/admin$/);
    const serias: string[] = [];
    for (const ruta of [
      '/admin',
      '/admin/pedidos',
      '/admin/productos',
      '/admin/productos/nuevo',
      '/admin/clientas',
      '/admin/contenido',
      '/admin/temas',
      '/admin/configuracion',
      '/admin/mas',
    ]) {
      await page.goto(ruta);
      await expect(page.locator('main')).toBeVisible();
      await page.waitForLoadState('networkidle');
      for (const v of await revisarConAxe(page, ruta)) serias.push(`${ruta}: ${v.id} ${JSON.stringify(v.nodes.map((n) => n.target))}`);
    }
    expect(serias).toEqual([]);
  });
});

/** ¿El foco está dentro de `contenedor`? */
const focoDentro = (contenedor: Locator) => contenedor.evaluate((el) => el.contains(document.activeElement));

/** Con un <dialog> modal abierto, Tab nunca lleva el foco a la página de atrás. */
async function focoAtrapado(page: Page, dialogo: Locator, tabs = 12) {
  for (let i = 0; i < tabs; i++) {
    await page.keyboard.press('Tab');
    const afuera = await dialogo.evaluate((el) => {
      const activo = document.activeElement;
      return activo !== null && activo !== document.body && !el.contains(activo);
    });
    expect(afuera, `Tab ${i + 1} sacó el foco del diálogo`).toBe(false);
  }
}

test.describe('teclado', () => {
  test('saltar al contenido y foco visible', async ({ page }) => {
    await page.goto('/');
    await page.keyboard.press('Tab');
    const saltar = page.getByRole('link', { name: 'Saltar al contenido' });
    await expect(saltar).toBeFocused();
    await expect(saltar).toBeInViewport();
    const contorno = await saltar.evaluate((el) => {
      const s = getComputedStyle(el);
      return { estilo: s.outlineStyle, ancho: parseFloat(s.outlineWidth) };
    });
    expect(contorno.estilo).not.toBe('none');
    expect(contorno.ancho).toBeGreaterThanOrEqual(2);
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/#contenido$/);
  });

  test('menú: drawer en mobile con foco atrapado; links con Tab en desktop', async ({ page, isMobile }) => {
    await page.goto('/');
    if (isMobile) {
      const abrir = page.getByRole('button', { name: 'Abrir menú' });
      await abrir.focus();
      await page.keyboard.press('Enter');
      const menu = page.getByRole('dialog', { name: 'Menú' });
      await expect(menu).toBeVisible();
      expect(await focoDentro(menu)).toBe(true);
      await focoAtrapado(page, menu);
      sinSerias(await revisarConAxe(page, 'menú abierto'), 'menú abierto');
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(abrir).toBeFocused();
    } else {
      const nav = page.getByRole('navigation', { name: 'Principal', exact: true });
      let llego = false;
      for (let i = 0; i < 15 && !llego; i++) {
        await page.keyboard.press('Tab');
        llego = await focoDentro(nav);
      }
      expect(llego, 'el menú principal no se alcanza con Tab').toBe(true);
    }
  });

  test('drawer del carrito: se abre con Enter, atrapa el foco, Escape lo cierra y el foco vuelve', async ({ page }) => {
    const { variante } = varianteConStock(await catalogoLocal(), 'calza-scrunch', 1);
    await page.addInitScript((id) => localStorage.setItem('sg-carrito-v1', JSON.stringify([{ varianteId: id, cantidad: 1 }])), variante.id);
    await page.goto('/');
    const boton = page.locator('[data-abrir-carrito]');
    await boton.focus();
    await page.keyboard.press('Enter');
    const carrito = page.getByRole('dialog', { name: /Tu carrito/ });
    await expect(carrito).toBeVisible();
    await expect(carrito.locator(`[data-linea-carrito="${variante.id}"]`)).toBeVisible();
    expect(await focoDentro(carrito)).toBe(true);
    await focoAtrapado(page, carrito);
    sinSerias(await revisarConAxe(page, 'carrito abierto'), 'carrito abierto');
    await page.keyboard.press('Escape');
    await expect(carrito).toBeHidden();
    await expect(boton).toBeFocused();
  });

  test('filtros: bottom sheet en mobile; checkboxes con teclado en desktop', async ({ page, isMobile }) => {
    await page.goto('/categoria/calzas');
    if (isMobile) {
      const abrir = page.getByRole('button', { name: /^Filtrar/ });
      await abrir.focus();
      await page.keyboard.press('Enter');
      const filtros = page.getByRole('dialog', { name: 'Filtrar productos' });
      await expect(filtros).toBeVisible();
      expect(await focoDentro(filtros)).toBe(true);
      await focoAtrapado(page, filtros);
      sinSerias(await revisarConAxe(page, 'filtros abiertos'), 'filtros abiertos');
      await page.keyboard.press('Escape');
      await expect(filtros).toBeHidden();
      await expect(abrir).toBeFocused();
    } else {
      const panel = page.getByRole('complementary', { name: 'Filtros' });
      const primero = panel.getByRole('checkbox').first();
      await primero.focus();
      await expect(primero).toBeFocused();
      await page.keyboard.press('Space');
      await expect(page).toHaveURL(/\?.+/);
    }
  });

  test('galería: zoom con teclado en un <dialog>; miniaturas en desktop', async ({ page, isMobile }) => {
    const { variante } = varianteConStock(await catalogoLocal(), 'calza-scrunch', 1);
    await page.goto(`/producto/calza-scrunch?color=${slugColor(variante.color)}`);
    const ampliar = page.locator('[data-galeria] li:not([hidden]) [data-zoom]').first();
    await ampliar.focus();
    await page.keyboard.press('Enter');
    const zoom = page.getByRole('dialog', { name: 'Foto ampliada' });
    await expect(zoom).toBeVisible();
    expect(await focoDentro(zoom)).toBe(true);
    await focoAtrapado(page, zoom, 4);
    await page.keyboard.press('Escape');
    await expect(zoom).toBeHidden();
    await expect(ampliar).toBeFocused();
    if (!isMobile) {
      const segunda = page.getByRole('button', { name: 'Ver foto 2' }).first();
      await segunda.focus();
      await page.keyboard.press('Enter');
      await expect(segunda).toHaveAttribute('aria-current', 'true');
    }
  });

  test('modal "Comprá el conjunto": foco adentro, Escape cierra y el foco vuelve', async ({ page }) => {
    await page.goto('/');
    const abrir = page.getByRole('button', { name: 'Comprá el conjunto' }).first();
    await abrir.scrollIntoViewIfNeeded();
    await abrir.focus();
    await page.keyboard.press('Enter');
    const modal = page.locator('[data-comprar-varios] dialog[open]').first();
    await expect(modal).toBeVisible();
    expect(await focoDentro(modal)).toBe(true);
    await focoAtrapado(page, modal, 8);
    sinSerias(await revisarConAxe(page, 'modal conjunto'), 'modal conjunto');
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();
    await expect(abrir).toBeFocused();
  });
});
