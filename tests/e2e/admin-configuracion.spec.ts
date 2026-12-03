/**
 * Panel de la admin, fase 5d (configuración). Estos tests cambian la configuración GLOBAL de la tienda
 * (WhatsApp, comisiones y precios de lista): corren en los proyectos config-mobile y config-desktop
 * (playwright.config.ts), DESPUÉS de todo lo demás y uno detrás del otro, para no cambiarle los precios ni el
 * WhatsApp a los otros tests a mitad de camino.
 *   - Cambiar el WhatsApp → se ve en el botón flotante y en la página del pedido (y en el link del 429).
 *   - Cambiar comisiones → recalcular precios de lista con vista previa → precios nuevos en la tienda.
 *   - axe sin violaciones serias en Configuración.
 */
import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { ADMIN_PRUEBA } from '../../scripts/supabase-local-auth';
import { configPreciosDe } from '../../src/lib/admin/configuracion';
import { formatearPrecio } from '../../src/lib/formato/moneda';
import { descuentoTransferenciaPct } from '../../src/lib/precios/calcularPrecios';
import { recalcularPrecioLista } from '../../src/lib/precios/recalcular';
import { catalogoLocal, contactoUnico, ipUnica, sqlLocal, varianteConStock } from './datos';

const SITIO = 'http://localhost:4321';
test.describe.configure({ mode: 'serial' });

let IP = '';
test.beforeEach(async ({ page }) => {
  IP = ipUnica();
  await page.setExtraHTTPHeaders({ 'cf-connecting-ip': IP });
});

async function entrar(page: Page, ruta: string) {
  await page.goto(`/admin/login?volver=${encodeURIComponent(ruta)}`);
  await page.getByLabel('Email').fill(ADMIN_PRUEBA.email);
  await page.getByLabel('Contraseña', { exact: true }).fill(ADMIN_PRUEBA.password);
  await page.getByRole('button', { name: 'Entrar' }).click();
  // La isla de Configuración tiene que estar hidratada antes de escribir.
  await expect(page.locator('[data-configuracion][data-listo]')).toBeVisible();
}

test('WhatsApp único: se cambia en Configuración y lo usan el botón flotante y la página del pedido', async ({ page }) => {
  const [numero, escrito] = test.info().project.name === 'config-mobile' ? ['59899765432', '099 765 432'] : ['59898111222', '+598 98 111 222'];
  await entrar(page, '/admin/configuracion');
  await page.getByLabel('Celular').fill(escrito);
  await expect(page.locator('[data-seccion-config="whatsapp"]')).toContainText(`Se guarda como ${numero}`);
  await page.locator('[data-guardar-config="whatsapp"]').click();
  await expect(page.locator('[data-toast="exito"]')).toContainText('guardamos la configuración');
  expect((await sqlLocal<{ w: string }>(`select whatsapp as w from public.settings`))[0]!.w).toBe(numero);

  await page.goto('/');
  await expect(page.locator('[data-whatsapp-flotante]')).toHaveAttribute('href', new RegExp(`^https://wa\\.me/${numero}\\?text=`));

  // Un pedido por transferencia: la página del pedido ofrece mandar el comprobante a ESE WhatsApp.
  const { variante } = varianteConStock(await catalogoLocal(), 'calza-scrunch', 2);
  const headers = { origin: SITIO, 'cf-connecting-ip': IP };
  const datos = { items: [{ varianteId: variante.id, cantidad: 1 }], contacto: contactoUnico('Wanda Whatsapp'), envio: { metodo: 'retiro_salinas' }, metodoPago: 'transferencia', aceptaTerminos: true };
  const previa = await page.request.post('/api/checkout', { headers, data: { ...datos, totalEsperado: 0, claveIdempotencia: randomUUID() } });
  const { totales } = (await previa.json()) as { totales: { total: number } };
  const r = await page.request.post('/api/checkout', { headers, data: { ...datos, totalEsperado: totales.total, claveIdempotencia: randomUUID() } });
  expect(r.status(), await r.text()).toBe(201);
  const { pedido } = (await r.json()) as { pedido: { numero: string } };
  await page.goto(`/pedido/${pedido.numero}`);
  await expect(page.locator('[data-whatsapp-comprobante]')).toHaveAttribute('href', new RegExp(`^https://wa\\.me/${numero}\\?text=`));

  // La ficha del producto también.
  await page.goto('/producto/calza-scrunch');
  await expect(page.locator('[data-whatsapp-producto]')).toHaveAttribute('href', new RegExp(`^https://wa\\.me/${numero}\\?text=`));
});

