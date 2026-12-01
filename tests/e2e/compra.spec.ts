import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { LIMITES_IP, PLAZOS_RESERVA_POR_DEFECTO as PLAZOS } from '../../src/lib/checkout/limites';
import { formatearVencimiento } from '../../src/lib/formato/fecha';
import { catalogoLocal, contactoUnico, ipUnica, mismaConexion, slugColor, sqlLocal, varianteConStock } from './datos';

// Comparten stock en la misma base: en serie para que sean deterministas.
test.describe.configure({ mode: 'serial' });

const ORIGEN = 'http://localhost:4321';

/** Datos de la clienta: email y teléfono únicos por test (3+ pendientes del mismo contacto → para revisar). */
let DATOS = contactoUnico('Ana Pérez');
/** Cada test es una "conexión" distinta (cf-connecting-ip), para no compartir límites por IP. */
let IP = ipUnica();

interface PedidoCreado {
  numero: string;
  token: string;
  urlConfirmacion: string;
}

/** Crea un pedido por la API (primero pide el total real con totalEsperado 0 → 409 precio_cambio). */
async function crearPedidoApi(
  request: APIRequestContext,
  varianteId: string,
  contacto: { nombre: string; email: string; telefono: string },
  ip = IP,
): Promise<PedidoCreado> {
  const headers = { origin: ORIGEN, 'cf-connecting-ip': ip };
  const datos = {
    items: [{ varianteId, cantidad: 1 }],
    contacto,
    envio: { metodo: 'retiro_salinas' },
    metodoPago: 'transferencia',
    aceptaTerminos: true,
  };
  const previa = await request.post('/api/checkout', {
    headers,
    data: { ...datos, totalEsperado: 0, claveIdempotencia: randomUUID() },
  });
  expect(previa.status()).toBe(409);
  const { totales } = (await previa.json()) as { totales: { total: number } };
  const r = await request.post('/api/checkout', {
    headers,
    data: { ...datos, totalEsperado: totales.total, claveIdempotencia: randomUUID() },
  });
  expect(r.status(), await r.text()).toBe(201);
  return ((await r.json()) as { pedido: PedidoCreado }).pedido;
}

async function agregarDesdeFicha(page: Page, slug: string, color: string, talle: string) {
  await page.goto(`/producto/${slug}?color=${slugColor(color)}`);
  await page.locator(`[data-selector-variante] [data-opcion-talle="${talle}"]`).click();
  await page.locator('[data-selector-variante] [data-agregar]').click();
  await expect(page.getByRole('dialog', { name: /Tu carrito/ })).toBeVisible();
}

async function completarDatos(page: Page) {
  await page.getByLabel('Nombre y apellido').fill(DATOS.nombre);
  await page.getByLabel('Email', { exact: true }).fill(DATOS.email);
  await page.getByLabel('Celular').fill(DATOS.telefono);
}

test.beforeEach(async ({ page, context }) => {
  DATOS = contactoUnico('Ana Pérez');
  IP = ipUnica();
  await context.setExtraHTTPHeaders({ 'cf-connecting-ip': IP });
  await page.goto('/');
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
    localStorage.setItem('sg-aviso-privacidad', 'visto'); // el aviso de privacidad no tapa las barras fijas
  });
});

test('carrito: agregar, cambiar cantidad y barra de envío gratis', async ({ page }) => {
  const catalogo = await catalogoLocal();
  const { producto, variante } = varianteConStock(catalogo, 'chaqueta-rompevientos', 2);
  await agregarDesdeFicha(page, producto.slug, variante.color, variante.talle);

  const carrito = page.getByRole('dialog', { name: /Tu carrito/ });
  const linea = carrito.locator(`[data-linea-carrito="${variante.id}"]`);
  await expect(linea).toContainText(producto.nombre);
  await expect(linea).toContainText('$ 2.490');
  await expect(carrito).toContainText('Te faltan $ 1.010 para envío gratis');

  await linea.getByRole('button', { name: 'Sumar uno' }).click();
  await expect(linea).toContainText('$ 4.980');
  await expect(carrito).toContainText('¡Tenés envío gratis!');
  await expect(page.locator('[data-carrito-cantidad]')).toHaveText('2');

  // Persiste al recargar
  await page.reload();
  await expect(page.locator('[data-carrito-cantidad]')).toHaveText('2');
});

test('carrito: la promo 2 x $ 1.250 se aplica sola', async ({ page }) => {
  const catalogo = await catalogoLocal();
  const a = varianteConStock(catalogo, 'top-cruzado', 1);
  const b = varianteConStock(catalogo, 'top-espalda-abierta', 1);
  await agregarDesdeFicha(page, a.producto.slug, a.variante.color, a.variante.talle);
  await agregarDesdeFicha(page, b.producto.slug, b.variante.color, b.variante.talle);
  const carrito = page.getByRole('dialog', { name: /Tu carrito/ });
  // 890 + 950 = 1.840 → 1.250: ahorro 590
  await expect(carrito).toContainText('Promo 2 tops x $ 1.250');
  await expect(carrito).toContainText('−$ 590');
  await expect(carrito).toContainText('Total con tarjeta');
  await expect(carrito).toContainText('$ 1.250');
});

test('checkout: cambiar el método de pago cambia el total y muestra el ahorro', async ({ page }) => {
  const catalogo = await catalogoLocal();
  const { producto, variante } = varianteConStock(catalogo, 'calza-scrunch', 1);
  await agregarDesdeFicha(page, producto.slug, variante.color, variante.talle);
  await page.getByRole('link', { name: 'Iniciar compra' }).click();
  await expect(page).toHaveURL(/\/checkout$/);

  await page.getByLabel(/Retiro en Salinas/).check();

  await page.getByLabel(/Transferencia bancaria/).check();
  await expect(page.locator('[data-ahorro]')).toHaveText('Ahorrás $ 149 pagando con transferencia 🤎');
  const conTransferencia = page.locator('[data-confirmar]');
  await expect(conTransferencia).toContainText('$ 1.341');

  await page.getByLabel(/^Efectivo/).check();
  await expect(conTransferencia).toContainText('$ 1.341');
  await expect(page.locator('[data-ahorro]')).toContainText('pagando con efectivo');

  // Con agencia al interior no se puede pagar en efectivo
  await page.getByLabel(/Interior por agencia/).check();
  await expect(page.getByLabel(/^Efectivo/)).toBeDisabled();
  await expect(page.getByLabel(/^Efectivo/)).not.toBeChecked();
});

