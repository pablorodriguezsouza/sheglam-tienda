/**
 * Panel de la admin, fase 5d (contenido), contra el Supabase local con la admin de PRUEBA (solo local): un
 * anuncio editado se ve en la barra de la tienda; un banner con imagen (PNG chico, comprimido en el navegador
 * y subido al bucket "contenido") se ve en el inicio; un cupón nuevo se usa en el checkout; una guía de talles
 * editada se ve en la ficha; una usuaria sin rol no puede usar las APIs nuevas; axe en contenido.
 * Todo con textos y códigos únicos (y una categoría distinta por proyecto): mobile y desktop corren a la vez.
 */
import { randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { ADMIN_PRUEBA } from '../../scripts/supabase-local-auth';
import { SUPABASE_LOCAL, catalogoLocal, contactoUnico, ipUnica, sqlLocal, varianteConStock } from './datos';

const SITIO = 'http://localhost:4321';
let IP = '';

test.beforeEach(async ({ page }) => {
  IP = ipUnica();
  await page.setExtraHTTPHeaders({ 'cf-connecting-ip': IP });
});

const unico = () => `${String(Date.now()).slice(-6)}${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`;

async function entrar(page: Page, ruta: string, email: string = ADMIN_PRUEBA.email, password: string = ADMIN_PRUEBA.password) {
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

/** PNG RGB chico de un color (para la subida de imágenes). */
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

/** Espera a que el formulario (isla React) sea interactivo: si no, lo que se escribe antes se pierde al hidratar. */
async function editorListo(page: Page) {
  await expect(page.locator('[data-editor-contenido][data-listo]')).toBeVisible();
}

async function borrarDeLaLista(page: Page, seccion: string, texto: string) {
  await page.goto(`/admin/contenido/${seccion}`);
  const fila = page.locator('[data-item-contenido]', { hasText: texto });
  await fila.locator('[data-borrar]').click();
  await fila.locator('dialog [data-confirmar-borrar]').click();
  await expect(page.locator('[data-toast="exito"]')).toContainText('lo borramos');
  await expect(page.locator('[data-item-contenido]', { hasText: texto })).toHaveCount(0);
}

test('anuncio: crearlo, editarlo y verlo en la barra de la tienda; borrar pide confirmación', async ({ page }) => {
  const texto = `Anuncio e2e ${unico()}`;
  await entrar(page, '/admin/contenido/anuncios');
  await page.locator('[data-nuevo-contenido]').click();
  await editorListo(page);
  await page.getByLabel('Texto', { exact: true }).fill(texto);
  await page.getByLabel('Link (opcional)').fill('/promo');
  await page.locator('[data-guardar-contenido]').click();
  await expect(page.locator('[data-toast="exito"]')).toBeVisible();
  const fila = page.locator('[data-item-contenido]', { hasText: texto });
  await expect(fila.locator('[data-estado-activo="true"]')).toBeVisible();

  await fila.locator('[data-editar]').click();
  await editorListo(page);
  await expect(page.getByLabel('Texto', { exact: true })).toHaveValue(texto);
  await page.getByLabel('Texto', { exact: true }).fill(`${texto} editado`);
  await page.locator('[data-guardar-contenido]').click();
  await expect(page.locator('[data-item-contenido]', { hasText: `${texto} editado` })).toBeVisible();

  await page.goto('/');
  const enLaBarra = page.locator('[data-barra-anuncios] [data-anuncio]', { hasText: `${texto} editado` });
  await expect(enLaBarra).toHaveCount(1);
  // Rota: puede estar oculto (hidden) hasta que le toque; el link igual está.
  await expect(enLaBarra.locator('a')).toHaveAttribute('href', '/promo');

  // Desactivar lo saca de la tienda (sin borrarlo).
  await page.goto('/admin/contenido/anuncios');
  await page.locator('[data-item-contenido]', { hasText: `${texto} editado` }).locator('[data-activar]').click();
  await expect(page.locator('[data-item-contenido]', { hasText: `${texto} editado` }).locator('[data-estado-activo="false"]')).toBeVisible();
  await page.goto('/');
  await expect(page.locator('[data-barra-anuncios] [data-anuncio]', { hasText: `${texto} editado` })).toHaveCount(0);

  // Borrar: el diálogo se puede cancelar.
  await page.goto('/admin/contenido/anuncios');
  const otra = page.locator('[data-item-contenido]', { hasText: `${texto} editado` });
  await otra.locator('[data-borrar]').click();
  await otra.locator('dialog').getByRole('button', { name: 'No, volver' }).click();
  await expect(otra).toBeVisible();
  await borrarDeLaLista(page, 'anuncios', `${texto} editado`);
});

test('banner con imagen: se comprime y sube al bucket de contenido y se ve en el inicio', async ({ page }) => {
  const titulo = `Banner e2e ${unico()}`;
  await entrar(page, '/admin/contenido/banners/nuevo');
  await editorListo(page);
  await expect(page.getByRole('heading', { name: 'Nuevo banner', level: 1 })).toBeVisible();
  await expect(page.locator('[data-nota-seccion]')).toContainText('La portada muestra el primero de la lista');
  await page.getByLabel('Dónde se muestra').selectOption('secundario');
  await page.locator('[data-elegir-imagen="imagen_desktop"]').setInputFiles({ name: 'banner.png', mimeType: 'image/png', buffer: png(1200, 700, [196, 120, 96]) });
  await expect(page.locator('[data-campo-imagen="imagen_desktop"] [data-vista-imagen]')).toBeVisible({ timeout: 20_000 });
  await page.getByLabel('Título', { exact: true }).fill(titulo);
  await page.getByLabel('Texto del botón').fill('Ver promos');
  await page.getByLabel('Link del botón').fill('/promo');
  await page.locator('[data-guardar-contenido]').click();
  await expect(page.locator('[data-item-contenido]', { hasText: titulo })).toBeVisible();

  const [fila] = await sqlLocal<{ imagen_desktop: string }>(`select imagen_desktop from public.banners where titulo = '${titulo}'`);
  expect(fila!.imagen_desktop).toMatch(/^banners\/[0-9a-f-]{36}$/);

  await page.goto('/');
  const banner = page.locator('[data-banner]', { hasText: titulo });
  await expect(banner).toBeVisible();
  const img = banner.locator('img');
  await expect(img).toHaveAttribute('src', new RegExp(`/storage/v1/object/public/contenido/${fila!.imagen_desktop}-960\\.webp$`));
  // Es diferida (loading="lazy") y queda bien abajo del inicio: se carga al llegar.
  await img.scrollIntoViewIfNeeded();
  await expect.poll(() => img.evaluate((i) => (i as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await expect(banner.getByRole('link', { name: 'Ver promos' })).toHaveAttribute('href', '/promo');

  await borrarDeLaLista(page, 'banners', titulo);
  await page.goto('/');
  await expect(page.locator('[data-banner]', { hasText: titulo })).toHaveCount(0);
});

test('cupón: crearlo en el panel y usarlo en el checkout (descuento y usos)', async ({ page }) => {
  const codigo = `E2E${unico()}`;
  await entrar(page, '/admin/contenido/cupones/nuevo');
  await editorListo(page);
  await page.getByLabel('Código', { exact: true }).fill(codigo.toLowerCase());
  await page.getByLabel('Tipo', { exact: true }).selectOption('porcentaje');
  await page.getByLabel('Porcentaje', { exact: true }).fill('15');
  await page.getByLabel('Usos máximos (opcional)').fill('3');
  await page.locator('[data-guardar-contenido]').click();
  await expect(page.locator('[data-item-contenido]', { hasText: codigo })).toContainText('15 % off');

  const { variante } = varianteConStock(await catalogoLocal(), 'calza-scrunch', 2);
  const headers = { origin: SITIO, 'cf-connecting-ip': IP };
  const datos = {
    items: [{ varianteId: variante.id, cantidad: 1 }],
    contacto: contactoUnico('Clara Cupón'),
    envio: { metodo: 'retiro_salinas' },
    metodoPago: 'transferencia',
    aceptaTerminos: true,
    cupon: codigo,
  };
  const previa = await page.request.post('/api/checkout', { headers, data: { ...datos, totalEsperado: 0, claveIdempotencia: randomUUID() } });
  expect(previa.status()).toBe(409);
  const { totales } = (await previa.json()) as { totales: { descuentoCupon: number; subtotal: number; total: number; cupon: { aplicado: boolean } } };
  expect(totales.cupon?.aplicado).toBe(true);
  expect(totales.descuentoCupon).toBeGreaterThan(0);
  expect(totales.descuentoCupon).toBeLessThanOrEqual(Math.ceil((totales.subtotal * 15) / 100));
  const r = await page.request.post('/api/checkout', { headers, data: { ...datos, totalEsperado: totales.total, claveIdempotencia: randomUUID() } });
  expect(r.status(), await r.text()).toBe(201);

  await page.goto('/admin/contenido/cupones');
  await page.locator('[data-item-contenido]', { hasText: codigo }).locator('[data-editar]').click();
  await expect(page.locator('[data-usos-cupon]')).toContainText('1 esperando el pago');
  // Ya usado: no se borra (se desactiva).
  await page.goto('/admin/contenido/cupones');
  const fila = page.locator('[data-item-contenido]', { hasText: codigo });
  await fila.locator('[data-borrar]').click();
  await fila.locator('dialog [data-confirmar-borrar]').click();
  await expect(page.locator('[data-toast="error"]')).toContainText('desactivalo');
  await expect(page.locator('[data-item-contenido]', { hasText: codigo })).toBeVisible();
});

test('guía de talles: la carga en el panel y se ve en la ficha del producto', async ({ page }) => {
  // Una categoría por proyecto (corren a la vez y es una guía por categoría).
  const [categoria, slug] = test.info().project.name === 'mobile' ? ['Chaquetas', 'chaqueta-rompevientos'] : ['Shorts', 'short-running'];
  const titulo = `Guía e2e ${unico()}`;
  await entrar(page, '/admin/contenido/guias/nuevo');
  await editorListo(page);
  await page.getByLabel('Categoría', { exact: true }).selectOption({ label: categoria });
  await page.getByLabel('Título', { exact: true }).fill(titulo);
  await page.getByLabel('Fila 1, Busto (cm)').fill('86-90');
  await page.getByLabel('Nombre de la columna 4').fill('Largo (cm)');
  await page.getByRole('button', { name: 'Agregar fila' }).click();
  await page.getByLabel('Fila 4, Talle').fill('XL');
  await page.getByLabel('Notas (opcional)').fill('Medidas del **cuerpo**');
  await page.locator('[data-guardar-contenido]').click();
  await expect(page.locator('[data-item-contenido]', { hasText: titulo })).toContainText(`Categoría: ${categoria}`);

  await page.goto(`/producto/${slug}`);
  await page.getByRole('button', { name: 'Guía de talles' }).click();
  const guia = page.getByRole('dialog', { name: titulo });
  await expect(guia).toBeVisible();
  await expect(guia.getByRole('columnheader', { name: 'Largo (cm)' })).toBeVisible();
  await expect(guia.getByRole('cell', { name: '86-90' })).toBeVisible();
  await expect(guia.getByRole('rowheader', { name: 'XL' })).toBeVisible();
  await expect(guia.locator('strong', { hasText: 'cuerpo' })).toBeVisible();

  await borrarDeLaLista(page, 'guias', titulo);
});

test('una usuaria sin rol admin no puede usar las APIs de contenido ni de configuración', async ({ page }) => {
  const email = `e2e-clienta-cont-${unico()}@sheglam.test`;
  const password = 'contraseña-de-prueba-e2e';
  const r = await fetch(`${SUPABASE_LOCAL}/__test/usuario`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, admin: false }),
  });
  expect(r.ok).toBe(true);
  const llamadas = () => [
    page.request.post('/api/admin/contenido/guardar', { headers: { origin: SITIO }, data: { seccion: 'anuncios', datos: { id: randomUUID(), texto: 'Hackeado' } } }),
    page.request.post('/api/admin/contenido/accion', { headers: { origin: SITIO }, form: { seccion: 'anuncios', id: randomUUID(), accion: 'borrar' } }),
    page.request.post('/api/admin/contenido/imagen', { headers: { origin: SITIO }, multipart: { carpeta: 'banners', formato: 'horizontal', f480: { name: 'a.webp', mimeType: 'image/webp', buffer: Buffer.from('RIFF') } } }),
    page.request.post('/api/admin/configuracion/guardar', { headers: { origin: SITIO }, data: { seccion: 'whatsapp', valores: { whatsapp: '099123456' }, version: '2026-01-01T00:00:00Z' } }),
    page.request.post('/api/admin/configuracion/recalcular', { headers: { origin: SITIO }, data: { config: {}, categorias: null } }),
  ];
  for (const respuesta of await Promise.all(llamadas())) expect(respuesta.status(), respuesta.url()).toBe(401);
  await entrar(page, '/admin/configuracion', email, password);
  await expect(page.getByRole('heading', { name: 'Configuración', level: 1 })).toHaveCount(0); // 404 para ella
  for (const respuesta of await Promise.all(llamadas())) expect(respuesta.status(), respuesta.url()).toBe(403);
  for (const ruta of ['/admin/contenido', '/admin/contenido/banners', '/admin/contenido/cupones/nuevo', '/admin/configuracion']) {
    expect((await page.request.get(ruta)).status(), ruta).toBe(404);
  }
  expect(await sqlLocal(`select 1 from public.announcements where texto = 'Hackeado'`)).toEqual([]);
  // Desde otro sitio: 403 antes de mirar la sesión.
  const ajena = await page.request.post('/api/admin/contenido/guardar', { headers: { origin: 'https://malo.example' }, data: {} });
  expect(ajena.status()).toBe(403);
});

test('axe: sin violaciones serias en contenido (portada, lista y formularios)', async ({ page }) => {
  const [look] = await sqlLocal<{ id: string }>(`select id from public.looks order by orden limit 1`);
  await entrar(page, '/admin/contenido');
  await expect(page.locator('[data-seccion-contenido="banners"]')).toBeVisible();
  await axeSinViolacionesSerias(page);
  await page.goto('/admin/contenido/banners');
  await expect(page.locator('[data-lista-contenido]')).toBeVisible();
  await axeSinViolacionesSerias(page);
  await page.goto(`/admin/contenido/looks/${look!.id}`);
  await expect(page.locator('[data-hotspots]')).toBeVisible();
  await axeSinViolacionesSerias(page);
  await page.goto('/admin/contenido/guias/nuevo');
  await expect(page.locator('[data-tabla-talles]')).toBeVisible();
  await axeSinViolacionesSerias(page);
  await page.goto('/admin/contenido/promos/nuevo');
  await expect(page.locator('[data-editor-contenido="promos"]')).toBeVisible();
  await axeSinViolacionesSerias(page);
});
