/**
 * Panel de la admin, fase 5c (pedidos), contra el Supabase local con la admin de PRUEBA (solo local):
 * un pedido por transferencia hecho desde la tienda (con su comprobante) → la admin lo ve en "Pendientes de
 * pago", abre el comprobante (URL firmada), lo marca como pagado (pasa a "Para preparar" y el stock se
 * descuenta), lo prepara y lo envía con número de seguimiento; el link de WhatsApp lleva el mensaje correcto y
 * el remito se imprime sin la navegación. Una usuaria sin rol no puede usar las APIs nuevas. axe en listado y
 * detalle. Cada proyecto (mobile / desktop) usa su propia variante de un producto que no tocan otros tests.
 */
import { randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { ADMIN_PRUEBA } from '../../scripts/supabase-local-auth';
import { SUPABASE_LOCAL, catalogoLocal, contactoUnico, ipUnica, sqlLocal } from './datos';

const SITIO = 'http://localhost:4321';
let IP = ipUnica();

test.beforeEach(async ({ context }) => {
  IP = ipUnica();
  await context.setExtraHTTPHeaders({ 'cf-connecting-ip': IP });
});

async function entrar(page: Page, email: string, password: string, ruta: string) {
  await page.goto(`/admin/login?volver=${encodeURIComponent(ruta)}`);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Contraseña', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Entrar' }).click();
}

async function axeSinViolacionesSerias(page: Page) {
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const serias = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serias, JSON.stringify(serias.map((v) => ({ id: v.id, nodos: v.nodes.map((n) => n.target) })), null, 2)).toEqual([]);
}