test('checkout: valida los datos antes de enviar', async ({ page }) => {
  const catalogo = await catalogoLocal();
  const { producto, variante } = varianteConStock(catalogo, 'top-basico', 1);
  await agregarDesdeFicha(page, producto.slug, variante.color, variante.talle);
  await page.goto('/checkout');
  await page.locator('[data-confirmar]').click();
  await expect(page.getByLabel('Nombre y apellido')).toBeFocused();
  await expect(page.locator('#error-nombre')).toHaveText('Escribí tu nombre y apellido');
  // Aviso visible junto al botón con lo que falta (antes parecía que "no hacía nada")
  await expect(page.getByRole('alert')).toContainText(/Falta completar \d+ datos/);
  await page.getByLabel('Celular').fill('123');
  await page.locator('[data-confirmar]').click();
  await expect(page.locator('#error-telefono')).toContainText('Revisá el teléfono');
});

test('compra con transferencia de punta a punta: datos bancarios, WhatsApp y comprobante', async ({ page, context }) => {
  const catalogo = await catalogoLocal();
  const { producto, variante } = varianteConStock(catalogo, 'calza-lisa-tiro-alto', 2);
  await agregarDesdeFicha(page, producto.slug, variante.color, variante.talle);
  await page.goto('/checkout');
  // #6: ninguna URL que pida el navegador lleva el token (ni la del primer GET de la confirmación).
  const urls: string[] = [];
  page.on('request', (r) => urls.push(r.url()));

  await completarDatos(page);
  await page.getByLabel(/Entrega en Montevideo/).check();
  await page.getByLabel('Dirección en Montevideo').fill('Av. 18 de Julio 1234 apto 5');
  await page.getByLabel(/Transferencia bancaria/).check();
  // M1: antes de confirmar, el checkout explica el plazo (settings, vía la config pública).
  await expect(page.locator('[data-plazo-checkout]')).toHaveText(
    `Te reservamos el pedido ${String(PLAZOS.transferenciaInicial)} h para que transfieras y subas el comprobante. Cuando lo subas, te lo guardamos ${String(PLAZOS.conComprobante)} h más mientras lo confirmamos. No necesitás crear una cuenta.`,
  );
  await page.getByLabel(/Acepto los/).check();
  // 1.390 → 1.251 con transferencia + 250 de envío = 1.501
  await expect(page.locator('[data-confirmar]')).toContainText('$ 1.501');
  await page.locator('[data-confirmar]').click();

  // #6: la respuesta del checkout deja la cookie HttpOnly y el navegador va a la URL SIN token.
  await expect(page).toHaveURL(/\/pedido\/SG-\d{6}$/);
  const confirmacion = page.locator('[data-confirmacion]');
  await expect(confirmacion).toContainText('¡Gracias, Ana!');
  const numeroPedido = Number(((await confirmacion.getAttribute('data-numero')) ?? '').slice(3));
  const cookie = (await context.cookies()).find((c) => c.name === `sg_pedido_${String(numeroPedido)}`);
  expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: `/pedido/SG-${String(numeroPedido).padStart(6, '0')}` });
  expect(urls.filter((u) => u.includes(cookie!.value) || /[?&]t=/.test(u))).toEqual([]);
  expect(urls.some((u) => u.endsWith(`/pedido/SG-${String(numeroPedido).padStart(6, '0')}`))).toBe(true);
  await expect(confirmacion.locator('[data-total]')).toHaveText('$ 1.501');
  const datos = confirmacion.locator('[data-datos-bancarios]');
  await expect(datos).toContainText('Número de cuenta');
  await expect(datos).toContainText('Pesos uruguayos');

  const numero = (await confirmacion.getAttribute('data-numero'))!;
  const href = (await page.locator('[data-whatsapp-comprobante]').getAttribute('href'))!;
  const url = new URL(href);
  expect(url.hostname).toBe('wa.me');
  const texto = url.searchParams.get('text')!;
  expect(texto).toContain(numero);
  expect(texto).toContain('Ana Pérez');
  expect(texto).toContain('$ 1.501');

  // El carrito quedó vacío
  await expect(page.locator('[data-carrito-cantidad]')).toBeHidden();

  // El stock quedó reservado en la base
  const [fila] = await sqlLocal<{ stock_reservado: number }>(
    `select stock_reservado from public.product_variants where id = '${variante.id}'`,
  );
  expect(fila!.stock_reservado).toBeGreaterThanOrEqual(1);

  // M1: plazo inicial de 12 h (settings.horas_reserva_transferencia_inicial) y aviso de la extensión.
  const reserva = async () =>
    (
      await sqlLocal<{ desde_creacion: number; desde_ahora: number; vence: string }>(
        `select round(extract(epoch from reserva_vence_at - created_at) / 3600)::int as desde_creacion,
                round(extract(epoch from reserva_vence_at - now()) / 3600)::int as desde_ahora,
                reserva_vence_at as vence
         from public.orders where numero = ${String(numeroPedido)}`,
      )
    )[0]!;
  const inicial = await reserva();
  expect(inicial.desde_creacion).toBe(PLAZOS.transferenciaInicial);
  const plazo = confirmacion.locator('[data-plazo-reserva]');
  await expect(plazo).toHaveText(
    `Tenés hasta el ${formatearVencimiento(inicial.vence)} para transferir y subir el comprobante. Cuando lo subas, te guardamos el pedido ${String(PLAZOS.conComprobante)} h más mientras lo confirmamos.`,
  );
  await expect(confirmacion.locator('[data-reserva-extendida]')).toHaveCount(0);

  // Subir comprobante (PDF mínimo válido)
  await page.locator('#archivo-comprobante').setInputFiles({
    name: 'comprobante.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF'),
  });
  await page.getByRole('button', { name: 'Subir comprobante' }).click();
  await expect(page.locator('[data-comprobante-ok]')).toBeVisible();

  // M1: al subirlo, la reserva pasa a 48 h desde la subida y la página lo muestra sin recargar.
  const extendida = confirmacion.locator('[data-reserva-extendida]');
  await expect(extendida).toBeVisible();
  await expect(plazo).toHaveCount(0);
  const nueva = await reserva();
  expect(nueva.desde_ahora).toBe(PLAZOS.conComprobante);
  // (El script de la página formatea con el Intl del navegador.)
  const fechaNavegador = await page.evaluate(
    (iso) =>
      new Intl.DateTimeFormat('es-UY', {
        timeZone: 'America/Montevideo',
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        hour: '2-digit',
        minute: '2-digit',
      }).format(new Date(iso)),
    nueva.vence,
  );
  await expect(extendida).toHaveText(
    `Ya tenemos tu comprobante: te guardamos el pedido hasta el ${fechaNavegador} mientras confirmamos el pago.`,
  );
  // Al volver a la página, el servidor muestra lo mismo.
  await page.reload();
  await expect(confirmacion.locator('[data-reserva-extendida]')).toHaveText(
    `Ya tenemos tu comprobante: te guardamos el pedido hasta el ${formatearVencimiento(nueva.vence)} mientras confirmamos el pago.`,
  );

  // N1: "reemplazar" el comprobante NO vuelve a extender la reserva (un PDF falso no la estira).
  await page.locator('#archivo-comprobante').setInputFiles({
    name: 'otro.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4\n2 0 obj<<>>endobj\ntrailer<<>>\n%%EOF'),
  });
  await page.getByRole('button', { name: 'Reemplazar comprobante' }).click();
  await expect(page.locator('[data-estado-comprobante]')).toHaveText('¡Listo! Ya tenemos tu comprobante.');
  expect((await reserva()).vence).toBe(nueva.vence);
  await expect(confirmacion.locator('[data-reserva-extendida]')).toHaveText(
    `Ya tenemos tu comprobante: te guardamos el pedido hasta el ${fechaNavegador} mientras confirmamos el pago.`,
  );

  // Accesibilidad de la confirmación
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);
});

