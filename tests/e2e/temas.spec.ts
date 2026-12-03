/**
 * Temas de temporada, de punta a punta contra el Supabase local con la admin de PRUEBA: activar y volver al
 * normal desde el panel y verlo en la tienda, programar por fechas (y que no se pisen), cambiar y restaurar
 * frases; y cada tema sin scroll horizontal en 390 / 1024 / 1366, sin violaciones de CSP y con axe sin
 * violaciones serias. Cambian el tema de TODA la tienda: corren en los proyectos temas-*, después de todo lo
 * demás (playwright.config.ts), uno detrás del otro.
 */
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { ADMIN_PRUEBA } from '../../scripts/supabase-local-auth';
import { formatearDia } from '../../src/lib/temas/admin';
import { CLAVES_TEMA, TEMAS, type ClaveTema } from '../../src/lib/temas/definiciones';
import { catalogoLocal, ipUnica, sqlLocal } from './datos';

test.describe.configure({ mode: 'serial' });

const ANCHOS = [390, 1024, 1366] as const;

async function reiniciar() {
  await sqlLocal(`update public.temas_estado set modo = 'auto', clave = null`);
  await sqlLocal(`update public.temas set desde = null, hasta = null, textos = '{}'`);
}

const diaDeUruguay = async (dias = 0) =>
  (await sqlLocal<{ d: string }>(`select to_char((now() at time zone 'America/Montevideo')::date + ${String(dias)}, 'YYYY-MM-DD') as d`))[0]!.d;

test.beforeEach(async ({ page }) => {
  await reiniciar();
  await page.setExtraHTTPHeaders({ 'cf-connecting-ip': ipUnica() });
});
test.afterAll(reiniciar);

async function entrar(page: Page) {
  await page.goto('/admin/login?volver=%2Fadmin%2Ftemas');
  await page.getByLabel('Email').fill(ADMIN_PRUEBA.email);
  await page.getByLabel('Contraseña', { exact: true }).fill(ADMIN_PRUEBA.password);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('heading', { name: 'Temas', level: 1 })).toBeVisible();
}

const tarjeta = (page: Page, clave: ClaveTema) => page.locator(`[data-tema-tarjeta="${clave}"]`);
const toast = (page: Page) => page.locator('[data-toast]').last();

async function sinScrollHorizontal(page: Page, contexto: string) {
  const { ancho, scroll } = await page.evaluate(() => ({ ancho: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth }));
  expect(scroll, contexto).toBeLessThanOrEqual(ancho);
}

async function sinViolacionesSerias(page: Page, contexto: string) {
  const { violations } = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const serias = violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serias, `${contexto}\n${JSON.stringify(serias.map((v) => ({ id: v.id, nodos: v.nodes.map((n) => n.target) })), null, 2)}`).toEqual([]);
}

async function vigilarCsp(page: Page): Promise<string[]> {
  const violaciones: string[] = [];
  await page.exposeBinding('__violacionCsp', (_o, v: string) => {
    violaciones.push(v);
  });
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      (window as unknown as { __violacionCsp?: (v: string) => void }).__violacionCsp?.(`${e.effectiveDirective} ${e.blockedURI} ${e.documentURI}`);
    });
  });
  page.on('console', (m) => {
    if (/Content.Security.Policy|Refused to/i.test(m.text())) violaciones.push(m.text());
  });
  return violaciones;
}