test('comisiones nuevas → recalcular precios de lista (vista previa y confirmación) → precios nuevos en la tienda', async ({ page }) => {
  const catalogo = await catalogoLocal();
  const actual = configPreciosDe(catalogo.config);
  const producto = catalogo.productos.find((p) => p.slug === 'enterizo-deportivo')!;
  // Una comisión que SÍ cambie su precio de lista (este test corre dos veces seguidas: mobile y desktop).
  const comision = [9.5, 3, 12.5, 1].find(
    (c) => c !== actual.mp_comision_pct && recalcularPrecioLista(producto.precio_lista, actual, { ...actual, mp_comision_pct: c }).despues !== producto.precio_lista,
  )!;
  const nueva = { ...actual, mp_comision_pct: comision };
  const { despues, neto } = recalcularPrecioLista(producto.precio_lista, actual, nueva);
  expect(despues).not.toBe(producto.precio_lista);

  await entrar(page, '/admin/configuracion');
  await page.getByLabel('Comisión de Mercado Pago (%)').fill(String(nueva.mp_comision_pct).replace('.', ','));
  await expect(page.locator('[data-descuento-transferencia]')).toHaveText(`${String(descuentoTransferenciaPct(nueva))} %`);
  await expect(page.locator('[data-ejemplo-recalculo]')).toBeVisible();

  await page.locator('[data-abrir-recalcular]').click();
  await page.getByLabel('Solo algunas categorías').check();
  await page.locator('[data-categoria-recalcular="Enterizos"]').check();
  await page.locator('[data-ver-vista-previa]').click();
  const fila = page.locator(`[data-fila-recalculo="${producto.nombre}"]`);
  await expect(fila).toContainText(formatearPrecio(producto.precio_lista));
  await expect(fila).toContainText(formatearPrecio(despues));
  await expect(fila).toContainText(formatearPrecio(neto));
  // Solo productos de Enterizos en la vista previa.
  for (const otro of ['Calza Scrunch', 'Top Cruzado']) await expect(page.locator(`[data-fila-recalculo="${otro}"]`)).toHaveCount(0);

  await page.locator('[data-confirmar-recalculo]').click();
  await expect(page.locator('[data-toast="exito"]')).toContainText('precios de lista nuevos');
  expect((await sqlLocal<{ p: number; c: number }>(`select p.precio_lista as p, s.mp_comision_pct::float as c from public.products p, public.settings s where p.slug = 'enterizo-deportivo'`))[0]).toEqual({
    p: despues,
    c: nueva.mp_comision_pct,
  });

  await page.goto('/producto/enterizo-deportivo');
  await expect(page.locator('main [data-precios]').first()).toContainText(formatearPrecio(despues));
  // Un producto de otra categoría mantiene su precio de lista.
  const top = catalogo.productos.find((p) => p.slug === 'top-cruzado')!;
  expect((await sqlLocal<{ p: number }>(`select precio_lista as p from public.products where slug = 'top-cruzado'`))[0]!.p).toBe(top.precio_lista);
});

