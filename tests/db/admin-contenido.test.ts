/**
 * Fase 5d: contenido y configuración del panel (supabase/migrations/20261127000004_admin_contenido.sql) con las
 * migraciones reales en PGlite: permisos, validaciones, orden y activo, borrar (y lo que no se borra),
 * imágenes que quedan sin uso, recalcular precios con vista previa y p_esperados (= la cuenta de TypeScript) y
 * guardar la configuración (versión, validaciones, registro).
 */
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { aplicarDescuento, precioListaDesdeNeto } from '../../src/lib/precios/calcularPrecios';
import { vistaPreviaRecalcular } from '../../src/lib/precios/recalcular';
import type { ConfigPrecios } from '../../src/lib/precios/tipos';
import { crearBase, type Base } from './base';
import { ErrorRpc, llamarRpc } from './rpc';

let base: Base;
let admin: string;
let clienta: string;
let categorias: Record<string, string>;

const claims = (sub: string) => ({ sub, role: 'authenticated' });
const comoAdmin = <T = Record<string, unknown>>(fn: string, args: Record<string, unknown>) =>
  llamarRpc(base.db, fn, args, { rol: 'authenticated', claims: claims(admin) }) as Promise<T>;
const sql = async <T = Record<string, unknown>>(texto: string, params: unknown[] = []) => (await base.db.query<T>(texto, params)).rows;
async function errorDe(promesa: Promise<unknown>): Promise<{ codigo: string; mensaje: string } | null> {
  try {
    await promesa;
    return null;
  } catch (error) {
    if (error instanceof ErrorRpc) return { codigo: error.codigo, mensaje: error.message };
    throw error;
  }
}
const guardar = (seccion: string, datos: Record<string, unknown>) => comoAdmin<{ ok: boolean; id: string; creado: boolean; archivos_borrar: string[] }>('admin_guardar_contenido', { p_seccion: seccion, p_datos: datos });
const catalogo = async () => (await llamarRpc(base.db, 'catalogo_publico', {}, { rol: 'anon' })) as Record<string, { texto?: string }[]>;
const version = async () => (await sql<{ v: string }>(`select to_jsonb(updated_at) #>> '{}' as v from public.settings`))[0]!.v;

beforeAll(async () => {
  base = await crearBase();
  admin = await base.crearUsuario({ admin: true });
  clienta = await base.crearUsuario();
  const filas = await sql<{ slug: string; id: string }>(`select slug, id from public.categories where parent_id is null`);
  categorias = Object.fromEntries(filas.map((f) => [f.slug, f.id]));
});

const API: [string, string, Record<string, unknown>][] = [
  ['admin_contenido(text, uuid)', 'admin_contenido', { p_seccion: 'anuncios' }],
  ['admin_contenido_resumen()', 'admin_contenido_resumen', {}],
  ['admin_guardar_contenido(text, jsonb)', 'admin_guardar_contenido', { p_seccion: 'anuncios', p_datos: { id: randomUUID(), texto: 'Hackeado' } }],
  ['admin_mover_contenido(text, uuid, integer)', 'admin_mover_contenido', { p_seccion: 'anuncios', p_id: randomUUID(), p_direccion: 1 }],
  ['admin_activar_contenido(text, uuid, boolean)', 'admin_activar_contenido', { p_seccion: 'anuncios', p_id: randomUUID(), p_activo: false }],
  ['admin_borrar_contenido(text, uuid)', 'admin_borrar_contenido', { p_seccion: 'anuncios', p_id: randomUUID() }],
  ['admin_configuracion()', 'admin_configuracion', {}],
  ['admin_guardar_configuracion(text, jsonb, timestamptz)', 'admin_guardar_configuracion', { p_seccion: 'whatsapp', p_valores: { whatsapp: '59899123456' }, p_version: '2026-01-01T00:00:00Z' }],
  ['admin_recalcular_precios(jsonb, uuid[], boolean, jsonb)', 'admin_recalcular_precios', { p_config: { mp_comision_pct: 1, mp_cuotas_sin_interes_pct: 1, iva_pct: 22, cuotas_sin_interes_max: 6 } }],
];
const HELPERS = [
  'admin_leer_texto(jsonb, text, text, integer, boolean)',
  'admin_leer_url(jsonb, text, text)',
  'admin_leer_imagen(jsonb, text, text, boolean)',
  'admin_leer_uuids(jsonb, text, text, integer)',
  'admin_archivos_libres(text[])',
  'pct_transferencia_de(numeric, numeric, numeric, numeric)',
  'precio_con_descuento(integer, numeric)',
  'precio_lista_desde_neto(integer, numeric)',
  'admin_leer_config_precios(jsonb)',
  'config_precios_actual()',
  'admin_guardar_banners(uuid, jsonb)',
  'admin_guardar_cupones(uuid, jsonb)',
  'admin_contenido_item(text, uuid)',
  'admin_contenido_lista(text)',
  'admin_opciones_contenido()',
  'admin_tabla_contenido(text)',
];