test('activar un tema desde el panel, verlo en la tienda y volver al diseño normal', async ({ page, isMobile }) => {
  const catalogo = await catalogoLocal();
  const cuotas = catalogo.config.cuotas_sin_interes_max;

  await page.goto('/');
  await expect(page.locator('html')).not.toHaveAttribute('data-tema', /.+/);

  await entrar(page);
  // Se llega desde el menú (en el celular, "Más").
  if (isMobile) {
    await page.getByRole('navigation', { name: 'Secciones', exact: true }).getByRole('link', { name: 'Más' }).click();
    await page.getByRole('link', { name: /^Temas/ }).click();
  } else {
    await page.getByRole('navigation', { name: 'Secciones del panel' }).getByRole('link', { name: 'Temas' }).click();
  }
  await expect(page.locator('[data-tema-ahora]')).toHaveText('Diseño normal');
  await expect(page.locator('[data-reglas]')).toContainText('Lo que activás a mano manda');
  // Cada tema con su vista previa; sin fechas cargadas de fábrica.
  for (const clave of CLAVES_TEMA) await expect(tarjeta(page, clave).locator(`[data-vista-previa="${clave}"]`)).toBeVisible();
  await expect(page.locator('[data-fechas-guardadas]')).toHaveCount(0);

  await tarjeta(page, 'navidad-bordo').getByRole('button', { name: 'Activar Navidad bordó y dorado' }).click();
  await expect(toast(page)).toContainText('activaste el tema');
  await expect(page.locator('[data-tema-ahora]')).toHaveText('Navidad bordó y dorado');
  await expect(page.locator('[data-ahora]')).toHaveAttribute('data-modo', 'manual');
  await expect(tarjeta(page, 'navidad-bordo').locator('[data-activado]')).toBeVisible();

  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-tema', 'navidad-bordo');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Regalá SHEGLAM esta Navidad');
  await expect(page.locator('[data-tema-frase]')).toHaveText('Felices fiestas');
  const anuncios = page.locator('[data-barra-anuncios] [data-anuncio]');
  await expect(anuncios.first()).toHaveText(`🎄 Regalos de Navidad · Hasta ${String(cuotas)} cuotas sin interés`);
  // Los anuncios de ella se mantienen, después del del tema.
  await expect(anuncios).toHaveCount(Math.max(catalogo.anuncios.length, 1) + 1);
  for (const a of catalogo.anuncios) await expect(anuncios.filter({ hasText: a.texto })).toHaveCount(1);
  await expect(page.locator('[data-header] [data-adorno="gorro"]')).toBeVisible();
  await expect(page.locator('[data-portada] [data-decoracion="nieve luces"]')).toBeAttached();
  await expect(page.locator('[data-franja]')).toHaveCSS('background-color', 'rgb(248, 241, 231)');
  await expect(page.locator('[data-portada]').getByRole('link', { name: 'Promos 2x' })).toHaveAttribute('href', '/promo');
  // La misma foto de la portada, con el velo encima.
  await expect(page.locator('[data-portada] [data-hero-imagen] img')).toHaveAttribute('fetchpriority', 'high');
  await page.locator('[data-tema-boton]').click();
  await expect(page).toHaveURL(/\/productos$/);
  // En el resto de la tienda: la barra y el logo.
  await page.goto('/producto/calza-scrunch');
  await expect(page.locator('[data-header] [data-adorno="gorro"]')).toBeVisible();
  await expect(page.locator('[data-barra-anuncios] [data-anuncio]').first()).toContainText('Regalos de Navidad');

  await page.goto('/admin/temas');
  await page.locator('[data-volver-normal]').click();
  await expect(toast(page)).toContainText('diseño normal');
  await expect(page.locator('[data-tema-ahora]')).toHaveText('Diseño normal');
  await page.goto('/');
  await expect(page.locator('html')).not.toHaveAttribute('data-tema', /.+/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Tu ropa deportiva favorita');
  await expect(page.locator('[data-adorno]')).toHaveCount(0);
  await expect(page.locator('[data-franja]')).toBeVisible();
});