test('#6: la API deja la cookie del pedido y urlConfirmacion no lleva el token', async ({ page, browser }) => {
  const catalogo = await catalogoLocal();
  const { variante } = varianteConStock(catalogo, 'campera-polar', 3);
  // page.request comparte las cookies con el navegador de este test.
  const pedido = await crearPedidoApi(page.request, variante.id, contactoUnico());
  expect(pedido.urlConfirmacion).toBe(`/pedido/${pedido.numero}`);
  const respuesta = await page.goto(pedido.urlConfirmacion);
  expect(respuesta?.status()).toBe(200);
  await expect(page.locator('[data-confirmacion]')).toHaveAttribute('data-numero', pedido.numero);
  // Otro dispositivo, sin la cookie ni el link: 404 y ningún dato del pedido.
  const otro = await browser.newContext({ extraHTTPHeaders: { 'cf-connecting-ip': ipUnica() } });
  try {
    const pagina = await otro.newPage();
    expect((await pagina.goto(`/pedido/${pedido.numero}`))?.status()).toBe(404);
    await expect(pagina.locator('[data-error-apertura]')).toBeVisible();
    await expect(pagina.locator('[data-confirmacion], [data-total], [data-datos-bancarios]')).toHaveCount(0);
  } finally {
    await otro.close();
  }
});

test('#6: el link del email (#t=…) entra sin mandar el token en ninguna URL y deja la URL limpia', async ({ page, browser }) => {
  const catalogo = await catalogoLocal();
  const { variante } = varianteConStock(catalogo, 'campera-polar', 3);
  const pedido = await crearPedidoApi(page.request, variante.id, contactoUnico());
  const numero = Number(pedido.numero.slice(3));

  // Otro dispositivo (contexto nuevo, sin cookies) abre el link del email.
  const otro = await browser.newContext({ extraHTTPHeaders: { 'cf-connecting-ip': ipUnica() } });
  try {
    const pagina = await otro.newPage();
    const pedidos: { url: string; metodo: string; cuerpo: string | null }[] = [];
    pagina.on('request', (r) => pedidos.push({ url: r.url(), metodo: r.method(), cuerpo: r.postData() }));
    // 'commit': el script canjea el token y navega a la URL limpia, quizás antes del load de la primera.
    const primera = await pagina.goto(`/pedido/${pedido.numero}#t=${pedido.token}`, { waitUntil: 'commit' });
    // El servidor no ve el fragmento: responde la pantalla mínima (404) y el script canjea el token.
    expect(primera?.status()).toBe(404);
    await expect(pagina.locator('[data-confirmacion]')).toHaveAttribute('data-numero', pedido.numero);
    expect(pagina.url()).toBe(`${ORIGEN}/pedido/${pedido.numero}`);
    expect(await pagina.evaluate(() => location.hash)).toBe('');

    // El token viajó SOLO en el cuerpo del POST /sesion (mismo origen), nunca en una URL.
    expect(pedidos.filter((p) => p.url.includes(pedido.token))).toEqual([]);
    const sesion = pedidos.filter((p) => p.url.endsWith(`/pedido/${pedido.numero}/sesion`));
    expect(sesion).toHaveLength(1);
    expect(sesion[0]).toMatchObject({ metodo: 'POST' });
    expect(JSON.parse(sesion[0]!.cuerpo ?? '{}')).toEqual({ token: pedido.token });
    // El token no queda en el HTML (la subida del comprobante y la cancelación usan la cookie).
    expect(await pagina.content()).not.toContain(pedido.token);

    const cookie = (await otro.cookies()).find((c) => c.name === `sg_pedido_${String(numero)}`);
    expect(cookie).toMatchObject({
      value: pedido.token,
      httpOnly: true,
      sameSite: 'Lax',
      path: `/pedido/${pedido.numero}`,
      secure: false, // http://localhost; en producción va con Secure
    });
    const dias = (cookie!.expires * 1000 - Date.now()) / 86_400_000;
    expect(dias).toBeGreaterThan(29);
    expect(dias).toBeLessThanOrEqual(30);

    // Recargar sigue mostrando el pedido; JavaScript no ve la cookie.
    expect((await pagina.reload())?.status()).toBe(200);
    expect(await pagina.evaluate(() => document.cookie)).not.toContain('sg_pedido_');
    // La sesión exige el mismo Origin.
    const cruzado = await otro.request.post(`/pedido/${pedido.numero}/sesion`, {
      headers: { origin: 'https://malo.example', 'content-type': 'application/json' },
      data: { token: pedido.token },
    });
    expect(cruzado.status()).toBe(403);
  } finally {
    await otro.close();
  }
});

