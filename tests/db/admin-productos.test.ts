/**
 * Fase 5b: funciones de productos del panel (supabase/migrations/20261127000002_admin_productos.sql), con las
 * migraciones reales en PGlite: permisos, validaciones, transacción atómica, stock vs. reservas (con la
 * diferencia sobre lo que vio la admin), variantes archivadas, fotos, duplicar, acciones masivas y listado.
 */
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { redondearPrecioComercial } from '../../src/lib/precios/calcularPrecios';
import { slugTexto } from '../../src/lib/catalogo/consultas';
import { crearBase, type Base } from './base';
import { ErrorRpc, llamarRpc } from './rpc';

let base: Base;
let admin: string;
let clienta: string;
let categorias: Record<string, string>;

const claims = (sub: string) => ({ sub, role: 'authenticated' });
const comoAdmin = (fn: string, args: Record<string, unknown>) =>
  llamarRpc(base.db, fn, args, { rol: 'authenticated', claims: claims(admin) });

async function errorDe(promesa: Promise<unknown>): Promise<{ codigo: string; mensaje: string } | null> {
  try {
    await promesa;
    return null;
  } catch (error) {
    if (error instanceof ErrorRpc) return { codigo: error.codigo, mensaje: error.message };
    throw error;
  }
}

type Fila = Record<string, unknown>;
const sql = async <T = Fila>(texto: string, params: unknown[] = []) => (await base.db.query<T>(texto, params)).rows;

interface VarianteEntrada {
  id?: string | null;
  talle: string;
  color: string;
  color_hex?: string | null;
  stock: number;
  stock_visto?: number | null;
}
interface ImagenEntrada {
  id?: string | null;
  path: string;
  alt: string;
  color?: string | null;
  ancho?: number;
  alto?: number;
}

function productoBase(id: string = randomUUID(), extra: Record<string, unknown> = {}) {
  return {
    id,
    nombre: 'Top Ñandú Rosado',
    category_id: categorias['enterizos'],
    descripcion_md: 'Un **top** cómodo.',
    composicion_md: '90% poliamida',
    cuidados_md: 'Lavar a mano',
    etiquetas: ['con-soporte'],
    precio_lista: 1390,
    precio_anterior: null,
    destacado: false,
    es_nuevo: true,
    orden: 5,
    estado: 'borrador',
    variantes: [
      { talle: 'S', color: 'Rosa', color_hex: '#F4C2C2', stock: 3 },
      { talle: 'M', color: 'Rosa', color_hex: '#F4C2C2', stock: 0 },
    ] as VarianteEntrada[],
    imagenes: [{ path: `${id}/${randomUUID()}`, alt: 'Top rosa de frente', color: 'Rosa', ancho: 1600, alto: 2000 }] as ImagenEntrada[],
    ...extra,
  };
}

type Producto = {
  id: string;
  slug: string;
  nombre: string;
  estado: string;
  precio_lista: number;
  precio_anterior: number | null;
  variantes: {
    id: string;
    talle: string;
    color: string;
    sku: string;
    stock: number;
    stock_reservado: number;
    disponible: number;
    archivada: boolean;
    con_pedidos: boolean;
  }[];
  imagenes: { id: string; path: string; alt: string; orden: number; color: string | null }[];
};
type RespuestaGuardar = {
  ok: true;
  creado: boolean;
  producto: Producto;
  archivos_borrar: string[];
  ajustes_stock: { sku: string; pedido: number; quedo: number }[];
  variantes_quitadas: { id: string; resultado: string }[];
};

const guardar = async (producto: Record<string, unknown>) =>
  (await comoAdmin('admin_guardar_producto', { p_producto: producto })) as RespuestaGuardar;

/** Variantes del producto en el formulario (lo que mandaría la admin sin tocar nada). */
const comoEntrada = (p: Producto): VarianteEntrada[] =>
  p.variantes.filter((v) => !v.archivada).map((v) => ({ id: v.id, talle: v.talle, color: v.color, stock: v.stock, stock_visto: v.stock }));
const fotosEntrada = (p: Producto): ImagenEntrada[] => p.imagenes.map((i) => ({ id: i.id, path: i.path, alt: i.alt, color: i.color }));

/** Pedido pendiente con una línea de esa variante, reservando `cantidad` (como crear_pedido). */
async function pedidoPendiente(varianteId: string, cantidad: number): Promise<string> {
  const [o] = await sql<{ id: string }>(
    `insert into public.orders (email, nombre, telefono, metodo_envio, metodo_pago, subtotal, total, estado, reserva_vence_at)
     values ('a@test.uy', 'Clienta', '099123456', 'retiro_salinas', 'transferencia', 1000, 1000, 'pendiente_pago', now() + interval '1 hour')
     returning id`,
  );
  await sql(
    `insert into public.order_items (order_id, variant_id, product_id, nombre, talle, color, sku, precio_unitario, cantidad, subtotal)
     select $1, v.id, v.product_id, 'X', v.talle, v.color, v.sku, 500, $2, 500 * $2 from public.product_variants v where v.id = $3`,
    [o!.id, cantidad, varianteId],
  );
  await sql(`update public.product_variants set stock_reservado = stock_reservado + $2 where id = $1`, [varianteId, cantidad]);
  return o!.id;
}

