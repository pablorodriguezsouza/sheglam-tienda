/**
 * Capturas del manual de la admin (docs/manual-admin.md), en tamaño celular (390 × 844).
 *
 *   npm run capturas:manual
 *
 * Levanta lo mismo que los e2e (playwright.config.ts), sin cuentas ni datos reales:
 *   - el Supabase local (PGlite + migraciones + seed) con la admin de PRUEBA (SUPABASE_LOCAL_ADMIN_PRUEBA=1)
 *   - el Mercado Pago falso (scripts/mp-falso.ts)
 *   - la tienda (astro dev) con CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false: el .env NO se carga.
 * Crea pedidos de ejemplo (clientas inventadas), recorre el panel y guarda PNG (o JPEG 80 si el PNG pasa de
 * 200 KB) en docs/img/manual/. Al terminar (o si algo falla) apaga todo. Si algún puerto está ocupado, no
 * arranca: cerrá antes `npm run dev`, `dev:local` o los e2e.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { chromium, type APIRequestContext, type Browser, type Locator, type Page } from '@playwright/test';
import { ADMIN_PRUEBA } from './supabase-local-auth';
import { catalogoLocal, ipUnica, sqlLocal } from '../tests/e2e/datos';

const PUERTO = 4321;
const PUERTO_SUPABASE = 54321;
const PUERTO_MP = 54329;
const SITIO = `http://localhost:${String(PUERTO)}`;
const SALIDA = join(process.cwd(), 'docs', 'img', 'manual');
const MAX_BYTES = 200 * 1024;

/** Igual que en playwright.config.ts (valores de mentira, solo locales). */
const MP_FALSO = {
  url: `http://127.0.0.1:${String(PUERTO_MP)}`,
  token: 'TEST-e2e-token-del-mp-falso',
  secretoWebhook: 'e2e-secreto-del-webhook-de-mercado-pago',
};
const ENTORNO_TIENDA: Record<string, string> = {
  PUBLIC_SUPABASE_URL: `http://localhost:${String(PUERTO_SUPABASE)}`,
  PUBLIC_SUPABASE_ANON_KEY: 'local-anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'local-service-key',
  PEDIDOS_HMAC_SECRET: 'e2e-secreto-hmac-de-pedidos-solo-para-pruebas',
  PUBLIC_TURNSTILE_SITE_KEY: '',
  TURNSTILE_SECRET_KEY: '',
  // Sin esto, wrangler pisa estas variables con las del .env (ver playwright.config.ts).
  CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
  MP_ACCESS_TOKEN: MP_FALSO.token,
  MP_WEBHOOK_SECRET: MP_FALSO.secretoWebhook,
  MP_API_URL: MP_FALSO.url,
  RESEND_API_KEY: 're_e2e_emulador',
  RESEND_API_URL: `http://localhost:${String(PUERTO_SUPABASE)}/resend`,
  CRON_SECRET: 'e2e-cron-secret-solo-para-pruebas-0123456789',
};

// ---------------------------------------------------------------------------------------------
// Procesos
// ---------------------------------------------------------------------------------------------

const procesos: { nombre: string; p: ChildProcess; log: string[] }[] = [];

function lanzar(nombre: string, comando: string, env: Record<string, string>) {
  const p = spawn(comando, {
    shell: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  });
  const log: string[] = [];
  const guardar = (b: Buffer) => {
    log.push(...b.toString().split('\n'));
    if (log.length > 200) log.splice(0, log.length - 200);
  };
  p.stdout?.on('data', guardar);
  p.stderr?.on('data', guardar);
  procesos.push({ nombre, p, log });
}

function apagarTodo() {
  for (const { p } of procesos) {
    if (p.pid === undefined || p.exitCode !== null) continue;
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
    else {
      try {
        process.kill(-p.pid, 'SIGTERM');
      } catch {
        /* ya terminó */
      }
    }
  }
}

function puertoOcupado(puerto: number, host: string): Promise<boolean> {
  return new Promise((ok) => {
    const s = connect({ port: puerto, host });
    s.setTimeout(1000);
    s.once('connect', () => (s.destroy(), ok(true)));
    s.once('timeout', () => (s.destroy(), ok(false)));
    s.once('error', () => ok(false));
  });
}