test('#6: los links viejos con ?t= siguen andando (303 a la URL limpia + cookie)', async ({ page, browser }) => {
  const catalogo = await catalogoLocal();
  const { variante } = varianteConStock(catalogo, 'campera-polar', 3);
  const pedido = await crearPedidoApi(page.request, variante.id, contactoUnico());
  const otro = await browser.newContext({ extraHTTPHeaders: { 'cf-connecting-ip': ipUnica() } });
  try {
    const pagina = await otro.newPage();
    const respuesta = await pagina.goto(`/pedido/${pedido.numero}?t=${pedido.token}`);
    expect(respuesta?.status()).toBe(200);
    expect(pagina.url()).toBe(`${ORIGEN}/pedido/${pedido.numero}`);
    const redireccion = respuesta?.request().redirectedFrom();
    expect(redireccion?.url()).toContain(`?t=${pedido.token}`);
    expect((await redireccion?.response())?.status()).toBe(303);
    await expect(pagina.locator('[data-confirmacion]')).toHaveAttribute('data-numero', pedido.numero);
  } finally {
    await otro.close();
  }
});

test('#6: con un token falso (en el fragmento o en ?t=) no se ve ningún dato del pedido', async ({ page, browser }) => {
  const catalogo = await catalogoLocal();
  const { variante } = varianteConStock(catalogo, 'campera-polar', 3);
  const pedido = await crearPedidoApi(page.request, variante.id, contactoUnico());
  const otro = await browser.newContext({ extraHTTPHeaders: { 'cf-connecting-ip': ipUnica() } });
  try {
    const pagina = await otro.newPage();
    const falso = 'A'.repeat(43);
    for (const url of [`/pedido/${pedido.numero}#t=${falso}`, `/pedido/${pedido.numero}#t=falso`, `/pedido/${pedido.numero}`]) {
      // (Pasando por otra página: si solo cambia el fragmento, el navegador no recarga.)
      await pagina.goto('/');
      expect((await pagina.goto(url))?.status()).toBe(404);
      await expect(pagina.locator('[data-error-apertura]')).toBeVisible();
      await expect(pagina.locator('[data-error-apertura]')).toContainText('No pudimos abrir tu pedido');
      await expect(pagina.locator('[data-confirmacion], [data-total], [data-datos-bancarios]')).toHaveCount(0);
      expect(await pagina.evaluate(() => location.hash)).toBe('');
    }
    expect((await otro.cookies()).filter((c) => c.name.startsWith('sg_pedido_'))).toEqual([]);
    expect((await pagina.goto(`/pedido/${pedido.numero}?t=${falso}`))?.status()).toBe(404);
  } finally {
    await otro.close();
  }
});

test('#2: "¿No hiciste este pedido? Cancelalo" desde el link del email libera la reserva', async ({
  page,
  browser,
  playwright,
}) => {
  const catalogo = await catalogoLocal();
  // Un producto por proyecto (mobile y desktop corren a la vez sobre la misma base y se mide la reserva).
  const slug = test.info().project.name === 'mobile' ? 'chaqueta-rompevientos' : 'enterizo-deportivo';
  const { variante } = varianteConStock(catalogo, slug, 2);
  const reservado = async () =>
    (await sqlLocal<{ r: number }>(`select stock_reservado as r from public.product_variants where id = '${variante.id}'`))[0]!.r;
  const antes = await reservado();
  const pedido = await crearPedidoApi(page.request, variante.id, contactoUnico());
  expect(await reservado()).toBe(antes + 1);

  const otro = await browser.newContext({ extraHTTPHeaders: { 'cf-connecting-ip': ipUnica() } });
  try {
    const pagina = await otro.newPage();
    // El link de cancelar del email: abre el pedido con la confirmación desplegada.
    await pagina.goto(`/pedido/${pedido.numero}#t=${pedido.token}&cancelar=1`, { waitUntil: 'commit' });
    const confirmar = pagina.getByRole('button', { name: 'Sí, cancelar el pedido' });
    await expect(confirmar).toBeVisible();
    await expect(confirmar).toBeFocused();
    expect(pagina.url()).toBe(`${ORIGEN}/pedido/${pedido.numero}`);
    // Sin Origin del sitio no se puede cancelar (CSRF), aunque viaje la cookie.
    const cruzado = await otro.request.post(`/pedido/${pedido.numero}/cancelar`, {
      headers: { origin: 'https://malo.example' },
      form: { confirmar: '1' },
    });
    expect(cruzado.status()).toBe(403);
    // Sin confirmar: 400. Sin la cookie ni el token (otro navegador): 404, no dice si el pedido existe.
    const sinConfirmar = await otro.request.post(`/pedido/${pedido.numero}/cancelar`, {
      headers: { origin: ORIGEN },
      form: { otra: 'cosa' },
      maxRedirects: 0,
    });
    expect(sinConfirmar.status()).toBe(400);
    const ajeno = await playwright.request.newContext({ baseURL: ORIGEN });
    try {
      const r = await ajeno.post(`/pedido/${pedido.numero}/cancelar`, {
        headers: { origin: ORIGEN },
        form: { confirmar: '1', token: 'A'.repeat(43) },
        maxRedirects: 0,
      });
      expect(r.status()).toBe(404);
    } finally {
      await ajeno.dispose();
    }
    expect(await reservado()).toBe(antes + 1);

    await confirmar.click();
    await expect(pagina).toHaveURL(new RegExp(`/pedido/${pedido.numero}\\?cancelacion=ok$`));
    await expect(pagina.locator('[data-aviso-cancelacion="ok"]')).toContainText('cancelamos el pedido');
    await expect(pagina.locator('[data-estado]')).toHaveText('Cancelado');
    await expect(pagina.locator('[data-cancelar-pedido]')).toHaveCount(0);
    expect(await reservado()).toBe(antes);
    const [evento] = await sqlLocal<{ actor: string }>(
      `select e.actor from public.order_events e join public.orders o on o.id = e.order_id
       where o.numero = ${String(Number(pedido.numero.slice(3)))} order by e.id desc limit 1`,
    );
    expect(evento!.actor).toBe('cliente');
  } finally {
    await otro.close();
  }
});

