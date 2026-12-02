/**
 * Panel de la admin, fase 5b (productos), contra el Supabase local con la admin de PRUEBA (solo local):
 * crear un producto con fotos (PNG chico generado acá, comprimido a WebP en el navegador) y variantes,
 * publicarlo y verlo en la tienda; editar el precio en modo neto (con autoguardado y recuperación);
 * acciones masivas; una usuaria sin rol no puede usar las APIs; axe en listado y formulario.
 * Los productos de estos tests van en "Enterizos" y con nombres únicos: no cambian lo que cuentan los otros.
 */
import { randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { ADMIN_PRUEBA } from '../../scripts/supabase-local-auth';
import { calcularPrecios, precioListaDesdeNeto } from '../../src/lib/precios/calcularPrecios';
import { formatearPrecio } from '../../src/lib/formato/moneda';
import { SUPABASE_LOCAL, catalogoLocal, ipUnica, sqlLocal } from './datos';

const SITIO = 'http://localhost:4321';

test.beforeEach(async ({ page }) => {
  await page.setExtraHTTPHeaders({ 'cf-connecting-ip': ipUnica() });
});

const unico = () => `${String(Date.now()).slice(-6)}${String(Math.floor(Math.random() * 1000)).padStart(3, '0')}`;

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

/** PNG RGB chico de un color (para la subida de fotos). */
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

async function idCategoria(slug: string): Promise<string> {
  const [fila] = await sqlLocal<{ id: string }>(`select id from public.categories where slug = '${slug}' and parent_id is null`);
  return fila!.id;
}

/** Producto en borrador por la API (con la sesión de la página). La foto es solo una fila (no hace falta el archivo). */
async function crearPorApi(page: Page, nombre: string, precio: number): Promise<{ id: string; slug: string }> {
  const id = randomUUID();
  const r = await page.request.post('/api/admin/productos/guardar', {
    headers: { origin: SITIO },
    data: {
      producto: {
        id,
        nombre,
        category_id: await idCategoria('enterizos'),
        descripcion_md: '',
        composicion_md: '',
        cuidados_md: '',
        etiquetas: [],
        precio_lista: precio,
        precio_anterior: null,
        destacado: false,
        es_nuevo: false,
        orden: 0,
        estado: 'borrador',
        variantes: [{ talle: 'S', color: 'Negro', color_hex: '#1C1C1C', stock: 2 }],
        imagenes: [{ path: `${id}/${randomUUID()}`, alt: 'Foto de prueba' }],
      },
    },
  });
  expect(r.status(), await r.text()).toBe(200);
  return ((await r.json()) as { producto: { id: string; slug: string } }).producto;
}

test('crear un producto con fotos y variantes, publicarlo y verlo en la tienda con su precio y talles', async ({ page }) => {
  const nombre = `Enterizo Prueba ${unico()}`;
  await entrar(page, ADMIN_PRUEBA.email, ADMIN_PRUEBA.password, '/admin/productos');
  await expect(page.getByRole('heading', { name: 'Productos', level: 1 })).toBeVisible();
  await page.getByRole('link', { name: 'Nuevo producto' }).click();
  await expect(page.getByRole('heading', { name: 'Nuevo producto', level: 1 })).toBeVisible();
  const formulario = page.locator('[data-formulario-producto]');

  await page.getByLabel('Nombre', { exact: true }).fill(nombre);
  await page.getByLabel('Categoría').selectOption({ label: 'Enterizos' });
  await page.getByLabel('Descripción').fill('Un enterizo **cómodo** para entrenar.');
  await page.getByLabel(/Precio de lista \(con tarjeta\)/).fill('2490');
  const esperado = calcularPrecios(2490, (await catalogoLocal()).config);
  await expect(page.locator('[data-precio-lista]')).toHaveText(formatearPrecio(2490));
  await expect(page.locator('[data-precio-transferencia]')).toHaveText(formatearPrecio(esperado.transferencia));

  // Foto: un PNG chico → se comprime en el navegador a WebP en 3 tamaños y se sube.
  await page.locator('input[data-elegir-fotos]').setInputFiles({ name: 'frente.png', mimeType: 'image/png', buffer: png(40, 50, [201, 58, 110]) });
  await expect(page.locator('[data-foto="1"]')).toBeVisible({ timeout: 30_000 });
  // Un archivo que no es foto se rechaza antes de procesarlo.
  await page.locator('input[data-elegir-fotos]').setInputFiles({ name: 'notas.txt', mimeType: 'text/plain', buffer: Buffer.from('hola') });
  await expect(page.locator('[data-toast="error"]').filter({ hasText: 'no es una foto' })).toBeVisible();

  // Sin texto alternativo ni variantes no se publica.
  await formulario.getByRole('button', { name: 'Publicar' }).click();
  await expect(page.locator('[data-errores]')).toContainText('texto alternativo');
  await expect(page.locator('[data-errores]')).toContainText('al menos un talle');
  await page.getByLabel('Describí la foto (obligatorio)').fill('Enterizo rosa de frente');

  // Talles × colores → stock por celda.
  await page.getByRole('button', { name: 'S', exact: true }).click();
  await page.getByRole('button', { name: 'M', exact: true }).click();
  await page.getByLabel('Color nuevo').fill('Rosa');
  await page.getByRole('button', { name: 'Agregar color' }).click();
  await page.locator('[data-stock="Rosa|S"]').fill('3');
  await page.locator('[data-stock="Rosa|M"]').fill('0');

  const vista = page.locator('[data-vista-previa]:visible');
  await expect(vista).toContainText(nombre);
  await expect(vista.locator('[data-precios]')).toContainText(formatearPrecio(2490));
  await axeSinViolacionesSerias(page);

  await formulario.getByRole('button', { name: 'Publicar' }).click();
  await expect(page.locator('[data-estado-producto]')).toHaveText('Publicado');
  await expect(page.locator('[data-toast="exito"]').filter({ hasText: 'publicado' })).toBeVisible();
  await expect(page).toHaveURL(/\/admin\/productos\/[0-9a-f-]{36}$/);
  await expect(page.locator('[data-sin-guardar]')).toHaveCount(0);
  // El título pasa a ser el nombre del producto; Duplicar y Archivar quedan en "Más acciones".
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(nombre);
  await expect(page.getByRole('button', { name: 'Duplicar' })).toBeHidden();
  await page.locator('[data-mas-acciones] summary').click();
  await expect(page.getByRole('button', { name: 'Duplicar' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Archivar' })).toBeVisible();
  await page.locator('[data-mas-acciones] summary').click();

  const [fila] = await sqlLocal<{ id: string; slug: string; skus: string[] }>(
    `select p.id, p.slug, array_agg(v.sku order by v.orden) as skus from public.products p
     join public.product_variants v on v.product_id = p.id where p.nombre = '${nombre}' group by p.id`,
  );
  expect(fila!.slug).toMatch(/^enterizo-prueba-\d+$/);
  expect(fila!.skus).toHaveLength(2);
  // Los 3 tamaños en Storage, en productos/<producto>/<uuid>-{480,960,1600}.webp, como WebP.
  const storage = (await (await fetch(`${SUPABASE_LOCAL}/__test/storage`, { headers: { 'content-type': 'application/json' } })).json()) as {
    bucket: string;
    path: string;
    contentType: string;
    bytes: number;
  }[];
  const subidos = storage.filter((o) => o.bucket === 'productos' && o.path.startsWith(`${fila!.id}/`));
  expect(subidos.map((o) => o.path.replace(/^.*-(\d+)\.webp$/, '$1')).sort()).toEqual(['1600', '480', '960']);
  for (const o of subidos) {
    expect(o.contentType).toBe('image/webp');
    expect(o.bytes).toBeLessThanOrEqual(200_000);
  }

  // En la tienda (en dev el catálogo no se cachea): precio, talles (M agotado) y la foto.
  await page.goto(`/producto/${fila!.slug}`);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(nombre);
  await expect(page.locator('[data-precios]').first()).toContainText(formatearPrecio(2490));
  await expect(page.locator('[data-precios]').first()).toContainText(formatearPrecio(esperado.transferencia));
  await expect(page.locator('[data-opcion-talle="S"] [data-sin-stock]')).toHaveAttribute('data-sin-stock', 'false');
  await expect(page.locator('[data-opcion-talle="M"] [data-sin-stock]')).toHaveAttribute('data-sin-stock', 'true');
  const foto = page.getByRole('img', { name: 'Enterizo rosa de frente' }).first();
  await expect.poll(() => foto.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
});

test('editar el precio en modo neto, con autoguardado y recuperación del borrador', async ({ page }) => {
  await entrar(page, ADMIN_PRUEBA.email, ADMIN_PRUEBA.password, '/admin/productos');
  await expect(page.getByRole('heading', { name: 'Productos', level: 1 })).toBeVisible();
  const producto = await crearPorApi(page, `Enterizo Neto ${unico()}`, 1390);
  const config = (await catalogoLocal()).config;

  await page.goto(`/admin/productos/${producto.id}`);
  await page.getByLabel('Cargo lo que quiero cobrar (neto)').check();
  const campo = page.getByLabel(/Lo que querés cobrar/);
  await expect(campo).toHaveValue(String(calcularPrecios(1390, config).transferencia)); // el precio no cambia de golpe
  await expect(page.locator('[data-precio-lista]')).toHaveText(formatearPrecio(1390));

  await campo.fill('1500');
  const lista = precioListaDesdeNeto(1500, config);
  await expect(page.locator('[data-precio-lista]')).toHaveText(formatearPrecio(lista));
  await expect(page.locator('[data-precio-transferencia]')).toHaveText(formatearPrecio(calcularPrecios(lista, config).transferencia));
  await expect(page.locator('[data-sin-guardar]')).toBeVisible();

  // Autoguardado en el navegador → recargar → recuperar.
  await expect.poll(() => page.evaluate((id) => localStorage.getItem(`sg-admin-producto:${id}`), producto.id)).toContain('"precioTexto":"1500"');
  page.on('dialog', (d) => void d.accept());
  await page.reload();
  await expect(page.locator('[data-recuperar]')).toContainText('Tenés cambios sin guardar');
  await expect(page.locator('[data-precio-lista]')).toHaveText(formatearPrecio(1390));
  await page.getByRole('button', { name: 'Recuperar cambios' }).click();
  await expect(page.locator('[data-precio-lista]')).toHaveText(formatearPrecio(lista));

  await page.locator('[data-formulario-producto]').getByRole('button', { name: 'Guardar borrador' }).click();
  await expect(page.locator('[data-toast="exito"]').filter({ hasText: 'borrador' })).toBeVisible();
  await expect(page.locator('[data-sin-guardar]')).toHaveCount(0);
  const [fila] = await sqlLocal<{ precio_lista: number }>(`select precio_lista from public.products where id = '${producto.id}'`);
  expect(fila!.precio_lista).toBe(lista);
  expect(await page.evaluate((id) => localStorage.getItem(`sg-admin-producto:${id}`), producto.id)).toBeNull();
});

test('acciones masivas: publicar, cambiar precio por % con vista previa y archivar', async ({ page }) => {
  await entrar(page, ADMIN_PRUEBA.email, ADMIN_PRUEBA.password, '/admin/productos');
  await expect(page.getByRole('heading', { name: 'Productos', level: 1 })).toBeVisible();
  const prefijo = `Masivo ${unico()}`;
  await crearPorApi(page, `${prefijo} A`, 1390);
  await crearPorApi(page, `${prefijo} B`, 2490);

  await page.getByLabel('Buscar', { exact: true }).fill(prefijo);
  await page.getByRole('button', { name: 'Filtrar' }).click();
  const lista = page.locator('[data-lista-productos]');
  await expect(lista.locator('li')).toHaveCount(2);
  await expect(page.locator('[data-total-productos]')).toHaveText('2 productos');
  await axeSinViolacionesSerias(page);

  const dialogo = page.getByRole('dialog');
  await page.getByLabel('Elegir todos los de esta página').check();
  await expect(page.locator('[data-acciones-masivas]')).toContainText('2 productos elegidos');
  await page.getByLabel('Acción').selectOption('publicar');
  await page.getByRole('button', { name: 'Aplicar' }).click();
  await expect(dialogo).toContainText('¿Publicar 2 productos?');
  await dialogo.getByRole('button', { name: 'Sí, publicar' }).click();
  await expect(page.locator('[data-toast="exito"]')).toContainText('actualizamos');
  await expect(lista.locator('[data-estado="publicado"]')).toHaveCount(2);

  await page.getByLabel('Elegir todos los de esta página').check();
  await page.getByLabel('Acción').selectOption('precio');
  await page.getByLabel(/Porcentaje/).fill('10');
  await page.getByRole('button', { name: 'Ver vista previa' }).click();
  const previa = dialogo.locator('[data-vista-previa-precios]');
  await expect(previa).toContainText(`${formatearPrecio(1390)}${formatearPrecio(1590)}`);
  await expect(previa).toContainText(`${formatearPrecio(2490)}${formatearPrecio(2790)}`);
  // Todavía no cambió nada.
  expect((await sqlLocal<{ n: number }>(`select count(*)::int as n from public.products where nombre like '${prefijo}%' and precio_lista in (1590, 2790)`))[0]!.n).toBe(0);
  await dialogo.getByRole('button', { name: 'Confirmar precios' }).click();
  await expect(lista.locator('[data-precio-admin]').filter({ hasText: formatearPrecio(1590) })).toHaveCount(1);
  await expect(lista.locator('[data-precio-admin]').filter({ hasText: formatearPrecio(2790) })).toHaveCount(1);

  await page.getByLabel('Elegir todos los de esta página').check();
  await page.getByLabel('Acción').selectOption('archivar');
  await page.getByRole('button', { name: 'Aplicar' }).click();
  await dialogo.getByRole('button', { name: 'Sí, archivar' }).click();
  await expect(page.locator('[data-sin-productos]')).toBeVisible(); // "activos" no muestra archivados
  await page.getByLabel('Estado').selectOption('archivado');
  await page.getByRole('button', { name: 'Filtrar' }).click();
  await expect(lista.locator('[data-estado="archivado"]')).toHaveCount(2);
});

test('una usuaria sin rol admin no puede usar las APIs de productos (ni sin sesión, ni desde otro sitio)', async ({ page }) => {
  const email = `e2e-clienta-prod-${unico()}@sheglam.test`;
  const password = 'contraseña-de-prueba-e2e';
  const r = await fetch(`${SUPABASE_LOCAL}/__test/usuario`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, admin: false }),
  });
  expect(r.ok).toBe(true);

  const apis: [string, 'post' | 'delete', unknown][] = [
    ['/api/admin/productos/guardar', 'post', { producto: { id: randomUUID() } }],
    ['/api/admin/productos/masivo', 'post', { ids: [randomUUID()], accion: 'archivar' }],
    ['/api/admin/productos/duplicar', 'post', { id: randomUUID() }],
    ['/api/admin/productos/fotos', 'delete', { path: `${randomUUID()}/${randomUUID()}` }],
  ];
  // Sin sesión: 401.
  for (const [url, metodo, data] of apis) {
    expect((await page.request[metodo](url, { headers: { origin: SITIO }, data })).status(), url).toBe(401);
  }
  await entrar(page, email, password, '/admin/productos');
  await expect(page.getByRole('heading', { name: 'Productos', level: 1 })).toHaveCount(0); // 404 para ella
  for (const [url, metodo, data] of apis) {
    expect((await page.request[metodo](url, { headers: { origin: SITIO }, data })).status(), url).toBe(403);
  }
  const subida = await page.request.post('/api/admin/productos/fotos', {
    headers: { origin: SITIO },
    multipart: { producto: randomUUID(), f480: { name: 'a.webp', mimeType: 'image/webp', buffer: Buffer.from('RIFF') } },
  });
  expect(subida.status()).toBe(403);
  expect((await page.request.get('/admin/productos/nuevo')).status()).toBe(404);

  // La admin, desde otro origen: 403 antes de mirar la sesión.
  await page.context().clearCookies();
  await entrar(page, ADMIN_PRUEBA.email, ADMIN_PRUEBA.password, '/admin/productos');
  await expect(page.getByRole('heading', { name: 'Productos', level: 1 })).toBeVisible();
  const ajena = await page.request.post('/api/admin/productos/masivo', { headers: { origin: 'https://malo.example' }, data: { ids: [randomUUID()], accion: 'archivar' } });
  expect(ajena.status()).toBe(403);
});