test('programar por fechas: se prende solo, no deja pisarse, lo manual manda y "automático" vuelve', async ({ page }) => {
  const [hoy, en2, en3, en5, en10, en12] = await Promise.all([0, 2, 3, 5, 10, 12].map(diaDeUruguay));
  await entrar(page);
  const anio = tarjeta(page, 'anio-nuevo');
  await anio.getByLabel('Desde').fill(hoy!);
  await anio.getByLabel('Hasta').fill(en3!);
  await anio.getByRole('button', { name: 'Guardar fechas' }).click();
  await expect(toast(page)).toContainText('se prende y se apaga solo');
  await expect(anio.locator('[data-fechas-guardadas]')).toHaveText(`Programado del ${formatearDia(hoy!)} al ${formatearDia(en3!)}.`);
  await expect(anio.locator('[data-en-tienda]')).toBeVisible();
  await expect(page.locator('[data-tema-ahora]')).toHaveText('Año Nuevo');
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-tema', 'anio-nuevo');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Arrancá el año a tu ritmo');

  // Otro tema que comparte un día: no se guarda, explica con cuál y no pierde lo escrito.
  await page.goto('/admin/temas');
  const pascua = tarjeta(page, 'pascua');
  await pascua.getByLabel('Desde').fill(en3!);
  await pascua.getByLabel('Hasta').fill(en5!);
  await pascua.getByRole('button', { name: 'Guardar fechas' }).click();
  await expect(toast(page)).toContainText('se pisan');
  await expect(pascua.locator('[data-pisada]')).toContainText('«Año Nuevo»');
  await expect(pascua.getByLabel('Desde')).toHaveValue(en3!);
  expect((await sqlLocal(`select 1 from public.temas where clave = 'pascua' and desde is not null`)).length).toBe(0);

  // Fin antes que inicio.
  await pascua.getByLabel('Desde').fill(en5!);
  await pascua.getByLabel('Hasta').fill(en2!);
  await pascua.getByRole('button', { name: 'Guardar fechas' }).click();
  await expect(toast(page)).toContainText('no puede ser anterior');

  // Activar a mano manda; volver al normal se respeta aunque haya fechas para hoy.
  await tarjeta(page, 'pascua').locator('[data-activar]').click();
  await expect(page.locator('[data-tema-ahora]')).toHaveText('Pascua');
  await page.locator('[data-volver-normal]').click();
  await expect(page.locator('[data-tema-ahora]')).toHaveText('Diseño normal');
  await page.goto('/');
  await expect(page.locator('html')).not.toHaveAttribute('data-tema', /.+/);
  await page.goto('/admin/temas');
  await page.locator('[data-automatico]').click();
  await expect(toast(page)).toContainText('según sus fechas');
  await expect(page.locator('[data-tema-ahora]')).toHaveText('Año Nuevo');

  // Fechas para más adelante: hoy no se ve; quitarlas también.
  await tarjeta(page, 'anio-nuevo').getByLabel('Desde').fill(en10!);
  await tarjeta(page, 'anio-nuevo').getByLabel('Hasta').fill(en12!);
  await tarjeta(page, 'anio-nuevo').getByRole('button', { name: 'Guardar fechas' }).click();
  await expect(page.locator('[data-tema-ahora]')).toHaveText('Diseño normal');
  await expect(page.locator('[data-ahora]')).toContainText(`desde el ${formatearDia(en10!)}`);
  await page.goto('/');
  await expect(page.locator('html')).not.toHaveAttribute('data-tema', /.+/);
  await page.goto('/admin/temas');
  await tarjeta(page, 'anio-nuevo').getByRole('button', { name: 'Quitar fechas' }).click();
  await expect(toast(page)).toContainText('sacamos las fechas');
  await expect(page.locator('[data-fechas-guardadas]')).toHaveCount(0);
});

test('cambiar las frases de un tema y restaurar las originales', async ({ page }) => {
  await entrar(page);
  await tarjeta(page, 'san-valentin').locator('[data-activar]').click();
  await expect(page.locator('[data-tema-ahora]')).toHaveText('San Valentín');
  await page.goto('/');
  await expect(page.locator('[data-barra-anuncios] [data-anuncio]').first()).toHaveText('💘 Mes del amor · Promos 2x para compartir');

  await page.goto('/admin/temas');
  const sv = tarjeta(page, 'san-valentin');
  await sv.locator('[data-frases] summary').click();
  await expect(sv.getByLabel('Título')).toHaveValue('Regalate algo lindo');
  await sv.getByLabel('Título').fill('Un mimo para vos');
  await sv.getByLabel('Texto del botón').fill('Quiero ver');
  await sv.getByRole('checkbox', { name: /Sumar las promos 2x/ }).uncheck();
  await sv.getByRole('button', { name: 'Guardar frases' }).click();
  await expect(toast(page)).toContainText('guardamos las frases');
  await expect(sv.locator('[data-frases] summary')).toContainText('(cambiadas)');
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Un mimo para vos');
  await expect(page.locator('[data-tema-boton]')).toHaveText('Quiero ver');
  await expect(page.locator('[data-barra-anuncios] [data-anuncio]').first()).toHaveText('💘 Mes del amor');

  await page.goto('/admin/temas');
  await tarjeta(page, 'san-valentin').locator('[data-frases] summary').click();
  await tarjeta(page, 'san-valentin').locator('[data-restaurar]').click();
  await expect(toast(page)).toContainText('frases originales');
  await page.goto('/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Regalate algo lindo');
  await expect(page.locator('[data-barra-anuncios] [data-anuncio]').first()).toHaveText('💘 Mes del amor · Promos 2x para compartir');
});

