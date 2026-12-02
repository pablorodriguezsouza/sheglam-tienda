/**
 * Panel de la admin, fase 5a (acceso): login, protección de /admin y /api/admin en el servidor, cerrar
 * sesión, recuperar contraseña, rate limit y accesibilidad. Contra el Supabase local (emulador de Auth) con
 * la admin de PRUEBA (solo local) que crea al arrancar.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { ADMIN_PRUEBA } from '../../scripts/supabase-local-auth';
import { MENSAJE_LINK_VENCIDO, MENSAJE_LOGIN_INVALIDO, MENSAJE_RECUPERAR } from '../../src/lib/admin/formularios';
import { LIMITES_IP } from '../../src/lib/checkout/limites';
import { SUPABASE_LOCAL, ipUnica } from './datos';

const SITIO = 'http://localhost:4321';

// Cada test es una conexión distinta: el rate limit de login es por conexión.
test.beforeEach(async ({ page }) => {
  await page.setExtraHTTPHeaders({ 'cf-connecting-ip': ipUnica() });
});

async function entrar(page: Page, email: string, password: string, ruta = '/admin/login') {
  await page.goto(ruta);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Contraseña', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Entrar' }).click();
}

async function crearUsuaria(admin: boolean): Promise<{ email: string; password: string }> {
  const email = `e2e-${admin ? 'admin' : 'clienta'}-${String(Date.now())}-${String(Math.floor(Math.random() * 1e6))}@sheglam.test`;
  const password = 'contraseña-de-prueba-e2e';
  const r = await fetch(`${SUPABASE_LOCAL}/__test/usuario`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, admin }),
  });
  if (!r.ok) throw new Error(`No se pudo crear la usuaria: ${String(r.status)}`);
  return { email, password };
}

async function cerrarSesion(page: Page, isMobile: boolean) {
  if (isMobile) {
    await page.getByRole('navigation', { name: 'Secciones', exact: true }).getByRole('link', { name: 'Más' }).click();
    await page.getByRole('main').getByRole('button', { name: 'Cerrar sesión' }).click();
  } else {
    await page.getByRole('navigation', { name: 'Secciones del panel' }).locator('..').getByRole('button', { name: 'Cerrar sesión' }).click();
  }
}

async function axeSinViolacionesSerias(page: Page) {
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const serias = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serias, JSON.stringify(serias.map((v) => ({ id: v.id, nodos: v.nodes.map((n) => n.target) })), null, 2)).toEqual([]);
}

test('sin sesión: /admin/** redirige al login (con volver) y después de entrar vuelve ahí', async ({ page }) => {
  await page.goto('/admin/pedidos?estado=pagado');
  await expect(page).toHaveURL('/admin/login?volver=%2Fadmin%2Fpedidos%3Festado%3Dpagado');
  await expect(page.getByRole('heading', { name: 'Entrá al panel' })).toBeVisible();
  await page.getByLabel('Email').fill(ADMIN_PRUEBA.email);
  await page.getByLabel('Contraseña', { exact: true }).fill(ADMIN_PRUEBA.password);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page).toHaveURL('/admin/pedidos?estado=pagado');
  await expect(page.getByRole('heading', { name: 'Pedidos', level: 1 })).toBeVisible();
  await expect(page.locator('[data-pestana="preparar"]')).toHaveAttribute('aria-current', 'page');
});

test('un ?volver= a otro sitio se ignora (sin open redirect)', async ({ page }) => {
  await entrar(page, ADMIN_PRUEBA.email, ADMIN_PRUEBA.password, '/admin/login?volver=%2F%2Fmalo.example%2Fadmin');
  await expect(page).toHaveURL('/admin');
});

test('login correcto → resumen: cookie HttpOnly, no-store, noindex, navegación y axe', async ({ page, isMobile, context }) => {
  await entrar(page, ADMIN_PRUEBA.email, ADMIN_PRUEBA.password);
  await expect(page).toHaveURL('/admin');
  await expect(page.getByRole('heading', { name: 'Resumen', level: 1 })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Ventas cobradas' })).toBeVisible();
  await expect(page.locator('[data-tarjeta="pendientes"]')).toHaveAttribute('href', '/admin/pedidos?vista=pendientes');
  await expect(page.locator('[data-tarjeta="revisar"]')).toBeVisible();
  await expect(page.locator('[data-tarjeta="stock"]')).toBeVisible();
  // PGlite no tiene pg_cron: el aviso claro.
  await expect(page.locator('[data-aviso-cron]')).toContainText('Avisale a quien te armó la tienda');
  await page.locator('[data-aviso-cron] summary').click();
  await expect(page.locator('[data-aviso-cron] details')).toContainText('pg_cron no está instalado');

  const cookies = (await context.cookies()).filter((c) => c.name.startsWith('sg-admin'));
  expect(cookies.length).toBeGreaterThan(0);
  for (const c of cookies) {
    expect(c.httpOnly, c.name).toBe(true);
    expect(c.sameSite, c.name).toBe('Lax');
    expect(c.path, c.name).toBe('/');
    expect(c.expires, c.name).toBeGreaterThan(Date.now() / 1000 + 30 * 24 * 3600); // persistente
  }

  const respuesta = await page.request.get('/admin');
  expect(respuesta.status()).toBe(200);
  expect(respuesta.headers()['cache-control']).toBe('no-store');
  expect(respuesta.headers()['x-robots-tag']).toBe('noindex, nofollow');
  expect(respuesta.headers()['x-frame-options']).toBe('DENY');
  expect(await respuesta.text()).toContain('<meta name="robots" content="noindex, nofollow">');

  if (isMobile) {
    const nav = page.getByRole('navigation', { name: 'Secciones', exact: true });
    await expect(nav).toBeVisible();
    await expect(nav.getByRole('link')).toHaveText(['Resumen', 'Pedidos', 'Productos', 'Más']);
    await expect(nav.getByRole('link', { name: 'Resumen' })).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('navigation', { name: 'Secciones del panel' })).toBeHidden();
    await nav.getByRole('link', { name: 'Productos' }).click();
  } else {
    const nav = page.getByRole('navigation', { name: 'Secciones del panel' });
    await expect(nav).toBeVisible();
    await expect(nav.getByRole('link', { name: 'Configuración' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Secciones', exact: true })).toBeHidden();
    await nav.getByRole('link', { name: 'Productos' }).click();
  }
  await expect(page.getByRole('heading', { name: 'Productos', level: 1 })).toBeVisible();
  await page.goto('/admin');
  await axeSinViolacionesSerias(page);

  // Sesión persistente: otra pestaña del mismo navegador sigue adentro.
  const otra = await context.newPage();
  await otra.goto('/admin');
  await expect(otra.getByRole('heading', { name: 'Resumen', level: 1 })).toBeVisible();
});

test('contraseña mala o email inexistente → el mismo mensaje genérico', async ({ page }) => {
  await entrar(page, ADMIN_PRUEBA.email, 'no-es-la-contraseña');
  await expect(page.getByRole('alert')).toHaveText(MENSAJE_LOGIN_INVALIDO);
  await expect(page).toHaveURL('/admin/login');
  await expect(page.getByLabel('Email')).toHaveValue(ADMIN_PRUEBA.email);
  await entrar(page, 'nadie@sheglam.test', 'no-es-la-contraseña');
  await expect(page.getByRole('alert')).toHaveText(MENSAJE_LOGIN_INVALIDO);
  await entrar(page, 'sin-arroba', 'x');
  await expect(page.getByRole('alert')).toHaveText(MENSAJE_LOGIN_INVALIDO);
  // Sin sesión.
  await page.goto('/admin');
  await expect(page).toHaveURL('/admin/login');
});

test('rate limit de login por conexión: después del tope, 429 con "esperá" (aunque la contraseña sea la buena)', async ({ page, request }) => {
  const ip = ipUnica();
  const tope = LIMITES_IP.adminLogin.max['v6-64'];
  const intentar = (password: string) =>
    request.post('/admin/login', {
      form: { email: ADMIN_PRUEBA.email, password },
      headers: { origin: SITIO, 'cf-connecting-ip': ip },
      maxRedirects: 0,
    });
  for (let i = 0; i < tope; i++) {
    const r = await intentar('mala-mala-mala');
    expect(r.status(), `intento ${String(i + 1)}`).toBe(400);
  }
  const bloqueado = await intentar(ADMIN_PRUEBA.password);
  expect(bloqueado.status()).toBe(429);
  expect(Number(bloqueado.headers()['retry-after'])).toBeGreaterThan(0);
  expect(await bloqueado.text()).toContain('Hiciste muchos intentos seguidos');
  // En el navegador, desde esa conexión: el mensaje, sin sesión.
  await page.setExtraHTTPHeaders({ 'cf-connecting-ip': ip });
  await entrar(page, ADMIN_PRUEBA.email, ADMIN_PRUEBA.password);
  await expect(page.getByRole('alert')).toContainText('Hiciste muchos intentos seguidos. Esperá');
  // Otra conexión entra normal.
  await page.setExtraHTTPHeaders({ 'cf-connecting-ip': ipUnica() });
  await entrar(page, ADMIN_PRUEBA.email, ADMIN_PRUEBA.password);
  await expect(page).toHaveURL('/admin');
});

test('usuaria autenticada que NO es admin: /admin → 404 y /api/admin/* → 403', async ({ page }) => {
  const clienta = await crearUsuaria(false);
  await entrar(page, clienta.email, clienta.password);
  // El login funcionó (credenciales válidas), pero el panel no existe para ella.
  await expect(page).toHaveURL('/admin');
  await expect(page.getByRole('heading', { name: 'No encontramos esta página' })).toBeVisible();
  for (const ruta of ['/admin', '/admin/pedidos', '/admin/mas']) {
    const r = await page.request.get(ruta);
    expect(r.status(), ruta).toBe(404);
    expect(await r.text(), ruta).not.toContain('Resumen');
  }
  const api = await page.request.get('/api/admin/resumen');
  expect(api.status()).toBe(403);
  expect(await api.json()).toEqual({ ok: false, error: 'prohibido' });
  expect(api.headers()['cache-control']).toBe('no-store');
  const post = await page.request.post('/api/admin/resumen', { headers: { origin: SITIO }, data: {} });
  expect(post.status()).toBe(403);
  // Las cookies de sesión siguen (tiene sesión), pero no le sirven.
  expect((await page.context().cookies()).some((c) => c.name.startsWith('sg-admin'))).toBe(true);
});

test('API del panel: sin sesión 401, otro origen 403, la admin 200 sin caché', async ({ page, request }) => {
  const sinSesion = await request.get('/api/admin/resumen');
  expect(sinSesion.status()).toBe(401);
  expect(await sinSesion.json()).toEqual({ ok: false, error: 'sin_sesion' });
  expect(sinSesion.headers()['cache-control']).toBe('no-store');

  await entrar(page, ADMIN_PRUEBA.email, ADMIN_PRUEBA.password);
  await expect(page).toHaveURL('/admin');
  const ok = await page.request.get('/api/admin/resumen');
  expect(ok.status()).toBe(200);
  expect(ok.headers()['cache-control']).toBe('no-store');
  expect(await ok.json()).toMatchObject({ ok: true, resumen: { ventas: { hoy: { cantidad: expect.any(Number) } } } });
  const otroOrigen = await page.request.get('/api/admin/resumen', { headers: { origin: 'https://malo.example' } });
  expect(otroOrigen.status()).toBe(403);
  const otroSitio = await page.request.get('/api/admin/resumen', { headers: { 'sec-fetch-site': 'cross-site' } });
  expect(otroSitio.status()).toBe(403);
});

test('cerrar sesión: vuelve al login con aviso y /admin pide entrar de nuevo', async ({ page, isMobile, request }) => {
  await entrar(page, ADMIN_PRUEBA.email, ADMIN_PRUEBA.password);
  await expect(page).toHaveURL('/admin');
  await cerrarSesion(page, isMobile);
  await expect(page).toHaveURL('/admin/login');
  await expect(page.getByRole('status').filter({ hasText: 'Cerraste la sesión.' })).toBeVisible();
  expect((await page.context().cookies()).some((c) => c.name.startsWith('sg-admin'))).toBe(false);
  await page.goto('/admin/mas');
  await expect(page).toHaveURL('/admin/login?volver=%2Fadmin%2Fmas');
  // Desde otra página (otro Origin) no se puede mandar el formulario.
  const ajeno = await request.post('/admin/salir', { form: {}, headers: { origin: 'https://malo.example' }, maxRedirects: 0 });
  expect(ajeno.status()).toBe(403);
});

test('recuperar contraseña: mismo mensaje siempre, el link deja elegir una nueva y se usa una sola vez', async ({ page, isMobile }) => {
  const admin = await crearUsuaria(true);
  await page.goto('/admin/login');
  await page.getByRole('link', { name: '¿Olvidaste tu contraseña?' }).click();
  await expect(page).toHaveURL('/admin/recuperar');
  await axeSinViolacionesSerias(page);
  await page.getByLabel('Email').fill(admin.email);
  await page.getByRole('button', { name: 'Mandarme el link' }).click();
  await expect(page.getByRole('status').filter({ hasText: MENSAJE_RECUPERAR })).toBeVisible();
  // Un email que no existe: exactamente lo mismo.
  await page.goto('/admin/recuperar');
  await page.getByLabel('Email').fill('nadie-nunca@sheglam.test');
  await page.getByRole('button', { name: 'Mandarme el link' }).click();
  await expect(page.getByRole('status').filter({ hasText: MENSAJE_RECUPERAR })).toBeVisible();

  const r = await fetch(`${SUPABASE_LOCAL}/__test/recuperaciones?email=${encodeURIComponent(admin.email)}`, {
    headers: { 'content-type': 'application/json' },
  });
  const recuperaciones = (await r.json()) as { enlace: string }[];
  expect(recuperaciones).toHaveLength(1);
  const enlace = recuperaciones[0]!.enlace;
  expect(enlace).toMatch(/^http:\/\/localhost:4321\/admin\/recuperar\/nueva\?token_hash=[0-9a-f]+&type=recovery$/);

  // Abrir el link (GET) no gasta el token; un error de tipeo tampoco.
  await page.goto(enlace);
  await page.getByLabel('Contraseña nueva').fill('una-frase-nueva-larga');
  await page.getByLabel('Repetila').fill('otra-frase-distinta');
  await page.getByRole('button', { name: 'Guardar y entrar' }).click();
  await expect(page.getByRole('alert')).toHaveText('Las dos contraseñas no coinciden.');
  await page.getByLabel('Contraseña nueva').fill('una-frase-nueva-larga');
  await page.getByLabel('Repetila').fill('una-frase-nueva-larga');
  await page.getByRole('button', { name: 'Guardar y entrar' }).click();
  await expect(page).toHaveURL('/admin');
  await expect(page.getByRole('status').filter({ hasText: 'Listo: cambiaste tu contraseña' })).toBeVisible();

  // El link ya no sirve.
  await page.goto(enlace);
  await page.getByLabel('Contraseña nueva').fill('otra-frase-mas-larga');
  await page.getByLabel('Repetila').fill('otra-frase-mas-larga');
  await page.getByRole('button', { name: 'Guardar y entrar' }).click();
  await expect(page.locator('[data-link-vencido]')).toHaveText(MENSAJE_LINK_VENCIDO);

  // La contraseña vieja ya no entra; la nueva sí.
  await page.goto('/admin');
  await cerrarSesion(page, isMobile);
  await entrar(page, admin.email, admin.password);
  await expect(page.getByRole('alert')).toHaveText(MENSAJE_LOGIN_INVALIDO);
  await entrar(page, admin.email, 'una-frase-nueva-larga');
  await expect(page).toHaveURL('/admin');
});

test('un link de recuperación inválido muestra cómo pedir otro', async ({ page }) => {
  await page.goto('/admin/recuperar/nueva?token_hash=no-sirve&type=recovery');
  await expect(page.locator('[data-link-vencido]')).toHaveText(MENSAJE_LINK_VENCIDO);
  await expect(page.getByRole('link', { name: 'Pedir un link nuevo' })).toHaveAttribute('href', '/admin/recuperar');
});

test('login: accesible (axe) y sin indexar', async ({ page }) => {
  const respuesta = await page.goto('/admin/login');
  expect(respuesta?.headers()['cache-control']).toBe('no-store');
  expect(respuesta?.headers()['x-robots-tag']).toBe('noindex, nofollow');
  await expect(page.getByRole('heading', { name: 'Entrá al panel' })).toBeVisible();
  await axeSinViolacionesSerias(page);
  // Con el error a la vista, también.
  await page.getByLabel('Email').fill('nadie@sheglam.test');
  await page.getByLabel('Contraseña', { exact: true }).fill('x');
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await axeSinViolacionesSerias(page);
});