async function catalogoAnon(): Promise<{ productos: { slug: string; variantes: { id: string; disponible: number }[] }[] }> {
  return (await llamarRpc(base.db, 'catalogo_publico', {}, { rol: 'anon' })) as never;
}

beforeAll(async () => {
  base = await crearBase();
  admin = await base.crearUsuario({ admin: true });
  clienta = await base.crearUsuario();
  const filas = await sql<{ slug: string; id: string }>(`select slug, id from public.categories where parent_id is null`);
  categorias = Object.fromEntries(filas.map((f) => [f.slug, f.id]));
});

const API = [
  'admin_listar_productos(text, text, uuid, text, integer, integer)',
  'admin_obtener_producto(uuid)',
  'admin_guardar_producto(jsonb)',
  'admin_duplicar_producto(uuid)',
  'admin_productos_masivo(uuid[], text, numeric, boolean, jsonb)',
  'admin_borrar_imagen(uuid, text)',
  'admin_borrar_variante(uuid)',
];
const HELPERS = [
  'product_variants_archivada()',
  'slug_desde_texto(text)',
  'redondear_precio_comercial(integer)',
  'jsonb_entero(jsonb)',
  'slug_producto_libre(text, uuid)',
  'sku_libre(text, text, text)',
  'motivo_no_publicable(uuid)',
  'admin_producto_json(uuid)',
  'admin_categorias_json()',
  'admin_quitar_variante(uuid)',
  'admin_resumen_en(timestamptz)',
];

describe('permisos', () => {
  it('las funciones de la API: solo authenticated, SECURITY DEFINER y search_path vacío; los helpers, nadie', async () => {
    for (const f of [...API, ...HELPERS]) {
      const [fila] = await sql(
        `select has_function_privilege('anon', $1::text, 'execute') as anon,
                has_function_privilege('authenticated', $1::text, 'execute') as auth,
                has_function_privilege('service_role', $1::text, 'execute') as servicio,
                exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                        where a.grantee = 0 and a.privilege_type = 'EXECUTE') as publico,
                p.prosecdef as definer,
                array_to_string(p.proconfig, ',') as config
         from pg_proc p where p.oid = $1::text::regprocedure`,
        [`public.${f}`],
      );
      const esApi = API.includes(f);
      expect({ anon: fila!['anon'], auth: fila!['auth'], servicio: fila!['servicio'], publico: fila!['publico'] }, f).toEqual({
        anon: false,
        auth: esApi,
        servicio: false,
        publico: false,
      });
      expect(fila!['config'], f).toBe('search_path=""');
      if (esApi) expect(fila!['definer'], f).toBe(true);
    }
  });

  it('anon no las ejecuta; authenticated sin rol admin recibe 42501; tampoco la service role', async () => {
    const llamadas: [string, Record<string, unknown>][] = [
      ['admin_listar_productos', {}],
      ['admin_obtener_producto', { p_id: null }],
      ['admin_guardar_producto', { p_producto: productoBase() }],
      ['admin_duplicar_producto', { p_id: randomUUID() }],
      ['admin_productos_masivo', { p_ids: [randomUUID()], p_accion: 'archivar' }],
      ['admin_borrar_imagen', { p_imagen_id: randomUUID() }],
      ['admin_borrar_variante', { p_variante_id: randomUUID() }],
    ];
    for (const [fn, args] of llamadas) {
      expect((await errorDe(llamarRpc(base.db, fn, args, { rol: 'anon' })))?.codigo, `${fn} anon`).toBe('42501');
      expect((await errorDe(llamarRpc(base.db, fn, args, { rol: 'service_role' })))?.codigo, `${fn} service`).toBe('42501');
      const noAdmin = await errorDe(llamarRpc(base.db, fn, args, { rol: 'authenticated', claims: claims(clienta) }));
      expect(noAdmin?.codigo, `${fn} clienta`).toBe('42501');
    }
    // Nada quedó escrito.
    expect(await sql(`select 1 from public.products where nombre = 'Top Ñandú Rosado'`)).toEqual([]);
  });

  it('admin_eventos no se lee ni se escribe por API', async () => {
    const [fila] = await sql(
      `select has_table_privilege('anon', 'public.admin_eventos', 'select') as anon,
              has_table_privilege('authenticated', 'public.admin_eventos', 'select') as auth,
              has_table_privilege('authenticated', 'public.admin_eventos', 'insert') as auth_insert`,
    );
    expect(fila).toEqual({ anon: false, auth: false, auth_insert: false });
  });
});