async function verificarPuertosLibres() {
  for (const puerto of [PUERTO, PUERTO_SUPABASE, PUERTO_MP]) {
    for (const host of ['127.0.0.1', '::1']) {
      if (await puertoOcupado(puerto, host)) {
        throw new Error(
          `El puerto ${String(puerto)} está ocupado (${host}). Cerrá lo que esté corriendo ahí y probá de nuevo.`,
        );
      }
    }
  }
}

async function esperar(url: string, segundos: number) {
  const fin = Date.now() + segundos * 1000;
  while (Date.now() < fin) {
    try {
      const r = await fetch(url);
      if (r.status < 500) return;
    } catch {
      /* todavía arrancando */
    }
    await new Promise((ok) => setTimeout(ok, 500));
  }
  throw new Error(`No respondió a tiempo: ${url}`);
}

// ---------------------------------------------------------------------------------------------
// Capturas
// ---------------------------------------------------------------------------------------------

const capturas: { archivo: string; kb: number }[] = [];

/** PNG; si pasa de 200 KB, JPEG calidad 80. */
async function capturar(
  nombre: string,
  objetivo: Page | Locator,
  opciones: {
    fullPage?: boolean;
    clip?: { x: number; y: number; width: number; height: number };
    sinBarras?: boolean;
  } = {},
) {
  const recorte = opciones.clip ? { clip: opciones.clip } : {};
  await new Promise((ok) => setTimeout(ok, 300)); // animaciones de toasts y diálogos
  const png = join(SALIDA, `${nombre}.png`);
  const jpg = join(SALIDA, `${nombre}.jpg`);
  for (const viejo of [png, jpg]) {
    try {
      unlinkSync(viejo);
    } catch {
      /* no estaba */
    }
  }
  const base = {
    animations: 'disabled' as const,
    ...('goto' in objetivo ? { fullPage: opciones.fullPage ?? false } : {}),
  };
  // En las capturas de una parte (no de la pantalla entera), sin la barra de abajo, la barra fija de
  // Publicar ni los avisos flotantes: si no, la tapan.
  const page = 'goto' in objetivo ? objetivo : objetivo.page();
  const estilo =
    (opciones.sinBarras ?? !('goto' in objetivo))
      ? await page.addStyleTag({
          content: 'nav[aria-label="Secciones"], .sticky, #sg-toasts { visibility: hidden !important; }',
        })
      : null;
  let archivo = png;
  try {
    writeFileSync(png, await objetivo.screenshot({ ...base, ...recorte, type: 'png' }));
    if (statSync(png).size > MAX_BYTES) {
      unlinkSync(png);
      archivo = jpg;
      writeFileSync(jpg, await objetivo.screenshot({ ...base, ...recorte, type: 'jpeg', quality: 80 }));
    }
  } finally {
    await estilo?.evaluate((e) => (e as Element).remove());
  }
  const kb = Math.round(statSync(archivo).size / 1024);
  if (kb * 1024 > MAX_BYTES) console.warn(`[capturas] ${archivo} pesa ${String(kb)} KB (más de 200)`);
  capturas.push({ archivo: archivo.slice(process.cwd().length + 1).replaceAll('\\', '/'), kb });
  console.log(`[capturas] ${nombre} (${String(kb)} KB)`);
}

/** Una imagen PNG renderizada por el navegador a partir de HTML (foto de producto, comprobante). */
async function imagenDesdeHtml(browser: Browser, html: string, ancho: number, alto: number): Promise<Buffer> {
  const page = await browser.newPage({ viewport: { width: ancho, height: alto } });
  await page.setContent(`<html><body style="margin:0">${html}</body></html>`);
  const buffer = await page.screenshot({ type: 'png' });
  await page.close();
  return buffer;
}

type Contacto = { nombre: string; email: string; telefono: string };

/** Pedido como lo hace la tienda (dos pasos: 409 con el total y después el pedido). Datos inventados. */
async function crearPedido(
  request: APIRequestContext,
  ruta: '/api/checkout' | '/api/checkout/mercadopago',
  varianteId: string,
  contacto: Contacto,
) {
  const headers = { origin: SITIO, 'cf-connecting-ip': ipUnica() };
  const datos = {
    items: [{ varianteId, cantidad: 1 }],
    contacto,
    envio: { metodo: 'agencia_interior', departamento: 'Salto', localidad: 'Salto', agencia: 'DAC' },
    metodoPago: ruta === '/api/checkout' ? 'transferencia' : 'mercadopago',
    aceptaTerminos: true,
  };
  const previa = await request.post(ruta, {
    headers,
    data: { ...datos, totalEsperado: 0, claveIdempotencia: randomUUID() },
  });
  const { totales } = (await previa.json()) as { totales: { total: number } };
  const r = await request.post(ruta, {
    headers,
    data: { ...datos, totalEsperado: totales.total, claveIdempotencia: randomUUID() },
  });
  if (r.status() !== 201)
    throw new Error(`No se pudo crear el pedido de ejemplo (${String(r.status())}): ${await r.text()}`);
  return (await r.json()) as { pedido: { numero: string; urlConfirmacion: string }; checkoutUrl?: string };
}