test('A1: la misma variante repetida (o más de 20 prendas) se rechaza con 400 items', async ({ page }) => {
  const catalogo = await catalogoLocal();
  const { variante } = varianteConStock(catalogo, 'top-basico', 1);
  const otra = catalogo.productos.find((p) => p.slug === 'short-running')!.variantes[0]!;
  const tercera = catalogo.productos.find((p) => p.slug === 'calza-capri')!.variantes[0]!;
  const pedir = (items: { varianteId: string; cantidad: number }[]) =>
    page.request.post('/api/checkout', {
      headers: { origin: ORIGEN, 'cf-connecting-ip': IP },
      data: {
        items,
        contacto: contactoUnico(),
        envio: { metodo: 'retiro_salinas' },
        metodoPago: 'transferencia',
        aceptaTerminos: true,
        totalEsperado: 0,
        claveIdempotencia: randomUUID(),
      },
    });
  // Antes: 30 líneas × 10 de la misma variante reservaban 300 unidades.
  const repetida = await pedir(Array.from({ length: 3 }, () => ({ varianteId: variante.id, cantidad: 10 })));
  expect(repetida.status()).toBe(400);
  expect(await repetida.json()).toEqual({
    ok: false,
    error: 'validacion',
    campos: { items: 'Hay productos repetidos en tu carrito. Recargá la página y probá de nuevo.' },
  });
  const demasiadas = await pedir([
    { varianteId: variante.id, cantidad: 10 },
    { varianteId: otra.id, cantidad: 10 },
    { varianteId: tercera.id, cantidad: 1 },
  ]);
  expect(demasiadas.status()).toBe(400);
  expect(((await demasiadas.json()) as { campos: { items: string } }).campos.items).toMatch(/hasta 20 prendas/);
  const [fila] = await sqlLocal<{ r: number }>(
    `select stock_reservado as r from public.product_variants where id = '${variante.id}'`,
  );
  expect(fila!.r).toBe(0);
});

test('M5: un cuerpo de más de 32 KB se corta con 413', async ({ page }) => {
  const r = await page.request.post('/api/checkout', {
    headers: { origin: ORIGEN, 'cf-connecting-ip': IP, 'content-type': 'application/json' },
    data: JSON.stringify({ relleno: 'x'.repeat(40 * 1024) }),
  });
  expect(r.status()).toBe(413);
});

test('#1: con 4 pedidos esperando el pago desde la misma conexión (/64), el quinto avisa que escriba por WhatsApp', async ({
  page,
  playwright,
}) => {
  const catalogo = await catalogoLocal();
  const { variante } = varianteConStock(catalogo, 'short-running', 5);
  // Otro contexto de API (sin las cookies del navegador), desde otras direcciones del mismo /64.
  const api = await playwright.request.newContext({ baseURL: ORIGEN });
  try {
    for (let i = 0; i < 4; i++) await crearPedidoApi(api, variante.id, contactoUnico(), mismaConexion(IP, i));
  } finally {
    await api.dispose();
  }
  const { producto, variante: otra } = varianteConStock(catalogo, 'top-cruzado', 2);
  await agregarDesdeFicha(page, producto.slug, otra.color, otra.talle);
  await page.goto('/checkout');
  await completarDatos(page);
  await page.getByLabel(/Retiro en Salinas/).check();
  await page.getByLabel(/Transferencia bancaria/).check();
  await page.getByLabel(/Acepto los/).check();
  await page.locator('[data-confirmar]').click();

  const aviso = page.locator('[data-aviso-pendientes]');
  await expect(aviso).toContainText(
    'Hay varios pedidos esperando el pago desde tu conexión. Escribinos por WhatsApp si necesitás ayuda 🤎',
  );
  await expect(aviso.getByRole('link', { name: /WhatsApp/ })).toHaveAttribute('href', /^https:\/\/wa\.me\/\d+$/);
  await expect(page).toHaveURL(/\/checkout$/);
  const [fila] = await sqlLocal<{ n: number }>(
    `select count(*)::int as n from public.orders where lower(email::text) = '${DATOS.email}'`,
  );
  expect(fila!.n).toBe(0);
});

test('#2: los pedidos pendientes con el MISMO email (desde otras conexiones) no bloquean a la clienta', async ({
  page,
  playwright,
}) => {
  const catalogo = await catalogoLocal();
  const { variante } = varianteConStock(catalogo, 'short-running', 4);
  const api = await playwright.request.newContext({ baseURL: ORIGEN });
  try {
    for (let i = 0; i < 3; i++) await crearPedidoApi(api, variante.id, { ...contactoUnico(), email: DATOS.email }, ipUnica());
  } finally {
    await api.dispose();
  }
  const { producto, variante: otra } = varianteConStock(catalogo, 'top-cruzado', 2);
  await agregarDesdeFicha(page, producto.slug, otra.color, otra.talle);
  await page.goto('/checkout');
  await completarDatos(page);
  await page.getByLabel(/Retiro en Salinas/).check();
  await page.getByLabel(/Transferencia bancaria/).check();
  await page.getByLabel(/Acepto los/).check();
  await page.locator('[data-confirmar]').click();
  await expect(page).toHaveURL(/\/pedido\/SG-\d{6}$/);
  // Se creó igual, marcado para revisar (reserva de revisar: 12 h, como la inicial de transferencia).
  const filas = await sqlLocal<{ horas: number; revisar: boolean }>(
    `select round(extract(epoch from o.reserva_vence_at - o.created_at) / 3600)::int as horas,
            exists (select 1 from public.order_events e where e.order_id = o.id and e.nota like 'revisar:%') as revisar
     from public.orders o where lower(o.email::text) = '${DATOS.email}' order by o.numero`,
  );
  const corta = Math.min(PLAZOS.transferenciaInicial, PLAZOS.revisarContacto);
  expect(filas).toEqual([
    { horas: PLAZOS.transferenciaInicial, revisar: false },
    { horas: PLAZOS.transferenciaInicial, revisar: false },
    { horas: PLAZOS.transferenciaInicial, revisar: false },
    { horas: corta, revisar: true },
  ]);
});