// Acá porque deja un producto sin stock para toda la tienda (corre sola).
test('con la prenda agotada, la ayuda de talle de la ficha pasa a ser una consulta', async ({ page }) => {
  const producto = (await catalogoLocal()).productos.find((p) => p.slug === 'campera-polar')!;
  const antes = await sqlLocal<{ id: string; stock: number }>(`select id, stock from public.product_variants where product_id = '${producto.id}'`);
  try {
    await sqlLocal(`update public.product_variants set stock = stock_reservado where product_id = '${producto.id}'`);
    await page.goto(`/producto/${producto.slug}`);
    const ayuda = page.locator('[data-ayuda-talle]');
    await expect(ayuda).toContainText('¿Querés consultar por esta prenda?');
    const href = await ayuda.locator('[data-whatsapp-producto]').getAttribute('href');
    expect(new URL(href!).searchParams.get('text')).toContain(`Quería consultar por ${producto.nombre}`);
  } finally {
    for (const v of antes) await sqlLocal(`update public.product_variants set stock = ${String(v.stock)} where id = '${v.id}'`);
  }
});

// Deshabilitar envíos cambia toda la tienda (corre sola). Lo deshabilitado no se muestra ni se niega.
test('envíos deshabilitados: no aparecen en Envíos, preguntas, contacto, pie, ficha ni checkout; sin ninguno, WhatsApp', async ({ page }) => {
  const [antes] = await sqlLocal<{ envios: unknown }>(`select envios from public.settings`);
  const habilitar = (retiro: boolean, montevideo: boolean, interior: boolean) =>
    sqlLocal(`update public.settings set envios = jsonb_set(jsonb_set(jsonb_set(envios,
      '{retiro_salinas,habilitado}', '${String(retiro)}'), '{entrega_montevideo,habilitado}', '${String(montevideo)}'), '{agencia_interior,habilitado}', '${String(interior)}')`);
  const { variante } = varianteConStock(await catalogoLocal(), 'calza-scrunch', 1);
  await page.addInitScript((id) => localStorage.setItem('sg-carrito-v1', JSON.stringify([{ varianteId: id, cantidad: 1 }])), variante.id);
  const main = page.locator('main');
  try {
    await habilitar(false, true, false);
    await page.goto('/envios');
    await expect(main.getByRole('heading', { name: 'Entregas en Montevideo' })).toBeVisible();
    await expect(main.getByRole('heading', { level: 2 }).filter({ hasText: /Salinas|interior/i })).toHaveCount(0);
    await expect(main).not.toContainText(/no estamos|Salinas|agencia/i);
    await expect(page.locator('[data-footer-envios]')).toHaveText('¡Tu ropa deportiva favorita! ⭐ Entregas en Montevideo.');
    await page.goto('/preguntas-frecuentes');
    await expect(main).not.toContainText(/retirar en Salinas|por agencia/i);
    await page.goto('/contacto');
    await expect(main).not.toContainText('Retiros en Salinas');
    await page.goto('/producto/calza-scrunch');
    await expect(main.locator('details').filter({ hasText: 'Envío gratis' })).not.toContainText(/Salinas|agencia/);
    await page.goto('/checkout');
    await expect(page.locator('input[name="metodoEnvio"]')).toHaveCount(1);
    await expect(main).toContainText('Contra entrega');
    await expect(main).not.toContainText(/Salinas|agencia/i);

    await habilitar(false, false, false);
    await page.goto('/envios');
    await expect(main).toContainText('coordinamos juntas');
    await expect(main.getByRole('heading', { level: 2 })).toHaveCount(1); // solo las reservas
    await expect(page.locator('footer')).not.toContainText(/Salinas|Montevideo|todo el país|Contra entrega/);
    await page.goto('/checkout');
    await expect(page.locator('[data-sin-envios]')).toContainText('coordinamos juntas');
    await expect(page.locator('input[name="metodoPago"][value="efectivo"]')).toHaveCount(0);
  } finally {
    await sqlLocal(`update public.settings set envios = '${JSON.stringify(antes!.envios).replace(/'/g, "''")}'::jsonb`);
  }
});

test('axe: sin violaciones serias en Configuración', async ({ page }) => {
  await entrar(page, '/admin/configuracion');
  await expect(page.locator('[data-configuracion]')).toBeVisible();
  await expect(page.locator('[data-integraciones]')).toContainText('Mercado Pago');
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const serias = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serias, JSON.stringify(serias.map((v) => ({ id: v.id, nodos: v.nodes.map((n) => n.target) })), null, 2)).toEqual([]);
});