describe('helpers (iguales a los de TypeScript)', () => {
  it('redondear_precio_comercial = redondearPrecioComercial', async () => {
    const montos = [1, 50, 89, 90, 91, 100, 189, 190, 191, 1251, 1340, 1390, 1391, 2490, 9999, 10_000, 123_456];
    for (let m = 1; m <= 600; m += 7) montos.push(m);
    const filas = await sql<{ m: number; r: number }>(
      `select m, public.redondear_precio_comercial(m) as r from unnest($1::int[]) as m`,
      [montos],
    );
    for (const { m, r } of filas) expect(r, String(m)).toBe(redondearPrecioComercial(m));
    expect((await sql(`select public.redondear_precio_comercial(0) as r`))[0]!['r']).toBeNull();
  });

  it('slug_desde_texto = slugTexto (sin tildes, minúsculas y guiones)', async () => {
    const textos = ['Top Ñandú Rosado', '  Calza  SCRUNCH -- tiro alto ', 'Ácido & Ébano', 'Short 2en1!', '¡¡¡', 'Çedilla ü'];
    const filas = await sql<{ t: string; s: string }>(`select t, public.slug_desde_texto(t) as s from unnest($1::text[]) as t`, [textos]);
    for (const { t, s } of filas) expect(s, t).toBe(slugTexto(t));
  });
});