describe('permisos', () => {
  it('la API: solo authenticated, SECURITY DEFINER y search_path vacío; los helpers, nadie', async () => {
    for (const f of [...API.map((a) => a[0]), ...HELPERS]) {
      const [fila] = await sql(
        `select has_function_privilege('anon', $1::text, 'execute') as anon,
                has_function_privilege('authenticated', $1::text, 'execute') as auth,
                has_function_privilege('service_role', $1::text, 'execute') as servicio,
                p.prosecdef as definer, array_to_string(p.proconfig, ',') as config
         from pg_proc p where p.oid = $1::text::regprocedure`,
        [`public.${f}`],
      );
      const esApi = API.some((a) => a[0] === f);
      expect({ anon: fila!['anon'], auth: fila!['auth'], servicio: fila!['servicio'] }, f).toEqual({ anon: false, auth: esApi, servicio: false });
      expect(fila!['config'], f).toBe('search_path=""');
      if (esApi) expect(fila!['definer'], f).toBe(true);
    }
  });

  it('anon y la service role no las ejecutan; una usuaria sin rol admin recibe 42501; no se escribe nada', async () => {
    for (const [, fn, args] of API) {
      expect((await errorDe(llamarRpc(base.db, fn, args, { rol: 'anon' })))?.codigo, `${fn} anon`).toBe('42501');
      expect((await errorDe(llamarRpc(base.db, fn, args, { rol: 'service_role' })))?.codigo, `${fn} service`).toBe('42501');
      expect((await errorDe(llamarRpc(base.db, fn, args, { rol: 'authenticated', claims: claims(clienta) })))?.codigo, `${fn} clienta`).toBe('42501');
    }
    expect(await sql(`select 1 from public.announcements where texto = 'Hackeado'`)).toEqual([]);
    expect((await sql<{ w: string }>(`select whatsapp as w from public.settings`))[0]!.w).toBe('59800000000');
  });
});