/** Las islas de React ya hidratadas (si no, lo que se escribe antes se pierde). */
async function hidratado(page: Page) {
  await page.waitForFunction(() => document.querySelectorAll('astro-island[ssr]').length === 0);
}

async function abrirPedido(page: Page, numero: string) {
  await page.goto(`/admin/pedidos/${numero}`);
  await page.locator('[data-detalle-pedido]').waitFor();
}

async function recorrer(browser: Browser) {
  const context = await browser.newContext({
    baseURL: SITIO,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    locale: 'es-UY',
    timezoneId: 'America/Montevideo',
    // El aviso de privacidad ya cerrado (como en los e2e).
    storageState: {
      cookies: [],
      origins: [{ origin: SITIO, localStorage: [{ name: 'sg-aviso-privacidad', value: 'visto' }] }],
    },
  });
  await context.setExtraHTTPHeaders({ 'cf-connecting-ip': ipUnica() });
  const page = await context.newPage();

  // --- Pedidos de ejemplo (antes de entrar, como clientas) -----------------------------------
  const catalogo = await catalogoLocal();
  const producto = catalogo.productos.find((p) => p.slug === 'short-biker-scrunch') ?? catalogo.productos[0]!;
  const conStock = producto.variantes.filter((v) => v.disponible >= 2);
  const [v1, v2, v3] = [conStock[0]!, conStock[1] ?? conStock[0]!, conStock[2] ?? conStock[0]!];

  const transferencia = await crearPedido(page.request, '/api/checkout', v1.id, {
    nombre: 'Ana Pérez',
    email: 'ana.ejemplo@sheglam.test',
    telefono: '099000001',
  });
  const comprobante = await imagenDesdeHtml(
    browser,
    `<div style="font:20px sans-serif;padding:32px;background:#f4f1ec;height:100%;box-sizing:border-box">
       <p style="font-weight:bold;font-size:24px">Comprobante de transferencia</p><p>EJEMPLO · NO ES REAL</p><p>Importe: $ ——</p></div>`,
    480,
    640,
  );
  await page.goto(transferencia.pedido.urlConfirmacion);
  await page
    .locator('#archivo-comprobante')
    .setInputFiles({ name: 'comprobante.png', mimeType: 'image/png', buffer: comprobante });
  await page.getByRole('button', { name: 'Subir comprobante' }).click();
  await page.locator('[data-comprobante-ok]').waitFor();

  const vencido = await crearPedido(page.request, '/api/checkout', v2.id, {
    nombre: 'Sofía Rodríguez',
    email: 'sofia.ejemplo@sheglam.test',
    telefono: '099000002',
  });
  const numVencido = Number(vencido.pedido.numero.slice(3));
  await sqlLocal(
    `update public.orders set reserva_vence_at = now() - interval '1 hour' where numero = ${String(numVencido)}`,
  );
  await sqlLocal(`select public.expirar_reservas()`);

  let numeroMp: string | null = null;
  try {
    const mp = await crearPedido(page.request, '/api/checkout/mercadopago', v3.id, {
      nombre: 'Lucía Gómez',
      email: 'lucia.ejemplo@sheglam.test',
      telefono: '099000003',
    });
    if (mp.checkoutUrl) {
      await page.goto(mp.checkoutUrl);
      await page.getByRole('button', { name: 'Aprobar' }).click();
      await page.waitForURL(/\/pago\/resultado/);
      numeroMp = mp.pedido.numero;
    }
  } catch (e) {
    console.warn(`[capturas] Sin pedido de Mercado Pago de ejemplo: ${String(e)}`);
  }

  // --- 1. Entrar ------------------------------------------------------------------------------
  await context.clearCookies();
  await page.goto('/admin');
  await page.getByLabel('Email').fill(ADMIN_PRUEBA.email);
  await capturar('01-entrar', page);
  await page.getByLabel('Contraseña', { exact: true }).fill(ADMIN_PRUEBA.password);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await page.waitForURL(`${SITIO}/admin`);
  // El Supabase local no tiene pg_cron: el aviso "Las tareas automáticas no están funcionando" sale siempre
  // en local y en producción no. Se oculta solo en la captura (el manual explica qué hacer si aparece).
  await page.addStyleTag({ content: '[data-aviso-cron] { display: none !important; }' });
  await capturar('02-resumen', page);
  await page.goto('/admin/recuperar');
  await capturar('03-recuperar', page);
  await page.goto('/admin/mas');
  await capturar('04-mas', page);

  // --- 2. Productos ---------------------------------------------------------------------------
  await page.goto('/admin/productos');
  await capturar('05-productos', page);
  await page.goto('/admin/productos/nuevo');
  const form = page.locator('[data-formulario-producto]');
  await form.waitFor();
  await hidratado(page);
  await page.getByLabel('Nombre', { exact: true }).fill('Top deportivo de ejemplo');
  await page.getByLabel('Categoría').selectOption({ index: 1 });
  await page.getByLabel('Descripción').fill('Un top **cómodo** para entrenar.');
  await capturar('06-producto-datos', page.locator('section[aria-labelledby="titulo-datos"]'));
  await page.getByLabel(/Precio de lista \(con tarjeta\)/).fill('2490');
  await capturar('07-producto-precio', page.locator('section[aria-labelledby="titulo-precio"]'));
  await page.getByLabel('Cargo lo que quiero cobrar (neto)').check();
  await page.getByLabel(/Lo que querés cobrar/).fill('2000');
  await capturar('08-producto-precio-neto', page.locator('section[aria-labelledby="titulo-precio"]'));

  const svg = readFileSync(join(process.cwd(), 'public', 'placeholders', 'calza-lisa-tiro-alto-1-a.svg'), 'utf8');
  const foto = await imagenDesdeHtml(
    browser,
    `<div style="width:1600px;height:2000px">${svg.replace('<svg', '<svg width="1600" height="2000" preserveAspectRatio="xMidYMid slice"')}</div>`,
    1600,
    2000,
  );
  await page
    .locator('input[data-elegir-fotos]')
    .setInputFiles({ name: 'frente.png', mimeType: 'image/png', buffer: foto });
  await page.getByLabel('Describí la foto (obligatorio)').waitFor({ timeout: 30_000 });
  await page.getByLabel('Describí la foto (obligatorio)').fill('Top negro de frente');
  await capturar('09-producto-fotos', page.locator('section[aria-labelledby="titulo-fotos"]'));

  await page.getByRole('button', { name: 'S', exact: true }).click();
  await page.getByRole('button', { name: 'M', exact: true }).click();
  await page.getByLabel('Color nuevo').fill('Negro');
  await page.getByRole('button', { name: 'Agregar color' }).click();
  await page.locator('[data-stock="Negro|S"]').fill('3');
  await page.locator('[data-stock="Negro|M"]').fill('5');
  await capturar('10-producto-talles', page.locator('section[aria-labelledby="titulo-variantes"]'));
  await page.locator('section[aria-labelledby="titulo-vista-movil"]').scrollIntoViewIfNeeded();
  await capturar('11-producto-publicar', page);
  await form.getByRole('button', { name: 'Publicar' }).click();
  await page.waitForURL(/\/admin\/productos\/[0-9a-f-]{36}$/);
  await page.locator('[data-toast="exito"]').first().waitFor();
  await page.evaluate(() => window.scrollTo(0, 0));
  await capturar('12-producto-publicado', page);

  // --- 3. Pedidos ------------------------------------------------------------------------------
  await page.goto('/admin/pedidos');
  await page.locator(`[data-pedido="${transferencia.pedido.numero}"]`).waitFor();
  await capturar('13-pedidos', page);
  await abrirPedido(page, transferencia.pedido.numero);
  await capturar('14-pedido-detalle', page);
  await capturar('15-pedido-comprobante', page.locator('[data-comprobantes]'));
  const [popup] = await Promise.all([page.waitForEvent('popup'), page.locator('[data-comprobante="1"]').click()]);
  await popup.close();
  await page.getByRole('button', { name: 'Marcar como pagado', exact: true }).click();
  const dialogo = page.getByRole('dialog');
  await dialogo.waitFor();
  await dialogo.getByLabel('Nota para el historial (opcional)').fill('Lo vi en el banco');
  await capturar('16-pedido-marcar-pagado', page);
  await dialogo.locator('[data-confirmar]').click();
  await page.locator('[data-toast="exito"]').waitFor();
  await capturar('17-pedido-pagado', page);
  await abrirPedido(page, vencido.pedido.numero);
  await capturar('18-pedido-vencido', page);
  if (numeroMp) {
    await abrirPedido(page, numeroMp);
    await capturar('19-pedido-mercadopago', page);
  }

  // --- 4. Banner de la portada ----------------------------------------------------------------
  await page.goto('/admin/contenido');
  await capturar('20-contenido', page);
  await page.goto('/admin/contenido/banners');
  await capturar('21-banners', page);
  await page.getByRole('link', { name: 'Editar' }).first().click();
  await page.getByLabel('Dónde se muestra').waitFor();
  await hidratado(page);
  await capturar('22-banner-editar', page);

  // --- 5. Configuración -----------------------------------------------------------------------
  await page.goto('/admin/configuracion');
  await page.locator('[data-configuracion][data-listo]').waitFor();
  await hidratado(page);
  // Plazos y topes es larga: solo el título y las horas de reserva.
  const plazos = page.locator('[data-seccion-config="plazos"]');
  await plazos.scrollIntoViewIfNeeded();
  const caja = await plazos.boundingBox();
  const ultimo = await page.locator('#cfg-horas_reserva_revisar_contacto').boundingBox();
  if (caja && ultimo) {
    const y = await page.evaluate(() => window.scrollY);
    const clip = { x: caja.x, y: caja.y + y, width: caja.width, height: ultimo.y + ultimo.height - caja.y + 70 };
    await capturar('23-config-plazos', page, { fullPage: true, clip, sinBarras: true });
  } else {
    await capturar('23-config-plazos', plazos);
  }
  await capturar('24-config-pagos', page.locator('[data-seccion-config="pagos"]'));

  // --- 6. Temas -------------------------------------------------------------------------------
  await page.goto('/admin/temas');
  await capturar('25-temas', page);
  await capturar('26-tema-tarjeta', page.locator('[data-tema-tarjeta="navidad-bordo"]'));

  await context.close();
}