describe('admin_guardar_producto', () => {
  it('crea el producto con variantes y fotos: slug desde el nombre, SKU generado, orden de fotos y registro', async () => {
    const entrada = productoBase();
    const r = await guardar(entrada);
    expect(r.ok).toBe(true);
    expect(r.creado).toBe(true);
    expect(r.producto).toMatchObject({ id: entrada.id, slug: 'top-nandu-rosado', nombre: 'Top Ñandú Rosado', estado: 'borrador', precio_lista: 1390 });
    expect(r.producto.variantes.map((v) => [v.talle, v.color, v.stock, v.sku])).toEqual([
      ['S', 'Rosa', 3, 'TOP-NANDU-ROSADO-ROS-S'],
      ['M', 'Rosa', 0, 'TOP-NANDU-ROSADO-ROS-M'],
    ]);
    expect(r.producto.imagenes).toHaveLength(1);
    const [evento] = await sql(`select actor, accion, detalle ->> 'precio_lista' as precio from public.admin_eventos where entidad_id = $1`, [entrada.id]);
    expect(evento).toEqual({ actor: admin, accion: 'crear', precio: '1390' });

    // El mismo "crear" reintentado (se perdió la respuesta) edita en vez de duplicar.
    const otra = await guardar(entrada);
    expect(otra.creado).toBe(false);
    expect(otra.producto.variantes.map((v) => v.id).sort()).toEqual(r.producto.variantes.map((v) => v.id).sort());
    expect(otra.producto.imagenes.map((i) => i.id)).toEqual(r.producto.imagenes.map((i) => i.id));
  });

  it('slug repetido: generado → sufijo; elegido a mano y tomado → error claro; inválido → error', async () => {
    const a = await guardar(productoBase(randomUUID(), { nombre: 'Calza Única', variantes: [], imagenes: [] }));
    const b = await guardar(productoBase(randomUUID(), { nombre: 'Calza única', variantes: [], imagenes: [] }));
    expect(a.producto.slug).toBe('calza-unica');
    expect(b.producto.slug).toBe('calza-unica-2');
    const tomado = await errorDe(guardar(productoBase(randomUUID(), { slug: 'calza-unica', variantes: [], imagenes: [] })));
    expect(tomado).toEqual({ codigo: '22023', mensaje: expect.stringContaining('Ya hay otro producto con la dirección «calza-unica»') });
    const invalido = await errorDe(guardar(productoBase(randomUUID(), { slug: 'Con Espacios', variantes: [], imagenes: [] })));
    expect(invalido?.codigo).toBe('22023');
    // Editar sin mandar slug conserva el actual aunque cambie el nombre (los links no se rompen).
    const editado = await guardar({ ...productoBase(a.producto.id, { variantes: [], imagenes: [] }), nombre: 'Calza Única Nueva' });
    expect(editado.producto.slug).toBe('calza-unica');
  });

  it('valida todo y NO escribe nada si algo falla', async () => {
    const casos: [string, Record<string, unknown>, RegExp][] = [
      ['sin nombre', { nombre: '   ' }, /nombre/],
      ['precio 0', { precio_lista: 0 }, /precio de lista/],
      ['precio con decimales', { precio_lista: 1390.5 }, /precio de lista/],
      ['precio como texto', { precio_lista: '1390' }, /precio de lista/],
      ['anterior menor', { precio_anterior: 1390 }, /tachado/],
      ['estado raro', { estado: 'vendido' }, /estado/],
      ['categoría inexistente', { category_id: randomUUID() }, /categoría/],
      ['etiqueta inválida', { etiquetas: ['Con Frunce'] }, /etiquetas/],
      ['stock negativo', { variantes: [{ talle: 'S', color: 'Rosa', stock: -1 }] }, /stock de Rosa S/],
      ['stock con decimales', { variantes: [{ talle: 'S', color: 'Rosa', stock: 1.5 }] }, /stock/],
      ['variante repetida', { variantes: [{ talle: 'S', color: 'Rosa', stock: 1 }, { talle: 's', color: 'rosa', stock: 2 }] }, /dos variantes/],
      ['hex inválido', { variantes: [{ talle: 'S', color: 'Rosa', color_hex: 'rosa', stock: 1 }] }, /hex/],
      ['talle largo', { variantes: [{ talle: 'XXXXXXXXXXL', color: 'Rosa', stock: 1 }] }, /talle/],
      ['foto sin alt', { imagenes: [{ path: 'x', alt: ' ' }] }, /texto alternativo de la foto 1/],
      ['foto de otro producto', { imagenes: [{ path: `${randomUUID()}/${randomUUID()}`, alt: 'Foto' }] }, /no se subió bien/],
      ['foto con path raro', { imagenes: [{ path: '../otro-bucket/x', alt: 'Foto' }] }, /no se subió bien/],
      ['foto con color que no está', { imagenes: [{ path: 'x', alt: 'Foto', color: 'Verde' }] }, /color que no está/],
      ['publicar sin fotos', { estado: 'publicado', imagenes: [] }, /no tiene fotos/],
      ['publicar sin variantes', { estado: 'publicado', variantes: [], imagenes: 'sin color' }, /talles ni colores/],
    ];
    for (const [nombre, cambios, mensaje] of casos) {
      const entrada = productoBase(randomUUID(), { nombre: `Validación ${nombre}`, ...cambios });
      if (entrada.imagenes === ('sin color' as never)) {
        entrada.imagenes = productoBase(entrada.id).imagenes.map((i) => ({ ...i, color: null }));
      }
      const error = await errorDe(guardar(entrada));
      expect(error?.codigo, nombre).toBe('22023');
      expect(error?.mensaje, nombre).toMatch(mensaje);
      expect(await sql(`select 1 from public.products where id = $1`, [entrada.id]), nombre).toEqual([]);
    }
  });

  it('transacción atómica: si falla al final (publicar sin fotos), no quedan las variantes ni los cambios', async () => {
    const r = await guardar(productoBase(randomUUID(), { nombre: 'Atómico' }));
    const p = r.producto;
    const error = await errorDe(
      guardar({
        ...productoBase(p.id, { nombre: 'Atómico cambiado', precio_lista: 2490 }),
        estado: 'publicado',
        variantes: [...comoEntrada(p), { talle: 'L', color: 'Rosa', stock: 9 }],
        imagenes: [],
      }),
    );
    expect(error?.mensaje).toMatch(/no tiene fotos/);
    const [fila] = await sql(`select nombre, precio_lista, estado from public.products where id = $1`, [p.id]);
    expect(fila).toEqual({ nombre: 'Atómico', precio_lista: 1390, estado: 'borrador' });
    expect(await sql(`select talle from public.product_variants where product_id = $1 order by orden`, [p.id])).toEqual([{ talle: 'S' }, { talle: 'M' }]);
    expect(await sql(`select count(*)::int as n from public.product_images where product_id = $1`, [p.id])).toEqual([{ n: 1 }]);
  });

  it('stock: nunca por debajo de lo reservado y se aplica la diferencia sobre lo que vio la admin', async () => {
    const { producto: p } = await guardar(productoBase(randomUUID(), { nombre: 'Stock reservado', variantes: [{ talle: 'S', color: 'Negro', stock: 5 }], imagenes: [] }));
    const v = p.variantes[0]!;
    await pedidoPendiente(v.id, 2);

    const bajo = await errorDe(guardar({ ...productoBase(p.id, { imagenes: [] }), variantes: [{ id: v.id, talle: 'S', color: 'Negro', stock: 1, stock_visto: 5 }] }));
    expect(bajo).toEqual({ codigo: '22023', mensaje: 'No podés dejar el stock de Negro S en 1: hay 2 reservadas en pedidos pendientes.' });
    expect(await sql(`select stock from public.product_variants where id = $1`, [v.id])).toEqual([{ stock: 5 }]);

    // Mientras editaba se vendió una (marcar_pagado: stock y reservado bajan juntos).
    await sql(`update public.product_variants set stock = stock - 1, stock_reservado = stock_reservado - 1 where id = $1`, [v.id]);
    const r = await guardar({ ...productoBase(p.id, { imagenes: [] }), variantes: [{ id: v.id, talle: 'S', color: 'Negro', stock: 8, stock_visto: 5 }] });
    expect(r.producto.variantes[0]).toMatchObject({ stock: 7, stock_reservado: 1, disponible: 6 });
    expect(r.ajustes_stock).toEqual([{ sku: v.sku, talle: 'S', color: 'Negro', pedido: 8, quedo: 7 }]);
    // Sin tocar la celda (stock = stock_visto) no se pisa una venta concurrente.
    await sql(`update public.product_variants set stock = stock - 1, stock_reservado = stock_reservado - 1 where id = $1`, [v.id]);
    const sinTocar = await guardar({ ...productoBase(p.id, { imagenes: [] }), variantes: [{ id: v.id, talle: 'S', color: 'Negro', stock: 7, stock_visto: 7 }] });
    expect(sinTocar.producto.variantes[0]!.stock).toBe(6);
    // Una variante de OTRO producto no se puede tocar.
    const ajena = await errorDe(guardar({ ...productoBase(randomUUID(), { imagenes: [] }), variantes: [{ id: v.id, talle: 'S', color: 'Negro', stock: 1 }] }));
    expect(ajena?.mensaje).toMatch(/no es de este producto/);
  });

  it('variantes que se sacan: sin pedidos → borradas; con pedidos o reservas → archivadas (ocultas, sin venta) y se reactivan', async () => {
    const entrada = productoBase(randomUUID(), {
      nombre: 'Variantes quitar',
      estado: 'publicado',
      variantes: [
        { talle: 'S', color: 'Azul', stock: 4 },
        { talle: 'M', color: 'Azul', stock: 4 },
        { talle: 'L', color: 'Azul', stock: 4 },
      ],
      imagenes: [],
    });
    entrada.imagenes = [{ path: `${entrada.id}/${randomUUID()}`, alt: 'Foto azul' }];
    const { producto: p } = await guardar(entrada);
    const [s, m, l] = p.variantes as [Producto['variantes'][number], Producto['variantes'][number], Producto['variantes'][number]];
    const pedido = await pedidoPendiente(m.id, 1); // M: reservada
    await sql(`insert into public.order_items (order_id, variant_id, nombre, talle, color, sku, precio_unitario, cantidad, subtotal)
               values ($1, $2, 'X', 'L', 'Azul', 'X', 1, 1, 1)`, [pedido, l.id]); // L: con pedido, sin reserva

    const r = await guardar({ ...entrada, variantes: [] , estado: 'borrador' });
    expect(Object.fromEntries(r.variantes_quitadas.map((q) => [q.id, q.resultado]))).toEqual({ [s.id]: 'borrada', [m.id]: 'archivada', [l.id]: 'archivada' });
    const filas = await sql<{ id: string; stock: number; stock_reservado: number; archivada: boolean }>(
      `select id, stock, stock_reservado, archivada_at is not null as archivada from public.product_variants where product_id = $1 order by orden`,
      [p.id],
    );
    expect(filas).toEqual([
      { id: m.id, stock: 1, stock_reservado: 1, archivada: true },
      { id: l.id, stock: 0, stock_reservado: 0, archivada: true },
    ]);

    // Si el pedido vence, la unidad liberada NO vuelve a la venta (trigger: stock = reservado).
    await sql(`select public.liberar_reserva($1, 'venció', 'sistema')`, [pedido]);
    expect(await sql(`select stock, stock_reservado from public.product_variants where id = $1`, [m.id])).toEqual([{ stock: 0, stock_reservado: 0 }]);

    // Publicado con una variante activa nueva: la tienda (anon) no ve las archivadas.
    const publicado = await guardar({ ...entrada, variantes: [{ talle: 'XL', color: 'Azul', stock: 2 }] });
    const enTienda = (await catalogoAnon()).productos.find((x) => x.slug === publicado.producto.slug);
    expect(enTienda?.variantes.map((v) => v.id)).toEqual([publicado.producto.variantes.find((v) => v.talle === 'XL')!.id]);

    // Volver a cargar Azul M la reactiva (misma fila, mismo SKU) con el stock nuevo.
    const reactivada = await guardar({ ...entrada, variantes: [{ talle: 'XL', color: 'Azul', stock: 2 }, { talle: 'M', color: 'Azul', stock: 6 }] });
    const nuevaM = reactivada.producto.variantes.find((v) => v.talle === 'M')!;
    expect(nuevaM).toMatchObject({ id: m.id, sku: m.sku, stock: 6, archivada: false, con_pedidos: true });
  });

  it('fotos: orden por posición, alt y color editables; las que se sacan se borran (y el archivo solo si nadie más lo usa)', async () => {
    const entrada = productoBase(randomUUID(), { nombre: 'Fotos orden' });
    const otra = { path: `${entrada.id}/${randomUUID()}`, alt: 'Espalda', color: null };
    entrada.imagenes.push(otra);
    const { producto: p } = await guardar(entrada);
    expect(p.imagenes.map((i) => [i.alt, i.orden])).toEqual([['Top rosa de frente', 0], ['Espalda', 1]]);

    const [frente, espalda] = fotosEntrada(p) as [ImagenEntrada, ImagenEntrada];
    const r = await guardar({ ...entrada, imagenes: [{ ...espalda, alt: 'Espalda nueva', color: 'Rosa' }, frente] });
    expect(r.producto.imagenes.map((i) => [i.alt, i.orden, i.color])).toEqual([['Espalda nueva', 0, 'Rosa'], ['Top rosa de frente', 1, 'Rosa']]);

    const sinFrente = await guardar({ ...entrada, imagenes: [espalda] });
    expect(sinFrente.archivos_borrar).toEqual([frente.path]);
    expect(sinFrente.producto.imagenes.map((i) => i.path)).toEqual([espalda.path]);
  });
});

