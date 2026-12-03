/**
 * Fase 6b (clientas) de punta a punta, contra el Supabase local y su emulador de Resend (los emails no salen:
 * se leen en /__test/emails):
 *   - newsletter: suscribirse desde el footer → link de confirmación del email → confirmar → baja;
 *   - "Avisame cuando vuelva" en un talle agotado → la admin carga stock en el panel → el envío (cron con
 *     CRON_SECRET de prueba) genera el email con el link a la ficha;
 *   - seguimiento con datos correctos e incorrectos (el mismo mensaje), también sin JavaScript;
 *   - favoritos desde la card y la ficha, /favoritos, quitar y recargar;
 *   - panel → Clientas y el CSV (solo admin);
 *   - axe sin violaciones serias en /seguimiento, /favoritos y el formulario de la newsletter.
 */
import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { ADMIN_PRUEBA } from '../../scripts/supabase-local-auth';
import { MENSAJE_SEGUIMIENTO_NO_ENCONTRADO } from '../../src/lib/clientas/seguimiento';
import { SUPABASE_LOCAL, catalogoLocal, ipUnica, sqlLocal } from './datos';

const SITIO = 'http://localhost:4321';
/** Igual que CRON_SECRET_E2E en playwright.config.ts. */
const CRON_SECRET = 'e2e-cron-secret-solo-para-pruebas-0123456789';

test.beforeEach(async ({ context }) => {
  await context.setExtraHTTPHeaders({ 'cf-connecting-ip': ipUnica() });
});

const unico = () => `${String(Date.now()).slice(-7)}${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`;
const emailUnico = (prefijo: string) => `${prefijo}-${unico()}@test.uy`;

interface EmailEmulado {
  para: string[];
  asunto: string;
  html: string;
  texto: string;
  cabeceras: Record<string, string>;
}

async function emailsPara(email: string): Promise<EmailEmulado[]> {
  const r = await fetch(`${SUPABASE_LOCAL}/__test/emails?para=${encodeURIComponent(email)}`, { headers: { 'content-type': 'application/json' } });
  if (!r.ok) throw new Error(`emulador de emails: ${String(r.status)}`);
  return (await r.json()) as EmailEmulado[];
}

/** Espera el primer email a esa dirección cuyo asunto coincida. */
async function esperarEmail(email: string, asunto: RegExp): Promise<EmailEmulado> {
  let encontrado: EmailEmulado | undefined;
  await expect
    .poll(async () => {
      encontrado = (await emailsPara(email)).find((e) => asunto.test(e.asunto));
      return Boolean(encontrado);
    }, { timeout: 15_000 })
    .toBe(true);
  return encontrado!;
}

const linkDe = (email: EmailEmulado, ruta: string) => {
  const m = new RegExp(`${SITIO.replaceAll('.', '\\.')}${ruta.replaceAll('/', '\\/')}\\?[^\\s"<]+`).exec(email.texto);
  if (!m) throw new Error(`No hay link a ${ruta} en el email "${email.asunto}"`);
  return m[0];
};

async function axeSinViolacionesSerias(page: Page, incluir?: string) {
  let builder = new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']);
  if (incluir) builder = builder.include(incluir);
  const { violations } = await builder.analyze();
  const serias = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serias, JSON.stringify(serias.map((v) => ({ id: v.id, nodos: v.nodes.map((n) => n.target) })), null, 2)).toEqual([]);
}

async function entrarComoAdmin(page: Page, ruta: string) {
  await page.goto(`/admin/login?volver=${encodeURIComponent(ruta)}`);
  await page.getByLabel('Email').fill(ADMIN_PRUEBA.email);
  await page.getByLabel('Contraseña', { exact: true }).fill(ADMIN_PRUEBA.password);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page).toHaveURL(new RegExp(`${ruta.replaceAll('/', '\\/')}`));
}