for (const clave of CLAVES_TEMA) {
  test(`${clave}: sin scroll horizontal en 390, 1024 y 1366, sin violaciones de CSP y axe sin serias`, async ({ page }) => {
    const violaciones = await vigilarCsp(page);
    await sqlLocal(`update public.temas_estado set modo = 'manual', clave = '${clave}'`);
    for (const ancho of ANCHOS) {
      await page.setViewportSize({ width: ancho, height: ancho === 390 ? 844 : 768 });
      await page.goto('/');
      await expect(page.locator('[data-portada]')).toHaveAttribute('data-tema-portada', clave);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(TEMAS[clave].textos.titulo);
      await page.waitForLoadState('load');
      await sinScrollHorizontal(page, `${clave} a ${String(ancho)}`);
      // El texto de la portada entra entero en la pantalla.
      for (const parte of ['[data-tema-frase]', 'h1', '[data-tema-boton]']) {
        const caja = (await page.locator(`[data-portada] ${parte}`).boundingBox())!;
        expect(caja.x, `${parte} a ${String(ancho)}`).toBeGreaterThanOrEqual(0);
        expect(caja.x + caja.width, `${parte} a ${String(ancho)}`).toBeLessThanOrEqual(ancho);
      }
      await sinViolacionesSerias(page, `${clave} a ${String(ancho)}`);
      // El panel de búsqueda baja debajo del menú del tema, sin desbordar.
      await page.locator('[data-header] [data-abrir-buscador][aria-haspopup]').click();
      const buscador = page.getByRole('dialog', { name: 'Buscar en la tienda' });
      await buscador.getByRole('searchbox').fill('calza');
      await expect(buscador.locator('[data-sugerencia]').first()).toBeVisible();
      await page.evaluate(() => Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished)));
      await sinScrollHorizontal(page, `${clave} con el buscador a ${String(ancho)}`);
      await sinViolacionesSerias(page, `${clave} con el buscador a ${String(ancho)}`);
      await page.keyboard.press('Escape');
      await expect(buscador).toBeHidden();
    }
    // Una frase larga sin espacios tampoco desborda.
    await sqlLocal(`update public.temas set textos = '{"titulo": "${'M'.repeat(60)}", "anuncio": "${'W'.repeat(90)}"}' where clave = '${clave}'`);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await sinScrollHorizontal(page, `${clave} con textos largos`);
    await page.goto('/productos');
    await sinScrollHorizontal(page, `${clave} en /productos`);
    await sinViolacionesSerias(page, `${clave} en /productos`);
    expect(violaciones).toEqual([]);
  });
}

test('el panel de temas: sin scroll horizontal en 390, 1024 y 1366 y axe sin violaciones serias', async ({ page }) => {
  const violaciones = await vigilarCsp(page);
  const [hoy, en1] = await Promise.all([0, 1].map(diaDeUruguay));
  await sqlLocal(`update public.temas set desde = '${hoy!}', hasta = '${en1!}' where clave = 'navidad-rojo'`);
  await entrar(page);
  for (const ancho of ANCHOS) {
    await page.setViewportSize({ width: ancho, height: 844 });
    await page.goto('/admin/temas');
    for (const resumen of await page.locator('[data-frases] summary').all()) await resumen.click();
    await sinScrollHorizontal(page, `panel a ${String(ancho)}`);
    await sinViolacionesSerias(page, `panel a ${String(ancho)}`);
  }
  expect(violaciones).toEqual([]);
});

test('sin sesión no se puede cambiar el tema', async ({ request }) => {
  const r = await request.post('/api/admin/temas/accion', { headers: { origin: 'http://localhost:4321' }, form: { accion: 'activar', clave: 'pascua' }, maxRedirects: 0 });
  expect(r.status()).toBe(401);
  expect((await sqlLocal<{ modo: string }>(`select modo from public.temas_estado`))[0]!.modo).toBe('auto');
});