describe('contenido', () => {
  it('anuncio: crear (id del navegador; reintentar edita), verlo en la tienda, desactivar, programar y validar', async () => {
    const id = randomUUID();
    const r = await guardar('anuncios', { id, texto: '  Nuevo drop el viernes 🤎 ', url: '/coleccion/drop', activo: true });
    expect(r).toEqual({ ok: true, id, creado: true, archivos_borrar: [] });
    expect((await guardar('anuncios', { id, texto: 'Nuevo drop el viernes 🤎', url: '/coleccion/drop' })).creado).toBe(false);
    expect((await catalogo())['anuncios']!.map((a) => a.texto)).toContain('Nuevo drop el viernes 🤎');
    const orden = await sql<{ orden: number }>(`select orden from public.announcements where id = $1`, [id]);
    expect(orden[0]!.orden).toBe(4); // al final de los 3 del seed

    await comoAdmin('admin_activar_contenido', { p_seccion: 'anuncios', p_id: id, p_activo: false });
    expect((await catalogo())['anuncios']!.map((a) => a.texto)).not.toContain('Nuevo drop el viernes 🤎');
    await guardar('anuncios', { id, texto: 'Programado', activo: true, desde: '2099-01-01T00:00:00Z' });
    expect((await catalogo())['anuncios']!.map((a) => a.texto)).not.toContain('Programado');

    const mal = async (datos: Record<string, unknown>) => (await errorDe(guardar('anuncios', { id: randomUUID(), ...datos }))) ?? { codigo: 'ok', mensaje: '' };
    expect(await mal({ texto: '' })).toEqual({ codigo: '22023', mensaje: 'Completá «Texto».' });
    expect(await mal({ texto: 'x'.repeat(141) })).toMatchObject({ codigo: '22023', mensaje: '«Texto» puede tener hasta 140 caracteres.' });
    expect(await mal({ texto: 'a', url: '//evil.com/x' })).toMatchObject({ codigo: '22023', mensaje: expect.stringMatching(/empiece con \//) });
    expect(await mal({ texto: 'a', url: 'javascript:alert(1)' })).toMatchObject({ codigo: '22023' });
    expect(await mal({ texto: 'a', desde: '2026-12-02T00:00:00Z', hasta: '2026-12-01T00:00:00Z' })).toMatchObject({ mensaje: expect.stringMatching(/posterior/) });
    expect(await mal({ texto: 'a', desde: '2026-12-02' })).toMatchObject({ mensaje: '«Desde» no es una fecha válida.' });
    expect(await mal({ texto: 'a', activo: 'sí' })).toMatchObject({ codigo: '22023' });

    const eventos = await sql<{ accion: string }>(`select accion from public.admin_eventos where entidad = 'anuncio' and entidad_id = $1 order by id`, [id]);
    expect(eventos.map((e) => e.accion)).toEqual(['crear', 'editar', 'desactivar', 'editar']);
  });

  it('orden ↑↓: intercambia con la vecina y no se pasa de las puntas', async () => {
    const ids = (await sql<{ id: string }>(`select id from public.announcements order by orden, created_at, id`)).map((f) => f.id);
    expect(await comoAdmin('admin_mover_contenido', { p_seccion: 'anuncios', p_id: ids[1], p_direccion: -1 })).toEqual({ ok: true, movido: true });
    const despues = (await sql<{ id: string }>(`select id from public.announcements order by orden, id`)).map((f) => f.id);
    expect(despues.slice(0, 2)).toEqual([ids[1], ids[0]]);
    expect(await comoAdmin('admin_mover_contenido', { p_seccion: 'anuncios', p_id: ids[1], p_direccion: -1 })).toEqual({ ok: true, movido: false });
    const ultimo = despues.at(-1);
    expect(await comoAdmin('admin_mover_contenido', { p_seccion: 'anuncios', p_id: ultimo, p_direccion: 1 })).toEqual({ ok: true, movido: false });
    expect((await sql<{ n: number }>(`select count(distinct orden)::int as n from public.announcements`))[0]!.n).toBe(despues.length);
    expect((await errorDe(comoAdmin('admin_mover_contenido', { p_seccion: 'cupones', p_id: ids[0], p_direccion: 1 })))?.codigo).toBe('22023');
  });

  it('banner con imagen: la imagen reemplazada vuelve en archivos_borrar solo si nadie más la usa', async () => {
    const id = randomUUID();
    const vieja = `banners/${randomUUID()}`;
    const nueva = `banners/${randomUUID()}`;
    await guardar('banners', { id, ubicacion: 'secundario', imagen_desktop: vieja, titulo: 'Verano', cta_texto: 'Ver', cta_url: '/promo' });
    const otro = randomUUID();
    await guardar('banners', { id: otro, ubicacion: 'secundario', imagen_desktop: vieja });
    expect((await guardar('banners', { id, ubicacion: 'secundario', imagen_desktop: nueva })).archivos_borrar).toEqual([]); // el otro la usa
    expect(await comoAdmin('admin_borrar_contenido', { p_seccion: 'banners', p_id: otro })).toEqual({ ok: true, archivos_borrar: [vieja] });
    expect(await comoAdmin('admin_borrar_contenido', { p_seccion: 'banners', p_id: id })).toEqual({ ok: true, archivos_borrar: [nueva] });
    // Placeholders y links de otros sitios: el path no se acepta; CTA a medias tampoco.
    expect((await errorDe(guardar('banners', { id: randomUUID(), imagen_desktop: '//evil.com/x.svg' })))?.mensaje).toMatch(/volvé a subir/);
    expect((await errorDe(guardar('banners', { id: randomUUID(), imagen_desktop: 'https://x.com/a.webp' })))?.mensaje).toMatch(/volvé a subir/);
    expect((await errorDe(guardar('banners', { id: randomUUID(), imagen_desktop: vieja, cta_texto: 'Ver' })))?.mensaje).toMatch(/texto y el link/);
    expect((await errorDe(guardar('banners', { id: randomUUID() })))?.mensaje).toBe('Subí «Imagen para computadora».');
  });

  it('banner nuevo: queda primero en la lista (la portada muestra el primero activo)', async () => {
    const id = randomUUID();
    await guardar('banners', { id, ubicacion: 'hero', imagen_desktop: `banners/${randomUUID()}` });
    const filas = await sql<{ id: string }>(`select id from public.banners order by orden, created_at limit 1`);
    expect(filas[0]!.id).toBe(id);
    await comoAdmin('admin_borrar_contenido', { p_seccion: 'banners', p_id: id });
  });

  it('look con hotspots, Instagram inactivo, Ustedes con producto', async () => {
    const [p1, p2] = (await sql<{ id: string }>(`select id from public.products where estado = 'publicado' order by nombre limit 2`)).map((f) => f.id);
    const look = randomUUID();
    await guardar('looks', { id: look, imagen_path: `looks/${randomUUID()}`, titulo: 'Look', hotspots: [{ product_id: p1, x_pct: 10.5, y_pct: 90 }, { product_id: p2, x_pct: 50, y_pct: 50 }] });
    expect(await sql(`select x_pct::float as x, y_pct::float as y from public.look_hotspots where look_id = $1 order by x_pct`, [look])).toEqual([{ x: 10.5, y: 90 }, { x: 50, y: 50 }]);
    expect((await errorDe(guardar('looks', { id: look, imagen_path: '/placeholders/look-1.svg', hotspots: [{ product_id: p1, x_pct: 101, y_pct: 0 }] })))?.codigo).toBe('22023');
    expect((await errorDe(guardar('looks', { id: look, imagen_path: '/placeholders/look-1.svg', hotspots: [{ product_id: p1, x_pct: 1, y_pct: 1 }, { product_id: p1, x_pct: 2, y_pct: 2 }] })))?.mensaje).toMatch(/una sola vez/);
    expect((await errorDe(guardar('looks', { id: look, imagen_path: '/placeholders/look-1.svg', hotspots: [{ product_id: randomUUID(), x_pct: 1, y_pct: 1 }] })))?.mensaje).toMatch(/ya no existe/);

    const ig = (await sql<{ id: string }>(`select id from public.instagram_posts order by orden limit 1`))[0]!.id;
    const antes = (await catalogo())['instagram']!.length;
    await comoAdmin('admin_activar_contenido', { p_seccion: 'instagram', p_id: ig, p_activo: false });
    expect((await catalogo())['instagram']!.length).toBe(antes - 1);
    expect((await errorDe(guardar('instagram', { id: randomUUID(), imagen_path: `instagram/${randomUUID()}`, url: '/no-es-instagram' })))?.mensaje).toMatch(/https/);

    const foto = randomUUID();
    await guardar('ustedes', { id: foto, imagen_path: `ustedes/${randomUUID()}`, product_id: p1 });
    expect(await comoAdmin('admin_contenido', { p_seccion: 'ustedes', p_id: foto })).toMatchObject({ item: { product_id: p1, activo: true } });
  });

  it('guía de talles por categoría: tabla validada, una por categoría, visible en el catálogo', async () => {
    const id = randomUUID();
    await guardar('guias', { id, category_id: categorias['chaquetas'], titulo: 'Guía de chaquetas', tabla: { columnas: [' Talle ', 'Busto'], filas: [['S', ' 80-84 '], ['M', '84-88']] }, notas_md: '*Medidas del cuerpo*' });
    const guias = (await catalogo())['guias_talles'] as unknown as { category_id: string; tabla: unknown }[];
    expect(guias.find((g) => g.category_id === categorias['chaquetas'])?.tabla).toEqual({ columnas: ['Talle', 'Busto'], filas: [['S', '80-84'], ['M', '84-88']] });
    expect((await errorDe(guardar('guias', { id: randomUUID(), category_id: categorias['chaquetas'], titulo: 'Otra', tabla: { columnas: ['T'], filas: [] } })))?.mensaje).toMatch(/ya tiene su guía/);
    expect((await errorDe(guardar('guias', { id, category_id: categorias['chaquetas'], titulo: 'G', tabla: { columnas: ['T', 'B'], filas: [['S']] } })))?.mensaje).toMatch(/una celda por columna/);
    expect((await errorDe(guardar('guias', { id, category_id: categorias['chaquetas'], titulo: 'G', tabla: { columnas: [], filas: [] } })))?.mensaje).toMatch(/entre 1 y 8 columnas/);
  });

  it('colecciones y conjuntos: slug libre, productos en orden; conjunto con 2 o más', async () => {
    const [p1, p2, p3] = (await sql<{ id: string }>(`select id from public.products order by nombre limit 3`)).map((f) => f.id);
    const col = randomUUID();
    await guardar('colecciones', { id: col, nombre: 'Drop Navidad', productos: [p3, p1, p3], lanzamiento_at: '2026-12-20T13:00:00Z', mostrar_cuenta_regresiva: true });
    expect(await comoAdmin('admin_contenido', { p_seccion: 'colecciones', p_id: col })).toMatchObject({ item: { slug: 'drop-navidad', productos: [p3, p1], activo: true } });
    const col2 = randomUUID();
    await guardar('colecciones', { id: col2, nombre: 'Drop Navidad' });
    expect((await sql<{ slug: string }>(`select slug from public.collections where id = $1`, [col2]))[0]!.slug).toBe('drop-navidad-2');
    expect((await errorDe(guardar('colecciones', { id: col2, nombre: 'X', slug: 'drop-navidad' })))?.mensaje).toMatch(/Ya hay otra con esa dirección/);
    expect((await errorDe(guardar('colecciones', { id: col2, nombre: 'X', mostrar_cuenta_regresiva: true })))?.mensaje).toMatch(/fecha de lanzamiento/);
    expect((await errorDe(guardar('conjuntos', { id: randomUUID(), nombre: 'Solo', productos: [p1] })))?.mensaje).toMatch(/al menos 2/);
    const conj = randomUUID();
    await guardar('conjuntos', { id: conj, nombre: 'Combo', productos: [p2, p1] });
    expect((await sql(`select product_id from public.bundle_items where bundle_id = $1 order by orden`, [conj])).map((f) => f['product_id'])).toEqual([p2, p1]);
  });

  it('categorías: jerárquicas (dos niveles), renombrar no cambia la dirección y NO se borra una con productos', async () => {
    const id = randomUUID();
    await guardar('categorias', { id, nombre: 'Bodies', parent_id: null });
    await guardar('categorias', { id, nombre: 'Bodies y enteritos' });
    expect((await sql(`select slug, nombre from public.categories where id = $1`, [id]))[0]).toEqual({ slug: 'bodies', nombre: 'Bodies y enteritos' });
    const hija = randomUUID();
    await guardar('categorias', { id: hija, nombre: 'Manga larga', parent_id: id });
    expect((await errorDe(guardar('categorias', { id: randomUUID(), nombre: 'Nieta', parent_id: hija })))?.mensaje).toMatch(/categoría principal/);
    expect((await errorDe(guardar('categorias', { id, nombre: 'Bodies', parent_id: categorias['tops'] })))?.mensaje).toMatch(/tiene subcategorías/);
    expect((await errorDe(guardar('categorias', { id, nombre: 'Bodies', parent_id: id })))?.mensaje).toMatch(/sí misma/);

    // Con productos (tops tiene del seed): no se borra, aunque se puede desactivar.
    expect(await errorDe(comoAdmin('admin_borrar_contenido', { p_seccion: 'categorias', p_id: categorias['tops'] }))).toEqual({
      codigo: '22023',
      mensaje: expect.stringMatching(/^No se puede borrar: tiene \d+ producto\(s\)/),
    });
    expect(await sql(`select 1 from public.categories where id = $1`, [categorias['tops']])).toHaveLength(1);
    expect((await errorDe(comoAdmin('admin_borrar_contenido', { p_seccion: 'categorias', p_id: id })))?.mensaje).toMatch(/subcategorías/);
    // Una promo la usa (shorts tiene promo 2x y productos: primero el mensaje de productos).
    expect(await comoAdmin('admin_borrar_contenido', { p_seccion: 'categorias', p_id: hija })).toEqual({ ok: true, archivos_borrar: [] });
    expect(await comoAdmin('admin_borrar_contenido', { p_seccion: 'categorias', p_id: id })).toEqual({ ok: true, archivos_borrar: [] });
    // Orden entre hermanas.
    const raiz = (await sql<{ id: string }>(`select id from public.categories where parent_id is null order by orden, created_at, id`)).map((f) => f.id);
    await comoAdmin('admin_mover_contenido', { p_seccion: 'categorias', p_id: raiz[1], p_direccion: -1 });
    expect((await sql<{ id: string }>(`select id from public.categories where parent_id is null order by orden, id limit 1`))[0]!.id).toBe(raiz[1]);
  });

  it('relacionados de un producto, cupones (usos, no se borra uno usado) y promos (alcance obligatorio)', async () => {
    const [p1, p2, p3] = (await sql<{ id: string }>(`select id from public.products order by nombre limit 3`)).map((f) => f.id);
    await guardar('relacionados', { product_id: p1, completa_el_look: [p2, p3], tambien_te_puede_gustar: [p3] });
    expect(await comoAdmin('admin_contenido', { p_seccion: 'relacionados', p_id: p1 })).toMatchObject({ item: { completa_el_look: [p2, p3], tambien_te_puede_gustar: [p3] } });
    expect((await errorDe(guardar('relacionados', { product_id: p1, completa_el_look: [p1] })))?.mensaje).toMatch(/consigo mismo/);

    const cupon = randomUUID();
    await guardar('cupones', { id: cupon, codigo: 'verano10', tipo: 'porcentaje', valor: 10, usos_max: 5 });
    expect((await sql(`select codigo::text as c from public.coupons where id = $1`, [cupon]))[0]).toEqual({ c: 'VERANO10' });
    expect((await errorDe(guardar('cupones', { id: randomUUID(), codigo: 'VERANO10', tipo: 'envio_gratis' })))?.mensaje).toMatch(/Ya hay un cupón/);
    expect((await errorDe(guardar('cupones', { id: randomUUID(), codigo: 'X1Y', tipo: 'porcentaje', valor: 0 })))?.mensaje).toMatch(/entre 1 y 100/);
    expect((await errorDe(guardar('cupones', { id: randomUUID(), codigo: 'con espacio', tipo: 'envio_gratis' })))?.mensaje).toMatch(/3 a 30/);
    await sql(
      `insert into public.orders (email, nombre, telefono, metodo_envio, metodo_pago, subtotal, total, coupon_id, descuento_cupon)
       values ('a@test.uy', 'Ana', '59899123456', 'retiro_salinas', 'transferencia', 1000, 900, $1, 100)`,
      [cupon],
    );
    expect(await comoAdmin('admin_contenido', { p_seccion: 'cupones', p_id: cupon })).toMatchObject({ item: { usos: { pagados: 0, pedidos: [{ total: 900 }] } } });
    expect((await errorDe(comoAdmin('admin_borrar_contenido', { p_seccion: 'cupones', p_id: cupon })))?.mensaje).toMatch(/ya se usó en pedidos/);

    expect((await errorDe(guardar('promos', { id: randomUUID(), nombre: 'Sin alcance', tipo: 'porcentaje', porcentaje: 10 })))?.mensaje).toMatch(/a qué productos/);
    expect((await errorDe(guardar('promos', { id: randomUUID(), nombre: '2x', tipo: 'n_por_precio', cantidad: 2, categorias: [categorias['tops']] })))?.mensaje).toMatch(/cantidad.*precio/);
    const promo = randomUUID();
    await guardar('promos', { id: promo, nombre: '15 % tops', tipo: 'porcentaje', porcentaje: 15.5, categorias: [categorias['tops']], prioridad: 5, aplica_descuento_metodo: false });
    const enCatalogo = ((await catalogo())['promociones'] as unknown as { id: string; porcentaje: number; categorias: string[] }[]).find((p) => p.id === promo);
    expect(enCatalogo).toMatchObject({ porcentaje: 15.5, categorias: [categorias['tops']] });
    expect((await errorDe(comoAdmin('admin_borrar_contenido', { p_seccion: 'categorias', p_id: categorias['tops'] })))?.mensaje).toMatch(/producto/);
    expect(await comoAdmin('admin_borrar_contenido', { p_seccion: 'promos', p_id: promo })).toEqual({ ok: true, archivos_borrar: [] });
  });

  it('listado y resumen', async () => {
    const lista = await comoAdmin<{ items: { titulo: string; activo: boolean | null }[]; opciones: { productos: unknown[] } }>('admin_contenido', { p_seccion: 'cupones' });
    expect(lista.items.map((i) => i.titulo)).toContain('BIENVENIDA10');
    expect(lista.opciones.productos.length).toBeGreaterThan(0);
    const resumen = await comoAdmin<Record<string, number>>('admin_contenido_resumen', {});
    expect(Object.keys(resumen).sort()).toEqual(['anuncios', 'banners', 'categorias', 'colecciones', 'conjuntos', 'cupones', 'guias', 'instagram', 'looks', 'promos', 'relacionados', 'ustedes']);
    expect((await errorDe(comoAdmin('admin_contenido', { p_seccion: 'otra' })))?.codigo).toBe('22023');
  });
});

describe('recalcular precios de lista (vista previa + p_esperados)', () => {
  const CONFIG_SEED: ConfigPrecios = { mp_comision_pct: 5.99, mp_cuotas_sin_interes_pct: 2.49, iva_pct: 22, cuotas_sin_interes_max: 6, descuento_transferencia_pct_override: null, descuento_efectivo_pct: null };

  it('los helpers SQL dan lo mismo que TypeScript', async () => {
    for (const pct of [0, 8, 10, 12.5, 14, 33.33, 49]) {
      for (const monto of [1, 90, 1390, 2241, 2490, 9999, 123457]) {
        const [fila] = await sql<{ d: number; l: number }>(`select public.precio_con_descuento($1, $2) as d, public.precio_lista_desde_neto($1, $2) as l`, [monto, pct]);
        expect(fila!.d, `${String(monto)} ${String(pct)}`).toBe(aplicarDescuento(monto, pct));
        expect(fila!.l, `${String(monto)} ${String(pct)}`).toBe(precioListaDesdeNeto(monto, { ...CONFIG_SEED, descuento_transferencia_pct_override: pct }));
      }
    }
  });

  it('vista previa = la cuenta de TypeScript, no escribe nada; aplicar exige lo que se vio', async () => {
    const nueva = { ...CONFIG_SEED, mp_comision_pct: 9.5 };
    const productosAntes = await sql<{ id: string; nombre: string; precio_lista: number; precio_anterior: number | null }>(
      `select id, nombre, precio_lista, precio_anterior from public.products where estado <> 'archivado' order by id`,
    );
    const vista = await comoAdmin<{ productos: { id: string; antes: number; despues: number; precio_anterior_despues: number | null }[]; cambian: number; pct_actual: number; pct_nuevo: number; config_actual: Record<string, unknown> }>(
      'admin_recalcular_precios',
      { p_config: nueva },
    );
    const ts = vistaPreviaRecalcular(productosAntes, CONFIG_SEED, nueva);
    expect({ actual: vista.pct_actual, nuevo: vista.pct_nuevo }).toEqual({ actual: ts.pctActual, nuevo: ts.pctNuevo });
    expect(vista.cambian).toBe(ts.cambian);
    const porId = new Map(ts.filas.map((f) => [f.id, f]));
    for (const f of vista.productos) {
      expect({ despues: f.despues, anterior: f.precio_anterior_despues }, f.id).toEqual({ despues: porId.get(f.id)!.despues, anterior: porId.get(f.id)!.precio_anterior_despues });
    }
    expect(await sql(`select id, nombre, precio_lista, precio_anterior from public.products where estado <> 'archivado' order by id`)).toEqual(productosAntes);

    const esperados = { config: vista.config_actual, precios: Object.fromEntries(vista.productos.map((p) => [p.id, p.antes])) };
    expect((await errorDe(comoAdmin('admin_recalcular_precios', { p_config: nueva, p_aplicar: true })))?.codigo).toBe('40001');
    // Un precio cambió desde la vista previa → 40001 y nada cambia.
    const uno = vista.productos[0]!;
    await sql(`update public.products set precio_lista = precio_lista + 100 where id = $1`, [uno.id]);
    expect((await errorDe(comoAdmin('admin_recalcular_precios', { p_config: nueva, p_aplicar: true, p_esperados: esperados })))?.codigo).toBe('40001');
    await sql(`update public.products set precio_lista = precio_lista - 100 where id = $1`, [uno.id]);
    // La configuración guardada cambió desde la vista previa → 40001.
    expect((await errorDe(comoAdmin('admin_recalcular_precios', { p_config: nueva, p_aplicar: true, p_esperados: { ...esperados, config: { ...esperados.config, iva_pct: 10 } } })))?.codigo).toBe('40001');

    const r = await comoAdmin<{ aplicado: boolean; version: string }>('admin_recalcular_precios', { p_config: nueva, p_aplicar: true, p_esperados: esperados });
    expect(r.aplicado).toBe(true);
    const ahora = await sql<{ id: string; precio_lista: number }>(`select id, precio_lista from public.products where estado <> 'archivado' order by id`);
    expect(ahora.map((p) => p.precio_lista)).toEqual(ahora.map((p) => porId.get(p.id)!.despues));
    expect((await sql<{ c: number }>(`select mp_comision_pct::float as c from public.settings`))[0]!.c).toBe(9.5);
    expect((await sql(`select 1 from public.admin_eventos where entidad = 'configuracion' and accion = 'recalcular_precios'`)).length).toBe(1);
    expect((await sql<{ n: number }>(`select count(*)::int as n from public.admin_eventos where accion = 'precio_recalculado'`))[0]!.n).toBe(ts.cambian);
  });

  it('por categoría (con sus subcategorías): los demás productos no cambian', async () => {
    const actual = (await sql<{ c: Record<string, number | null> }>(`select public.config_precios_actual() as c`))[0]!.c;
    const nueva = { ...CONFIG_SEED, mp_comision_pct: 3 };
    const vista = await comoAdmin<{ productos: { id: string; antes: number }[]; config_actual: Record<string, unknown> }>('admin_recalcular_precios', { p_config: nueva, p_categorias: [categorias['calzas']] });
    const deCalzas = await sql<{ id: string }>(
      `select p.id from public.products p join public.categories c on c.id = p.category_id
       where p.estado <> 'archivado' and (c.id = $1 or c.parent_id = $1)`,
      [categorias['calzas']],
    );
    expect(vista.productos.map((p) => p.id).sort()).toEqual(deCalzas.map((p) => p.id).sort());
    expect(deCalzas.length).toBeGreaterThan(0);
    const otros = await sql(`select id, precio_lista from public.products where category_id is distinct from $1 and category_id not in (select id from public.categories where parent_id = $1) order by id`, [categorias['calzas']]);
    await comoAdmin('admin_recalcular_precios', {
      p_config: nueva,
      p_categorias: [categorias['calzas']],
      p_aplicar: true,
      p_esperados: { config: vista.config_actual, precios: Object.fromEntries(vista.productos.map((p) => [p.id, p.antes])) },
    });
    expect(await sql(`select id, precio_lista from public.products where category_id is distinct from $1 and category_id not in (select id from public.categories where parent_id = $1) order by id`, [categorias['calzas']])).toEqual(otros);
    expect(actual['mp_comision_pct']).toBe(9.5);
    expect((await errorDe(comoAdmin('admin_recalcular_precios', { p_config: nueva, p_categorias: [] })))?.mensaje).toMatch(/al menos una categoría/);
    expect((await errorDe(comoAdmin('admin_recalcular_precios', { p_config: { ...nueva, mp_comision_pct: 45, mp_cuotas_sin_interes_pct: 10 } })))?.mensaje).toMatch(/demasiado/);
  });
});

describe('guardar la configuración', () => {
  it('por sección, con la versión que vio la admin; valida y deja registro; sin cambios no escribe', async () => {
    const v1 = await version();
    const r = await comoAdmin<{ ok: boolean; version: string; cambiados: string[] }>('admin_guardar_configuracion', {
      p_seccion: 'whatsapp',
      p_valores: { whatsapp: '59899123456' },
      p_version: v1,
    });
    expect(r.cambiados).toEqual(['whatsapp']);
    expect((await sql<{ w: string }>(`select whatsapp as w from public.settings`))[0]!.w).toBe('59899123456');
    expect((await llamarRpc(base.db, 'obtener_config_publica', {}, { rol: 'anon' })) as { whatsapp: string }).toMatchObject({ whatsapp: '59899123456' });
    // La versión vieja ya no sirve (otra pestaña).
    expect((await errorDe(comoAdmin('admin_guardar_configuracion', { p_seccion: 'whatsapp', p_valores: { whatsapp: '59899000111' }, p_version: v1 })))?.codigo).toBe('40001');
    const v2 = await version();
    expect(v2).toBe(r.version);
    expect(await comoAdmin('admin_guardar_configuracion', { p_seccion: 'whatsapp', p_valores: { whatsapp: '59899123456' }, p_version: v2 })).toEqual({ ok: true, version: v2, cambiados: [] });

    const mal = async (seccion: string, valores: Record<string, unknown>) => errorDe(comoAdmin('admin_guardar_configuracion', { p_seccion: seccion, p_valores: valores, p_version: await version() }));
    expect((await mal('whatsapp', { whatsapp: '59800000000' }))?.mensaje).toMatch(/uruguayo válido/);
    const plazos = {
      horas_reserva_transferencia_inicial: 24,
      horas_reserva_con_comprobante: 48,
      horas_reserva_efectivo: 72,
      horas_reserva_mercadopago: 2,
      horas_reserva_red_compartida: 6,
      horas_reserva_revisar_contacto: 12,
      tope_reserva_pendientes_pct: 50,
      stock_bajo_umbral: 2,
      max_emails_dia: 300,
      email_avisos_admin: 'Duena@Tienda.uy',
    };
    expect((await mal('plazos', { ...plazos, horas_reserva_efectivo: 0 }))?.mensaje).toMatch(/entre 1 y 168/);
    expect((await mal('plazos', { ...plazos, tope_reserva_pendientes_pct: 0.5 }))?.codigo).toBe('22023');
    expect((await mal('plazos', { ...plazos, email_avisos_admin: 'no-es-email' }))?.mensaje).toMatch(/email/);
    const g = await comoAdmin<{ cambiados: string[] }>('admin_guardar_configuracion', { p_seccion: 'plazos', p_valores: plazos, p_version: await version() });
    expect(g.cambiados.sort()).toEqual(['email_avisos_admin', 'horas_reserva_transferencia_inicial', 'max_emails_dia', 'stock_bajo_umbral', 'tope_reserva_pendientes_pct'].sort());
    expect((await sql(`select email_avisos_admin as e, tope_reserva_pendientes_pct::float as t from public.settings`))[0]).toEqual({ e: 'duena@tienda.uy', t: 50 });
    // Vacío = sin tope.
    await comoAdmin('admin_guardar_configuracion', { p_seccion: 'plazos', p_valores: { ...plazos, tope_reserva_pendientes_pct: null }, p_version: await version() });
    expect((await sql(`select tope_reserva_pendientes_pct as t from public.settings`))[0]).toEqual({ t: null });

    const envios = {
      retiro_salinas: { habilitado: true, direccion: 'Av. Principal 123', horarios: 'Lunes a viernes' },
      entrega_montevideo: { habilitado: true, precio: 300, dias: '' },
      agencia_interior: { habilitado: true, modo: 'precio_fijo', agencias: [' DAC ', 'UES'], precio: 200 },
      envio_gratis_umbral: 4000,
      efectivo_metodos_envio: ['retiro_salinas', 'retiro_salinas'],
    };
    await comoAdmin('admin_guardar_configuracion', { p_seccion: 'envios', p_valores: envios, p_version: await version() });
    expect((await sql(`select envios, envio_gratis_umbral as u, efectivo_metodos_envio::text[] as m from public.settings`))[0]).toEqual({
      envios: {
        retiro_salinas: { habilitado: true, direccion: 'Av. Principal 123', horarios: 'Lunes a viernes', precio: 0 },
        entrega_montevideo: { habilitado: true, precio: 300, zonas: [] },
        agencia_interior: { habilitado: true, modo: 'precio_fijo', agencias: ['DAC', 'UES'], precio: 200 },
      },
      u: 4000,
      m: ['retiro_salinas'],
    });
    expect((await mal('envios', { ...envios, retiro_salinas: { habilitado: false }, entrega_montevideo: { habilitado: false }, agencia_interior: { habilitado: false } }))?.mensaje).toMatch(/al menos una forma/);
    expect((await mal('envios', { ...envios, agencia_interior: { habilitado: true, modo: 'precio_fijo', agencias: ['DAC'] } }))?.mensaje).toMatch(/precio fijo/);
    expect((await mal('banco', { banco: 'BROU', titular: 'Ana', tipo_cuenta: 'Caja de ahorro', numero: '123', moneda: 'EUR' }))?.mensaje).toMatch(/moneda/);
    expect((await mal('pagos', { mp_comision_pct: 5.999, mp_cuotas_sin_interes_pct: 2.49, iva_pct: 22, cuotas_sin_interes_max: 6 }))?.mensaje).toMatch(/2 decimales/);
    expect((await mal('pagos', { mp_comision_pct: 5.99, mp_cuotas_sin_interes_pct: 2.49, iva_pct: 22, cuotas_sin_interes_max: 4 }))?.mensaje).toMatch(/1, 3, 6, 9 o 12/);
    expect((await mal('otra', {}))?.codigo).toBe('22023');

    const eventos = await sql<{ accion: string; detalle: { antes: Record<string, unknown>; despues: Record<string, unknown> } }>(
      `select accion, detalle from public.admin_eventos where entidad = 'configuracion' and accion like 'guardar_%' order by id`,
    );
    expect(eventos.map((e) => e.accion)).toEqual(['guardar_whatsapp', 'guardar_plazos', 'guardar_plazos', 'guardar_envios']);
    expect(eventos[0]!.detalle).toEqual({ antes: { whatsapp: '59800000000' }, despues: { whatsapp: '59899123456' } });

    const conf = await comoAdmin<{ settings: { whatsapp: string }; cron: { ok: boolean }; historial: { quien: string | null }[] }>('admin_configuracion', {});
    expect(conf.settings.whatsapp).toBe('59899123456');
    expect(conf.historial.length).toBeGreaterThan(0);
    expect(typeof conf.cron.ok).toBe('boolean');
  });
});