describe('admin_duplicar_producto y borrar', () => {
  it('copia como borrador con slug -copia, variantes con stock 0 y SKU nuevo, mismas fotos', async () => {
    const entrada = productoBase(randomUUID(), { nombre: 'Para duplicar', estado: 'publicado' });
    const { producto: original } = await guardar(entrada);
    const copia = (await comoAdmin('admin_duplicar_producto', { p_id: original.id })) as { id: string; slug: string };
    expect(copia.slug).toBe('para-duplicar-copia');
    const otra = (await comoAdmin('admin_duplicar_producto', { p_id: original.id })) as { slug: string };
    expect(otra.slug).toBe('para-duplicar-copia-2');

    const { producto } = (await comoAdmin('admin_obtener_producto', { p_id: copia.id })) as { producto: Producto };
    expect(producto).toMatchObject({ nombre: 'Para duplicar (copia)', estado: 'borrador', precio_lista: 1390 });
    expect(producto.variantes.map((v) => [v.talle, v.color, v.stock])).toEqual([['S', 'Rosa', 0], ['M', 'Rosa', 0]]);
    expect(producto.variantes.map((v) => v.sku)).toEqual(['PARA-DUPLICAR-COPIA-ROS-S', 'PARA-DUPLICAR-COPIA-ROS-M']);
    expect(producto.imagenes.map((i) => i.path)).toEqual(original.imagenes.map((i) => i.path));
    expect(await sql(`select accion from public.admin_eventos where entidad_id = $1`, [copia.id])).toEqual([{ accion: 'duplicar' }]);

    // Borrar la foto de la copia: el archivo lo sigue usando el original → no se borra de Storage.
    const foto = (await comoAdmin('admin_borrar_imagen', { p_imagen_id: producto.imagenes[0]!.id })) as { path: string; borrar_archivos: boolean };
    expect(foto).toEqual({ path: original.imagenes[0]!.path, borrar_archivos: false });
    // Una subida que no se guardó en ningún producto: se puede borrar el archivo.
    const suelta = `${copia.id}/${randomUUID()}`;
    expect(await comoAdmin('admin_borrar_imagen', { p_path: suelta })).toEqual({ path: suelta, borrar_archivos: true });
    expect((await errorDe(comoAdmin('admin_borrar_imagen', { p_path: '../x' })))?.codigo).toBe('22023');
    expect((await errorDe(comoAdmin('admin_duplicar_producto', { p_id: randomUUID() })))?.mensaje).toMatch(/ya no existe/);
  });

  it('admin_borrar_variante: con reserva se archiva; sin pedidos se borra', async () => {
    const { producto: p } = await guardar(productoBase(randomUUID(), { nombre: 'Borrar variante', imagenes: [] }));
    const [s, m] = p.variantes as [Producto['variantes'][number], Producto['variantes'][number]];
    await pedidoPendiente(s.id, 1);
    expect(await comoAdmin('admin_borrar_variante', { p_variante_id: s.id })).toMatchObject({ resultado: 'archivada', reservado: 1 });
    expect(await comoAdmin('admin_borrar_variante', { p_variante_id: m.id })).toMatchObject({ resultado: 'borrada' });
    expect(await sql(`select id from public.product_variants where product_id = $1`, [p.id])).toEqual([{ id: s.id }]);
    expect((await errorDe(comoAdmin('admin_borrar_variante', { p_variante_id: m.id })))?.mensaje).toMatch(/ya no existe/);
    expect(await sql(`select accion from public.admin_eventos where entidad = 'variante' and entidad_id = any($1::uuid[]) order by id`, [[s.id, m.id]])).toEqual([
      { accion: 'archivada' },
      { accion: 'borrada' },
    ]);
  });
});