// ---------------------------------------------------------------------------------------------

async function main() {
  await verificarPuertosLibres();
  mkdirSync(SALIDA, { recursive: true });
  lanzar('supabase-local', 'npx tsx scripts/supabase-local.ts', {
    PUERTO: String(PUERTO_SUPABASE),
    PUERTO_ASTRO: String(PUERTO),
    SUPABASE_LOCAL_TEST: '1',
    SUPABASE_LOCAL_ADMIN_PRUEBA: '1',
  });
  lanzar('mp-falso', 'npx tsx scripts/mp-falso.ts', {
    PUERTO: String(PUERTO_MP),
    MP_FALSO_TOKEN: MP_FALSO.token,
    MP_FALSO_SECRETO: MP_FALSO.secretoWebhook,
    MP_FALSO_WEBHOOK_URL: `${SITIO}/api/webhooks/mercadopago`,
  });
  await esperar(`http://localhost:${String(PUERTO_SUPABASE)}/`, 60);
  await esperar(`${MP_FALSO.url}/`, 30);
  lanzar('astro', `npx astro dev --port ${String(PUERTO)}`, ENTORNO_TIENDA);
  await esperar(SITIO, 120);
  await esperar(`${SITIO}/admin/login`, 120); // primera compilación del panel

  const browser = await chromium.launch();
  try {
    await recorrer(browser);
  } catch (e) {
    // Para ver qué pasó: la última pantalla (fuera de docs/, en test-results/, que git ignora).
    for (const ctx of browser.contexts())
      for (const p of ctx.pages())
        await p
          .screenshot({ path: join(process.cwd(), 'test-results', 'capturas-manual-error.png') })
          .catch(() => undefined);
    throw e;
  } finally {
    await browser.close();
  }
  console.log('\nCapturas:');
  for (const c of capturas) console.log(`  ${c.archivo}  ${String(c.kb)} KB`);
}

process.on('SIGINT', () => {
  apagarTodo();
  process.exit(130);
});

try {
  await main();
} catch (e) {
  console.error(`[capturas] Falló: ${e instanceof Error ? e.message : String(e)}`);
  for (const { nombre, log } of procesos)
    console.error(`\n--- últimas líneas de ${nombre} ---\n${log.slice(-25).join('\n')}`);
  process.exitCode = 1;
} finally {
  apagarTodo();
}
