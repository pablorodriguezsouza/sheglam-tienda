/**
 * Fase 7b: CSP y headers de seguridad en las páginas clave (tienda y panel), en mobile y desktop.
 * Falla ante CUALQUIER violación de CSP: el evento `securitypolicyviolation` de cada documento (se reporta al
 * test al instante, también si la página navega) y los mensajes "Refused to…" / "Content Security Policy" de
 * la consola.
 *
 * Corre contra `astro dev` (como todos los e2e): ahí la CSP la pone el middleware con 'unsafe-inline' solo en
 * script-src/style-src (Vite). Todo lo demás es igual a producción (orígenes de imágenes, conexiones, iframes,
 * formularios, scripts de terceros), así que un origen que falte rompe acá. Los hashes de producción los
 * verifica `npm run lighthouse` (build + workerd: scripts/lighthouse.ts → verificarCspProduccion).
 * Turnstile está apagado en los e2e (sin site key).
 */
import { crc32, deflateSync } from 'node:zlib';
import { expect, test, type Page, type Response } from '@playwright/test';
import { ADMIN_PRUEBA } from '../../scripts/supabase-local-auth';
import { catalogoLocal, contactoUnico, ipUnica, slugColor, varianteConStock } from './datos';

const SUPABASE_LOCAL = 'http://localhost:54321';

interface Violacion {
  directiva: string;
  bloqueado: string;
  pagina: string;
  muestra?: string;
}

/** Junta las violaciones de CSP de todo lo que haga `page` (en todas sus navegaciones). */
async function vigilarCsp(page: Page): Promise<Violacion[]> {
  const violaciones: Violacion[] = [];
  await page.exposeBinding('__violacionCsp', (_origen, v: Violacion) => {
    violaciones.push(v);
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      const reportar = (window as unknown as { __violacionCsp?: (v: unknown) => void }).__violacionCsp;
      reportar?.({ directiva: e.effectiveDirective, bloqueado: e.blockedURI, pagina: e.documentURI, muestra: e.sample });
    });
  });
  page.on('console', (m) => {
    if (/Content.Security.Policy|Refused to/i.test(m.text())) violaciones.push({ directiva: `consola (${m.type()})`, bloqueado: m.text(), pagina: page.url() });
  });
  return violaciones;
}

/** Headers de seguridad de un documento HTML (en local: http, sin HSTS). */
function verificarHeaders(respuesta: Response | null, { referrer = 'strict-origin-when-cross-origin', admin = false } = {}) {
  expect(respuesta, 'sin respuesta del documento').not.toBeNull();
  const h = respuesta!.headers();
  const url = respuesta!.url();
  const csp = h['content-security-policy'] ?? '';
  for (const parte of [
    "default-src 'self'",
    `connect-src 'self' ${SUPABASE_LOCAL}`,
    `img-src 'self' data: blob: ${SUPABASE_LOCAL}`,
    "font-src 'self'",
    'frame-src https://challenges.cloudflare.com',
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "object-src 'none'",
    "script-src 'self' https://challenges.cloudflare.com",
    "style-src-attr 'unsafe-inline'",
  ]) {
    expect(csp, `${url}: CSP sin «${parte}»`).toContain(parte);
  }
  // Sin analítica activada en los e2e: ningún tercero.
  expect(csp, url).not.toMatch(/cloudflareinsights|facebook|google/);
  expect(csp, url).not.toContain('upgrade-insecure-requests');
  expect(h['strict-transport-security'], url).toBeUndefined();
  expect(h['x-content-type-options'], url).toBe('nosniff');
  expect(h['x-frame-options'], url).toBe('DENY');
  expect(h['cross-origin-opener-policy'], url).toBe('same-origin');
  expect(h['cross-origin-resource-policy'], url).toBe('same-origin');
  expect(h['permissions-policy'], url).toBe('camera=(), microphone=(), geolocation=(), payment=()');
  expect(h['referrer-policy'], url).toBe(referrer);
  if (admin) expect(h['cache-control'], url).toBe('no-store');
}

/** Espera la carga, baja hasta el final (imágenes diferidas) y da un momento a los scripts que corren después. */
async function recorrer(page: Page) {
  await page.waitForLoadState('load');
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
  await page.waitForTimeout(300);
}

async function visitar(page: Page, ruta: string, opciones?: Parameters<typeof verificarHeaders>[1]) {
  const respuesta = await page.goto(ruta);
  verificarHeaders(respuesta, opciones);
  await recorrer(page);
}

const sinViolaciones = (violaciones: Violacion[]) => expect(violaciones, JSON.stringify(violaciones, null, 2)).toEqual([]);

