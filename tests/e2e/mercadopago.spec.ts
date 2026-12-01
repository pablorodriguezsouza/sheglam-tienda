/**
 * Tarjeta con Mercado Pago de punta a punta contra el "Mercado Pago falso" (scripts/mp-falso.ts, lo levanta
 * Playwright): checkout → página de pago falsa (Aprobar / Rechazar) → vuelta a /pago/resultado. Nunca toca el
 * Mercado Pago real (MP_API_URL apunta al falso y el token es de mentira).
 */
import { expect, test, type Page } from '@playwright/test';
import { PLAZOS_RESERVA_POR_DEFECTO as PLAZOS } from '../../src/lib/checkout/limites';
import { formatearPrecio } from '../../src/lib/formato/moneda';
import { catalogoLocal, contactoUnico, ipUnica, slugColor, sqlLocal, varianteConStock } from './datos';

test.describe.configure({ mode: 'serial' });

let DATOS = contactoUnico('Lucía Gómez');

async function agregarDesdeFicha(page: Page, slug: string, color: string, talle: string) {
  await page.goto(`/producto/${slug}?color=${slugColor(color)}`);
  await page.locator(`[data-selector-variante] [data-opcion-talle="${talle}"]`).click();
  await page.locator('[data-selector-variante] [data-agregar]').click();
  await expect(page.getByRole('dialog', { name: /Tu carrito/ })).toBeVisible();
}

/** Carrito con una prenda, datos completos, retiro en Salinas y tarjeta: devuelve el precio de lista. */
async function irAPagarConTarjeta(page: Page, slug: string): Promise<number> {
  const catalogo = await catalogoLocal();
  const { producto, variante } = varianteConStock(catalogo, slug, 2);
  await agregarDesdeFicha(page, producto.slug, variante.color, variante.talle);
  await page.goto('/checkout');
  await page.getByLabel('Nombre y apellido').fill(DATOS.nombre);
  await page.getByLabel('Email', { exact: true }).fill(DATOS.email);
  await page.getByLabel('Celular').fill(DATOS.telefono);
  await page.getByLabel(/Retiro en Salinas/).check();
  await page.getByLabel(/Tarjeta con Mercado Pago/).check();
  const precio = producto.precio_lista;
  // Precio de lista (sin descuento) y las cuotas sin interés de settings (6 en el seed).
  await expect(page.getByText(`Hasta 6 cuotas sin interés de ${formatearPrecio(Math.ceil(precio / 6))}`)).toBeVisible();
  await expect(page.locator('[data-plazo-checkout]')).toContainText(`Te reservamos el pedido ${String(PLAZOS.mercadoPago)} h mientras pagás`);
  await page.getByLabel(/Acepto los/).check();
  await expect(page.locator('[data-confirmar]')).toHaveText(`Pagar con Mercado Pago · ${formatearPrecio(precio)}`);
  await page.locator('[data-confirmar]').click();
  // El MP falso: la "página de pago" con el total de la order (recalculado en el servidor).
  await expect(page).toHaveURL(/^http:\/\/127\.0\.0\.1:54329\/checkout\/ORD[0-9A-F]+$/);
  await expect(page.locator('[data-total]')).toHaveText(`Total: $ ${String(precio)}.00`);
  return precio;
}

const numeroDeUrl = (page: Page) => Number(/pedido=SG-(\d{6})/.exec(page.url())?.[1]);

test.beforeEach(async ({ page, context }) => {
  DATOS = contactoUnico('Lucía Gómez');
  await context.setExtraHTTPHeaders({ 'cf-connecting-ip': ipUnica() });
  await page.goto('/');
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem('sg-aviso-privacidad', 'visto'); // el aviso de privacidad no tapa las barras fijas
  });
});

test('tarjeta con Mercado Pago: pagar y volver con el pedido pagado (carrito vacío)', async ({ page }) => {
  const precio = await irAPagarConTarjeta(page, 'enterizo-deportivo');
  await page.getByRole('button', { name: 'Aprobar' }).click();

  await expect(page).toHaveURL(/\/pago\/resultado\?pedido=SG-\d{6}&status=approved/);
  const resultado = page.locator('[data-resultado-pago="aprobado"]');
  await expect(resultado).toContainText('¡Listo! Recibimos tu pago');
  await expect(resultado).toContainText(formatearPrecio(precio));
  const numero = numeroDeUrl(page);
  const [fila] = await sqlLocal<{ estado: string; metodo_pago: string; total: number }>(
    `select estado, metodo_pago, total from public.orders where numero = ${String(numero)}`,
  );
  expect(fila).toEqual({ estado: 'pagado', metodo_pago: 'mercadopago', total: precio });
  // El carrito se vacía recién con el pago aprobado.
  await expect.poll(() => page.evaluate(() => localStorage.getItem('sg-carrito-v1'))).toBe('[]');

  await page.locator('[data-ver-pedido]').click();
  await expect(page).toHaveURL(/\/pedido\/SG-\d{6}$/);
  await expect(page.locator('[data-estado]')).toHaveText('Pagado');
});

test('tarjeta rechazada: "no se completó", la reserva se libera y se puede pagar con transferencia', async ({ page }) => {
  await irAPagarConTarjeta(page, 'campera-polar');
  await page.getByRole('button', { name: 'Rechazar' }).click();

  await expect(page).toHaveURL(/\/pago\/resultado\?pedido=SG-\d{6}/);
  await expect(page.locator('[data-resultado-pago="no_completado"]')).toContainText('El pago no se completó');
  const numero = numeroDeUrl(page);
  const [fila] = await sqlLocal<{ estado: string }>(`select estado from public.orders where numero = ${String(numero)}`);
  expect(fila?.estado).toBe('cancelado');

  // El carrito y los datos siguen: se paga con transferencia sin volver a cargar nada.
  await page.locator('[data-reintentar-pago]').click();
  await expect(page).toHaveURL(/\/checkout$/);
  await expect(page.getByLabel('Email', { exact: true })).toHaveValue(DATOS.email);
  await page.getByLabel(/Transferencia bancaria/).check();
  await page.getByLabel(/Acepto los/).check();
  await expect(page.locator('[data-confirmar]')).toContainText('Confirmar pedido');
  await page.locator('[data-confirmar]').click();
  await expect(page).toHaveURL(/\/pedido\/SG-\d{6}$/);
  await expect(page.locator('[data-estado]')).toHaveText('Pendiente de pago');
  await expect(page.getByRole('heading', { name: /^Transferí/ })).toBeVisible();
});

test('/pago/resultado sin la cookie del pedido no muestra nada; el webhook sin firma responde 401', async ({ browser, request }) => {
  const contexto = await browser.newContext();
  const pagina = await contexto.newPage();
  const r = await pagina.goto('/pago/resultado?pedido=SG-000001');
  expect(r?.status()).toBe(404);
  await expect(pagina.locator('[data-resultado-pago="desconocido"]')).toContainText('No encontramos tu pago');
  await contexto.close();

  const webhook = await request.post('/api/webhooks/mercadopago?data.id=ORD0000000000000000000000000&type=order', {
    data: { action: 'order.updated', data: { id: 'ORD0000000000000000000000000' } },
  });
  expect(webhook.status()).toBe(401);
});