describe('admin_productos_masivo', () => {
  async function tres(prefijo: string) {
    const ids: string[] = [];
    for (const [i, precio] of [1390, 2490, 990].entries()) {
      const entrada = productoBase(randomUUID(), { nombre: `${prefijo} ${String(i)}`, precio_lista: precio, precio_anterior: i === 0 ? 1490 : null });
      ids.push((await guardar(entrada)).producto.id);
    }
    return ids;
  }

  it('publicar, pasar a borrador y archivar (todo o nada)', async () => {
    const ids = await tres('Masivo estado');
    expect(await comoAdmin('admin_productos_masivo', { p_ids: ids, p_accion: 'publicar' })).toEqual({ ok: true, accion: 'publicar', cambiados: 3 });
    expect(await sql(`select distinct estado from public.products where id = any($1::uuid[])`, [ids])).toEqual([{ estado: 'publicado' }]);
    expect(await comoAdmin('admin_productos_masivo', { p_ids: ids, p_accion: 'publicar' })).toMatchObject({ cambiados: 0 });
    expect(await comoAdmin('admin_productos_masivo', { p_ids: ids, p_accion: 'borrador' })).toMatchObject({ cambiados: 3 });
    expect(await comoAdmin('admin_productos_masivo', { p_ids: [ids[0]], p_accion: 'archivar' })).toMatchObject({ cambiados: 1 });

    // Uno sin fotos: no se publica NINGUNO y el mensaje dice cuál.
    await sql(`delete from public.product_images where product_id = $1`, [ids[1]]);
    const error = await errorDe(comoAdmin('admin_productos_masivo', { p_ids: ids, p_accion: 'publicar' }));
    expect(error).toEqual({ codigo: '22023', mensaje: expect.stringContaining('Masivo estado 1 (no tiene fotos)') });
    expect(await sql(`select estado from public.products where id = any($1::uuid[]) order by nombre`, [ids])).toEqual([
      { estado: 'archivado' },
      { estado: 'borrador' },
      { estado: 'borrador' },
    ]);
    const eventos = await sql<{ n: number }>(`select count(*)::int as n from public.admin_eventos where accion = 'estado' and entidad_id = any($1::uuid[])`, [ids]);
    expect(eventos[0]!.n).toBe(7);
    expect((await errorDe(comoAdmin('admin_productos_masivo', { p_ids: [], p_accion: 'publicar' })))?.codigo).toBe('22023');
    expect((await errorDe(comoAdmin('admin_productos_masivo', { p_ids: ids, p_accion: 'borrar' })))?.codigo).toBe('22023');
    expect((await errorDe(comoAdmin('admin_productos_masivo', { p_ids: [randomUUID()], p_accion: 'archivar' })))?.mensaje).toMatch(/ya no existe/);
  });

  it('precio por %: vista previa con redondeo a …90, confirmar con lo esperado; el tachado no se toca (o se quita)', async () => {
    const ids = await tres('Masivo precio');
    const previa = (await comoAdmin('admin_productos_masivo', { p_ids: ids, p_accion: 'precio', p_porcentaje: 10 })) as {
      aplicado: boolean;
      productos: { id: string; antes: number; despues: number; precio_anterior: number | null; precio_anterior_despues: number | null }[];
    };
    expect(previa.aplicado).toBe(false);
    expect(previa.productos.map((f) => [f.antes, f.despues, f.precio_anterior, f.precio_anterior_despues])).toEqual([
      [1390, 1590, 1490, null], // 1.529 → 1.590; el tachado 1.490 ya no es mayor: se quita
      [2490, 2790, null, null], // 2.739 → 2.790
      [990, 1090, null, null], // 1.089 → 1.090
    ]);
    for (const f of previa.productos) expect(f.despues).toBe(redondearPrecioComercial(Math.ceil((f.antes * 110) / 100)));
    expect(await sql(`select precio_lista from public.products where id = $1`, [ids[0]])).toEqual([{ precio_lista: 1390 }]);

    const esperados = Object.fromEntries(previa.productos.map((f) => [f.id, f.antes]));
    // Cambió un precio desde la vista previa → 40001.
    await sql(`update public.products set precio_lista = 1290 where id = $1`, [ids[2]]);
    const cambio = await errorDe(comoAdmin('admin_productos_masivo', { p_ids: ids, p_accion: 'precio', p_porcentaje: 10, p_aplicar: true, p_esperados: esperados }));
    expect(cambio?.codigo).toBe('40001');
    await sql(`update public.products set precio_lista = 990 where id = $1`, [ids[2]]);

    const aplicado = (await comoAdmin('admin_productos_masivo', { p_ids: ids, p_accion: 'precio', p_porcentaje: 10, p_aplicar: true, p_esperados: esperados })) as { aplicado: boolean };
    expect(aplicado.aplicado).toBe(true);
    expect(await sql(`select precio_lista, precio_anterior from public.products where id = any($1::uuid[]) order by nombre`, [ids])).toEqual([
      { precio_lista: 1590, precio_anterior: null },
      { precio_lista: 2790, precio_anterior: null },
      { precio_lista: 1090, precio_anterior: null },
    ]);
    // Bajar: también redondea hacia arriba a …90 (1.590 −15% = 1.351,5 → 1.352 → 1.390).
    const baja = (await comoAdmin('admin_productos_masivo', { p_ids: [ids[0]], p_accion: 'precio', p_porcentaje: -15 })) as { productos: { despues: number }[] };
    expect(baja.productos[0]!.despues).toBe(1390);
    for (const pct of [0, -95, 301, 10.555]) {
      expect((await errorDe(comoAdmin('admin_productos_masivo', { p_ids: ids, p_accion: 'precio', p_porcentaje: pct })))?.codigo, String(pct)).toBe('22023');
    }
    expect(await sql(`select count(*)::int as n from public.admin_eventos where accion = 'precio_masivo' and entidad_id = any($1::uuid[])`, [ids])).toEqual([{ n: 3 }]);
  });
});