/** PNG RGB chico (el comprobante: una "foto" de la transferencia). */
function png(ancho: number, alto: number): Buffer {
  const fila = Buffer.alloc(1 + ancho * 3, 200);
  fila[0] = 0;
  const crudo = Buffer.concat(Array.from({ length: alto }, () => fila));
  const chunk = (tipo: string, datos: Buffer) => {
    const largo = Buffer.alloc(4);
    largo.writeUInt32BE(datos.length);
    const cuerpo = Buffer.concat([Buffer.from(tipo, 'latin1'), datos]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(cuerpo));
    return Buffer.concat([largo, cuerpo, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(ancho, 0);
  ihdr.writeUInt32BE(alto, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(crudo)), chunk('IEND', Buffer.alloc(0))]);
}

/** Pedido por transferencia con envío por agencia, por la API del checkout (como la tienda). */
async function crearPedido(request: APIRequestContext, varianteId: string, contacto: { nombre: string; email: string; telefono: string }) {
  const headers = { origin: SITIO, 'cf-connecting-ip': IP };
  const datos = {
    items: [{ varianteId, cantidad: 1 }],
    contacto,
    envio: { metodo: 'agencia_interior', departamento: 'Salto', localidad: 'Salto', agencia: 'DAC' },
    metodoPago: 'transferencia',
    aceptaTerminos: true,
  };
  const previa = await request.post('/api/checkout', { headers, data: { ...datos, totalEsperado: 0, claveIdempotencia: randomUUID() } });
  expect(previa.status()).toBe(409);
  const { totales } = (await previa.json()) as { totales: { total: number } };
  const r = await request.post('/api/checkout', { headers, data: { ...datos, totalEsperado: totales.total, claveIdempotencia: randomUUID() } });
  expect(r.status(), await r.text()).toBe(201);
  return ((await r.json()) as { pedido: { numero: string; urlConfirmacion: string } }).pedido;
}

const stockDe = async (id: string) =>
  (await sqlLocal<{ stock: number; stock_reservado: number }>(`select stock, stock_reservado from public.product_variants where id = '${id}'`))[0]!;

async function confirmarAccion(page: Page, boton: string, completar?: (dialogo: ReturnType<Page['getByRole']>) => Promise<void>) {
  await page.getByRole('button', { name: boton, exact: true }).click();
  const dialogo = page.getByRole('dialog');
  await expect(dialogo).toBeVisible();
  if (completar) await completar(dialogo);
  await dialogo.locator('[data-confirmar]').click();
}

test('pedido por transferencia: comprobante → marcar pagado (stock) → preparar → enviar; WhatsApp y remito', async ({ page }) => {
  const catalogo = await catalogoLocal();
  const producto = catalogo.productos.find((p) => p.slug === 'short-biker-scrunch')!;
  const conStock = producto.variantes.filter((v) => v.disponible >= 2);
  const variante = conStock[test.info().project.name === 'mobile' ? 0 : 1]!;
  const contacto = contactoUnico('Ana Pérez');

  // 1) La clienta compra en la tienda y sube el comprobante desde la página de su pedido.
  const pedido = await crearPedido(page.request, variante.id, contacto);
  const numero = pedido.numero;
  await page.goto(pedido.urlConfirmacion);
  await page.locator('#archivo-comprobante').setInputFiles({ name: 'transferencia.png', mimeType: 'image/png', buffer: png(24, 32) });
  await page.getByRole('button', { name: 'Subir comprobante' }).click();
  await expect(page.locator('[data-comprobante-ok]')).toBeVisible();
  const reservado = await stockDe(variante.id);

  // 2) La admin lo ve en "Pendientes de pago", con comprobante.
  await entrar(page, ADMIN_PRUEBA.email, ADMIN_PRUEBA.password, '/admin/pedidos');
  await expect(page).toHaveURL('/admin/pedidos');
  await expect(page.getByRole('heading', { name: 'Pedidos', level: 1 })).toBeVisible();
  await expect(page.locator('[data-pestana="pendientes"]')).toHaveAttribute('aria-current', 'page');
  // Búsqueda por número.
  await page.getByText('Buscar y filtrar').click();
  await page.getByRole('searchbox', { name: 'Buscar' }).fill(numero);
  await page.getByRole('button', { name: 'Buscar', exact: true }).click();
  const tarjeta = page.locator(`[data-pedido="${numero}"]`);
  await expect(tarjeta).toContainText('Ana Pérez');
  await expect(tarjeta.locator('[data-con-comprobante]')).toBeVisible();
  await expect(tarjeta.locator('[data-estado]')).toHaveText('Pendiente de pago');
  await axeSinViolacionesSerias(page);
  await tarjeta.click();

  // 3) Detalle: ver el comprobante (URL firmada en el Storage privado, en otra pestaña).
  await expect(page).toHaveURL(`/admin/pedidos/${numero}`);
  await expect(page.getByRole('heading', { name: `Pedido ${numero}`, level: 1 })).toBeVisible();
  await expect(page.locator('[data-cliente]')).toContainText(contacto.email);
  await expect(page.locator('[data-envio]')).toContainText('Envío por agencia · DAC');
  await expect(page.locator('[data-reserva]')).toBeVisible();
  const [comprobante] = await Promise.all([page.waitForEvent('popup'), page.locator('[data-comprobante="1"]').click()]);
  await comprobante.waitForLoadState();
  expect(comprobante.url()).toContain(`/storage/v1/object/sign/comprobantes/pedidos/${String(Number(numero.slice(3)))}/`);
  const archivo = await page.request.get(comprobante.url());
  expect(archivo.status()).toBe(200);
  expect(archivo.headers()['content-type']).toBe('image/png');
  await comprobante.close();
  await axeSinViolacionesSerias(page);

  // 4) Marcar como pagado: confirma, pasa a "Para preparar" y el stock se descuenta.
  await confirmarAccion(page, 'Marcar como pagado', async (d) => {
    await d.getByLabel('Nota para el historial (opcional)').fill('Lo vi en el banco');
  });
  await expect(page.locator('[data-toast="exito"]')).toContainText('el pedido quedó pagado');
  await expect(page.locator('[data-detalle-pedido] [data-estado]').first()).toHaveText('Pagado');
  expect(await stockDe(variante.id)).toEqual({ stock: reservado.stock - 1, stock_reservado: reservado.stock_reservado - 1 });
  await expect(page.locator('[data-historial]')).toContainText('Pago confirmado por la tienda (transferencia): Lo vi en el banco');
  // Doble envío (otra pestaña con la página vieja): no descuenta de nuevo.
  const otraVez = await page.request.post('/api/admin/pedidos/estado', {
    headers: { origin: SITIO },
    form: { numero, accion: 'pagado', desde: 'pendiente_pago' },
    maxRedirects: 0,
  });
  expect(otraVez.status()).toBe(303);
  expect(otraVez.headers()['location']).toBe(`/admin/pedidos/${numero}?aviso=pedido-sin-cambios`);
  expect(await stockDe(variante.id)).toEqual({ stock: reservado.stock - 1, stock_reservado: reservado.stock_reservado - 1 });

  await page.goto('/admin/pedidos?vista=preparar');
  await expect(page.locator(`[data-pedido="${numero}"]`)).toBeVisible();
  await page.locator(`[data-pedido="${numero}"]`).click();

  // 5) Preparando → Enviado (con número de seguimiento).
  await confirmarAccion(page, 'Preparando');
  await expect(page.locator('[data-detalle-pedido] [data-estado]').first()).toHaveText('Preparando');
  await confirmarAccion(page, 'Enviado', async (d) => {
    await d.getByLabel('Número de seguimiento (opcional)').fill('DAC-778899');
  });
  await expect(page.locator('[data-toast="exito"]')).toContainText('quedó enviado');
  await expect(page.locator('[data-detalle-pedido] [data-estado]').first()).toHaveText('Enviado');
  await expect(page.locator('[data-envio]')).toContainText('DAC-778899');

  // 6) WhatsApp a la clienta con el mensaje del estado.
  const href = (await page.locator('[data-whatsapp-clienta]').getAttribute('href'))!;
  const wa = new URL(href);
  expect(wa.hostname).toBe('wa.me');
  expect(wa.pathname).toBe(`/598${contacto.telefono.slice(1)}`);
  expect(wa.searchParams.get('text')).toBe(`¡Hola, Ana! Ya enviamos tu pedido ${numero} por DAC 🤎 El número de seguimiento es DAC-778899.`);
  await expect(page.locator('[data-whatsapp-clienta]')).toHaveAttribute('target', '_blank');

  // 7) Remito imprimible: datos de envío y prendas, sin precios; al imprimir no salen los botones.
  await page.goto(`/admin/pedidos/${numero}/remito`);
  const remito = page.locator(`[data-remito="${numero}"]`);
  await expect(remito.getByRole('heading', { name: `Pedido ${numero}` })).toBeVisible();
  await expect(remito.locator('[data-destinataria]')).toHaveText('Ana Pérez');
  await expect(remito.locator('[data-envio]')).toContainText('Envío por agencia · DAC');
  const fila = remito.locator('[data-items] tbody tr');
  await expect(fila).toHaveCount(1);
  await expect(fila.locator('td')).toHaveText([producto.nombre, variante.talle, variante.color, '1']);
  await expect(remito.locator('[data-total]')).toHaveCount(0);
  await expect(remito).not.toContainText('$');
  await page.emulateMedia({ media: 'print' });
  await expect(page.getByRole('button', { name: 'Imprimir' })).toBeHidden();
  await page.emulateMedia({ media: 'screen' });
  await page.getByRole('link', { name: 'Con precios' }).click();
  await expect(remito.locator('[data-total]')).toContainText('$');

  // 8) En la base: enviado, con su seguimiento y los eventos de la admin.
  const [enBase] = await sqlLocal<{ estado: string; seguimiento: string; admin: number }>(
    `select o.estado, o.seguimiento, (select count(*)::int from public.order_events e where e.order_id = o.id and e.actor = 'admin') as admin
     from public.orders o where o.numero = ${String(Number(numero.slice(3)))}`,
  );
  expect(enBase).toEqual({ estado: 'enviado', seguimiento: 'DAC-778899', admin: 3 });
});

test('una usuaria que no es admin (o sin sesión) no puede usar las APIs de pedidos', async ({ page, request }) => {
  const rutas = ['estado', 'nota', 'revisado', 'limpiar-comprobantes'];
  for (const ruta of rutas) {
    const r = await request.post(`/api/admin/pedidos/${ruta}`, { headers: { origin: SITIO }, form: { numero: 'SG-000001', accion: 'pagado', desde: 'pendiente_pago' }, maxRedirects: 0 });
    expect(r.status(), ruta).toBe(401);
  }
  expect((await request.get('/api/admin/pedidos/comprobante?numero=SG-000001&n=1', { maxRedirects: 0 })).status()).toBe(401);

  const email = `e2e-clienta-${String(Date.now())}-${String(Math.floor(Math.random() * 1e6))}@sheglam.test`;
  const password = 'contraseña-de-prueba-e2e';
  const creada = await fetch(`${SUPABASE_LOCAL}/__test/usuario`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, admin: false }),
  });
  expect(creada.ok).toBe(true);
  // Un pedido propio de este test (sin reservar stock: no toca a los demás).
  const [fila] = await sqlLocal<{ numero: number }>(
    `insert into public.orders (email, nombre, telefono, metodo_envio, metodo_pago, subtotal, total, estado, reserva_vence_at)
     values ('nadie@test.uy', 'Pedido de prueba', '59899000000', 'retiro_salinas', 'transferencia', 100, 100, 'pendiente_pago', now() + interval '1 day')
     returning numero`,
  );
  const numero = `SG-${String(fila!.numero).padStart(6, '0')}`;
  await entrar(page, email, password, '/admin/pedidos');
  await expect(page.getByRole('heading', { name: 'No encontramos esta página' })).toBeVisible();
  for (const ruta of rutas) {
    const r = await page.request.post(`/api/admin/pedidos/${ruta}`, {
      headers: { origin: SITIO },
      form: { numero, accion: 'cancelar', desde: 'pendiente_pago', nota: 'x' },
      maxRedirects: 0,
    });
    expect(r.status(), ruta).toBe(403);
    expect(await r.json()).toEqual({ ok: false, error: 'prohibido' });
  }
  const comprobante = await page.request.get(`/api/admin/pedidos/comprobante?numero=${numero}&n=1`, { maxRedirects: 0 });
  expect(comprobante.status()).toBe(403);
  for (const ruta of ['/admin/pedidos', `/admin/pedidos/${numero}`, `/admin/pedidos/${numero}/remito`]) {
    expect((await page.request.get(ruta)).status(), ruta).toBe(404);
  }
  // Otro origen, tampoco. Y nada cambió en la base.
  const otroOrigen = await page.request.post('/api/admin/pedidos/estado', { headers: { origin: 'https://malo.example' }, form: { numero }, maxRedirects: 0 });
  expect(otroOrigen.status()).toBe(403);
  expect(await sqlLocal(`select estado, notas_admin from public.orders where numero = ${String(fila!.numero)}`)).toEqual([{ estado: 'pendiente_pago', notas_admin: null }]);
  expect(await sqlLocal(`select 1 from public.order_events e join public.orders o on o.id = e.order_id where o.numero = ${String(fila!.numero)}`)).toEqual([]);
});

test('pedido cancelado por vencimiento: "Qué hacer" dice el motivo y no ofrece avisar por WhatsApp', async ({ page }) => {
  // Un pedido propio, ya cancelado por vencimiento (sin prendas: no toca el stock de nadie).
  const [fila] = await sqlLocal<{ numero: number }>(
    `insert into public.orders (email, nombre, telefono, metodo_envio, metodo_pago, subtotal, total, estado, reserva_vence_at, vencido_at)
     values ('nadie@test.uy', 'Pedido vencido', '59899000000', 'retiro_salinas', 'transferencia', 100, 100, 'cancelado', now() - interval '1 hour', now())
     returning numero`,
  );
  const numero = `SG-${String(fila!.numero).padStart(6, '0')}`;
  await entrar(page, ADMIN_PRUEBA.email, ADMIN_PRUEBA.password, `/admin/pedidos/${numero}`);
  await expect(page.getByRole('heading', { name: `Pedido ${numero}`, level: 1 })).toBeVisible();
  await expect(page.locator('[data-motivo-cancelado]')).toContainText('venció la reserva sin que llegara el pago');
  await expect(page.locator('[data-whatsapp-clienta]')).toHaveCount(0);
  await expect(page.locator('[data-remito]')).toBeVisible();
});