// ---------------------------------------------------------------------------
test('newsletter: suscribirse desde el footer → confirmar con el link del email → darse de baja', async ({ page }) => {
  const email = emailUnico('news');
  await page.goto('/');
  const formulario = page.getByRole('contentinfo').locator('form[data-newsletter]');
  await formulario.getByLabel('Tu email').fill(email);
  // Sin el consentimiento no se suscribe (el navegador no deja enviar).
  await formulario.getByRole('button', { name: 'Suscribirme' }).click();
  expect(await emailsPara(email)).toEqual([]);
  await formulario.getByLabel(/Acepto recibir emails de SHE GLAM/).check();
  await formulario.getByRole('button', { name: 'Suscribirme' }).click();
  await expect(formulario.locator('[data-newsletter-estado]')).toContainText('te mandamos un link para confirmar');

  const confirmacion = await esperarEmail(email, /Confirmá tu suscripción/);
  expect(confirmacion.cabeceras['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  const [pendiente] = await sqlLocal<{ confirmado_at: string | null; consentimiento_origen: string }>(
    `select confirmado_at, consentimiento_origen from public.newsletter_subscribers where email = '${email}'`,
  );
  expect(pendiente).toEqual({ confirmado_at: null, consentimiento_origen: 'footer' });

  // Abrir el link NO confirma (un antivirus del correo lo abre solo): hace falta el botón.
  await page.goto(linkDe(confirmacion, '/newsletter/confirmar'));
  await expect(page.getByRole('heading', { name: 'Confirmá tu suscripción', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Confirmar mi suscripción' }).click();
  await expect(page.getByRole('heading', { name: '¡Listo, ya estás adentro! 🤎', level: 1 })).toBeVisible();
  const [activa] = await sqlLocal<{ confirmado_at: string | null }>(`select confirmado_at from public.newsletter_subscribers where email = '${email}'`);
  expect(activa!.confirmado_at).not.toBeNull();

  // La misma respuesta si se vuelve a anotar (y no le llega otro email).
  await page.goto('/newsletter');
  const deLaPagina = page.locator('main form[data-newsletter]');
  await deLaPagina.getByLabel('Tu email').fill(email);
  await deLaPagina.getByLabel(/Acepto recibir emails de SHE GLAM/).check();
  await deLaPagina.getByRole('button', { name: 'Suscribirme' }).click();
  await expect(deLaPagina.locator('[data-newsletter-estado]')).toContainText('te mandamos un link para confirmar');

  // Baja con el link del email.
  await page.goto(linkDe(confirmacion, '/newsletter/baja'));
  await page.getByRole('button', { name: 'Darme de baja' }).click();
  await expect(page.getByRole('heading', { name: 'Listo, te diste de baja', level: 1 })).toBeVisible();
  const [baja] = await sqlLocal<{ baja_at: string | null; baja_origen: string }>(`select baja_at, baja_origen from public.newsletter_subscribers where email = '${email}'`);
  expect(baja!.baja_origen).toBe('link');
  expect((await emailsPara(email)).filter((e) => /Confirmá/.test(e.asunto))).toHaveLength(1);

  // Un link adulterado no sirve.
  await page.goto(linkDe(confirmacion, '/newsletter/baja').replace(/f=[^&]+/, 'f=' + 'A'.repeat(43)));
  await expect(page.getByRole('heading', { name: 'El link no es válido', level: 1 })).toBeVisible();
});

test('newsletter sin JavaScript: el formulario común vuelve a /newsletter con el resultado', async ({ browser }) => {
  const contexto = await browser.newContext({ javaScriptEnabled: false, extraHTTPHeaders: { 'cf-connecting-ip': ipUnica() } });
  const page = await contexto.newPage();
  const email = emailUnico('nojs');
  await page.goto('/newsletter');
  const formulario = page.locator('main form[data-newsletter]');
  await formulario.getByLabel('Tu email').fill(email);
  await formulario.getByLabel(/Acepto recibir emails de SHE GLAM/).check();
  await formulario.getByRole('button', { name: 'Suscribirme' }).click();
  await expect(page).toHaveURL(/\/newsletter\?r=ok$/);
  await expect(page.locator('[data-resultado-newsletter="ok"]')).toBeVisible();
  await esperarEmail(email, /Confirmá tu suscripción/);
  await contexto.close();
});

// ---------------------------------------------------------------------------
test('avisame cuando vuelva: talle agotado → la admin carga stock → el envío manda el email', async ({ page, browser }) => {
  // La admin publica un producto con el talle S agotado (por la API, con su sesión).
  await entrarComoAdmin(page, '/admin/productos');
  const [categoria] = await sqlLocal<{ id: string }>(`select id from public.categories where slug = 'enterizos' and parent_id is null`);
  const id = randomUUID();
  const nombre = `Enterizo Aviso ${unico()}`;
  const creado = await page.request.post('/api/admin/productos/guardar', {
    headers: { origin: SITIO },
    data: {
      producto: {
        id,
        nombre,
        category_id: categoria!.id,
        descripcion_md: '',
        composicion_md: '',
        cuidados_md: '',
        etiquetas: [],
        precio_lista: 2490,
        precio_anterior: null,
        destacado: false,
        es_nuevo: false,
        orden: 0,
        estado: 'publicado',
        variantes: [
          { talle: 'S', color: 'Negro', color_hex: '#1C1C1C', stock: 0 },
          { talle: 'M', color: 'Negro', color_hex: '#1C1C1C', stock: 2 },
        ],
        imagenes: [{ path: `${id}/${randomUUID()}`, alt: 'Foto de prueba' }],
      },
    },
  });
  expect(creado.status(), await creado.text()).toBe(200);
  const { slug } = ((await creado.json()) as { producto: { slug: string } }).producto;

  // La clienta (otro navegador) elige S: aparece "Avisame cuando vuelva".
  const contexto = await browser.newContext({ extraHTTPHeaders: { 'cf-connecting-ip': ipUnica() } });
  const clienta = await contexto.newPage();
  const email = emailUnico('aviso');
  await clienta.goto(`/producto/${slug}`);
  const selector = clienta.locator('[data-selector-variante]');
  const aviso = selector.locator('form[data-aviso-stock]');
  await expect(aviso).toBeHidden();
  await selector.locator('[data-opcion-talle="S"]').click();
  await expect(selector.locator('[data-agregar]')).toHaveText('Sin stock en este talle');
  await expect(aviso).toBeVisible();
  await expect(aviso).toContainText('el talle S en negro');
  await aviso.getByLabel('Tu email').fill(email);
  await aviso.getByLabel(/solo para avisarme cuando vuelva/).check();
  await aviso.getByRole('button', { name: 'Avisame cuando vuelva' }).click();
  await expect(aviso.locator('[data-aviso-estado]')).toContainText('te avisamos ahí cuando vuelva');
  // Con stock, el talle M no muestra el formulario.
  await selector.locator('[data-opcion-talle="M"]').click();
  await expect(aviso).toBeHidden();

  // El cron sin el secreto: 401; con el secreto, todavía nada para mandar (sigue agotado).
  expect((await page.request.post('/api/avisos-stock/enviar')).status()).toBe(401);
  const sinStock = await page.request.post('/api/avisos-stock/enviar', { headers: { authorization: `Bearer ${CRON_SECRET}` } });
  expect(sinStock.status()).toBe(200);
  expect(await emailsPara(email)).toEqual([]);

  // La admin carga stock en el panel.
  await page.goto(`/admin/productos/${id}`);
  await page.locator('[data-stock="Negro|S"]').fill('3');
  await page.locator('[data-formulario-producto]').getByRole('button', { name: 'Guardar cambios' }).click();
  await expect(page.locator('[data-toast="exito"]').first()).toBeVisible();
  const [encolado] = await sqlLocal<{ encolado_at: string | null }>(`select encolado_at from public.stock_alerts where email = '${email}'`);
  expect(encolado!.encolado_at).not.toBeNull();

  // El envío (lo que hace el cron cada 30 min) manda UN email con la ficha (talle y color) y la baja.
  const envio = await page.request.post('/api/avisos-stock/enviar', { headers: { authorization: `Bearer ${CRON_SECRET}` } });
  expect(envio.status()).toBe(200);
  const mensaje = await esperarEmail(email, /^¡Volvió /);
  expect(mensaje.asunto).toContain(nombre);
  const ficha = linkDe(mensaje, `/producto/${slug}`);
  expect(ficha).toContain('talle=S');
  expect(mensaje.texto).toContain('/avisos-stock/baja?id=');
  await page.request.post('/api/avisos-stock/enviar', { headers: { authorization: `Bearer ${CRON_SECRET}` } });
  expect((await emailsPara(email)).filter((e) => /^¡Volvió /.test(e.asunto))).toHaveLength(1);

  // El link del email abre la ficha con ese talle elegido y se puede agregar.
  await clienta.goto(ficha);
  await expect(clienta.locator('[data-selector-variante] [data-agregar]')).toHaveText('Agregar al carrito');
  await contexto.close();
});

// ---------------------------------------------------------------------------
test.describe('seguimiento de pedido', () => {
  let numero = '';
  let email = '';
  test.beforeAll(async () => {
    email = emailUnico('seg');
    const [o] = await sqlLocal<{ id: string; numero: number }>(`
      insert into public.orders (email, nombre, telefono, direccion, metodo_envio, agencia, metodo_pago, subtotal, total, estado, seguimiento)
      values ('${email.toUpperCase()}', 'Clienta Seguimiento', '099111222', 'Calle Privada 123', 'agencia_interior', 'DAC', 'transferencia', 2490, 2490, 'enviado', 'DAC-555')
      returning id, numero`);
    numero = `SG-${String(o!.numero).padStart(6, '0')}`;
    await sqlLocal(`insert into public.order_items (order_id, nombre, talle, color, sku, precio_unitario, cantidad, subtotal) values ('${o!.id}', 'Top Prueba', 'M', 'Lila', 'SKU-SEG', 2490, 1, 2490)`);
    await sqlLocal(`insert into public.order_events (order_id, estado, nota, actor) values
      ('${o!.id}', 'pendiente_pago', 'Pedido creado (transferencia)', 'sistema'),
      ('${o!.id}', 'pagado', 'nota interna de la admin', 'admin'),
      ('${o!.id}', 'preparando', null, 'admin'),
      ('${o!.id}', 'enviado', 'Enviado por DAC', 'admin')`);
  });

  test('con el número y el email: la línea de tiempo y lo mínimo del pedido', async ({ page }) => {
    await page.goto('/seguimiento');
    await page.getByLabel('Número de pedido').fill(numero.toLowerCase());
    await page.getByLabel('Email de la compra').fill(email);
    await page.getByRole('button', { name: 'Ver mi pedido' }).click();
    const pedido = page.locator(`[data-seguimiento-pedido="${numero}"]`);
    await expect(pedido).toBeVisible();
    await expect(pedido.locator('[data-paso="enviado"]')).toHaveAttribute('aria-current', 'step');
    await expect(pedido.locator('[data-paso="enviado"] [data-detalle-paso]')).toHaveText('Por DAC. Número de seguimiento: DAC-555');
    await expect(pedido.locator('[data-paso="entregado"]')).toHaveAttribute('data-estado-paso', 'pendiente');
    await expect(pedido).toContainText('Top Prueba — M / Lila × 1');
    const html = await page.content();
    for (const privado of ['Clienta Seguimiento', '099111222', 'Calle Privada', 'nota interna']) expect(html).not.toContain(privado);
    expect(page.url()).toBe(`${SITIO}/seguimiento`);
    await axeSinViolacionesSerias(page);
  });

  test('email equivocado o pedido inexistente: el MISMO mensaje', async ({ page }) => {
    await page.goto('/seguimiento');
    await page.getByLabel('Número de pedido').fill(numero);
    await page.getByLabel('Email de la compra').fill('otra-persona@test.uy');
    await page.getByRole('button', { name: 'Ver mi pedido' }).click();
    const mensaje = page.locator('[data-seguimiento-mensaje]');
    await expect(mensaje).toContainText(MENSAJE_SEGUIMIENTO_NO_ENCONTRADO);
    const textoEmailMal = await mensaje.textContent();
    const estadoEmailMal = await mensaje.getAttribute('data-seguimiento-mensaje');

    await page.getByLabel('Número de pedido').fill('SG-999999');
    await page.getByLabel('Email de la compra').fill(email);
    await page.getByRole('button', { name: 'Ver mi pedido' }).click();
    await expect(mensaje).toContainText(MENSAJE_SEGUIMIENTO_NO_ENCONTRADO);
    expect(await mensaje.textContent()).toBe(textoEmailMal);
    expect(await mensaje.getAttribute('data-seguimiento-mensaje')).toBe(estadoEmailMal);
    await expect(page.locator('[data-seguimiento-pedido]')).toHaveCount(0);
    await axeSinViolacionesSerias(page);
  });

  test('funciona sin JavaScript', async ({ browser }) => {
    const contexto = await browser.newContext({ javaScriptEnabled: false, extraHTTPHeaders: { 'cf-connecting-ip': ipUnica() } });
    const page = await contexto.newPage();
    await page.goto('/seguimiento');
    await page.getByLabel('Número de pedido').fill(numero);
    await page.getByLabel('Email de la compra').fill(email);
    await page.getByRole('button', { name: 'Ver mi pedido' }).click();
    await expect(page.locator(`[data-seguimiento-pedido="${numero}"]`)).toBeVisible();
    await contexto.close();
  });
});

// ---------------------------------------------------------------------------
test('favoritos: desde la card y la ficha, en /favoritos, quitar y persiste al recargar', async ({ page, isMobile }) => {
  const catalogo = await catalogoLocal();
  await page.goto('/');
  // El primer producto con card en el inicio y otro para la ficha.
  const idCard = await page.locator('article button[data-favorito]').first().getAttribute('data-favorito');
  const p1 = catalogo.productos.find((p) => p.id === idCard);
  const p2 = catalogo.productos.find((p) => p.id !== idCard);
  expect(p1 && p2).toBeTruthy();

  await page.goto(`/producto/${p2!.slug}`);
  const corazonFicha = page.locator(`main button[data-favorito="${p2!.id}"]`).first();
  await expect(corazonFicha).toHaveAttribute('aria-pressed', 'false');
  await corazonFicha.click();
  await expect(corazonFicha).toHaveAttribute('aria-pressed', 'true');

  // Desde una card del inicio.
  await page.goto('/');
  const corazonCard = page.locator(`article button[data-favorito="${p1!.id}"]`).first();
  await corazonCard.scrollIntoViewIfNeeded();
  await corazonCard.click();
  await expect(corazonCard).toHaveAttribute('aria-pressed', 'true');
  if (!isMobile) await expect(page.locator('[data-favoritos-cantidad]')).toHaveText('2');
  // Uno de un producto que ya no está (y basura): /favoritos los descarta de lo guardado.
  await page.evaluate(() => {
    const ids = JSON.parse(localStorage.getItem('sg-favoritos') ?? '[]') as string[];
    localStorage.setItem('sg-favoritos', JSON.stringify(['00000000-0000-4000-8000-000000000000', 'no-es-un-id', ...ids]));
  });

  await page.goto('/favoritos');
  const items = page.locator('[data-favorito-item]');
  await expect(items).toHaveCount(2);
  await expect(page.locator(`[data-favorito-item="${p1!.id}"]`)).toContainText(p1!.nombre);
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('sg-favoritos') ?? '[]') as string[])).toEqual([p2!.id, p1!.id]);
  await axeSinViolacionesSerias(page);

  await page.reload();
  await expect(items).toHaveCount(2);
  await page.locator(`[data-favorito-item="${p2!.id}"]`).getByRole('button', { name: /^Quitar/ }).click();
  await expect(items).toHaveCount(1);
  await page.reload();
  await expect(items).toHaveCount(1);
  // El corazón de la card también la saca.
  await page.locator(`[data-favorito-item="${p1!.id}"] button[data-favorito]`).click();
  await expect(items).toHaveCount(0);
  await expect(page.locator('[data-favoritos-vacio]')).toBeVisible();
});

// ---------------------------------------------------------------------------
test('panel → Clientas: resumen, suscriptoras y CSV solo para la admin', async ({ page }) => {
  const email = emailUnico('panel');
  const [fila] = await sqlLocal<{ id: string }>(
    `insert into public.newsletter_subscribers (email, consentimiento_origen, confirmado_at) values ('${email}', 'inicio', now()) returning id`,
  );
  // Sin sesión, el CSV no se baja.
  const anonimo = await page.request.get('/api/admin/clientas/suscriptoras.csv');
  expect([401, 403]).toContain(anonimo.status());

  await entrarComoAdmin(page, '/admin/clientas');
  await expect(page.getByRole('heading', { name: 'Clientas', level: 1 })).toBeVisible();
  await expect(page.locator(`[data-suscriptora="${email}"]`)).toBeVisible();
  await axeSinViolacionesSerias(page);

  const csv = await page.request.get('/api/admin/clientas/suscriptoras.csv');
  expect(csv.status()).toBe(200);
  expect(csv.headers()['content-type']).toContain('text/csv');
  expect(csv.headers()['cache-control']).toBe('no-store');
  const texto = await csv.text();
  expect(texto).toContain(`"${email}"`);
  expect(texto).toMatch(new RegExp(`/newsletter/baja\\?id=${fila!.id}&f=`));

  // Dar de baja desde el panel.
  await page.locator(`[data-suscriptora="${email}"]`).getByRole('button', { name: 'Dar de baja' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Dar de baja' }).click();
  await expect(page.locator('[data-toast="exito"]').first()).toBeVisible();
  await expect(page.locator(`[data-suscriptora="${email}"]`)).toHaveCount(0);
  expect(await page.request.get('/api/admin/clientas/suscriptoras.csv').then((r) => r.text())).not.toContain(email);
});

test('axe: sin violaciones serias en el formulario de la newsletter', async ({ page }) => {
  await page.goto('/');
  // Un solo formulario en el inicio: el del pie.
  await expect(page.locator('form[data-newsletter]')).toHaveCount(1);
  await expect(page.getByRole('contentinfo').locator('form[data-newsletter]')).toBeVisible();
  await page.locator('#titulo-newsletter-footer').scrollIntoViewIfNeeded();
  await axeSinViolacionesSerias(page, 'form[data-newsletter]');
  await page.goto('/newsletter');
  await axeSinViolacionesSerias(page);
});