test('N2: con el contador GLOBAL de cupones pasado, el cupón se valida al confirmar y el pedido sale con el descuento', async ({ page }) => {
  // Como si hubiera habido miles de validaciones fallidas en la última hora (fuerza bruta repartida).
  // El contador es GLOBAL (lo comparten mobile y desktop, que corren en paralelo): no se borra al terminar
  // (si uno lo borrara, el otro vería la vista previa normal). La base se resetea en cada corrida
  // (tests/e2e/preparar.ts) y ningún otro test e2e usa la vista previa de cupones.
  const hora = `to_timestamp(floor(extract(epoch from now()) / 3600) * 3600)`;
  await sqlLocal(
    `insert into public.rate_limits (clave, ventana_inicio, contador) values ('cupon-fallidos:global', ${hora}, 100000)
     on conflict (clave, ventana_inicio) do update set contador = 100000`,
  );
  const catalogo = await catalogoLocal();
  // $ 2.490: llega a la compra mínima de BIENVENIDA10 (10%, mínimo $ 2.000).
  const { producto, variante } = varianteConStock(catalogo, 'chaqueta-rompevientos', 1);
  await agregarDesdeFicha(page, producto.slug, variante.color, variante.talle);
  const carrito = page.getByRole('dialog', { name: /Tu carrito/ });
  await carrito.getByLabel('Cupón de descuento').fill('bienvenida10');
  const validacion = page.waitForResponse('**/api/cupones/validar');
  await carrito.getByRole('button', { name: 'Aplicar' }).click();
  expect((await validacion).status()).toBe(429);
  // (El cuerpo, pedido aparte: es el 429 GLOBAL, distinto del de la conexión.)
  const directo = await page.request.post('/api/cupones/validar', {
    headers: { origin: ORIGEN, 'cf-connecting-ip': IP },
    data: { codigo: 'BIENVENIDA10' },
  });
  expect(directo.status()).toBe(429);
  expect(await directo.json()).toMatchObject({ ok: false, error: 'limite_global' });
  // La vista previa no lo pudo validar: queda guardado "para validar al confirmar" (no se pierde).
  const alConfirmar = carrito.locator('[data-cupon-al-confirmar]');
  await expect(alConfirmar).toContainText('BIENVENIDA10');
  await expect(alConfirmar).toContainText('No pudimos verificar el cupón ahora; lo aplicamos al confirmar si es válido');
  // M1 (c): todo 429 deja una salida por WhatsApp.
  await expect(alConfirmar.getByRole('link', { name: /WhatsApp/ })).toHaveAttribute('href', /^https:\/\/wa\.me\/\d+$/);
  expect(((await directo.json()) as { whatsapp?: string }).whatsapp).toMatch(/^https:\/\/wa\.me\/\d+$/);

  await page.goto('/checkout');
  await expect(page.locator('[data-aviso-cupon-al-confirmar]')).toContainText('lo aplicamos al confirmar si es válido');
  await completarDatos(page);
  await page.getByLabel(/Retiro en Salinas/).check();
  await page.getByLabel(/Transferencia bancaria/).check();
  await page.getByLabel(/Acepto los/).check();
  // El total que se ve (y que va como totalEsperado) todavía es SIN el cupón.
  await expect(page.locator('[data-confirmar]')).toContainText('$ 2.241');
  const solicitudes: { cupon?: string; totalEsperado: number }[] = [];
  page.on('request', (q) => {
    if (q.url().endsWith('/api/checkout')) solicitudes.push(q.postDataJSON() as { cupon?: string; totalEsperado: number });
  });
  await page.locator('[data-confirmar]').click();

  // El servidor lo validó (409 precio_cambio con el total nuevo): la página lo muestra con el descuento.
  const aviso = page.locator('[data-aviso-cupon-aplicado]');
  await expect(aviso).toContainText('Aplicamos tu cupón BIENVENIDA10');
  const totalNuevo = (await aviso.locator('[data-total-nuevo]').textContent())!;
  expect(totalNuevo).not.toBe('$ 2.241');
  await expect(page.locator('[data-confirmar]')).toContainText(totalNuevo);
  await expect(page.locator('[data-checkout] [data-resumen-totales]').first()).toContainText('Cupón BIENVENIDA10');
  await expect(page.locator('[data-aviso-cupon-al-confirmar]')).toHaveCount(0);
  await page.locator('[data-confirmar]').click();

  await expect(page).toHaveURL(/\/pedido\/SG-\d{6}$/);
  await expect(page.locator('[data-confirmacion] [data-total]')).toHaveText(totalNuevo);
  expect(solicitudes.map((x) => x.cupon)).toEqual(['BIENVENIDA10', 'BIENVENIDA10']);
  expect(solicitudes[0]!.totalEsperado).toBe(2241);
  const [fila] = await sqlLocal<{ descuento_cupon: number; total: number }>(
    `select descuento_cupon, total from public.orders where lower(email::text) = '${DATOS.email}'`,
  );
  expect(fila!.descuento_cupon).toBeGreaterThan(0);
  expect(fila!.total).toBe(solicitudes[1]!.totalEsperado);
});

test('B6: si se pierde la respuesta, el reintento usa la misma clave y NO crea otro pedido', async ({ page }) => {
  const catalogo = await catalogoLocal();
  const { producto, variante } = varianteConStock(catalogo, 'calza-capri', 3);
  await agregarDesdeFicha(page, producto.slug, variante.color, variante.talle);
  await page.goto('/checkout');
  await completarDatos(page);
  await page.getByLabel(/Retiro en Salinas/).check();
  await page.getByLabel(/Transferencia bancaria/).check();
  await page.getByLabel(/Acepto los/).check();

  const claves: string[] = [];
  await page.route('**/api/checkout', async (route) => {
    claves.push((route.request().postDataJSON() as { claveIdempotencia: string }).claveIdempotencia);
    if (claves.length === 1) {
      await route.fetch(); // el pedido SÍ se crea en el servidor…
      await route.abort('failed'); // …pero la respuesta nunca llega al navegador
    } else {
      await route.continue();
    }
  });
  await page.locator('[data-confirmar]').click();
  await expect(page.locator('[data-checkout] [role="alert"]')).toContainText('No pudimos conectarnos');
  await page.locator('[data-confirmar]').click();

  await expect(page).toHaveURL(/\/pedido\/SG-\d{6}$/);
  expect(claves).toHaveLength(2);
  expect(claves[1]).toBe(claves[0]);
  const [fila] = await sqlLocal<{ n: number }>(
    `select count(*)::int as n from public.orders where lower(email::text) = '${DATOS.email}'`,
  );
  expect(fila!.n).toBe(1);
  // Con la respuesta definitiva, la clave del intento se descarta.
  expect(await page.evaluate(() => sessionStorage.getItem('sg-checkout-intento-v1'))).toBeNull();
});