describe('admin_listar_productos y admin_obtener_producto', () => {
  type Listado = {
    total: number;
    productos: { id: string; nombre: string; estado: string; agotado: boolean; stock_bajo: boolean; disponible_total: number; foto: { path: string } | null }[];
    categorias: { id: string; nombre: string }[];
    config: { mp_comision_pct: number };
  };
  const listar = async (args: Record<string, unknown>) => (await comoAdmin('admin_listar_productos', args)) as Listado;

  it('busca por nombre (sin tildes) o SKU, filtra por estado, categoría y stock, y pagina', async () => {
    const nombre = (await listar({ p_busqueda: 'CALZA scrunch' })).productos.map((p) => p.nombre);
    expect(nombre).toContain('Calza Scrunch');
    expect((await listar({ p_busqueda: 'calza-scrunch-neg-m' })).productos.map((p) => p.nombre)).toEqual(['Calza Scrunch']);
    expect((await listar({ p_busqueda: '%%%' })).total).toBe((await listar({})).total);

    const borradores = await listar({ p_estado: 'borrador', p_por_pagina: 100 });
    expect(borradores.productos.every((p) => p.estado === 'borrador')).toBe(true);
    expect((await listar({ p_estado: 'archivado', p_por_pagina: 100 })).productos.every((p) => p.estado === 'archivado')).toBe(true);
    expect((await listar({ p_por_pagina: 100 })).productos.some((p) => p.estado === 'archivado')).toBe(false);

    const [calzas] = await sql<{ id: string }>(`select id from public.categories where slug = 'calzas' and parent_id is null`);
    const deCalzas = await listar({ p_categoria: calzas!.id, p_estado: 'publicado' });
    expect(deCalzas.total).toBe(3); // incluye las de "Largas" y "Capri"

    const [scrunch] = await sql<{ id: string }>(`select id from public.products where slug = 'calza-scrunch'`);
    await sql(`update public.product_variants set stock = 0, stock_reservado = 0 where product_id = $1`, [scrunch!.id]);
    const agotados = await listar({ p_stock: 'agotado', p_por_pagina: 100 });
    expect(agotados.productos.find((p) => p.id === scrunch!.id)).toMatchObject({ agotado: true, stock_bajo: false, disponible_total: 0 });
    const bajos = await listar({ p_stock: 'bajo', p_por_pagina: 100 });
    expect(bajos.productos.every((p) => p.stock_bajo && !p.agotado)).toBe(true);
    expect(bajos.productos.length).toBeGreaterThan(0);

    const pagina1 = await listar({ p_por_pagina: 2, p_pagina: 1 });
    const pagina2 = await listar({ p_por_pagina: 2, p_pagina: 2 });
    expect(pagina1.productos).toHaveLength(2);
    expect(pagina2.productos[0]!.id).not.toBe(pagina1.productos[0]!.id);
    expect(pagina1.total).toBe(pagina2.total);
    expect((await listar({ p_pagina: 9999 })).productos).toEqual([]);
    expect(pagina1.productos[0]!.foto).not.toBeNull();
    expect(pagina1.categorias.some((c) => c.nombre === 'Calzas › Largas')).toBe(true);
    expect(pagina1.config.mp_comision_pct).toBeGreaterThan(0);
    expect((await errorDe(listar({ p_por_pagina: 500 })))?.codigo).toBe('22023');
    expect((await errorDe(listar({ p_estado: 'raro' })))?.codigo).toBe('22023');
  });

  it('obtener: el producto completo con reservado/disponible, o null si no existe; nuevo trae categorías y config', async () => {
    const nuevo = (await comoAdmin('admin_obtener_producto', {})) as { producto: null; categorias: unknown[]; config: object; umbral_stock_bajo: number };
    expect(nuevo.producto).toBeNull();
    expect(nuevo.categorias.length).toBeGreaterThan(5);
    expect(nuevo.umbral_stock_bajo).toBe(3);
    expect(((await comoAdmin('admin_obtener_producto', { p_id: randomUUID() })) as { producto: null }).producto).toBeNull();
  });

  it('el resumen no cuenta las variantes archivadas como stock bajo', async () => {
    const { producto: p } = await guardar(productoBase(randomUUID(), { nombre: 'Resumen archivada', variantes: [{ talle: 'S', color: 'Gris', stock: 0 }], imagenes: [] }));
    const v = p.variantes[0]!;
    const cantidad = async () =>
      (await sql<{ n: number }>(`select (public.admin_resumen_en(now()) -> 'stock_bajo' ->> 'cantidad')::int as n`))[0]!.n;
    expect(v.disponible).toBe(0);
    const antes = await cantidad();
    await sql(`update public.product_variants set archivada_at = now() where id = $1`, [v.id]);
    expect(await cantidad()).toBe(antes - 1);
  });
});