/** PNG RGB chico de un color (para la subida de fotos del panel). */
function png(ancho: number, alto: number, [r, g, b]: [number, number, number]): Buffer {
  const fila = Buffer.alloc(1 + ancho * 3);
  for (let x = 0; x < ancho; x++) fila.set([r, g, b], 1 + x * 3);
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

test.beforeEach(async ({ context }) => {
  // Cada test es otra conexión (no comparte rate limits ni el tope de pedidos pendientes).
  await context.setExtraHTTPHeaders({ 'cf-connecting-ip': ipUnica() });
});

test('tienda: páginas clave, carrito, checkout, pedido, seguimiento y favoritos sin violaciones de CSP', async ({ page, browser }) => {
  test.setTimeout(120_000);
  const violaciones = await vigilarCsp(page);
  const contacto = contactoUnico('Clara CSP');

  // Con el aviso de privacidad sin responder: su script en línea corre y se cierra con el botón.
  const limpio = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const nueva = await limpio.newPage();
  const violacionesAviso = await vigilarCsp(nueva);
  verificarHeaders(await nueva.goto('/'));
  await nueva.getByRole('button', { name: /Entendido/ }).click();
  await expect(nueva.locator('[data-aviso-privacidad]')).toBeHidden();
  await limpio.close();
  sinViolaciones(violacionesAviso);

  await visitar(page, '/');
  await visitar(page, '/categoria/calzas');
  await visitar(page, '/buscar?q=calza');

  // Ficha: favorito y agregar al carrito (monta la isla del carrito).
  const catalogo = await catalogoLocal();
  const { producto, variante } = varianteConStock(catalogo, 'calza-scrunch', 2);
  await visitar(page, `/producto/${producto.slug}?color=${slugColor(variante.color)}`);
  const corazon = page.locator(`main button[data-favorito="${producto.id}"]`).first();
  await corazon.click();
  await expect(corazon).toHaveAttribute('aria-pressed', 'true');
  await page.locator(`[data-selector-variante] [data-opcion-talle="${variante.talle}"]`).click();
  await page.locator('[data-selector-variante] [data-agregar]').click();
  await expect(page.getByRole('dialog', { name: /Tu carrito/ })).toBeVisible();

  // Favoritos: las tarjetas llegan del servidor y se insertan (swatches con style=).
  await visitar(page, '/favoritos');
  await expect(page.locator('[data-favoritos-lista] [data-favorito-item]').first()).toBeVisible();

  // Checkout con transferencia (Turnstile apagado) → página del pedido.
  await visitar(page, '/checkout');
  await page.getByLabel('Nombre y apellido').fill(contacto.nombre);
  await page.getByLabel('Email', { exact: true }).fill(contacto.email);
  await page.getByLabel('Celular').fill(contacto.telefono);
  await page.getByLabel(/Retiro en Salinas/).check();
  await page.getByLabel(/Transferencia bancaria/).check();
  await page.getByLabel(/Acepto los/).check();
  const documentoPedido = page.waitForResponse((r) => /\/pedido\/SG-\d{6}$/.test(r.url()) && r.request().resourceType() === 'document');
  await page.locator('[data-confirmar]').click();
  verificarHeaders(await documentoPedido, { referrer: 'same-origin' });
  await expect(page).toHaveURL(/\/pedido\/SG-\d{6}$/);
  const numero = (await page.locator('[data-confirmacion]').getAttribute('data-numero'))!;
  await recorrer(page);

  // Seguimiento (formulario POST al mismo sitio).
  await visitar(page, '/seguimiento', { referrer: 'same-origin' });
  await page.getByLabel('Número de pedido').fill(numero);
  await page.getByLabel('Email de la compra').fill(contacto.email);
  const documentoSeguimiento = page.waitForResponse((r) => r.url().endsWith('/seguimiento') && r.request().method() === 'POST');
  await page.getByRole('button', { name: 'Ver mi pedido' }).click();
  verificarHeaders(await documentoSeguimiento, { referrer: 'same-origin' });
  await expect(page.locator(`[data-seguimiento-pedido="${numero}"]`)).toBeVisible();

  await visitar(page, `/pago/resultado?pedido=${numero}`, { referrer: 'same-origin' });

  // Páginas de contenido, newsletter y 404.
  for (const ruta of ['/preguntas-frecuentes', '/envios', '/cambios-y-devoluciones', '/privacidad', '/terminos-y-condiciones', '/sobre-nosotras', '/contacto', '/newsletter']) {
    await visitar(page, ruta);
  }
  verificarHeaders(await page.goto('/no-existe-esta-pagina'));
  await recorrer(page);

  sinViolaciones(violaciones);
});

test('panel: login, resumen, producto nuevo con foto, pedidos, contenido y configuración sin violaciones de CSP', async ({ page }) => {
  test.setTimeout(120_000);
  const violaciones = await vigilarCsp(page);

  await visitar(page, '/admin/login', { admin: true });
  await page.getByLabel('Email').fill(ADMIN_PRUEBA.email);
  await page.getByLabel('Contraseña', { exact: true }).fill(ADMIN_PRUEBA.password);
  const resumen = page.waitForResponse((r) => new URL(r.url()).pathname === '/admin' && r.request().resourceType() === 'document');
  await page.getByRole('button', { name: 'Entrar' }).click();
  verificarHeaders(await resumen, { admin: true });
  await expect(page).toHaveURL(/\/admin$/);
  await recorrer(page);

  // Formulario de producto: la foto se comprime en el navegador (canvas, vista previa) y se sube.
  await visitar(page, '/admin/productos/nuevo', { admin: true });
  await page.locator('input[data-elegir-fotos]').setInputFiles({ name: 'frente.png', mimeType: 'image/png', buffer: png(40, 50, [120, 80, 60]) });
  await expect(page.locator('[data-foto="1"]')).toBeVisible({ timeout: 30_000 });
  // La miniatura viene de Supabase Storage (img-src).
  await expect.poll(() => page.locator('[data-foto="1"] img').first().evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);

  for (const ruta of ['/admin/productos', '/admin/pedidos', '/admin/clientas', '/admin/contenido', '/admin/temas', '/admin/configuracion', '/admin/mas']) {
    await visitar(page, ruta, { admin: true });
  }

  sinViolaciones(violaciones);
});

test('respuestas que no son HTML: CSP que no deja cargar nada y el resto de los headers', async ({ request }) => {
  const r = await request.post('/api/carrito', { headers: { origin: 'http://localhost:4321' }, data: { ids: [] } });
  expect(r.status()).toBe(200);
  const h = r.headers();
  expect(h['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  expect(h['x-content-type-options']).toBe('nosniff');
  expect(h['cross-origin-resource-policy']).toBe('same-origin');
  expect(h['strict-transport-security']).toBeUndefined();

  const robots = await request.get('/robots.txt');
  expect(robots.headers()['content-security-policy']).toBe("default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
});