test('B1: si Turnstile no verificó, el navegador reintenta con la MISMA clave (no duplica el pedido)', async ({ page }) => {
  const catalogo = await catalogoLocal();
  const { producto, variante } = varianteConStock(catalogo, 'calza-capri', 3);
  await agregarDesdeFicha(page, producto.slug, variante.color, variante.talle);
  await page.goto('/checkout');
  await completarDatos(page);
  await page.getByLabel(/Retiro en Salinas/).check();
  await page.getByLabel(/Transferencia bancaria/).check();
  await page.getByLabel(/Acepto los/).check();

  const claves: string[] = [];
  const motivo = 'No pudimos verificar que sos una persona. Esperá a que termine la verificación y probá de nuevo.';
  await page.route('**/api/checkout', async (route) => {
    claves.push((route.request().postDataJSON() as { claveIdempotencia: string }).claveIdempotencia);
    if (claves.length === 1) {
      // (En e2e no hay Turnstile: se simula la respuesta del servidor.)
      await route.fulfill({ status: 400, json: { ok: false, error: 'turnstile', motivo } });
    } else {
      await route.continue();
    }
  });
  await page.locator('[data-confirmar]').click();
  await expect(page.locator('[data-checkout] [role="alert"]')).toHaveText(motivo);
  // Se guarda { clave, firma del contenido }: la misma compra reusa la clave.
  const guardada = await page.evaluate(() => JSON.parse(sessionStorage.getItem('sg-checkout-intento-v1') ?? 'null') as { clave: string } | null);
  expect(guardada?.clave).toBe(claves[0]);
  await page.locator('[data-confirmar]').click();
  await expect(page).toHaveURL(/\/pedido\/SG-\d{6}$/);
  expect(claves).toHaveLength(2);
  expect(claves[1]).toBe(claves[0]);
  const [fila] = await sqlLocal<{ n: number }>(
    `select count(*)::int as n from public.orders where lower(email::text) = '${DATOS.email}'`,
  );
  expect(fila!.n).toBe(1);
});

test('M2: si el talle está retenido por pedidos sin pagar, el aviso lo explica y ofrece WhatsApp', async ({ page }) => {
  const catalogo = await catalogoLocal();
  const { producto, variante } = varianteConStock(catalogo, 'top-cruzado', 1);
  await agregarDesdeFicha(page, producto.slug, variante.color, variante.talle);
  await page.goto('/checkout');
  await completarDatos(page);
  await page.getByLabel(/Retiro en Salinas/).check();
  await page.getByLabel(/Transferencia bancaria/).check();
  await page.getByLabel(/Acepto los/).check();
  const motivo = 'Ese talle está reservado por otras compras. Probá en unas horas o escribinos por WhatsApp 🤎';
  // (El tope vive en settings y lo prueban los tests de base; acá, la respuesta del servidor simulada.)
  await page.route('**/api/checkout', (route) =>
    route.fulfill({ status: 409, json: { ok: false, error: 'stock', variantes: [{ varianteId: variante.id, disponible: 0 }], motivo } }),
  );
  await page.locator('[data-confirmar]').click();
  const aviso = page.locator('[data-aviso-talle-reservado]');
  await expect(aviso).toContainText(motivo);
  await expect(aviso.getByRole('link', { name: /WhatsApp/ })).toHaveAttribute('href', /^https:\/\/wa\.me\/\d+$/);
});

/** Llena el rate limit de la conexión individual de un endpoint de /pedido/ con POSTs basura (404, sin token). */
async function llenarLimitePedido(request: APIRequestContext, ruta: 'sesion' | 'cancelar' | 'comprobante', veces: number) {
  for (let i = 0; i < veces; i++) {
    const r =
      ruta === 'sesion'
        ? await request.post('/pedido/SG-000001/sesion', { headers: { origin: ORIGEN }, data: { token: 'A'.repeat(43) } })
        : ruta === 'cancelar'
          ? await request.post('/pedido/SG-000001/cancelar', { headers: { origin: ORIGEN }, form: { confirmar: '1' }, maxRedirects: 0 })
          : await request.post('/pedido/SG-000001/comprobante', { headers: { origin: ORIGEN }, multipart: { otra: 'cosa' } });
    expect(r.status()).toBe(404);
  }
}

test('M1 (c): con muchos intentos (429), el checkout ofrece WhatsApp', async ({ page }) => {
  const catalogo = await catalogoLocal();
  const { producto, variante } = varianteConStock(catalogo, 'top-cruzado', 1);
  // Los intentos que permite un /64 (409 por el total viejo: no crean nada), desde la conexión de este test.
  for (let i = 0; i < LIMITES_IP.checkout.max['v6-64']; i++) {
    const r = await page.request.post('/api/checkout', {
      headers: { origin: ORIGEN },
      data: {
        items: [{ varianteId: variante.id, cantidad: 1 }],
        contacto: contactoUnico(),
        envio: { metodo: 'retiro_salinas' },
        metodoPago: 'transferencia',
        aceptaTerminos: true,
        totalEsperado: 0,
        claveIdempotencia: randomUUID(),
      },
    });
    expect(r.status()).toBe(409);
  }
  await agregarDesdeFicha(page, producto.slug, variante.color, variante.talle);
  await page.goto('/checkout');
  await completarDatos(page);
  await page.getByLabel(/Retiro en Salinas/).check();
  await page.getByLabel(/Transferencia bancaria/).check();
  await page.getByLabel(/Acepto los/).check();
  const respuesta = page.waitForResponse('**/api/checkout');
  await page.locator('[data-confirmar]').click();
  const r = await respuesta;
  expect(r.status()).toBe(429);
  expect(await r.json()).toMatchObject({ ok: false, error: 'limite', whatsapp: expect.stringMatching(/^https:\/\/wa\.me\/\d+$/) });
  const aviso = page.locator('[data-aviso-limite]');
  await expect(aviso).toContainText('Hiciste muchos intentos seguidos');
  await expect(aviso.getByRole('link', { name: /WhatsApp/ })).toHaveAttribute('href', /^https:\/\/wa\.me\/\d+$/);
});

test('M1 (c): subir el comprobante con muchos intentos (429) muestra el link de WhatsApp', async ({ page }) => {
  const catalogo = await catalogoLocal();
  const { variante } = varianteConStock(catalogo, 'campera-polar', 2);
  const pedido = await crearPedidoApi(page.request, variante.id, contactoUnico());
  await page.goto(pedido.urlConfirmacion);
  await llenarLimitePedido(page.request, 'comprobante', LIMITES_IP.comprobante.max['v6-64']);
  await page.locator('#archivo-comprobante').setInputFiles({ name: 'comprobante.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF') });
  await page.locator('[data-boton-comprobante]').click();
  const estado = page.locator('[data-estado-comprobante]');
  await expect(estado).toContainText('Hiciste muchos intentos');
  await expect(estado.getByRole('link', { name: 'Escribinos por WhatsApp' })).toHaveAttribute('href', /^https:\/\/wa\.me\/\d+$/);
  expect(await sqlLocal(`select 1 from public.orders where numero = ${String(Number(pedido.numero.slice(3)))} and comprobante_path is not null`)).toEqual([]);
});

test('M1 (c): abrir el link del pedido con muchos intentos (429) ofrece WhatsApp', async ({ page, browser }) => {
  const catalogo = await catalogoLocal();
  const { variante } = varianteConStock(catalogo, 'campera-polar', 2);
  const pedido = await crearPedidoApi(page.request, variante.id, contactoUnico());
  const ip = ipUnica();
  const otro = await browser.newContext({ extraHTTPHeaders: { 'cf-connecting-ip': ip } });
  try {
    await llenarLimitePedido(otro.request, 'sesion', LIMITES_IP.sesion.max['v6-64']);
    const pagina = await otro.newPage();
    await pagina.goto(`/pedido/${pedido.numero}#t=${pedido.token}`, { waitUntil: 'commit' });
    const error = pagina.locator('[data-error-apertura]');
    await expect(error).toBeVisible();
    await expect(error).toContainText('Hiciste muchos intentos');
    await expect(error.getByRole('link', { name: /WhatsApp/ })).toHaveAttribute('href', /^https:\/\/wa\.me\/\d+$/);
  } finally {
    await otro.close();
  }
});

test('M1 (c): cancelar con muchos intentos (429) responde una página con el link de WhatsApp (sin JavaScript)', async ({ page }) => {
  const catalogo = await catalogoLocal();
  const { variante } = varianteConStock(catalogo, 'campera-polar', 2);
  const pedido = await crearPedidoApi(page.request, variante.id, contactoUnico());
  await page.goto(pedido.urlConfirmacion);
  await llenarLimitePedido(page.request, 'cancelar', LIMITES_IP.cancelar.max['v6-64']);
  await page.locator('[data-detalle-cancelar] summary').click();
  const respuesta = page.waitForResponse(`**/pedido/${pedido.numero}/cancelar`);
  await page.getByRole('button', { name: 'Sí, cancelar el pedido' }).click();
  const r = await respuesta;
  expect(r.status()).toBe(429);
  expect(r.headers()['content-type']).toContain('text/html');
  await expect(page.locator('[data-limite]')).toContainText('Hiciste muchos intentos');
  await expect(page.getByRole('link', { name: 'Escribinos por WhatsApp' })).toHaveAttribute('href', /^https:\/\/wa\.me\/\d+$/);
  // No se canceló nada.
  const [fila] = await sqlLocal<{ estado: string }>(`select estado::text from public.orders where numero = ${String(Number(pedido.numero.slice(3)))}`);
  expect(fila!.estado).toBe('pendiente_pago');
});

test('el link del pedido sin token o con token falso no muestra nada', async ({ page }) => {
  const [pedido] = await sqlLocal<{ numero: number }>(`select numero from public.orders order by numero desc limit 1`);
  const numero = `SG-${String(pedido!.numero).padStart(6, '0')}`;
  expect((await page.goto(`/pedido/${numero}`))?.status()).toBe(404);
  expect((await page.goto(`/pedido/${numero}?t=falso`))?.status()).toBe(404);
});

test('comprá el conjunto agrega las dos prendas', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Comprá el conjunto' }).click();
  const dialogo = page.getByRole('dialog', { name: 'Top Cruzado + Calza Scrunch' });
  for (const fs of await dialogo.locator('fieldset').all()) {
    const talle = fs.locator('[data-talle]');
    const habilitada = await talle.locator('option:not([disabled]):not([value=""])').first().getAttribute('value');
    await talle.selectOption(habilitada!);
  }
  await dialogo.getByRole('button', { name: 'Agregar al carrito' }).click();
  await expect(page.getByRole('dialog', { name: /Tu carrito/ }).locator('[data-linea-carrito]')).toHaveCount(2);
});

test('accesibilidad del checkout', async ({ page }) => {
  const catalogo = await catalogoLocal();
  const { producto, variante } = varianteConStock(catalogo, 'top-basico', 1);
  await agregarDesdeFicha(page, producto.slug, variante.color, variante.talle);
  await page.goto('/checkout');
  await expect(page.locator('[data-confirmar]')).toBeEnabled();
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const serias = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serias, JSON.stringify(serias.map((v) => ({ id: v.id, nodos: v.nodes.map((n) => n.target) })), null, 2)).toEqual([]);
});

test('precio manipulado en el navegador no cambia lo que se cobra', async ({ page }) => {
  const catalogo = await catalogoLocal();
  const { variante } = varianteConStock(catalogo, 'top-basico', 1);
  const r = await page.request.post('/api/checkout', {
    headers: { origin: new URL(page.url()).origin, 'cf-connecting-ip': IP },
    data: {
      items: [{ varianteId: variante.id, cantidad: 1 }],
      contacto: contactoUnico('Hacker'),
      envio: { metodo: 'retiro_salinas' },
      metodoPago: 'transferencia',
      aceptaTerminos: true,
      totalEsperado: 1,
      claveIdempotencia: randomUUID(),
    },
  });
  expect(r.status()).toBe(409);
  const cuerpo = (await r.json()) as { error: string; totales: { total: number } };
  expect(cuerpo.error).toBe('precio_cambio');
  expect(cuerpo.totales.total).toBe(711); // 790 − 10%
});
