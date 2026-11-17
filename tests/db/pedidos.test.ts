/**
 * Funciones SQL de pedidos (supabase/migrations/20261116000001_pedidos.sql) sobre PGlite con las
 * migraciones y el seed reales.
 *
 * Concurrencia: PGlite es UNA sola conexión, así que no se pueden correr dos transacciones a la vez.
 * Acá se prueba la lógica (bloqueo + revalidación dentro de la transacción) con la invariante de
 * "nunca se reserva de más" en N pedidos seguidos por la última unidad. La prueba con transacciones
 * realmente simultáneas contra Postgres queda pendiente para la fase 8 (Supabase real).
 */
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import type { CuponTotales } from '../../src/lib/checkout/contrato';
import {
  INTERVALO_EMAIL_PEDIDO_SEGUNDOS,
  MAX_ALERTAS_ADMIN_DIA,
  MAX_ALERTAS_ADMIN_HORA,
  MAX_AVISOS_OMITIDOS_LISTADOS,
  MAX_COMPROBANTES,
  MAX_EMAILS_DIA_POR_DEFECTO,
  MAX_EMAILS_GLOBAL_HORA,
  MAX_EMAILS_POR_DESTINATARIO_DIA,
  MAX_EMAILS_POR_IP_HORA,
  MAX_UNIDADES_POR_PEDIDO,
  MAX_UNIDADES_POR_VARIANTE,
  NIVELES_IP,
  NOTA_REVISAR_CONTACTO,
  NOTA_REVISAR_RED,
  PLAZOS_RESERVA_POR_DEFECTO,
  RESERVA_EMAILS_CRITICOS_DIA,
  UMBRAL_ALERTA_EMAILS_DIA_PCT,
  UMBRAL_REVISAR_CONTACTO,
} from '../../src/lib/checkout/limites';
import type { ItemPedidoNuevo, PedidoNuevo } from '../../src/lib/pedidos/repositorio';
import { crearBase, type Base } from './base';
import { ErrorRpc, llamarRpc, type RolRpc } from './rpc';

const MIGRACION = readFileSync(new URL('../../supabase/migrations/20261116000001_pedidos.sql', import.meta.url), 'utf8');
const PLAZOS = PLAZOS_RESERVA_POR_DEFECTO;

let base: Base;
let usuarioId: string;

beforeAll(async () => {
  base = await crearBase();
  usuarioId = await base.crearUsuario();
});

const rpc = (fn: string, args: Record<string, unknown> = {}, rol: RolRpc = 'service_role') =>
  llamarRpc(base.db, fn, args, rol === 'authenticated' ? { rol, claims: { sub: usuarioId, role: rol } } : { rol });

type Respuesta = Record<string, unknown> & { ok: boolean };

interface Variante {
  id: string;
  precio: number;
  productId: string;
  slug: string;
}

let contadorHash = 0;
/** Un hash sha-256 hex distinto por llamada (el formato que exige crear_pedido). */
function hashNuevo(): string {
  contadorHash += 1;
  return contadorHash.toString(16).padStart(64, '0');
}

let contadorClienta = 0;
/** Email, teléfono e IP distintos por pedido (para no chocar con el límite de pendientes ni la señal). */
function clientaNueva() {
  contadorClienta += 1;
  return {
    email: `clienta${String(contadorClienta)}@test.uy`,
    telefono: `5989${String(contadorClienta).padStart(7, '0')}`,
    ip_niveles: nivelesNuevos(),
  };
}

/** Un nivel como lo manda el servidor (max_total en todos: también las redes amplias miran todos sus pendientes). */
const nivel = (n: (typeof NIVELES_IP.ipv6)[number], hash: string): PedidoNuevo['ip_niveles'][number] => ({
  hash,
  max: n.maxPendientes,
  rechaza: n.rechazaPendientes,
  max_total: n.maxPendientesTotales,
});

/** Hashes de los 3 niveles de una IPv6 nueva (/64, /56, /48) con los topes reales de limites.ts. */
function nivelesNuevos(hashes: string[] = [hashNuevo(), hashNuevo(), hashNuevo()]) {
  return NIVELES_IP.ipv6.map((n, i) => nivel(n, hashes[i]!));
}

/** Los 2 niveles de una IPv4 nueva (/32, /24). */
function nivelesIpv4(hashes: string[] = [hashNuevo(), hashNuevo()]) {
  return NIVELES_IP.ipv4.map((n, i) => nivel(n, hashes[i]!));
}

/** Path válido de un comprobante del pedido (el uuid cambia con `n`). */
const pathDe = (numero: number, n: number) =>
  `pedidos/${String(numero)}/0f8fad5b-d9cb-469f-a165-${String(700000000000 + n).padStart(12, '0')}.pdf`;
let comprobantesSubidos = 0;
async function subirComprobante(c: { numero: number; hash: string }) {
  return (await rpc('registrar_comprobante', {
    p_numero: c.numero,
    p_token_hash: c.hash,
    p_path: pathDe(c.numero, ++comprobantesSubidos),
  })) as Respuesta;
}

/** Horas entre la creación y el vencimiento de la reserva. */
async function horasReserva(id: string) {
  const { rows } = await base.db.query<{ horas: number }>(
    `select round(extract(epoch from reserva_vence_at - created_at) / 3600)::int as horas from public.orders where id = $1`,
    [id],
  );
  return rows[0]!.horas;
}

async function eventos(id: string) {
  const { rows } = await base.db.query<{ nota: string; actor: string }>(
    `select nota, actor from public.order_events where order_id = $1 order by id`,
    [id],
  );
  return rows;
}

/** Cambia un setting y lo devuelve a su valor al terminar. */
async function conSetting<T>(columna: string, valor: unknown, fn: () => Promise<T>): Promise<T> {
  const { rows } = await base.db.query<{ v: unknown }>(`select ${columna} as v from public.settings where id = 1`);
  await base.db.query(`update public.settings set ${columna} = $1 where id = 1`, [valor]);
  try {
    return await fn();
  } finally {
    await base.db.query(`update public.settings set ${columna} = $1 where id = 1`, [rows[0]!.v]);
  }
}

/**
 * La del cron. Su primera sentencia vacía el search_path de la SESIÓN (en pg_cron cada corrida tiene su
 * conexión; acá PGlite es una sola), así que después se restablece.
 */
async function llamarProc(opciones?: Parameters<Base['db']['exec']>[1]) {
  try {
    await base.db.exec('call public.expirar_reservas_proc()', opciones);
  } finally {
    await base.db.exec('reset search_path');
  }
}

/** Toma la variante `indice` (por sku) de un producto y le fija stock y reserva. */
async function variante(slug: string, { stock = 5, reservado = 0, indice = 0 } = {}): Promise<Variante> {
  const { rows } = await base.db.query<{ id: string; precio: number; product_id: string }>(
    `select v.id, p.precio_lista as precio, p.id as product_id
     from public.product_variants v join public.products p on p.id = v.product_id
     where p.slug = $1 order by v.sku offset $2 limit 1`,
    [slug, indice],
  );
  const fila = rows[0]!;
  await base.db.query(`update public.product_variants set stock = $2, stock_reservado = $3 where id = $1`, [
    fila.id,
    stock,
    reservado,
  ]);
  return { id: fila.id, precio: fila.precio, productId: fila.product_id, slug };
}

async function estadoVariante(id: string) {
  const { rows } = await base.db.query<{ stock: number; stock_reservado: number }>(
    `select stock, stock_reservado from public.product_variants where id = $1`,
    [id],
  );
  return rows[0]!;
}

async function contarPedidos(): Promise<number> {
  const { rows } = await base.db.query<{ n: number }>(`select count(*)::int as n from public.orders`);
  return rows[0]!.n;
}

function items(...lineas: [Variante, number][]): ItemPedidoNuevo[] {
  return lineas.map(([v, cantidad]) => ({ variante_id: v.id, cantidad, precio_unitario: v.precio }));
}

function pedido(lineas: ItemPedidoNuevo[], cambios: Partial<PedidoNuevo> = {}): PedidoNuevo {
  const subtotal = lineas.reduce((s, i) => s + i.precio_unitario * i.cantidad, 0);
  return {
    ...clientaNueva(),
    nombre: 'Clienta de Prueba',
    cedula: null,
    departamento: null,
    localidad: null,
    direccion: null,
    notas_cliente: null,
    metodo_envio: 'retiro_salinas',
    agencia: null,
    metodo_pago: 'transferencia',
    subtotal,
    descuento_promos: 0,
    descuento_cupon: 0,
    descuento_metodo_pago: 0,
    costo_envio: 0,
    total: subtotal,
    cupon_codigo: null,
    cupon: null,
    precios_snapshot: { test: true },
    token_consulta_hash: hashNuevo(),
    clave_idempotencia_hash: hashNuevo(),
    solicitud_hash: hashNuevo(),
    ...cambios,
  };
}

async function crear(lineas: ItemPedidoNuevo[], cambios: Partial<PedidoNuevo> = {}) {
  const p = pedido(lineas, cambios);
  const r = (await rpc('crear_pedido', { p_pedido: p, p_items: lineas })) as Respuesta;
  return { r, hash: p.token_consulta_hash, pedido: p };
}

async function crearOk(lineas: ItemPedidoNuevo[], cambios: Partial<PedidoNuevo> = {}) {
  const { r, hash } = await crear(lineas, cambios);
  expect(r).toMatchObject({ ok: true });
  return { id: r['id'] as string, numero: r['numero'] as number, hash };
}

async function crearCupon(codigo: string, cambios: Record<string, unknown> = {}): Promise<CuponTotales> {
  const datos = { tipo: 'monto_fijo', valor: 100, minimo_compra: 0, combinable_con_promos: true, ...cambios };
  const columnas = Object.keys(datos);
  await base.db.query(
    `insert into public.coupons (codigo, ${columnas.join(', ')}) values ($1, ${columnas.map((_, i) => `$${String(i + 2)}`).join(', ')})`,
    [codigo, ...Object.values(datos)],
  );
  return {
    codigo,
    tipo: datos.tipo as CuponTotales['tipo'],
    valor: datos.valor as number,
    minimo_compra: datos.minimo_compra as number,
    combinable_con_promos: datos.combinable_con_promos as boolean,
  };
}

async function usosCupon(codigo: string): Promise<number> {
  const { rows } = await base.db.query<{ usos: number }>(
    `select usos_count as usos from public.coupons where codigo = $1`,
    [codigo],
  );
  return rows[0]!.usos;
}

// ---------------------------------------------------------------------------------------------

describe('permisos', () => {
  const FUNCIONES: [string, Record<string, unknown>][] = [
    ['datos_checkout', { p_variantes: [], p_cupon: null }],
    ['pedido_idempotente', { p_clave_hash: 'x' }],
    ['crear_pedido', { p_pedido: {}, p_items: [] }],
    ['liberar_reserva', { p_order_id: '00000000-0000-0000-0000-000000000000', p_motivo: 'x' }],
    ['expirar_reservas', {}],
    ['marcar_pagado', { p_order_id: '00000000-0000-0000-0000-000000000000', p_actor: 'admin' }],
    ['reactivar_pedido', { p_order_id: '00000000-0000-0000-0000-000000000000', p_actor: 'admin' }],
    ['pedido_cliente', { p_numero: 1, p_token_hash: 'x' }],
    ['registrar_comprobante', { p_numero: 1, p_token_hash: 'x', p_path: 'x' }],
    ['cancelar_pedido_cliente', { p_numero: 1, p_token_hash: 'x' }],
    [
      'registrar_email_pedido',
      {
        p_order_id: '00000000-0000-0000-0000-000000000000',
        p_intervalo_segundos: 600,
        p_max_por_destinatario_dia: 3,
        p_max_por_ip_hora: 5,
        p_max_global_hora: 300,
      },
    ],
    ['limitar_tasa', { p_clave: 'x', p_max: 1, p_ventana_segundos: 1 }],
    ['limitar_tasas', { p_limites: [{ clave: 'x', max: 1, ventana_segundos: 1 }] }],
    ['limpiar_rate_limits', {}],
    ['limpiar_comprobantes_viejos', { p_dias: 30 }],
    ['validar_cupon', { p_codigo: 'x', p_max_fallidos_hora: 500 }],
    ['estado_cron', {}],
    ['consultar_bytes_comprobante', { p_clave: 'x', p_bytes: 0, p_max_bytes: 1 }],
    ['registrar_aviso_admin', { p_tipo: 'comprobante', p_max_hora: 1 }],
    ['consultar_tasa', { p_clave: 'x', p_max: 1, p_ventana_segundos: 1 }],
    ['registrar_cupon_fallido', { p_clave: 'x', p_max: 1, p_ventana_segundos: 1, p_max_global_hora: 1 }],
  ];
  const HELPERS = [
    'categorias_con_ancestras',
    'cupon_disponible',
    'motivo_cupon',
    'cupon_json',
    'formato_numero_pedido',
    'horas_reserva',
    'limitar_tasa_en',
    'limitar_tasas_en',
    'estimar_tasa_en',
    'inicio_ventana',
    'espera_tasa',
    'contadores_tasa',
    'reservar_email_dia',
    'expirar_reserva',
    // Procedimiento: lo corre solo el dueño (pg_cron como postgres).
    'expirar_reservas_proc',
  ];

  it.each(FUNCIONES)('anon y authenticated no pueden ejecutar %s', async (fn, args) => {
    for (const rol of ['anon', 'authenticated'] as const) {
      await expect(rpc(fn, args, rol)).rejects.toMatchObject({ codigo: '42501' });
    }
  });

  it('service_role sí puede (y los helpers internos no los ejecuta nadie por API)', async () => {
    await expect(rpc('validar_cupon', { p_codigo: 'NOEXISTE', p_max_fallidos_hora: 500 })).resolves.toEqual({
      ok: false,
      motivo: 'Ese cupón no es válido o ya no está disponible',
    });
    const { rows } = await base.db.query<{ fn: string; rol: string; puede: boolean }>(
      `select p.proname as fn, r.rol, has_function_privilege(r.rol, p.oid, 'execute') as puede
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       cross join (values ('anon'), ('authenticated'), ('service_role')) as r (rol)
       where n.nspname = 'public' and p.proname = any ($1)`,
      [HELPERS],
    );
    expect(rows).toHaveLength(HELPERS.length * 3);
    expect(rows.filter((r) => r.puede)).toEqual([]);
  });

  it('#4: expirar_reservas_proc no la puede llamar ningún rol de la API', async () => {
    for (const rol of ['anon', 'authenticated', 'service_role']) {
      await base.db.exec(`set role ${rol}`);
      try {
        await expect(base.db.exec('call public.expirar_reservas_proc()')).rejects.toThrow(/permission denied/);
      } finally {
        await base.db.exec('reset role');
      }
    }
  });

  it('normalizar_email (la usa la columna generada orders.email_normalizado): pura, sin acceso para anon', async () => {
    const { rows } = await base.db.query<{ rol: string; puede: boolean; volatil: string }>(
      `select r.rol, has_function_privilege(r.rol, 'public.normalizar_email(text)', 'execute') as puede,
              (select provolatile::text from pg_proc where oid = 'public.normalizar_email(text)'::regprocedure) as volatil
       from (values ('anon'), ('authenticated'), ('service_role')) as r (rol)`,
    );
    expect(rows).toEqual([
      { rol: 'anon', puede: false, volatil: 'i' },
      { rol: 'authenticated', puede: true, volatil: 'i' },
      { rol: 'service_role', puede: true, volatil: 'i' },
    ]);
  });

  it('todas las funciones de la API son security definer con search_path vacío', async () => {
    const { rows } = await base.db.query<{ fn: string; definer: boolean; config: string[] | null }>(
      `select p.proname as fn, p.prosecdef as definer, p.proconfig as config
       from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and p.proname = any ($1)`,
      [FUNCIONES.map(([fn]) => fn)],
    );
    expect(rows).toHaveLength(FUNCIONES.length);
    for (const fila of rows) {
      expect(fila.definer, fila.fn).toBe(true);
      expect(fila.config, fila.fn).toContain('search_path=""');
    }
  });
});

describe('datos_checkout', () => {
  it('trae las variantes con precio, disponible, categorías ancestras y colecciones', async () => {
    const calza = await variante('calza-scrunch', { stock: 7, reservado: 2 });
    const nuevo = await variante('top-espalda-abierta');
    const datos = (await rpc('datos_checkout', {
      p_variantes: [calza.id, nuevo.id, '00000000-0000-0000-0000-000000000000'],
      p_cupon: null,
    })) as { variantes: Record<string, unknown>[] };
    const { rows: cats } = await base.db.query<{ slug: string; id: string }>(`select slug, id from public.categories`);
    const idCat = (slug: string) => cats.find((c) => c.slug === slug)!.id;
    const { rows: cols } = await base.db.query<{ id: string }>(
      `select id from public.collections where slug = 'drop-verano'`,
    );

    expect(datos.variantes).toHaveLength(2); // la inexistente no viene
    const v = datos.variantes.find((x) => x['varianteId'] === calza.id)!;
    expect(v).toMatchObject({
      productoId: calza.productId,
      nombre: 'Calza Scrunch',
      precioLista: 1490,
      disponible: 5,
      publicado: true,
      categoriaIds: [idCat('largas'), idCat('calzas')],
      coleccionIds: [],
    });
    expect(datos.variantes.find((x) => x['varianteId'] === nuevo.id)).toMatchObject({ coleccionIds: [cols[0]!.id] });
  });

  it('la cadena de categorías se corta en la primera inactiva (como el catálogo público)', async () => {
    const calza = await variante('calza-scrunch');
    await base.db.query(`update public.categories set activa = false where slug = 'calzas'`);
    try {
      const datos = (await rpc('datos_checkout', { p_variantes: [calza.id], p_cupon: null })) as {
        variantes: { categoriaIds: string[] }[];
      };
      expect(datos.variantes[0]!.categoriaIds).toHaveLength(1);
    } finally {
      await base.db.query(`update public.categories set activa = true where slug = 'calzas'`);
    }
  });

  it('trae promos vigentes, config de precios y envíos de settings', async () => {
    const datos = (await rpc('datos_checkout', { p_variantes: [], p_cupon: null })) as Record<string, unknown>;
    expect(datos['config']).toEqual({
      mp_comision_pct: 5.99,
      mp_cuotas_sin_interes_pct: 2.49,
      iva_pct: 22,
      cuotas_sin_interes_max: 6,
      descuento_transferencia_pct_override: null,
      descuento_efectivo_pct: null,
    });
    expect(datos).toMatchObject({
      envio_gratis_umbral: 3500,
      horas_reserva_transferencia_inicial: PLAZOS.transferenciaInicial,
      horas_reserva_con_comprobante: PLAZOS.conComprobante,
      horas_reserva_efectivo: PLAZOS.efectivo,
      efectivo_metodos_envio: ['retiro_salinas', 'entrega_montevideo'],
      whatsapp: '59800000000',
      cupon: null,
      cupon_motivo: null,
    });
    const promos = datos['promos'] as { nombre: string; tipo: string; cantidad: number; precio: number }[];
    expect(promos.map((p) => p.nombre).sort()).toEqual(['2 shorts x $ 1.390', '2 tops x $ 1.250']);
    expect(promos.find((p) => p.nombre === '2 tops x $ 1.250')).toMatchObject({
      tipo: 'n_por_precio',
      cantidad: 2,
      precio: 1250,
    });
    expect(datos).not.toHaveProperty('datos_bancarios');
  });

  it('valida el cupón (sin distinguir mayúsculas) y explica por qué no sirve', async () => {
    const ok = (await rpc('datos_checkout', { p_variantes: [], p_cupon: ' bienvenida10 ' })) as Record<string, unknown>;
    expect(ok['cupon']).toEqual({
      codigo: 'BIENVENIDA10',
      tipo: 'porcentaje',
      valor: 10,
      minimo_compra: 2000,
      combinable_con_promos: false,
    });
    const no = (await rpc('datos_checkout', { p_variantes: [], p_cupon: 'NOEXISTE' })) as Record<string, unknown>;
    expect(no).toMatchObject({ cupon: null, cupon_motivo: 'Ese cupón no es válido o ya no está disponible' });
  });

  it('rechaza listas de variantes enormes', async () => {
    const ids = Array.from({ length: 101 }, () => '00000000-0000-0000-0000-000000000000');
    await expect(rpc('datos_checkout', { p_variantes: ids, p_cupon: null })).rejects.toThrow(/variantes inválida/);
  });
});

describe('crear_pedido', () => {
  it('reserva el stock y crea pedido, ítems (snapshot) y evento', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const top = await variante('top-cruzado', { stock: 3 });
    const { id, numero } = await crearOk(items([calza, 2], [top, 1]));

    expect(await estadoVariante(calza.id)).toEqual({ stock: 5, stock_reservado: 2 });
    expect(await estadoVariante(top.id)).toEqual({ stock: 3, stock_reservado: 1 });

    const { rows: ordenes } = await base.db.query<Record<string, unknown>>(
      `select estado::text, numero::int, total, extract(epoch from reserva_vence_at - created_at)::int as reserva_seg,
              precios_snapshot
       from public.orders where id = $1`,
      [id],
    );
    expect(ordenes[0]).toMatchObject({
      estado: 'pendiente_pago',
      numero,
      total: 1490 * 2 + 890,
      precios_snapshot: { test: true },
    });
    expect(ordenes[0]!['reserva_seg']).toBeGreaterThanOrEqual(PLAZOS.transferenciaInicial * 3600 - 5);
    expect(ordenes[0]!['reserva_seg']).toBeLessThanOrEqual(PLAZOS.transferenciaInicial * 3600 + 5);

    const { rows: lineas } = await base.db.query<Record<string, unknown>>(
      `select nombre, sku, precio_unitario, cantidad, subtotal from public.order_items where order_id = $1 order by nombre`,
      [id],
    );
    expect(lineas).toEqual([
      expect.objectContaining({ nombre: 'Calza Scrunch', precio_unitario: 1490, cantidad: 2, subtotal: 2980 }),
      expect.objectContaining({ nombre: 'Top Cruzado', precio_unitario: 890, cantidad: 1, subtotal: 890 }),
    ]);
    const { rows: eventos } = await base.db.query<{ estado: string; actor: string }>(
      `select estado::text, actor from public.order_events where order_id = $1`,
      [id],
    );
    expect(eventos).toEqual([{ estado: 'pendiente_pago', actor: 'sistema' }]);
  });

  it('A1: rechaza la misma variante repetida (aunque cada línea respete el tope) y no reserva nada', async () => {
    const calza = await variante('calza-scrunch', { stock: 50 });
    const antes = await contarPedidos();
    await expect(crear(items([calza, 1], [calza, 2]))).rejects.toThrow(/ítems repetidos/);
    // Misma variante con otra capitalización del uuid: también es repetida.
    const mayusculas = { ...items([calza, 1])[0]!, variante_id: calza.id.toUpperCase() };
    await expect(crear([...items([calza, 1]), mayusculas])).rejects.toThrow(/ítems repetidos/);
    expect(await contarPedidos()).toBe(antes);
    expect(await estadoVariante(calza.id)).toEqual({ stock: 50, stock_reservado: 0 });
  });

  it('A1: topes de 10 unidades por variante y 20 por pedido (defensa en profundidad)', async () => {
    const calza = await variante('calza-scrunch', { stock: 50 });
    const top = await variante('top-cruzado', { stock: 50 });
    const short = await variante('short-running', { stock: 50 });
    await expect(crear(items([calza, 11]))).rejects.toThrow(/ítems inválidos/);
    await expect(crear(items([calza, 10], [top, 10], [short, 1]))).rejects.toThrow(/demasiadas unidades/);
    // 30 líneas (antes el máximo) ya no entran: con 20 unidades como mucho hay 20 líneas.
    const treinta = Array.from({ length: 21 }, () => items([calza, 1])[0]!);
    await expect(crear(treinta)).rejects.toThrow(/ítems inválidos/);
    expect(await estadoVariante(calza.id)).toEqual({ stock: 50, stock_reservado: 0 });
    // Justo en el tope: entra.
    await crearOk(items([calza, 10], [top, 10]));
    expect(await estadoVariante(calza.id)).toEqual({ stock: 50, stock_reservado: 10 });
  });

  it('stock insuficiente: no crea NADA (ni reserva las otras variantes) y dice cuánto hay', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const top = await variante('top-cruzado', { stock: 3, reservado: 2 });
    const antes = await contarPedidos();
    const { r } = await crear(items([calza, 1], [top, 2]));
    expect(r).toEqual({ ok: false, error: 'stock', variantes: [{ varianteId: top.id, disponible: 1 }] });
    expect(await contarPedidos()).toBe(antes);
    expect(await estadoVariante(calza.id)).toEqual({ stock: 5, stock_reservado: 0 });
    expect(await estadoVariante(top.id)).toEqual({ stock: 3, stock_reservado: 2 });
  });

  it('precio manipulado (el servidor manda otro precio_lista): rechaza con el precio real', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const antes = await contarPedidos();
    const lineas = [{ variante_id: calza.id, cantidad: 1, precio_unitario: 990 }];
    const { r } = await crear(lineas);
    expect(r).toEqual({ ok: false, error: 'precio', variantes: [{ varianteId: calza.id, precioLista: 1490 }] });
    expect(await contarPedidos()).toBe(antes);
    expect(await estadoVariante(calza.id)).toEqual({ stock: 5, stock_reservado: 0 });
  });

  it('producto despublicado entre el carrito y la compra: disponible 0', async () => {
    const enterizo = await variante('enterizo-deportivo', { stock: 5 });
    await base.db.query(`update public.products set estado = 'archivado' where slug = 'enterizo-deportivo'`);
    try {
      const { r } = await crear(items([enterizo, 1]));
      expect(r).toEqual({ ok: false, error: 'stock', variantes: [{ varianteId: enterizo.id, disponible: 0 }] });
      expect(await estadoVariante(enterizo.id)).toEqual({ stock: 5, stock_reservado: 0 });
    } finally {
      await base.db.query(`update public.products set estado = 'publicado' where slug = 'enterizo-deportivo'`);
    }
  });

  it('variante inexistente: disponible 0', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    const { r } = await crear([{ variante_id: id, cantidad: 1, precio_unitario: 1000 }]);
    expect(r).toEqual({ ok: false, error: 'stock', variantes: [{ varianteId: id, disponible: 0 }] });
  });

  it('total que no cuadra: falla el CHECK y no queda nada (rollback)', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const antes = await contarPedidos();
    await expect(crear(items([calza, 1]), { total: 1489 })).rejects.toThrow(/orders_total_cuadra/);
    expect(await contarPedidos()).toBe(antes);
    expect(await estadoVariante(calza.id)).toEqual({ stock: 5, stock_reservado: 0 });
  });

  it('subtotal distinto de los ítems: falla', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    await expect(crear(items([calza, 1]), { subtotal: 1000, total: 1000 })).rejects.toThrow(/subtotal no coincide/);
    expect(await estadoVariante(calza.id)).toEqual({ stock: 5, stock_reservado: 0 });
  });

  it.each([
    ['sin ítems', [], {}],
    ['cantidad 0', null, { cantidad: 0 }],
    ['precio 0', null, { precio_unitario: 0 }],
  ])('datos mal formados (%s): falla', async (_caso, lista, cambio) => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const lineas = lista ?? [{ ...items([calza, 1])[0]!, ...cambio }];
    await expect(rpc('crear_pedido', { p_pedido: pedido(items([calza, 1])), p_items: lineas })).rejects.toThrow(
      /ítems inválidos/,
    );
  });

  it('token_consulta_hash con formato inválido: falla', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    await expect(crear(items([calza, 1]), { token_consulta_hash: 'token-en-claro' })).rejects.toThrow(
      /token_consulta_hash/,
    );
  });

  it('INVARIANTE: N pedidos seguidos por las últimas unidades nunca dejan disponible negativo', async () => {
    const top = await variante('top-basico', { stock: 3 });
    const resultados: boolean[] = [];
    for (let i = 0; i < 10; i++) {
      const { r } = await crear(items([top, 1]));
      resultados.push(r.ok);
      const { stock, stock_reservado } = await estadoVariante(top.id);
      expect(stock_reservado).toBeLessThanOrEqual(stock);
      if (!r.ok) expect(r).toEqual({ ok: false, error: 'stock', variantes: [{ varianteId: top.id, disponible: 0 }] });
    }
    expect(resultados.filter(Boolean)).toHaveLength(3);
    expect(resultados.slice(0, 3)).toEqual([true, true, true]);
    expect(await estadoVariante(top.id)).toEqual({ stock: 3, stock_reservado: 3 });

    // De a 2 con 1 disponible: se rechaza informando el disponible real.
    const otra = await variante('top-basico', { stock: 3, indice: 1 });
    await crearOk(items([otra, 2]));
    const { r } = await crear(items([otra, 2]));
    expect(r).toEqual({ ok: false, error: 'stock', variantes: [{ varianteId: otra.id, disponible: 1 }] });
  });
});

describe('crear_pedido con cupón', () => {
  it('M2: guarda coupon_id; usos_count suma recién al PAGAR (crear y liberar no lo tocan)', async () => {
    const cupon = await crearCupon('USO-OK', { usos_max: 5 });
    const calza = await variante('calza-scrunch', { stock: 5 });
    const conCupon = { cupon_codigo: 'uso-ok', cupon, descuento_cupon: 100, total: 1390 };
    const { id } = await crearOk(items([calza, 1]), conCupon);
    expect(await usosCupon('USO-OK')).toBe(0);
    const { rows } = await base.db.query<{ codigo: string }>(
      `select c.codigo::text from public.orders o join public.coupons c on c.id = o.coupon_id where o.id = $1`,
      [id],
    );
    expect(rows).toEqual([{ codigo: 'USO-OK' }]);
    await rpc('liberar_reserva', { p_order_id: id, p_motivo: 'test' });
    expect(await usosCupon('USO-OK')).toBe(0);

    const pagado = await crearOk(items([calza, 1]), conCupon);
    expect(await rpc('marcar_pagado', { p_order_id: pagado.id, p_actor: 'admin' })).toBe(true);
    expect(await usosCupon('USO-OK')).toBe(1);
    expect(await rpc('marcar_pagado', { p_order_id: pagado.id, p_actor: 'admin' })).toBe(false);
    expect(await usosCupon('USO-OK')).toBe(1);
  });

  it('M2: un cupón de usos limitados no se agota con pedidos que nunca se pagan', async () => {
    const cupon = await crearCupon('DOS-USOS', { usos_max: 2 });
    const calza = await variante('calza-scrunch', { stock: 9 });
    const conCupon = { cupon_codigo: 'DOS-USOS', cupon, descuento_cupon: 100, total: 1390 };
    const a = await crearOk(items([calza, 1]), conCupon);
    const b = await crearOk(items([calza, 1]), conCupon);
    // 0 pagados + 2 pendientes = 2: no hay lugar (ni en el checkout ni en la vista previa).
    const tercero = await crear(items([calza, 1]), conCupon);
    expect(tercero.r).toEqual({ ok: false, error: 'cupon', motivo: 'Ese cupón no es válido o ya no está disponible' });
    expect(await rpc('validar_cupon', { p_codigo: 'DOS-USOS', p_max_fallidos_hora: 500 })).toMatchObject({ ok: false });
    expect(await rpc('datos_checkout', { p_variantes: [], p_cupon: 'DOS-USOS' })).toMatchObject({ cupon: null });

    // Uno vence sin pagarse: se libera su lugar (usos_count sigue en 0).
    await base.db.query(`update public.orders set reserva_vence_at = now() - interval '1 minute' where id = $1`, [a.id]);
    await rpc('expirar_reservas');
    expect(await usosCupon('DOS-USOS')).toBe(0);
    expect(await rpc('validar_cupon', { p_codigo: 'DOS-USOS', p_max_fallidos_hora: 500 })).toMatchObject({ ok: true });
    const c = await crearOk(items([calza, 1]), conCupon);

    // Se pagan los dos pendientes: 2 usos, agotado.
    await rpc('marcar_pagado', { p_order_id: b.id, p_actor: 'admin' });
    await rpc('marcar_pagado', { p_order_id: c.id, p_actor: 'admin' });
    expect(await usosCupon('DOS-USOS')).toBe(2);
    expect(await rpc('validar_cupon', { p_codigo: 'DOS-USOS', p_max_fallidos_hora: 500 })).toMatchObject({ ok: false });
  });

  it('M2: si la admin baja usos_max después de vender, un pago igual se registra', async () => {
    const cupon = await crearCupon('BAJA-MAX', { usos_max: 3 });
    const calza = await variante('calza-scrunch', { stock: 5 });
    const { id } = await crearOk(items([calza, 1]), { cupon_codigo: 'BAJA-MAX', cupon, descuento_cupon: 100, total: 1390 });
    await base.db.query(`update public.coupons set usos_max = 1, usos_count = 1 where codigo = 'BAJA-MAX'`);
    expect(await rpc('marcar_pagado', { p_order_id: id, p_actor: 'admin' })).toBe(true);
    expect(await usosCupon('BAJA-MAX')).toBe(2);
  });

  it('cupón agotado en el medio (entre el cálculo y la compra): rechaza sin reservar', async () => {
    const cupon = await crearCupon('ULTIMO-USO', { usos_max: 1 });
    const calza = await variante('calza-scrunch', { stock: 5 });
    const antes = (await rpc('datos_checkout', { p_variantes: [calza.id], p_cupon: 'ULTIMO-USO' })) as Record<
      string,
      unknown
    >;
    expect(antes['cupon']).toEqual(cupon);

    // Otra clienta usa el último cupón.
    await crearOk(items([calza, 1]), { cupon_codigo: 'ULTIMO-USO', cupon, descuento_cupon: 100, total: 1390 });
    const reservadoAntes = (await estadoVariante(calza.id)).stock_reservado;
    const total = await contarPedidos();

    const { r } = await crear(items([calza, 1]), {
      cupon_codigo: 'ULTIMO-USO',
      cupon,
      descuento_cupon: 100,
      total: 1390,
    });
    expect(r).toEqual({ ok: false, error: 'cupon', motivo: 'Ese cupón no es válido o ya no está disponible' });
    expect(await contarPedidos()).toBe(total);
    expect((await estadoVariante(calza.id)).stock_reservado).toBe(reservadoAntes);
    expect(await usosCupon('ULTIMO-USO')).toBe(0); // el otro pedido está pendiente, no pagado
  });

  it('si cambiaron las condiciones del cupón, pide recalcular (error precio)', async () => {
    const cupon = await crearCupon('CAMBIA', { valor: 100 });
    await base.db.query(`update public.coupons set valor = 300 where codigo = 'CAMBIA'`);
    const calza = await variante('calza-scrunch', { stock: 5 });
    const { r } = await crear(items([calza, 1]), { cupon_codigo: 'CAMBIA', cupon, descuento_cupon: 100, total: 1390 });
    expect(r).toEqual({ ok: false, error: 'precio', variantes: [] });
    expect(await estadoVariante(calza.id)).toEqual({ stock: 5, stock_reservado: 0 });
  });

  it('cupón inexistente o vencido: rechaza', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const cupon = await crearCupon('VENCIDO', { desde: '2020-01-01', hasta: '2020-02-01' });
    const vencido = await crear(items([calza, 1]), {
      cupon_codigo: 'VENCIDO',
      cupon,
      descuento_cupon: 100,
      total: 1390,
    });
    // B3: el mismo mensaje para vencido e inexistente.
    expect(vencido.r).toEqual({ ok: false, error: 'cupon', motivo: 'Ese cupón no es válido o ya no está disponible' });
    const inexistente = await crear(items([calza, 1]), { cupon_codigo: 'NADA', cupon: { ...cupon, codigo: 'NADA' } });
    expect(inexistente.r).toEqual({ ok: false, error: 'cupon', motivo: 'Ese cupón no es válido o ya no está disponible' });
  });
});

describe('crear_pedido: idempotencia (B6)', () => {
  it('misma clave y misma solicitud: devuelve el MISMO pedido sin reservar de nuevo', async () => {
    const calza = await variante('calza-scrunch', { stock: 1 });
    const primero = await crear(items([calza, 1]));
    expect(primero.r).toMatchObject({ ok: true, repetido: false, total: 1490 });
    const antes = await contarPedidos();
    // Reintento: misma clave y mismo hash de solicitud (otro token: lo ignora, no crea nada).
    const reintento = (await rpc('crear_pedido', {
      p_pedido: { ...primero.pedido, token_consulta_hash: hashNuevo() },
      p_items: items([calza, 1]),
    })) as Respuesta;
    expect(reintento).toEqual({
      ok: true,
      id: primero.r['id'],
      numero: primero.r['numero'],
      total: 1490,
      repetido: true,
      revisar: false,
      red_compartida: false,
    });
    expect(await contarPedidos()).toBe(antes);
    expect(await estadoVariante(calza.id)).toEqual({ stock: 1, stock_reservado: 1 });
    expect(await rpc('pedido_idempotente', { p_clave_hash: primero.pedido.clave_idempotencia_hash })).toEqual({
      id: primero.r['id'],
      numero: primero.r['numero'],
      solicitud_hash: primero.pedido.solicitud_hash,
      total: 1490,
      metodo_pago: 'transferencia',
    });
  });

  it('misma clave con OTRA solicitud: error idempotencia, no crea nada', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const primero = await crear(items([calza, 1]));
    const antes = await contarPedidos();
    const otro = (await rpc('crear_pedido', {
      p_pedido: { ...pedido(items([calza, 2])), clave_idempotencia_hash: primero.pedido.clave_idempotencia_hash },
      p_items: items([calza, 2]),
    })) as Respuesta;
    expect(otro).toEqual({ ok: false, error: 'idempotencia' });
    expect(await contarPedidos()).toBe(antes);
    expect(await estadoVariante(calza.id)).toEqual({ stock: 5, stock_reservado: 1 });
  });

  it('pedido_idempotente: null si no hay pedido o el hash no tiene formato', async () => {
    expect(await rpc('pedido_idempotente', { p_clave_hash: 'f'.repeat(64) })).toBeNull();
    expect(await rpc('pedido_idempotente', { p_clave_hash: 'no-es-hex' })).toBeNull();
  });

  it('hashes con formato inválido o faltantes: falla', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    await expect(crear(items([calza, 1]), { clave_idempotencia_hash: 'x' })).rejects.toThrow(/idempotencia inválida/);
    await expect(crear(items([calza, 1]), { solicitud_hash: '' })).rejects.toThrow(/idempotencia inválida/);
    await expect(crear(items([calza, 1]), { email: ' ' })).rejects.toThrow(/faltan email o teléfono/);
  });

  it.each([
    ['IP en claro', [{ hash: 'IP-EN-CLARO', max: 4, rechaza: true, max_total: 8 }]],
    ['tope 0', [{ hash: 'a'.repeat(64), max: 0, rechaza: true, max_total: 8 }]],
    ['tope enorme', [{ hash: 'a'.repeat(64), max: 101, rechaza: true, max_total: 200 }]],
    ['tope con decimales', [{ hash: 'a'.repeat(64), max: 2.5, rechaza: true, max_total: 8 }]],
    ['tope como texto', [{ hash: 'a'.repeat(64), max: '4', rechaza: true, max_total: 8 }]],
    ['sin tope', [{ hash: 'a'.repeat(64), rechaza: true, max_total: 8 }]],
    ['sin rechaza', [{ hash: 'a'.repeat(64), max: 4 }]],
    ['rechaza como texto', [{ hash: 'a'.repeat(64), max: 4, rechaza: 'true', max_total: 8 }]],
    // N1 / B1: cada nivel trae el tope de TODOS sus pendientes (>= max, entero, hasta 200)…
    ['rechaza sin max_total', [{ hash: 'a'.repeat(64), max: 4, rechaza: true }]],
    ['max_total menor que max', [{ hash: 'a'.repeat(64), max: 4, rechaza: true, max_total: 3 }]],
    ['max_total enorme', [{ hash: 'a'.repeat(64), max: 4, rechaza: true, max_total: 201 }]],
    ['max_total con decimales', [{ hash: 'a'.repeat(64), max: 4, rechaza: true, max_total: 8.5 }]],
    ['max_total como texto', [{ hash: 'a'.repeat(64), max: 4, rechaza: true, max_total: '8' }]],
    // …también las redes amplias (que nunca rechazan, pero degradan con todos sus pendientes).
    ['red amplia sin max_total', [{ hash: 'a'.repeat(64), max: 4, rechaza: true, max_total: 8 }, { hash: 'b'.repeat(64), max: 8, rechaza: false }]],
    ['red amplia con max_total menor que max', [{ hash: 'a'.repeat(64), max: 4, rechaza: true, max_total: 8 }, { hash: 'b'.repeat(64), max: 8, rechaza: false, max_total: 7 }]],
    ['no es un objeto', ['a'.repeat(64)]],
    [
      'hash repetido',
      [
        { hash: 'a'.repeat(64), max: 4, rechaza: true, max_total: 8 },
        { hash: 'a'.repeat(64), max: 8, rechaza: false },
      ],
    ],
    ['más de 3 niveles', Array.from({ length: 4 }, (_, i) => ({ hash: String(i).repeat(64), max: 4, rechaza: true, max_total: 8 }))],
    ['no es un array', { hash: 'a'.repeat(64), max: 4, rechaza: true, max_total: 8 }],
    // B8: siempre hay al menos la conexión individual (un pedido sin IP no se puede limitar).
    ['vacío', []],
    ['ausente', undefined],
  ])('ip_niveles mal formado (%s): falla sin reservar', async (_caso, ip_niveles) => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    await expect(crear(items([calza, 1]), { ip_niveles: ip_niveles as never })).rejects.toThrow(/ip_niveles inválido/);
    expect(await estadoVariante(calza.id)).toEqual({ stock: 5, stock_reservado: 0 });
  });
});

describe('crear_pedido: pedidos esperando el pago por conexión (M1 / M2: solo rechaza la conexión individual)', () => {
  const [n64, n56, n48] = NIVELES_IP.ipv6 as [(typeof NIVELES_IP.ipv6)[number], (typeof NIVELES_IP.ipv6)[number], (typeof NIVELES_IP.ipv6)[number]];
  const [n32, n24] = NIVELES_IP.ipv4 as [(typeof NIVELES_IP.ipv4)[number], (typeof NIVELES_IP.ipv4)[number]];
  const pathComprobante = (numero: number) => `pedidos/${String(numero)}/0f8fad5b-d9cb-469f-a165-708677289501.pdf`;

  it(`/64: ${String(n64.maxPendientes)} pendientes → el siguiente, pendientes nivel 0 sin reservar; pagados, liberados, con comprobante o vencidos no cuentan`, async () => {
    const calza = await variante('calza-scrunch', { stock: 50 });
    const niveles = nivelesNuevos();
    const creados = [];
    for (let i = 0; i < n64.maxPendientes; i++) creados.push(await crearOk(items([calza, 1]), { ip_niveles: niveles }));
    const antes = await contarPedidos();
    expect((await crear(items([calza, 1]), { ip_niveles: niveles })).r).toEqual({
      ok: false,
      error: 'pendientes',
      motivo: 'ip',
      nivel: 0,
    });
    expect(await contarPedidos()).toBe(antes);
    expect(await estadoVariante(calza.id)).toEqual({ stock: 50, stock_reservado: n64.maxPendientes });
    // Liberado por la admin, pagado, con comprobante y con la reserva vencida (pg_cron no corrió): no cuentan.
    await rpc('liberar_reserva', { p_order_id: creados[0]!.id, p_motivo: 'x', p_actor: 'admin' });
    await rpc('marcar_pagado', { p_order_id: creados[1]!.id, p_actor: 'admin' });
    const c = creados[2]!;
    expect(await rpc('registrar_comprobante', { p_numero: c.numero, p_token_hash: c.hash, p_path: pathComprobante(c.numero) })).toMatchObject({
      ok: true,
    });
    await base.db.query(`update public.orders set reserva_vence_at = now() - interval '1 minute' where id = $1`, [creados[3]!.id]);
    for (let i = 0; i < n64.maxPendientes; i++) await crearOk(items([calza, 1]), { ip_niveles: niveles });
    expect((await crear(items([calza, 1]), { ip_niveles: niveles })).r).toMatchObject({ error: 'pendientes', nivel: 0 });
    const { rows } = await base.db.query<{ h: string[] }>(`select ip_hashes as h from public.orders where id = $1`, [
      creados[2]!.id,
    ]);
    expect(rows[0]!.h).toEqual(niveles.map((n) => n.hash));
  });

  it(`N1: con comprobante también cuentan en la conexión individual (tope total ${String(n64.maxPendientesTotales)} por /64): el quinto de un /64 con 4 con comprobante se crea, el noveno no`, async () => {
    const calza = await variante('calza-scrunch', { stock: 50 });
    const niveles = nivelesNuevos();
    const conComprobante = async () => {
      const c = await crearOk(items([calza, 1]), { ip_niveles: niveles });
      expect(await subirComprobante(c)).toMatchObject({ ok: true });
      return c;
    };
    for (let i = 0; i < 4; i++) await conComprobante();
    // 0 sin comprobante (de 4) y 4 en total (de 8): el quinto se crea.
    await crearOk(items([calza, 1]), { ip_niveles: niveles });
    // Hasta 8 en total, mezclando (6 con comprobante + 2 sin: ninguno de los dos topes por separado lo frenaría).
    await conComprobante();
    await conComprobante();
    await crearOk(items([calza, 1]), { ip_niveles: niveles });
    const antes = await contarPedidos();
    expect((await crear(items([calza, 1]), { ip_niveles: niveles })).r).toEqual({
      ok: false,
      error: 'pendientes',
      motivo: 'ip_total',
      nivel: 0,
    });
    expect(await contarPedidos()).toBe(antes);
    // Los vencidos (pg_cron no corrió) y los pagados no cuentan; los cancelados desde el link sí (24 h).
    const { rows } = await base.db.query<{ id: string; con: boolean }>(
      `select id, comprobante_path is not null as con from public.orders
       where ip_hashes @> array[$1] and estado = 'pendiente_pago' order by numero`,
      [niveles[0]!.hash],
    );
    expect(rows).toHaveLength(n64.maxPendientesTotales!);
    await rpc('marcar_pagado', { p_order_id: rows[0]!.id, p_actor: 'admin' });
    expect((await crear(items([calza, 1]), { ip_niveles: niveles })).r).toMatchObject({ ok: true });
    expect((await crear(items([calza, 1]), { ip_niveles: niveles })).r).toMatchObject({ motivo: 'ip_total' });
    await base.db.query(`update public.orders set reserva_vence_at = now() - interval '1 minute' where id = $1`, [rows[1]!.id]);
    expect((await crear(items([calza, 1]), { ip_niveles: niveles })).r).toMatchObject({ ok: true });
    // Las redes amplias nunca rechazan, y con estos pendientes (con o sin comprobante) el /56 sigue por debajo de
    // sus dos topes (8 sin comprobante, 16 en total): otro /64 del mismo /56 entra normal.
    const vecina = nivelesNuevos([hashNuevo(), niveles[1]!.hash, niveles[2]!.hash]);
    expect((await crear(items([calza, 1]), { ip_niveles: vecina })).r).toMatchObject({ ok: true, red_compartida: false });
  });

  it(`N1: IPv4 /32: tope total ${String(n32.maxPendientesTotales)} (con o sin comprobante)`, async () => {
    const calza = await variante('calza-scrunch', { stock: 60 });
    const niveles = nivelesIpv4();
    for (let i = 0; i < n32.maxPendientesTotales!; i++) {
      const c = await crearOk(items([calza, 1]), { ip_niveles: niveles });
      if (i < n32.maxPendientesTotales! - n32.maxPendientes + 1) expect(await subirComprobante(c)).toMatchObject({ ok: true });
    }
    expect((await crear(items([calza, 1]), { ip_niveles: niveles })).r).toMatchObject({ error: 'pendientes', motivo: 'ip_total', nivel: 0 });
  });

  it('B2: lo que la clienta cancela desde su link sigue contando 24 h para su conexión (no libera lugar)', async () => {
    const calza = await variante('calza-scrunch', { stock: 50 });
    const niveles = nivelesNuevos();
    const creados = [];
    for (let i = 0; i < n64.maxPendientes; i++) creados.push(await crearOk(items([calza, 1]), { ip_niveles: niveles }));
    for (const c of creados.slice(0, 2)) {
      expect(await rpc('cancelar_pedido_cliente', { p_numero: c.numero, p_token_hash: c.hash })).toEqual({ ok: true });
    }
    expect(await estadoVariante(calza.id)).toEqual({ stock: 50, stock_reservado: n64.maxPendientes - 2 });
    expect((await crear(items([calza, 1]), { ip_niveles: niveles })).r).toMatchObject({ error: 'pendientes', nivel: 0 });
    // Pasadas las 24 h, ya no cuentan.
    await base.db.query(
      `update public.orders set cancelado_por_cliente_at = now() - interval '25 hours' where id = any ($1)`,
      [creados.slice(0, 2).map((c) => c.id)],
    );
    await crearOk(items([calza, 1]), { ip_niveles: niveles });
    await crearOk(items([calza, 1]), { ip_niveles: niveles });
    expect((await crear(items([calza, 1]), { ip_niveles: niveles })).r).toMatchObject({ error: 'pendientes', nivel: 0 });
    // En las redes amplias los cancelados no cuentan (ni nada rechaza ahí).
    const { rows } = await base.db.query<{ n: number }>(
      `select count(*)::int as n from public.orders where cancelado_por_cliente_at is not null and ip_hashes @> array[$1]`,
      [niveles[1]!.hash],
    );
    expect(rows[0]!.n).toBe(2);
  });

  it(`/56 (${String(n56.maxPendientes)}) y /48 (${String(n48.maxPendientes)}) NO rechazan: el pedido sale con la reserva de red compartida y un evento para revisar`, async () => {
    const calza = await variante('calza-scrunch', { stock: 80 });
    const h48 = hashNuevo();
    const h56 = hashNuevo();
    const efectivo = (ip_niveles: PedidoNuevo['ip_niveles']) => crear(items([calza, 1]), { metodo_pago: 'efectivo', ip_niveles });
    // Distintos /64 del mismo /56 (cada uno por debajo de su propio tope): plazo normal.
    for (let i = 0; i < n56.maxPendientes; i++) {
      const { r } = await efectivo(nivelesNuevos([hashNuevo(), h56, h48]));
      expect(r).toMatchObject({ ok: true, red_compartida: false });
      expect(await horasReserva(r['id'] as string)).toBe(PLAZOS.efectivo);
    }
    const { r } = await efectivo(nivelesNuevos([hashNuevo(), h56, h48]));
    expect(r).toMatchObject({ ok: true, revisar: false, red_compartida: true });
    expect(await horasReserva(r['id'] as string)).toBe(PLAZOS.redCompartida);
    expect(await eventos(r['id'] as string)).toEqual([
      { nota: 'Pedido creado (efectivo)', actor: 'sistema' },
      { nota: NOTA_REVISAR_RED, actor: 'sistema' },
    ]);
    // Otros /56 del mismo /48: normales hasta su tope; después, red compartida.
    for (let i = n56.maxPendientes + 1; i < n48.maxPendientes; i++) {
      expect((await efectivo(nivelesNuevos([hashNuevo(), hashNuevo(), h48]))).r).toMatchObject({ ok: true, red_compartida: false });
    }
    expect((await efectivo(nivelesNuevos([hashNuevo(), hashNuevo(), h48]))).r).toMatchObject({ ok: true, red_compartida: true });
    // El plazo sale de settings; y si el normal es más corto, queda el normal.
    await conSetting('horas_reserva_red_compartida', 2, async () => {
      const { r: corto } = await efectivo(nivelesNuevos([hashNuevo(), hashNuevo(), h48]));
      expect(await horasReserva(corto['id'] as string)).toBe(2);
    });
    await conSetting('horas_reserva_efectivo', 3, async () => {
      const { r: normal } = await efectivo(nivelesNuevos([hashNuevo(), hashNuevo(), h48]));
      expect(await horasReserva(normal['id'] as string)).toBe(3);
    });
    // Otro /48: normal.
    expect((await efectivo(nivelesNuevos())).r).toMatchObject({ ok: true, red_compartida: false });
  });

  it(`IPv4: ${String(n32.maxPendientes)} por IP (alto por CGNAT) rechaza; el /24 (${String(n24.maxPendientes)}) solo acorta la reserva`, async () => {
    const calza = await variante('calza-scrunch', { stock: 80 });
    const [h32, h24] = [hashNuevo(), hashNuevo()];
    for (let i = 0; i < n32.maxPendientes; i++) await crearOk(items([calza, 1]), { ip_niveles: nivelesIpv4([h32, h24]) });
    expect((await crear(items([calza, 1]), { ip_niveles: nivelesIpv4([h32, h24]) })).r).toMatchObject({
      ok: false,
      error: 'pendientes',
      nivel: 0,
    });
    for (let i = n32.maxPendientes; i < n24.maxPendientes; i++) {
      expect((await crear(items([calza, 1]), { ip_niveles: nivelesIpv4([hashNuevo(), h24]) })).r).toMatchObject({
        ok: true,
        red_compartida: false,
      });
    }
    const { r } = await crear(items([calza, 1]), { metodo_pago: 'efectivo', ip_niveles: nivelesIpv4([hashNuevo(), h24]) });
    expect(r).toMatchObject({ ok: true, red_compartida: true });
    expect(await horasReserva(r['id'] as string)).toBe(PLAZOS.redCompartida);
  });

  it('el advisory lock es solo de la conexión individual (las redes amplias no serializan todas sus compras)', () => {
    const cuerpo = MIGRACION.slice(MIGRACION.indexOf('create or replace function public.crear_pedido'));
    expect(cuerpo).toMatch(/hashtextextended\('sg-pendientes:ip:' \|\| \(e ->> 'hash'\), 0\) as k\s+from jsonb_array_elements\(v_niveles\) as e\s+where \(e ->> 'rechaza'\)::boolean/);
  });
});

describe('crear_pedido: el email y el teléfono no rechazan; son una señal (#2 / B2)', () => {
  it(`con ${String(UMBRAL_REVISAR_CONTACTO)}+ pendientes del mismo email (NORMALIZADO): se crea igual, con la reserva de revisar y un evento`, async () => {
    const calza = await variante('calza-scrunch', { stock: 50 });
    // El mismo buzón escrito de varias formas: mayúsculas, +etiqueta, puntos en Gmail y googlemail.com.
    for (const email of ['Victima.Uno@Gmail.com', 'victimauno+promo@gmail.com', 'VICTIMA.UNO@googlemail.com']) {
      const { r } = await crear(items([calza, 1]), { email, metodo_pago: 'efectivo' });
      expect(r).toMatchObject({ ok: true, revisar: false });
      expect(await horasReserva(r['id'] as string)).toBe(PLAZOS.efectivo);
    }
    const { r } = await crear(items([calza, 1]), { email: 'v.i.c.t.i.m.a.u.n.o@gmail.com', metodo_pago: 'efectivo' });
    expect(r).toMatchObject({ ok: true, revisar: true, red_compartida: false });
    const id = r['id'] as string;
    expect(await horasReserva(id)).toBe(PLAZOS.revisarContacto);
    expect(await eventos(id)).toEqual([
      { nota: 'Pedido creado (efectivo)', actor: 'sistema' },
      { nota: NOTA_REVISAR_CONTACTO, actor: 'sistema' },
    ]);
    // settings.horas_reserva_revisar_contacto (editable desde el panel).
    await conSetting('horas_reserva_revisar_contacto', 2, async () => {
      const { r: otro } = await crear(items([calza, 1]), { email: 'victimauno@gmail.com', metodo_pago: 'efectivo' });
      expect(await horasReserva(otro['id'] as string)).toBe(2);
    });
    // Otro dominio no se normaliza igual (los puntos importan fuera de Gmail).
    expect((await crear(items([calza, 1]), { email: 'victimauno@test.uy' })).r).toMatchObject({ revisar: false });
  });

  it('lo mismo por teléfono; si el plazo normal es más corto, queda el normal; los vencidos y los cancelados no cuentan', async () => {
    const calza = await variante('calza-scrunch', { stock: 50 });
    const telefono = '59891111111';
    const ids: string[] = [];
    for (let i = 0; i < UMBRAL_REVISAR_CONTACTO; i++) ids.push((await crearOk(items([calza, 1]), { telefono })).id);
    await conSetting('horas_reserva_transferencia_inicial', 6, async () => {
      const { r } = await crear(items([calza, 1]), { telefono });
      expect(r).toMatchObject({ ok: true, revisar: true });
      expect(await horasReserva(r['id'] as string)).toBe(6);
      ids.push(r['id'] as string);
    });
    // Reservas vencidas (pg_cron no corrió todavía): no cuentan.
    await base.db.query(`update public.orders set reserva_vence_at = now() - interval '1 minute' where id = any ($1)`, [ids]);
    expect((await crear(items([calza, 1]), { telefono })).r).toMatchObject({ ok: true, revisar: false });
    for (const id of ids) await rpc('liberar_reserva', { p_order_id: id, p_motivo: 'x' });
    const { r } = await crear(items([calza, 1]), { telefono });
    expect(r).toMatchObject({ ok: true, revisar: false });
  });

  it('normalizar_email: minúsculas, sin +etiqueta; en Gmail sin puntos y googlemail → gmail', async () => {
    const casos: [string, string][] = [
      ['  Ana.Perez+promo@GoogleMail.com ', 'anaperez@gmail.com'],
      ['a.n.a@gmail.com', 'ana@gmail.com'],
      ['Ana.Perez+x+y@test.uy', 'ana.perez@test.uy'],
      ['+solo@test.uy', '+solo@test.uy'],
      ['raro@sub@test.uy', 'raro@sub@test.uy'],
      ['sin-arroba', 'sin-arroba'],
    ];
    const { rows } = await base.db.query<{ r: string }>(
      `select public.normalizar_email(x) as r from unnest($1::text[]) with ordinality as t (x, i) order by i`,
      [casos.map(([e]) => e)],
    );
    expect(rows.map((f) => f.r)).toEqual(casos.map(([, n]) => n));
    // La columna generada sigue al email.
    const calza = await variante('calza-scrunch', { stock: 5 });
    const { id } = await crearOk(items([calza, 1]), { email: 'Noe.Lia+tienda@gmail.com' });
    const { rows: fila } = await base.db.query<{ n: string }>(`select email_normalizado as n from public.orders where id = $1`, [id]);
    expect(fila[0]!.n).toBe('noelia@gmail.com');
  });

  it('las constantes de crear_pedido coinciden con src/lib/checkout/limites.ts', () => {
    const cuerpo = MIGRACION.slice(MIGRACION.indexOf('create or replace function public.crear_pedido'));
    expect(cuerpo).toContain(`c_max_por_variante constant integer := ${String(MAX_UNIDADES_POR_VARIANTE)};`);
    expect(cuerpo).toContain(`c_max_por_pedido constant integer := ${String(MAX_UNIDADES_POR_PEDIDO)};`);
    expect(cuerpo).toContain(`c_umbral_revisar constant integer := ${String(UMBRAL_REVISAR_CONTACTO)};`);
    expect(cuerpo).toContain(`c_nota_revisar constant text := '${NOTA_REVISAR_CONTACTO}';`);
    expect(cuerpo).toContain(`c_nota_red constant text := '${NOTA_REVISAR_RED}';`);
    expect(MIGRACION).toContain(`greatest(${String(MAX_COMPROBANTES)} - cardinality(o.comprobantes), 0)`);
  });
});

describe('M1 / M2: plazos de reserva y tope por variante en settings', () => {
  it('los DEFAULT de la migración son los de limites.ts (12 h, 48 h, 72 h, 6 h, 12 h; sin tope)', async () => {
    const { rows } = await base.db.query<{ columna: string; defecto: string | null }>(
      `select column_name as columna, column_default as defecto from information_schema.columns
       where table_schema = 'public' and table_name = 'settings' and column_name = any ($1) order by column_name`,
      [
        [
          'horas_reserva_transferencia_inicial',
          'horas_reserva_con_comprobante',
          'horas_reserva_efectivo',
          'horas_reserva_red_compartida',
          'horas_reserva_revisar_contacto',
          'tope_reserva_pendientes_pct',
          'email_avisos_admin',
        ],
      ],
    );
    expect(Object.fromEntries(rows.map((r) => [r.columna, r.defecto]))).toEqual({
      email_avisos_admin: null,
      horas_reserva_con_comprobante: String(PLAZOS.conComprobante),
      horas_reserva_efectivo: String(PLAZOS.efectivo),
      horas_reserva_red_compartida: String(PLAZOS.redCompartida),
      horas_reserva_revisar_contacto: String(PLAZOS.revisarContacto),
      horas_reserva_transferencia_inicial: String(PLAZOS.transferenciaInicial),
      tope_reserva_pendientes_pct: null,
    });
    // La fila de la tienda arranca con esos valores (la vieja horas_reserva_transferencia ya no existe).
    const { rows: s } = await base.db.query<Record<string, unknown>>(`select * from public.settings where id = 1`);
    expect(s[0]).toMatchObject({
      horas_reserva_transferencia_inicial: PLAZOS.transferenciaInicial,
      horas_reserva_con_comprobante: PLAZOS.conComprobante,
      tope_reserva_pendientes_pct: null,
      email_avisos_admin: null,
    });
    expect(s[0]).not.toHaveProperty('horas_reserva_transferencia');
  });

  it.each([
    ['horas_reserva_transferencia_inicial', 0],
    ['horas_reserva_transferencia_inicial', 169],
    ['horas_reserva_con_comprobante', 0],
    ['horas_reserva_con_comprobante', 169],
    ['horas_reserva_efectivo', 169],
    ['horas_reserva_red_compartida', 0],
    ['horas_reserva_revisar_contacto', 169],
    ['tope_reserva_pendientes_pct', 0],
    ['tope_reserva_pendientes_pct', 100.5],
    ['email_avisos_admin', 'no es un email'],
    ['email_avisos_admin', 'a@b.uy, otra@c.uy'],
  ])('CHECK: %s = %s se rechaza (horas 1..168, %% 1..100, un email)', async (columna, valor) => {
    await expect(base.db.query(`update public.settings set ${columna} = $1 where id = 1`, [valor])).rejects.toThrow(/check/i);
  });

  /** Horas desde ahora hasta el vencimiento y el vencimiento (ISO, como lo devuelve la función). */
  const desdeAhora = async (id: string) =>
    (
      await base.db.query<{ h: number; vence: string }>(
        `select round(extract(epoch from reserva_vence_at - now()) / 3600)::int as h,
                to_jsonb(reserva_vence_at) #>> '{}' as vence
         from public.orders where id = $1`,
        [id],
      )
    ).rows[0]!;

  it('transferencia: 12 h al crear; al subir el PRIMER comprobante, 48 h desde la subida', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const { id, numero, hash } = await crearOk(items([calza, 1]));
    expect(await horasReserva(id)).toBe(PLAZOS.transferenciaInicial);
    const r = await subirComprobante({ numero, hash });
    expect(r).toMatchObject({ ok: true, cantidad: 1, reservaVenceAt: expect.any(String), extendida: true, total: 1490, revisar: false });
    expect((await desdeAhora(id)).h).toBe(PLAZOS.conComprobante);
    expect(r['reservaVenceAt']).toBe((await desdeAhora(id)).vence);
    // La página del pedido muestra el plazo "con comprobante" (settings).
    expect(await rpc('pedido_cliente', { p_numero: numero, p_token_hash: hash })).toMatchObject({
      horasReservaConComprobante: PLAZOS.conComprobante,
    });
  });

  it('N1: un PDF falso no extiende dos veces: las subidas siguientes no tocan la reserva', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const c = await crearOk(items([calza, 1]));
    expect(await subirComprobante(c)).toMatchObject({ ok: true, extendida: true });
    // Pasaron 47 h (la reserva vence en 1 h): "reemplazar" el comprobante NO la vuelve a estirar.
    await base.db.query(`update public.orders set reserva_vence_at = now() + interval '1 hour' where id = $1`, [c.id]);
    const { vence } = await desdeAhora(c.id);
    for (const cantidad of [2, 3]) {
      const r = await subirComprobante(c);
      expect(r).toMatchObject({ ok: true, cantidad, extendida: false, reservaVenceAt: vence });
      expect((await desdeAhora(c.id)).vence).toBe(vence);
    }
    // Un cuarto: ya no hay lugar (MAX_COMPROBANTES).
    expect(await subirComprobante(c)).toEqual({ ok: false, error: 'limite' });
    const notas = (await eventos(c.id)).filter((e) => e.actor === 'cliente').map((e) => e.nota);
    expect(notas).toEqual([
      'La clienta subió el comprobante',
      'La clienta subió otro comprobante (queda como vigente; los anteriores se conservan; la reserva no se extiende)',
      'La clienta subió otro comprobante (queda como vigente; los anteriores se conservan; la reserva no se extiende)',
    ]);
  });

  it('N1: techo absoluto: la subida nunca la lleva más allá de created_at + inicial + con comprobante (ni acorta una más larga)', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const techo = PLAZOS.transferenciaInicial + PLAZOS.conComprobante;
    // Creado hace 30 h (la reserva se extendió a mano o pg_cron no corrió): 48 h desde ahora pasaría el techo.
    const viejo = await crearOk(items([calza, 1]));
    await base.db.query(
      `update public.orders set created_at = now() - interval '30 hours', reserva_vence_at = now() + interval '1 hour' where id = $1`,
      [viejo.id],
    );
    expect(await subirComprobante(viejo)).toMatchObject({ ok: true, extendida: true });
    expect((await desdeAhora(viejo.id)).h).toBe(techo - 30);
    expect(await horasReserva(viejo.id)).toBe(techo);
    // Vencida y fuera del techo (creado hace 70 h): no se extiende (queda para que la cancele pg_cron).
    const vencido = await crearOk(items([calza, 1]));
    await base.db.query(
      `update public.orders set created_at = now() - interval '70 hours', reserva_vence_at = now() - interval '1 hour' where id = $1`,
      [vencido.id],
    );
    expect(await subirComprobante(vencido)).toMatchObject({ ok: true });
    expect((await desdeAhora(vencido.id)).h).toBe(-1);
    // Una reserva vigente más larga que el techo (la admin la extendió) no se acorta.
    const largo = await crearOk(items([calza, 1]));
    await base.db.query(`update public.orders set reserva_vence_at = now() + interval '100 hours' where id = $1`, [largo.id]);
    expect(await subirComprobante(largo)).toMatchObject({ ok: true });
    expect((await desdeAhora(largo.id)).h).toBe(100);
    // El techo sale de settings.
    const corto = await crearOk(items([calza, 1]));
    await conSetting('horas_reserva_con_comprobante', 24, () => subirComprobante(corto));
    expect((await desdeAhora(corto.id)).h).toBe(24);
  });

  it('N1: con reserva corta (red compartida o contacto para revisar), el primer comprobante extiende igual y el pedido sigue marcado', async () => {
    const calza = await variante('calza-scrunch', { stock: 40 });
    const h56 = hashNuevo();
    const h48 = hashNuevo();
    const n56 = NIVELES_IP.ipv6[1]!;
    for (let i = 0; i < n56.maxPendientes; i++) await crearOk(items([calza, 1]), { ip_niveles: nivelesNuevos([hashNuevo(), h56, h48]) });
    const { r, hash } = await crear(items([calza, 1]), { ip_niveles: nivelesNuevos([hashNuevo(), h56, h48]) });
    expect(r).toMatchObject({ ok: true, red_compartida: true });
    const id = r['id'] as string;
    const numero = r['numero'] as number;
    expect(await horasReserva(id)).toBe(PLAZOS.redCompartida);
    expect(await subirComprobante({ numero, hash })).toMatchObject({ ok: true, extendida: true, revisar: true });
    expect((await desdeAhora(id)).h).toBe(PLAZOS.conComprobante);
    const { rows } = await base.db.query<{ para_revisar: boolean }>(`select para_revisar from public.orders where id = $1`, [id]);
    expect(rows[0]!.para_revisar).toBe(true);
    expect((await eventos(id)).map((e) => e.nota)).toContain(NOTA_REVISAR_RED);
    // Uno normal no queda marcado.
    const normal = await crearOk(items([calza, 1]));
    expect(await subirComprobante(normal)).toMatchObject({ revisar: false });
  });

  describe('tope_reserva_pendientes_pct (NULL = sin tope; cuenta TODOS los pendientes con la reserva vigente)', () => {
    /** La variante sin pedidos pendientes de otros tests (el tope cuenta los pedidos, no stock_reservado). */
    async function varianteLimpia(stock: number) {
      const v = await variante('enterizo-deportivo', { stock });
      const { rows } = await base.db.query<{ id: string }>(
        `select distinct o.id from public.orders o join public.order_items i on i.order_id = o.id
         where i.variant_id = $1 and o.estado = 'pendiente_pago'`,
        [v.id],
      );
      for (const { id } of rows) await rpc('liberar_reserva', { p_order_id: id, p_motivo: 'test' });
      return variante('enterizo-deportivo', { stock });
    }

    it('con tope: los pendientes (con o sin comprobante) no retienen más de ese % del stock (mínimo 1 unidad)', async () => {
      const calza = await varianteLimpia(10);
      await conSetting('tope_reserva_pendientes_pct', 30, async () => {
        // 30% de 10 = 3 unidades retenidas por pedidos pendientes.
        const a = await crearOk(items([calza, 2]));
        const b = await crearOk(items([calza, 1]));
        const antes = await contarPedidos();
        expect((await crear(items([calza, 1]))).r).toEqual({
          ok: false,
          error: 'stock',
          variantes: [{ varianteId: calza.id, disponible: 0 }],
          motivo: 'reservado_pendientes',
        });
        expect(await contarPedidos()).toBe(antes);
        expect(await estadoVariante(calza.id)).toEqual({ stock: 10, stock_reservado: 3 });
        // N1: subir un comprobante (aunque sea falso) NO libera lugar en el tope.
        expect(await subirComprobante(a)).toMatchObject({ ok: true });
        expect((await crear(items([calza, 1]))).r).toMatchObject({ error: 'stock', motivo: 'reservado_pendientes' });
        // Liberado (o pagado), sí: deja de estar pendiente.
        await rpc('liberar_reserva', { p_order_id: a.id, p_motivo: 'test' });
        expect((await crear(items([calza, 2]))).r).toMatchObject({ ok: true });
        // 1 + 2 = 3 → lleno otra vez; pedir 2 dice que queda 0.
        expect((await crear(items([calza, 2]))).r).toMatchObject({ error: 'stock', motivo: 'reservado_pendientes' });
        expect(await estadoVariante(calza.id)).toEqual({ stock: 10, stock_reservado: 3 });
        await rpc('liberar_reserva', { p_order_id: b.id, p_motivo: 'test' });
      });
      // Sin tope (NULL, lo de fábrica): se puede reservar todo el stock.
      expect((await crear(items([calza, 6]))).r).toMatchObject({ ok: true });
    });

    it('mínimo 1 unidad aunque el % dé menos; las reservas vencidas no cuentan; sin stock gana el error de stock', async () => {
      const calza = await varianteLimpia(2);
      await conSetting('tope_reserva_pendientes_pct', 10, async () => {
        const { id } = await crearOk(items([calza, 1])); // 10% de 2 = 0,2 → 1 unidad
        expect((await crear(items([calza, 1]))).r).toMatchObject({
          error: 'stock',
          motivo: 'reservado_pendientes',
          variantes: [{ varianteId: calza.id, disponible: 0 }],
        });
        await base.db.query(`update public.orders set reserva_vence_at = now() - interval '1 minute' where id = $1`, [id]);
        expect((await crear(items([calza, 1]))).r).toMatchObject({ ok: true });
        // Sin stock disponible: el error de stock común (sin motivo).
        const sin = (await crear(items([calza, 1]))).r;
        expect(sin).toEqual({ ok: false, error: 'stock', variantes: [{ varianteId: calza.id, disponible: 0 }] });
      });
    });
  });
});

describe('liberar_reserva, expirar_reservas y marcar_pagado', () => {
  it('liberar_reserva es idempotente', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const { id } = await crearOk(items([calza, 2]));
    expect(await rpc('liberar_reserva', { p_order_id: id, p_motivo: 'La clienta canceló' })).toBe(true);
    expect(await rpc('liberar_reserva', { p_order_id: id, p_motivo: 'otra vez' })).toBe(false);
    expect(await estadoVariante(calza.id)).toEqual({ stock: 5, stock_reservado: 0 });
    const { rows } = await base.db.query<{ estado: string; nota: string }>(
      `select estado::text, nota from public.order_events where order_id = $1 order by id`,
      [id],
    );
    expect(rows.map((r) => r.estado)).toEqual(['pendiente_pago', 'cancelado']);
    expect(rows[1]!.nota).toBe('La clienta canceló');
    expect(await rpc('liberar_reserva', { p_order_id: '00000000-0000-0000-0000-000000000000', p_motivo: 'x' })).toBe(
      false,
    );
  });

  it('expirar_reservas cancela las vencidas de transferencia y efectivo, no las de Mercado Pago', async () => {
    await rpc('expirar_reservas'); // las que dejaron vencidas los tests de arriba
    const calza = await variante('calza-scrunch', { stock: 9 });
    const transferencia = await crearOk(items([calza, 1]));
    const efectivo = await crearOk(items([calza, 1]), { metodo_pago: 'efectivo' });
    const mp = await crearOk(items([calza, 1]), { metodo_pago: 'mercadopago' });
    const vigente = await crearOk(items([calza, 1]));
    await base.db.query(
      `update public.orders set reserva_vence_at = now() - interval '1 minute' where id in ($1, $2, $3)`,
      [transferencia.id, efectivo.id, mp.id],
    );

    expect(await rpc('expirar_reservas')).toBe(2);
    expect(await rpc('expirar_reservas')).toBe(0);

    const { rows } = await base.db.query<{ id: string; estado: string }>(
      `select id, estado::text from public.orders where id in ($1, $2, $3, $4)`,
      [transferencia.id, efectivo.id, mp.id, vigente.id],
    );
    const estado = (id: string) => rows.find((r) => r.id === id)!.estado;
    expect(estado(transferencia.id)).toBe('cancelado');
    expect(estado(efectivo.id)).toBe('cancelado');
    expect(estado(mp.id)).toBe('pendiente_pago');
    expect(estado(vigente.id)).toBe('pendiente_pago');
    expect(await estadoVariante(calza.id)).toEqual({ stock: 9, stock_reservado: 2 });
  });

  /** N pedidos vencidos que comparten variantes en combinaciones distintas (el caso que podía trabarse). */
  async function lotePedidosCruzados(n: number) {
    const vs = [
      await variante('top-basico', { stock: 100, indice: 0 }),
      await variante('top-basico', { stock: 100, indice: 1 }),
      await variante('short-running', { stock: 100 }),
      await variante('calza-capri', { stock: 100 }),
    ];
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const a = vs[i % 4]!;
      const b = vs[(i * 3 + 1) % 4]!;
      const lineas = a.id === b.id ? items([a, 1]) : items([b, 1], [a, 2]);
      ids.push((await crearOk(lineas, { metodo_pago: i % 3 === 0 ? 'efectivo' : 'transferencia' })).id);
    }
    await base.db.query(`update public.orders set reserva_vence_at = now() - interval '1 minute' where id = any ($1)`, [ids]);
    return { vs, ids };
  }

  async function estados(ids: string[]) {
    const { rows } = await base.db.query<{ estado: string; vencido: boolean }>(
      `select estado::text, vencido_at is not null as vencido from public.orders where id = any ($1)`,
      [ids],
    );
    return rows;
  }

  it('#4: expirar_reservas_proc (la del cron) libera N pedidos con variantes cruzadas, un COMMIT por pedido', async () => {
    const { vs, ids } = await lotePedidosCruzados(30);
    const avisos: string[] = [];
    await llamarProc({ onNotice: (m) => avisos.push(m.message ?? '') });
    expect(await estados(ids)).toEqual(Array.from({ length: 30 }, () => ({ estado: 'cancelado', vencido: true })));
    for (const v of vs) expect(await estadoVariante(v.id)).toEqual({ stock: 100, stock_reservado: 0 });
    expect(avisos.some((a) => /\d+ liberados, 0 con error/.test(a))).toBe(true);
    // Idempotente: otra corrida no toca nada.
    await llamarProc();
    for (const v of vs) expect(await estadoVariante(v.id)).toEqual({ stock: 100, stock_reservado: 0 });
  });

  it('#4: si un pedido falla, los demás se liberan igual (cada uno en su transacción) y queda un WARNING', async () => {
    const { vs, ids } = await lotePedidosCruzados(6);
    const roto = ids[2]!;
    await base.db.exec(`
      create function public.test_falla_liberar() returns trigger language plpgsql as $$
      begin
        if new.order_id = '${roto}' and new.estado = 'cancelado' then raise exception 'falla de prueba'; end if;
        return new;
      end $$;
      create trigger test_falla_liberar before insert on public.order_events
        for each row execute function public.test_falla_liberar();`);
    const avisos: string[] = [];
    try {
      await llamarProc({ onNotice: (m) => avisos.push(m.message ?? '') });
    } finally {
      await base.db.exec(`drop trigger test_falla_liberar on public.order_events; drop function public.test_falla_liberar();`);
    }
    const { rows } = await base.db.query<{ id: string; estado: string }>(
      `select id, estado::text from public.orders where id = any ($1)`,
      [ids],
    );
    for (const fila of rows) expect(fila.estado, fila.id).toBe(fila.id === roto ? 'pendiente_pago' : 'cancelado');
    expect(avisos.join('\n')).toMatch(new RegExp(`no se pudo liberar el pedido ${roto} \\(falla de prueba\\)`));
    // El que falló conserva su reserva; los demás devolvieron el stock.
    const reservadas = (await Promise.all(vs.map((v) => estadoVariante(v.id)))).reduce((s, e) => s + e.stock_reservado, 0);
    const { rows: suyo } = await base.db.query<{ n: number }>(
      `select sum(cantidad)::int as n from public.order_items where order_id = $1`,
      [roto],
    );
    expect(reservadas).toBe(suyo[0]!.n);
    await llamarProc();
    expect(await estados([roto])).toEqual([{ estado: 'cancelado', vencido: true }]);
  });

  it('#4: expirar_reservas() (una sola transacción) bloquea las variantes del lote y libera N pedidos', async () => {
    const { vs, ids } = await lotePedidosCruzados(25);
    expect(await rpc('expirar_reservas')).toBeGreaterThanOrEqual(25);
    expect(await estados(ids)).toEqual(Array.from({ length: 25 }, () => ({ estado: 'cancelado', vencido: true })));
    for (const v of vs) expect(await estadoVariante(v.id)).toEqual({ stock: 100, stock_reservado: 0 });
    // El bloqueo de TODAS las variantes del lote, en orden de id, está antes de liberar.
    const { rows } = await base.db.query<{ def: string }>(
      `select pg_get_functiondef('public.expirar_reservas()'::regprocedure) as def`,
    );
    const def = rows[0]!.def;
    const bloqueo = def.search(/order_id = any \(v_ids\)\)\s+order by v\.id\s+for update/);
    expect(bloqueo).toBeGreaterThan(0);
    expect(bloqueo).toBeLessThan(def.indexOf('public.expirar_reserva(v_id)'));
  });

  it('marcar_pagado es idempotente: dos veces no descuenta doble', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const ventas = async () =>
      (await base.db.query<{ n: number }>(`select ventas_count as n from public.products where slug = 'calza-scrunch'`))
        .rows[0]!.n;
    const ventasAntes = await ventas();
    const { id } = await crearOk(items([calza, 2]));

    expect(await rpc('marcar_pagado', { p_order_id: id, p_actor: 'admin' })).toBe(true);
    expect(await rpc('marcar_pagado', { p_order_id: id, p_actor: 'admin' })).toBe(false);
    expect(await estadoVariante(calza.id)).toEqual({ stock: 3, stock_reservado: 0 });
    expect(await ventas()).toBe(ventasAntes + 2);

    const { rows } = await base.db.query<{ estado: string; pagado: boolean }>(
      `select estado::text, paid_at is not null as pagado from public.orders where id = $1`,
      [id],
    );
    expect(rows[0]).toEqual({ estado: 'pagado', pagado: true });
    // Un pedido pagado ya no se libera ni expira.
    expect(await rpc('liberar_reserva', { p_order_id: id, p_motivo: 'x' })).toBe(false);
    expect(await estadoVariante(calza.id)).toEqual({ stock: 3, stock_reservado: 0 });
  });

  it('marcar_pagado no paga pedidos cancelados ni acepta actores inválidos', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const { id } = await crearOk(items([calza, 1]));
    await rpc('liberar_reserva', { p_order_id: id, p_motivo: 'x' });
    expect(await rpc('marcar_pagado', { p_order_id: id, p_actor: 'mp' })).toBe(false);
    expect(await estadoVariante(calza.id)).toEqual({ stock: 5, stock_reservado: 0 });
    await expect(rpc('marcar_pagado', { p_order_id: id, p_actor: 'cliente' })).rejects.toThrow(/actor inválido/);
  });

  it('B4: el efectivo reserva horas_reserva_efectivo (72 h), la transferencia horas_reserva_transferencia_inicial (12 h)', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const efectivo = await crearOk(items([calza, 1]), { metodo_pago: 'efectivo' });
    const transferencia = await crearOk(items([calza, 1]));
    await base.db.query(`update public.settings set horas_reserva_efectivo = 100 where id = 1`);
    const otro = await crearOk(items([calza, 1]), { metodo_pago: 'efectivo' });
    await base.db.query(`update public.settings set horas_reserva_efectivo = 72 where id = 1`);
    const { rows } = await base.db.query<{ id: string; horas: number }>(
      `select id, round(extract(epoch from reserva_vence_at - created_at) / 3600)::int as horas
       from public.orders where id in ($1, $2, $3)`,
      [efectivo.id, transferencia.id, otro.id],
    );
    const horas = (id: string) => rows.find((r) => r.id === id)!.horas;
    expect([horas(efectivo.id), horas(transferencia.id), horas(otro.id)]).toEqual([PLAZOS.efectivo, PLAZOS.transferenciaInicial, 100]);
    await expect(base.db.query(`update public.settings set horas_reserva_efectivo = 0 where id = 1`)).rejects.toThrow();
  });
});

describe('reactivar_pedido (B4: pago tardío de un pedido vencido)', () => {
  async function vencido(stock: number, cantidad: number, cambios: Partial<PedidoNuevo> = {}) {
    const calza = await variante('calza-scrunch', { stock });
    const { id } = await crearOk(items([calza, cantidad]), cambios);
    await base.db.query(`update public.orders set reserva_vence_at = now() - interval '1 minute' where id = $1`, [id]);
    expect(await rpc('expirar_reservas')).toBeGreaterThanOrEqual(1);
    return { id, calza };
  }

  it('con stock: vuelve a reservar, pasa a pendiente con plazo nuevo y después se puede pagar', async () => {
    const { id, calza } = await vencido(5, 2, { metodo_pago: 'efectivo' });
    const { rows: antes } = await base.db.query<{ estado: string; vencido: boolean }>(
      `select estado::text, vencido_at is not null as vencido from public.orders where id = $1`,
      [id],
    );
    expect(antes[0]).toEqual({ estado: 'cancelado', vencido: true });
    expect(await rpc('marcar_pagado', { p_order_id: id, p_actor: 'admin' })).toBe(false);

    const r = (await rpc('reactivar_pedido', { p_order_id: id, p_actor: 'admin' })) as Respuesta;
    expect(r).toMatchObject({ ok: true, reservaVenceAt: expect.any(String) });
    expect(await estadoVariante(calza.id)).toEqual({ stock: 5, stock_reservado: 2 });
    const { rows } = await base.db.query<{ estado: string; vencido: boolean; horas: number }>(
      `select estado::text, vencido_at is not null as vencido,
              round(extract(epoch from reserva_vence_at - now()) / 3600)::int as horas
       from public.orders where id = $1`,
      [id],
    );
    expect(rows[0]).toEqual({ estado: 'pendiente_pago', vencido: false, horas: 72 });
    const { rows: eventos } = await base.db.query<{ estado: string; actor: string }>(
      `select estado::text, actor from public.order_events where order_id = $1 order by id`,
      [id],
    );
    expect(eventos.map((e) => e.estado)).toEqual(['pendiente_pago', 'cancelado', 'pendiente_pago']);
    expect(eventos.at(-1)!.actor).toBe('admin');

    expect(await rpc('marcar_pagado', { p_order_id: id, p_actor: 'admin' })).toBe(true);
    expect(await estadoVariante(calza.id)).toEqual({ stock: 3, stock_reservado: 0 });
    // Ya no está cancelado: no se reactiva de nuevo.
    expect(await rpc('reactivar_pedido', { p_order_id: id, p_actor: 'admin' })).toEqual({
      ok: false,
      error: 'estado',
      estado: 'pagado',
    });
  });

  it('sin stock suficiente: dice qué variantes no alcanzan y no cambia nada', async () => {
    const { id, calza } = await vencido(3, 2);
    await base.db.query(`update public.product_variants set stock_reservado = 2 where id = $1`, [calza.id]);
    expect(await rpc('reactivar_pedido', { p_order_id: id, p_actor: 'admin' })).toEqual({
      ok: false,
      error: 'stock',
      variantes: [{ varianteId: calza.id, cantidad: 2, disponible: 1 }],
    });
    expect(await estadoVariante(calza.id)).toEqual({ stock: 3, stock_reservado: 2 });
    const { rows } = await base.db.query<{ estado: string }>(`select estado::text from public.orders where id = $1`, [id]);
    expect(rows[0]!.estado).toBe('cancelado');
  });

  it('solo pedidos cancelados POR VENCIMIENTO; actor válido; pedido inexistente', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const manual = await crearOk(items([calza, 1]));
    await rpc('liberar_reserva', { p_order_id: manual.id, p_motivo: 'La clienta canceló', p_actor: 'admin' });
    expect(await rpc('reactivar_pedido', { p_order_id: manual.id, p_actor: 'admin' })).toEqual({
      ok: false,
      error: 'estado',
      estado: 'cancelado',
    });
    const pendiente = await crearOk(items([calza, 1]));
    expect(await rpc('reactivar_pedido', { p_order_id: pendiente.id, p_actor: 'sistema' })).toMatchObject({
      ok: false,
      error: 'estado',
    });
    expect(
      await rpc('reactivar_pedido', { p_order_id: '00000000-0000-0000-0000-000000000000', p_actor: 'admin' }),
    ).toEqual({ ok: false, error: 'no_encontrado' });
    await expect(rpc('reactivar_pedido', { p_order_id: pendiente.id, p_actor: 'cliente' })).rejects.toThrow(
      /actor inválido/,
    );
  });

  it('expirar_reservas avisa con un NOTICE si no hay pg_cron (PGlite no lo tiene)', async () => {
    const { readFileSync } = await import('node:fs');
    const migracion = readFileSync(
      new URL('../../supabase/migrations/20261116000001_pedidos.sql', import.meta.url),
      'utf8',
    );
    const bloque = migracion.slice(migracion.lastIndexOf('do $$'));
    const avisos: string[] = [];
    await base.db.exec(bloque, { onNotice: (n) => avisos.push(n.message ?? '') });
    expect(avisos).toHaveLength(1);
    expect(avisos[0]).toMatch(/pg_cron no está disponible.*NO se liberan solas.*cron\.schedule/);
    expect(avisos[0]).toContain("'call public.expirar_reservas_proc()'");
    expect(avisos[0]).toContain("'select public.limpiar_rate_limits()'");
  });
});

describe('pedido_cliente y registrar_comprobante', () => {
  it('con el hash correcto devuelve el pedido con datos bancarios (transferencia pendiente)', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const { id, numero, hash } = await crearOk(items([calza, 1]), { nombre: 'Noe' });
    const p = (await rpc('pedido_cliente', { p_numero: numero, p_token_hash: hash })) as Record<string, unknown>;
    expect(p).toMatchObject({
      numero: `SG-${String(numero).padStart(6, '0')}`,
      estado: 'pendiente_pago',
      metodoPago: 'transferencia',
      metodoEnvio: 'retiro_salinas',
      nombre: 'Noe',
      items: [{ nombre: 'Calza Scrunch', cantidad: 1, precioUnitario: 1490, subtotal: 1490 }],
      subtotal: 1490,
      total: 1490,
      datosBancarios: {
        banco: 'A confirmar',
        titular: 'A confirmar',
        tipo_cuenta: 'Caja de ahorro',
        numero: '000000000',
        moneda: 'UYU',
      },
      comprobanteCargado: false,
      comprobantesRestantes: 3,
      horasReservaConComprobante: PLAZOS.conComprobante,
      whatsapp: '59800000000',
    });
    expect(typeof p['creadoAt']).toBe('string');
    expect(p).not.toHaveProperty('email');
    expect(p).not.toHaveProperty('telefono');

    // Ya pagado: sin datos bancarios.
    await rpc('marcar_pagado', { p_order_id: id, p_actor: 'admin' });
    const pagado = (await rpc('pedido_cliente', { p_numero: numero, p_token_hash: hash })) as Record<string, unknown>;
    expect(pagado).toMatchObject({ estado: 'pagado', datosBancarios: null });
  });

  it('con token incorrecto (o sin token) devuelve null', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const { numero } = await crearOk(items([calza, 1]));
    expect(await rpc('pedido_cliente', { p_numero: numero, p_token_hash: 'f'.repeat(64) })).toBeNull();
    expect(await rpc('pedido_cliente', { p_numero: numero, p_token_hash: null })).toBeNull();
    expect(await rpc('pedido_cliente', { p_numero: 999999, p_token_hash: 'f'.repeat(64) })).toBeNull();
  });

  it('efectivo: nunca muestra datos bancarios', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const { numero, hash } = await crearOk(items([calza, 1]), { metodo_pago: 'efectivo' });
    expect(await rpc('pedido_cliente', { p_numero: numero, p_token_hash: hash })).toMatchObject({
      datosBancarios: null,
    });
  });

  it('el número de pedido no se trunca con más de 6 cifras', async () => {
    const { rows } = await base.db.query<{ a: string; b: string }>(
      `select public.formato_numero_pedido(123) as a, public.formato_numero_pedido(12345678) as b`,
    );
    expect(rows[0]).toEqual({ a: 'SG-000123', b: 'SG-12345678' });
  });

  it('registrar_comprobante: solo con token correcto, path válido y transferencia pendiente', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const { id, numero, hash } = await crearOk(items([calza, 1]));
    const archivo = (n: number) => `pedidos/${String(numero)}/0f8fad5b-d9cb-469f-a165-7086772895${String(n).padStart(2, '0')}.pdf`;
    const path = archivo(0);

    expect(await rpc('registrar_comprobante', { p_numero: numero, p_token_hash: 'f'.repeat(64), p_path: path })).toEqual({
      ok: false,
      error: 'no_encontrado',
    });
    expect(
      await rpc('registrar_comprobante', {
        p_numero: numero,
        p_token_hash: hash,
        p_path: `pedidos/1/../${String(numero)}/x.pdf`,
      }),
    ).toEqual({ ok: false, error: 'invalido' });
    expect(
      await rpc('registrar_comprobante', {
        p_numero: numero,
        p_token_hash: hash,
        p_path: `pedidos/${String(numero + 1)}/0f8fad5b-d9cb-469f-a165-70867728950e.pdf`,
      }),
    ).toEqual({ ok: false, error: 'invalido' });
    expect(await rpc('registrar_comprobante', { p_numero: numero, p_token_hash: hash, p_path: path })).toMatchObject({
      ok: true,
      cantidad: 1,
    });

    const p = (await rpc('pedido_cliente', { p_numero: numero, p_token_hash: hash })) as Record<string, unknown>;
    expect(p).toMatchObject({ comprobanteCargado: true, comprobantesRestantes: 2 });
    const { rows } = await base.db.query<{ actor: string }>(
      `select actor from public.order_events where order_id = $1 order by id desc limit 1`,
      [id],
    );
    expect(rows[0]!.actor).toBe('cliente');

    // #8: "reemplazar" NO borra el anterior: se conservan hasta 3 y el vigente es el último.
    expect(await rpc('registrar_comprobante', { p_numero: numero, p_token_hash: hash, p_path: path })).toEqual({
      ok: false,
      error: 'invalido', // el mismo path dos veces
    });
    expect(await rpc('registrar_comprobante', { p_numero: numero, p_token_hash: hash, p_path: archivo(1) })).toMatchObject({
      ok: true,
      cantidad: 2,
    });
    expect(await rpc('registrar_comprobante', { p_numero: numero, p_token_hash: hash, p_path: archivo(2) })).toMatchObject({
      ok: true,
      cantidad: 3,
    });
    expect(await rpc('registrar_comprobante', { p_numero: numero, p_token_hash: hash, p_path: archivo(3) })).toEqual({
      ok: false,
      error: 'limite',
    });
    expect(await rpc('pedido_cliente', { p_numero: numero, p_token_hash: hash })).toMatchObject({
      comprobantesRestantes: 0,
    });
    const { rows: ordenes } = await base.db.query<{ comprobante_path: string; comprobantes: string[] }>(
      `select comprobante_path, comprobantes from public.orders where id = $1`,
      [id],
    );
    expect(ordenes[0]).toEqual({ comprobante_path: archivo(2), comprobantes: [path, archivo(1), archivo(2)] });
    const { rows: notas } = await base.db.query<{ nota: string }>(
      `select nota from public.order_events where order_id = $1 and actor = 'cliente' order by id`,
      [id],
    );
    expect(notas.map((n) => n.nota)).toEqual([
      'La clienta subió el comprobante',
      'La clienta subió otro comprobante (queda como vigente; los anteriores se conservan; la reserva no se extiende)',
      'La clienta subió otro comprobante (queda como vigente; los anteriores se conservan; la reserva no se extiende)',
    ]);
    await expect(
      base.db.query(`update public.orders set comprobantes = comprobantes || 'x'::text where id = $1`, [id]),
    ).rejects.toThrow(/orders_comprobantes_max/);

    const efectivo = await crearOk(items([calza, 1]), { metodo_pago: 'efectivo' });
    expect(
      await rpc('registrar_comprobante', {
        p_numero: efectivo.numero,
        p_token_hash: efectivo.hash,
        p_path: `pedidos/${String(efectivo.numero)}/0f8fad5b-d9cb-469f-a165-70867728950e.pdf`,
      }),
    ).toEqual({ ok: false, error: 'estado' });
  });
});

describe('cancelar_pedido_cliente (#2: "¿No hiciste este pedido? Cancelalo")', () => {
  it('con el token correcto libera la reserva (actor cliente); es idempotente', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const { id, numero, hash } = await crearOk(items([calza, 2]));
    expect(await rpc('cancelar_pedido_cliente', { p_numero: numero, p_token_hash: 'f'.repeat(64) })).toEqual({
      ok: false,
      error: 'no_encontrado',
    });
    expect(await rpc('cancelar_pedido_cliente', { p_numero: numero, p_token_hash: 'no-es-hex' })).toEqual({
      ok: false,
      error: 'no_encontrado',
    });
    expect(await estadoVariante(calza.id)).toEqual({ stock: 5, stock_reservado: 2 });

    expect(await rpc('cancelar_pedido_cliente', { p_numero: numero, p_token_hash: hash })).toEqual({ ok: true });
    expect(await estadoVariante(calza.id)).toEqual({ stock: 5, stock_reservado: 0 });
    const { rows } = await base.db.query<{ estado: string; nota: string; actor: string }>(
      `select estado::text, nota, actor from public.order_events where order_id = $1 order by id desc limit 1`,
      [id],
    );
    expect(rows[0]).toEqual({ estado: 'cancelado', nota: 'La clienta canceló el pedido desde su link', actor: 'cliente' });
    // B2: queda marcado (sigue contando 24 h para el tope de pendientes de su conexión).
    const { rows: marca } = await base.db.query<{ marcado: boolean }>(
      `select cancelado_por_cliente_at > now() - interval '1 minute' as marcado from public.orders where id = $1`,
      [id],
    );
    expect(marca[0]!.marcado).toBe(true);
    // Ya cancelado: no hace nada más (y no es un vencimiento: no se puede reactivar).
    expect(await rpc('cancelar_pedido_cliente', { p_numero: numero, p_token_hash: hash })).toEqual({
      ok: false,
      error: 'estado',
      estado: 'cancelado',
    });
    expect(await rpc('reactivar_pedido', { p_order_id: id, p_actor: 'admin' })).toMatchObject({ ok: false, error: 'estado' });
  });

  it('pagados y de Mercado Pago no se cancelan desde el link', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const pagado = await crearOk(items([calza, 1]));
    await rpc('marcar_pagado', { p_order_id: pagado.id, p_actor: 'admin' });
    expect(await rpc('cancelar_pedido_cliente', { p_numero: pagado.numero, p_token_hash: pagado.hash })).toEqual({
      ok: false,
      error: 'estado',
      estado: 'pagado',
    });
    const mp = await crearOk(items([calza, 1]), { metodo_pago: 'mercadopago' });
    expect(await rpc('cancelar_pedido_cliente', { p_numero: mp.numero, p_token_hash: mp.hash })).toMatchObject({
      ok: false,
      error: 'estado',
    });
    expect(await estadoVariante(calza.id)).toEqual({ stock: 4, stock_reservado: 1 });
  });
});

describe('registrar_email_pedido (#2 / B2: presupuestos de emails de confirmación)', () => {
  const topes = {
    p_intervalo_segundos: INTERVALO_EMAIL_PEDIDO_SEGUNDOS,
    p_max_por_destinatario_dia: MAX_EMAILS_POR_DESTINATARIO_DIA,
    p_max_por_ip_hora: MAX_EMAILS_POR_IP_HORA,
    p_max_global_hora: MAX_EMAILS_GLOBAL_HORA,
  };
  const registrar = (id: string, cambios: Partial<typeof topes> = {}) =>
    rpc('registrar_email_pedido', { p_order_id: id, ...topes, ...cambios });
  const ok = { ok: true, alerta_cuota: false };
  const no = (motivo: string) => ({ ok: false, motivo });

  it('por destinatario NORMALIZADO: el primero sí; otro al mismo buzón (+etiqueta, puntos de Gmail) dentro de 10 min, no; pasados, sí', async () => {
    const calza = await variante('calza-scrunch', { stock: 9 });
    const a = await crearOk(items([calza, 1]), { email: 'Destino.Uno@Gmail.com' });
    const b = await crearOk(items([calza, 1]), { email: 'destinouno+tienda@googlemail.com' });
    const otro = await crearOk(items([calza, 1]));
    expect(await registrar(a.id)).toEqual(ok);
    expect(await registrar(a.id)).toEqual(no('ya_enviado'));
    expect(await registrar(b.id)).toEqual(no('destinatario'));
    expect(await registrar(otro.id)).toEqual(ok); // otro destinatario
    // El de "a" se mandó hace 11 minutos: el de un pedido nuevo sí sale.
    await base.db.query(`update public.orders set email_enviado_at = now() - interval '11 minutes' where id = $1`, [a.id]);
    expect(await registrar(b.id)).toEqual(ok);
    const { rows } = await base.db.query<{ id: string; enviado: boolean }>(
      `select id, email_enviado_at is not null as enviado from public.orders where id = any ($1)`,
      [[a.id, b.id, otro.id]],
    );
    expect(rows.every((r) => r.enviado)).toBe(true);
  });

  it(`B-d: por destinatario (normalizado), como mucho ${String(MAX_EMAILS_POR_DESTINATARIO_DIA)} cada 24 h aunque pasen los 10 minutos entre uno y otro`, async () => {
    const calza = await variante('calza-scrunch', { stock: 9 });
    const formas = ['Diaria.Uno@gmail.com', 'diariauno+a@gmail.com', 'd.i.a.r.i.a.u.n.o@googlemail.com', 'diariauno@gmail.com'];
    const ids: string[] = [];
    for (const email of formas) ids.push((await crearOk(items([calza, 1]), { email })).id);
    for (let i = 0; i < MAX_EMAILS_POR_DESTINATARIO_DIA; i++) {
      expect(await registrar(ids[i]!)).toEqual(ok);
      // Cada uno "hace 11 minutos" del siguiente (pasa el intervalo), todos dentro de las 24 h.
      await base.db.query(`update public.orders set email_enviado_at = now() - make_interval(mins => 11 * ($2::int + 1)) where id = $1`, [
        ids[i],
        MAX_EMAILS_POR_DESTINATARIO_DIA - i,
      ]);
    }
    expect(await registrar(ids[3]!)).toEqual(no('destinatario_dia'));
    // Otro destinatario no se ve afectado.
    expect(await registrar((await crearOk(items([calza, 1]))).id)).toEqual(ok);
    // Pasadas las 24 h del más viejo, sale.
    await base.db.query(`update public.orders set email_enviado_at = now() - interval '25 hours' where id = $1`, [ids[0]]);
    expect(await registrar(ids[3]!)).toEqual(ok);
  });

  it(`por conexión individual: ${String(MAX_EMAILS_POR_IP_HORA)} por hora (a destinatarios distintos); otra conexión, sí`, async () => {
    const calza = await variante('calza-scrunch', { stock: 20 });
    const niveles = nivelesIpv4();
    for (let i = 0; i < MAX_EMAILS_POR_IP_HORA; i++) {
      expect(await registrar((await crearOk(items([calza, 1]), { ip_niveles: niveles })).id)).toEqual(ok);
    }
    const bloqueado = await crearOk(items([calza, 1]), { ip_niveles: niveles });
    expect(await registrar(bloqueado.id)).toEqual(no('ip'));
    // Mismo /24 pero otra IP (otra conexión individual): sale.
    const vecina = await crearOk(items([calza, 1]), { ip_niveles: nivelesIpv4([hashNuevo(), niveles[1]!.hash]) });
    expect(await registrar(vecina.id)).toEqual(ok);
    // Pasada la hora, la misma conexión vuelve a tener presupuesto.
    await base.db.query(
      `update public.orders set email_enviado_at = now() - interval '61 minutes'
       where ip_hashes[1] = $1 and email_enviado_at is not null`,
      [niveles[0]!.hash],
    );
    expect(await registrar(bloqueado.id)).toEqual(ok);
  });

  it('global por hora: al pasarlo no sale ninguno más (el servidor lo loguea como alerta)', async () => {
    const calza = await variante('calza-scrunch', { stock: 9 });
    const { rows } = await base.db.query<{ n: number }>(
      `select count(*)::int as n from public.orders where email_enviado_at > now() - interval '1 hour'`,
    );
    const tope = rows[0]!.n + 2;
    expect(await registrar((await crearOk(items([calza, 1]))).id, { p_max_global_hora: tope })).toEqual(ok);
    expect(await registrar((await crearOk(items([calza, 1]))).id, { p_max_global_hora: tope })).toEqual(ok);
    expect(await registrar((await crearOk(items([calza, 1]))).id, { p_max_global_hora: tope })).toEqual(no('global'));
  });

  it('pedido inexistente: no_encontrado; parámetros fuera de rango: error', async () => {
    expect(await registrar('00000000-0000-0000-0000-000000000000')).toEqual(no('no_encontrado'));
    for (const cambios of [{ p_intervalo_segundos: 5 }, { p_max_por_destinatario_dia: 0 }, { p_max_por_ip_hora: 0 }, { p_max_global_hora: 0 }]) {
      await expect(registrar('00000000-0000-0000-0000-000000000000', cambios)).rejects.toThrow(/parámetros inválidos/);
    }
  });
});

describe('limitar_tasa', () => {
  it('deja pasar hasta el máximo y después dice cuántos segundos faltan', async () => {
    const llamar = () => rpc('limitar_tasa', { p_clave: 'test:tasa', p_max: 3, p_ventana_segundos: 600 });
    expect([await llamar(), await llamar(), await llamar()]).toEqual([0, 0, 0]);
    const espera = (await llamar()) as number;
    expect(espera).toBeGreaterThanOrEqual(1);
    expect(espera).toBeLessThanOrEqual(1200);
    expect(await rpc('limitar_tasa', { p_clave: 'test:otra', p_max: 3, p_ventana_segundos: 600 })).toBe(0);
  });

  describe('M1: ventana deslizante (la anterior pesa según cuánto queda de ella en los últimos N segundos)', () => {
    // Ventanas de 600 s alineadas: 12:00:00, 12:10:00, … (epoch múltiplo de 600).
    const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
    const en = (segundos: number) => new Date(T0 + segundos * 1000).toISOString();
    const llamar = async (clave: string, max: number, segundos: number) => {
      const { rows } = await base.db.query<{ espera: number }>(
        `select public.limitar_tasa_en($1, $2, 600, $3::timestamptz) as espera`,
        [clave, max, en(segundos)],
      );
      return rows[0]!.espera;
    };

    it('no se esquiva esperando el cambio de ventana fija', async () => {
      // 5 intentos al final de una ventana (12:09:50)…
      for (let i = 0; i < 5; i++) expect(await llamar('test:desliza', 5, 590)).toBe(0);
      // …y al principio de la siguiente (12:10:05) la anterior todavía pesa ~99%: bloqueado.
      const espera = await llamar('test:desliza', 5, 605);
      expect(espera).toBeGreaterThan(0);
      // Con ventana fija se habrían permitido 5 más; acá recién cuando la anterior pese menos.
      expect(await llamar('test:desliza', 5, 1150)).toBe(0); // 5 × (1 − 550/600) + 2 ≈ 2,4 ≤ 5
    });

    it('la espera que devuelve es suficiente', async () => {
      for (let i = 0; i < 4; i++) await llamar('test:espera', 4, 100);
      const espera = await llamar('test:espera', 4, 100); // 5.º intento, misma ventana
      expect(espera).toBeGreaterThan(500);
      expect(espera).toBeLessThanOrEqual(1200);
      expect(await llamar('test:espera', 4, 100 + espera)).toBe(0);
    });

    it('#9: limitar_tasas evalúa EN ORDEN y corta en el primero bloqueado sin tocar los siguientes', async () => {
      const tasas = (limites: { clave: string; max: number }[]) =>
        rpc('limitar_tasas', { p_limites: limites.map((l) => ({ ...l, ventana_segundos: 600 })) });
      const contadores = async () =>
        (
          await base.db.query<{ clave: string; contador: number }>(
            `select clave, contador from public.rate_limits where clave like 'test:orden-%' order by clave`,
          )
        ).rows;
      // El más específico primero (aunque por nombre vaya después).
      const niveles = [
        { clave: 'test:orden-z64', max: 2 },
        { clave: 'test:orden-a56', max: 5 },
      ];
      expect(await tasas(niveles)).toBe(0);
      expect(await tasas(niveles)).toBe(0);
      expect(await contadores()).toEqual([
        { clave: 'test:orden-a56', contador: 2 },
        { clave: 'test:orden-z64', contador: 2 },
      ]);
      // El /64 bloqueado: no cuenta ni crea nada en los niveles siguientes (no se infla rate_limits).
      for (let i = 0; i < 20; i++) expect(await tasas(niveles)).toBeGreaterThan(0);
      expect(await tasas([...niveles, { clave: 'test:orden-nueva', max: 9 }])).toBeGreaterThan(0);
      expect(await contadores()).toEqual([
        { clave: 'test:orden-a56', contador: 2 },
        { clave: 'test:orden-z64', contador: 23 },
      ]);
      // B-e: si el bloqueado es uno menos específico, tampoco se crean ni cuentan los anteriores: solo suma él.
      const otro = [
        { clave: 'test:orden-b64', max: 9 },
        { clave: 'test:orden-a56', max: 2 },
        { clave: 'test:orden-c48', max: 9 },
      ];
      expect(await tasas(otro)).toBeGreaterThan(0);
      expect((await contadores()).filter((c) => c.clave !== 'test:orden-z64')).toEqual([{ clave: 'test:orden-a56', contador: 3 }]);
      // Si ninguno está bloqueado, se cuentan todos (y si esta llamada pasa el tope de uno, corta ahí).
      const libres = [
        { clave: 'test:orden-d64', max: 9 },
        { clave: 'test:orden-e56', max: 1 },
        { clave: 'test:orden-f48', max: 9 },
      ];
      expect(await tasas(libres)).toBe(0);
      expect(await tasas(libres)).toBeGreaterThan(0); // el /56 ya no tiene lugar: solo suma él
      expect((await contadores()).filter((c) => ['test:orden-d64', 'test:orden-e56', 'test:orden-f48'].includes(c.clave))).toEqual([
        { clave: 'test:orden-d64', contador: 1 },
        { clave: 'test:orden-e56', contador: 2 },
        { clave: 'test:orden-f48', contador: 1 },
      ]);
      await expect(rpc('limitar_tasas', { p_limites: [] })).rejects.toThrow(/parámetros inválidos/);
      await expect(rpc('limitar_tasas', { p_limites: { clave: 'x' } })).rejects.toThrow(/parámetros inválidos/);
      for (const malo of [
        { clave: '', max: 1, ventana_segundos: 60 },
        { clave: 'x', max: 0, ventana_segundos: 60 },
        { clave: 'x', max: '1', ventana_segundos: 60 },
        { clave: 'x', max: 1, ventana_segundos: 0 },
        { clave: 'x', max: 1, ventana_segundos: 3601 },
        { clave: 1, max: 1, ventana_segundos: 60 },
        'x',
      ]) {
        await expect(rpc('limitar_tasas', { p_limites: [malo] })).rejects.toThrow(/parámetros inválidos/);
      }
    });

    it('B-e: rotando /64 dentro de un /48 bloqueado no crecen las filas de rate_limits', async () => {
      const filas = async () =>
        (await base.db.query<{ n: number }>(`select count(distinct clave)::int as n from public.rate_limits where clave like 'test:rota-%'`)).rows[0]!.n;
      const niveles = (i: number) => [
        { clave: `test:rota-64-${String(i)}`, max: 20, ventana_segundos: 600 },
        { clave: `test:rota-56-${String(i % 3)}`, max: 100, ventana_segundos: 600 },
        { clave: 'test:rota-48', max: 3, ventana_segundos: 600 },
      ];
      for (let i = 0; i < 3; i++) expect(await rpc('limitar_tasas', { p_limites: niveles(i) })).toBe(0);
      const antes = await filas();
      expect(antes).toBe(3 + 3 + 1);
      // El /48 ya no tiene lugar: 50 /64 nuevos (y /56 que ya existían o no) no crean ninguna fila.
      for (let i = 3; i < 53; i++) expect(await rpc('limitar_tasas', { p_limites: niveles(i) })).toBeGreaterThan(0);
      expect(await filas()).toBe(antes);
      // El que sí suma es el /48 (quien martilla alarga su propio bloqueo).
      const { rows } = await base.db.query<{ n: number }>(`select sum(contador)::int as n from public.rate_limits where clave = 'test:rota-48'`);
      expect(rows[0]!.n).toBe(53);
    });
  });

  it('rechaza parámetros inválidos', async () => {
    await expect(rpc('limitar_tasa', { p_clave: '', p_max: 3, p_ventana_segundos: 60 })).rejects.toThrow(
      /parámetros inválidos/,
    );
    await expect(rpc('limitar_tasa', { p_clave: 'x', p_max: 0, p_ventana_segundos: 60 })).rejects.toThrow(
      /parámetros inválidos/,
    );
    // Ventanas de hasta 1 hora (así la limpieza puede borrar todo lo de más de 2 horas).
    await expect(rpc('limitar_tasa', { p_clave: 'x', p_max: 1, p_ventana_segundos: 3601 })).rejects.toThrow(
      /parámetros inválidos/,
    );
    expect(await rpc('limitar_tasa', { p_clave: 'test:hora', p_max: 1, p_ventana_segundos: 3600 })).toBe(0);
  });

  it('#9: las requests no borran nada; limpiar_rate_limits (pg_cron) borra lo de más de 2 horas', async () => {
    await base.db.query(`
      insert into public.rate_limits (clave, ventana_inicio, contador) values
        ('test:limpia', now() - interval '2 hours 1 minute', 50),
        ('test:abandonada', now() - interval '3 days', 50),
        ('test:anterior', now() - interval '110 minutes', 5)`);
    await rpc('limitar_tasa', { p_clave: 'test:limpia', p_max: 3, p_ventana_segundos: 60 });
    const cuantas = async (clave: string) =>
      (await base.db.query<{ n: number }>(`select count(*)::int as n from public.rate_limits where clave = $1`, [clave]))
        .rows[0]!.n;
    expect(await cuantas('test:limpia')).toBe(2); // la vieja sigue hasta que pase la limpieza
    expect(await rpc('limpiar_rate_limits')).toBeGreaterThanOrEqual(2);
    expect(await cuantas('test:limpia')).toBe(1);
    expect(await cuantas('test:abandonada')).toBe(0);
    expect(await cuantas('test:anterior')).toBe(1); // puede ser la "ventana anterior" de una de 1 hora
    // Índice por fecha para que la limpieza no recorra la tabla entera.
    const { rows } = await base.db.query<{ def: string }>(
      `select indexdef as def from pg_indexes where tablename = 'rate_limits' and indexname = 'rate_limits_ventana_idx'`,
    );
    expect(rows[0]?.def).toMatch(/\(ventana_inicio\)/);
  });
});

describe('validar_cupon', () => {
  const validar = (codigo: string, max = 500) => rpc('validar_cupon', { p_codigo: codigo, p_max_fallidos_hora: max });
  const contadorGlobal = async () =>
    (
      await base.db.query<{ n: number }>(
        `select coalesce(sum(contador), 0)::int as n from public.rate_limits where clave = 'cupon-fallidos:global'`,
      )
    ).rows[0]!.n;

  it('válido: devuelve las condiciones, sin revelar usos', async () => {
    await crearCupon('PREVIEW', { tipo: 'porcentaje', valor: 15, minimo_compra: 1000, usos_max: 10, usos_count: 3 });
    const r = (await validar('preview')) as Respuesta;
    expect(r).toEqual({
      ok: true,
      cupon: { codigo: 'PREVIEW', tipo: 'porcentaje', valor: 15, minimo_compra: 1000, combinable_con_promos: true },
    });
    expect(JSON.stringify(r)).not.toMatch(/usos/);
  });

  it.each([
    ['inexistente', 'NO-EXISTE', null],
    ['inactivo', 'INACTIVO', { activo: false }],
    ['futuro', 'FUTURO', { desde: '2999-01-01' }],
    ['vencido', 'VIEJO', { hasta: '2001-01-01' }],
    ['agotado', 'AGOTADO', { usos_max: 2, usos_count: 2 }],
  ])('B3: %s → el MISMO mensaje (no revela si el código existe)', async (_caso, codigo, datos) => {
    if (datos) await crearCupon(codigo, datos);
    const r = await validar(codigo);
    expect(r).toEqual({ ok: false, motivo: 'Ese cupón no es válido o ya no está disponible' });
    expect(JSON.stringify(r)).not.toMatch(/usos|\d/);
  });

  it('B4: los pendientes con la reserva vencida (pg_cron no corrió) no ocupan un uso del cupón', async () => {
    await crearCupon('UNUSO', { usos_max: 1 });
    const calza = await variante('calza-scrunch', { stock: 5 });
    const cupon = { codigo: 'UNUSO', tipo: 'monto_fijo' as const, valor: 100, minimo_compra: 0, combinable_con_promos: true };
    const { id } = await crearOk(items([calza, 1]), { cupon_codigo: 'UNUSO', cupon, descuento_cupon: 100, total: 1390 });
    expect(await validar('UNUSO')).toMatchObject({ ok: false });
    await base.db.query(`update public.orders set reserva_vence_at = now() - interval '1 minute' where id = $1`, [id]);
    expect(await validar('UNUSO')).toMatchObject({ ok: true });
  });

  it('M3: contador GLOBAL de fallidas por hora; al pasarlo, TODAS las validaciones nuevas cortan (también las válidas)', async () => {
    await crearCupon('GLOBALOK');
    const antes = await contadorGlobal();
    const max = antes + 3;
    // Las válidas no suman.
    expect(await validar('GLOBALOK', max)).toMatchObject({ ok: true });
    expect(await contadorGlobal()).toBe(antes);
    for (let i = 0; i < 3; i++) expect(await validar(`NOPE${String(i)}`, max)).toMatchObject({ ok: false, motivo: expect.any(String) });
    expect(await contadorGlobal()).toBe(max);
    // Una fallida más pasa el tope: limite_global (y desde acá, todo, para que el 429 no diga "ese no es").
    expect(await validar('NOPE9', max)).toEqual({ ok: false, error: 'limite_global' });
    expect(await validar('GLOBALOK', max)).toEqual({ ok: false, error: 'limite_global' });
    // Mientras está cortado no se cuenta (ni se consulta el cupón).
    const cortado = await contadorGlobal();
    expect(await validar('NOPE10', max)).toEqual({ ok: false, error: 'limite_global' });
    expect(await contadorGlobal()).toBe(cortado);
    // Con un tope más alto (otra configuración), vuelve a andar.
    expect(await validar('GLOBALOK', max + 100)).toMatchObject({ ok: true });
    await expect(validar('X', 0)).rejects.toThrow(/parámetros inválidos/);
  });

  it('estimar_tasa_en mira la ventana deslizante sin sumar', async () => {
    const T0 = Date.UTC(2026, 10, 15, 12, 0, 0);
    const en = (s: number) => new Date(T0 + s * 1000).toISOString();
    for (let i = 0; i < 4; i++) await base.db.query(`select public.limitar_tasa_en('test:estima', 100, 600, $1::timestamptz)`, [en(300)]);
    const estimar = async (s: number) =>
      Number(
        (await base.db.query<{ e: string }>(`select public.estimar_tasa_en('test:estima', 600, $1::timestamptz) as e`, [en(s)]))
          .rows[0]!.e,
      );
    expect(await estimar(300)).toBe(4);
    expect(await estimar(300)).toBe(4); // no suma
    expect(await estimar(900)).toBe(2); // la anterior pesa la mitad
    expect(await estimar(1300)).toBe(0);
  });

  it('las llamadas con un error no dejan la sesión con otro rol', async () => {
    await expect(rpc('validar_cupon', { p_codigo: 'x', p_max_fallidos_hora: 500 }, 'anon')).rejects.toBeInstanceOf(ErrorRpc);
    const { rows } = await base.db.query<{ rol: string }>(`select current_user as rol`);
    expect(rows[0]!.rol).toBe('postgres');
  });
});

describe('B4: estado_cron (para el panel de la admin)', () => {
  it('sin pg_cron (PGlite): lo dice, con los dos jobs como faltantes', async () => {
    expect(await rpc('estado_cron')).toEqual({
      ok: false,
      pg_cron_instalado: false,
      tablas_cron: false,
      historial_disponible: false,
      jobs: [],
      faltan: ['sheglam-expirar-reservas', 'sheglam-limpiar-rate-limits'],
      mensaje: expect.stringMatching(/pg_cron no está instalado.*NO se liberan solas/),
    });
  });

  it('con las tablas de pg_cron: jobs programados, última corrida y fallas de las últimas 24 h', async () => {
    // Las tablas de pg_cron (las mismas columnas que usa estado_cron), simuladas.
    await base.db.exec(`
      create schema cron;
      create table cron.job (jobid bigint primary key, schedule text, command text, active boolean, jobname name);
      create table cron.job_run_details (jobid bigint, runid bigint, status text, return_message text,
                                         start_time timestamptz, end_time timestamptz);
      insert into cron.job values
        (1, '*/15 * * * *', 'call public.expirar_reservas_proc()', true, 'sheglam-expirar-reservas'),
        (2, '*/10 * * * *', 'select public.limpiar_rate_limits()', false, 'sheglam-limpiar-rate-limits'),
        (3, '* * * * *', 'select 1', true, 'otro-job');
      insert into cron.job_run_details values
        (1, 10, 'failed', 'ERROR: invalid transaction termination', now() - interval '2 hours', now() - interval '2 hours'),
        (1, 11, 'succeeded', 'CALL', now() - interval '10 minutes', now() - interval '10 minutes'),
        (1, 9, 'failed', 'viejo', now() - interval '3 days', now() - interval '3 days');`);
    try {
      const estado = (await rpc('estado_cron')) as Record<string, unknown>;
      expect(estado).toMatchObject({
        ok: false,
        pg_cron_instalado: false, // la extensión en sí no está (solo las tablas)
        tablas_cron: true,
        historial_disponible: true,
        faltan: ['sheglam-limpiar-rate-limits'], // pausado
      });
      expect(estado['jobs']).toEqual([
        {
          nombre: 'sheglam-expirar-reservas',
          programacion: '*/15 * * * *',
          comando: 'call public.expirar_reservas_proc()',
          activo: true,
          ultima_corrida: { estado: 'succeeded', mensaje: 'CALL', inicio: expect.any(String), fin: expect.any(String) },
          fallas_24h: 1,
        },
        {
          nombre: 'sheglam-limpiar-rate-limits',
          programacion: '*/10 * * * *',
          comando: 'select public.limpiar_rate_limits()',
          activo: false,
          ultima_corrida: null,
          fallas_24h: 0,
        },
      ]);
      expect(estado['mensaje']).toMatch(/Faltan programar.*sheglam-limpiar-rate-limits/);
      await base.db.exec(`update cron.job set active = true where jobid = 2`);
      expect(await rpc('estado_cron')).toMatchObject({ faltan: [], mensaje: expect.stringMatching(/1 corridas con error/) });
      // Sin historial (versiones viejas de pg_cron): lo informa.
      await base.db.exec(`drop table cron.job_run_details`);
      expect(await rpc('estado_cron')).toMatchObject({
        historial_disponible: false,
        jobs: [expect.objectContaining({ ultima_corrida: null }), expect.objectContaining({ ultima_corrida: null })],
      });
    } finally {
      await base.db.exec('drop schema cron cascade');
    }
  });
});

describe('B7: expirar_reservas_proc sin search_path heredado', () => {
  it('la primera sentencia vacía el search_path (no local: sobrevive a los COMMIT) y todo va calificado', async () => {
    const { rows } = await base.db.query<{ def: string }>(
      `select pg_get_functiondef('public.expirar_reservas_proc(integer)'::regprocedure) as def`,
    );
    const def = rows[0]!.def;
    const cuerpo = def.slice(def.indexOf('begin'));
    expect(cuerpo).toMatch(/^begin\s+perform pg_catalog\.set_config\('search_path', '', false\);/);
    // Ninguna tabla ni función de la tienda sin el esquema.
    expect(cuerpo).not.toMatch(/\b(from|join|update)\s+(?!public\.|pg_catalog\.|\()\w+/i);
    expect(cuerpo.match(/public\.\w+/g)).toEqual(expect.arrayContaining(['public.orders', 'public.expirar_reserva']));
    // Al correr, deja la sesión con search_path vacío (en pg_cron cada corrida es su propia conexión).
    await base.db.exec(`set search_path = "$user", public`);
    try {
      await base.db.exec('call public.expirar_reservas_proc()');
      const { rows: sp } = await base.db.query<{ sp: string }>(`select current_setting('search_path') as sp`);
      expect(sp[0]!.sp).toBe('');
    } finally {
      await base.db.exec('reset search_path');
    }
  });
});

describe('B2: presupuesto diario de bytes de comprobantes (consultar_bytes_comprobante + registrar_comprobante)', () => {
  const MB = 1024 * 1024;
  const consultar = (clave: string, bytes: number, max = 50 * MB) =>
    rpc('consultar_bytes_comprobante', { p_clave: clave, p_bytes: bytes, p_max_bytes: max });
  const clave = (n: number) => `comprobante-bytes-v6-64:${n.toString(16).padStart(32, '0')}`;
  const usados = async (k: string) =>
    Number(
      (
        await base.db.query<{ b: string }>(
          `select coalesce(sum(bytes), 0)::text as b from public.bytes_comprobantes
           where clave = $1 and dia = (now() at time zone 'America/Montevideo')::date`,
          [k],
        )
      ).rows[0]!.b,
    );
  const filas = async (k: string) =>
    (await base.db.query<{ n: number }>(`select count(*)::int as n from public.bytes_comprobantes where clave = $1`, [k])).rows[0]!.n;
  /** registrar_comprobante con (o sin) presupuesto de bytes de la conexión `k`. */
  const registrar = (c: { numero: number; hash: string }, k: string | null, bytes: number, max = 50 * MB) =>
    rpc('registrar_comprobante', {
      p_numero: c.numero,
      p_token_hash: c.hash,
      p_path: pathDe(c.numero, ++comprobantesSubidos),
      ...(k ? { p_clave_bytes: k, p_bytes: bytes, p_max_bytes: max } : {}),
    }) as Promise<Respuesta>;
  const comprobantesDe = async (id: string) =>
    (await base.db.query<{ n: number }>(`select cardinality(comprobantes)::int as n from public.orders where id = $1`, [id])).rows[0]!.n;

  it('consultar_bytes_comprobante SOLO MIRA (un SELECT: ni crea la fila ni suma); con 0 bytes, si queda algo', async () => {
    const k = clave(1);
    expect(await consultar(k, 0)).toEqual({ ok: true, usados: 0 });
    expect(await consultar(k, 50 * MB)).toEqual({ ok: true, usados: 0 });
    expect(await consultar(k, 50 * MB + 1)).toEqual({ ok: false, usados: 0 });
    expect(await filas(k)).toBe(0);
    await base.db.query(
      `insert into public.bytes_comprobantes (clave, dia, bytes) values ($1, (now() at time zone 'America/Montevideo')::date, $2)`,
      [k, 48 * MB],
    );
    expect(await consultar(k, 2 * MB)).toEqual({ ok: true, usados: 48 * MB });
    expect(await consultar(k, 3 * MB)).toEqual({ ok: false, usados: 48 * MB });
    expect(await usados(k)).toBe(48 * MB); // no sumó nada
    await base.db.query(`update public.bytes_comprobantes set bytes = $2 where clave = $1`, [k, 50 * MB]);
    expect(await consultar(k, 0)).toEqual({ ok: false, usados: 50 * MB });
    const { rows } = await base.db.query<{ v: string }>(
      `select provolatile::text as v from pg_proc where oid = 'public.consultar_bytes_comprobante(text, bigint, bigint)'::regprocedure`,
    );
    expect(rows[0]!.v).toBe('s'); // STABLE: no puede escribir
  });

  it('registrar_comprobante descuenta el archivo en la MISMA transacción, solo si lo registra (ok:false no descuenta nada)', async () => {
    const calza = await variante('calza-scrunch', { stock: 20 });
    const k = clave(2);
    const a = await crearOk(items([calza, 1]));
    expect(await registrar(a, k, 5 * MB)).toMatchObject({ ok: true, cantidad: 1 });
    expect(await usados(k)).toBe(5 * MB);
    expect(await registrar(a, k, MB)).toMatchObject({ ok: true, cantidad: 2 });
    expect(await registrar(a, k, MB)).toMatchObject({ ok: true, cantidad: 3 });
    expect(await usados(k)).toBe(7 * MB);
    // El cuarto del pedido ('limite'), uno de efectivo ('estado') y un token falso ('no_encontrado'): nada.
    expect(await registrar(a, k, 5 * MB)).toEqual({ ok: false, error: 'limite' });
    const efectivo = await crearOk(items([calza, 1]), { metodo_pago: 'efectivo' });
    expect(await registrar(efectivo, k, 5 * MB)).toEqual({ ok: false, error: 'estado' });
    expect(await registrar({ numero: a.numero, hash: 'f'.repeat(64) }, k, 5 * MB)).toEqual({ ok: false, error: 'no_encontrado' });
    expect(await usados(k)).toBe(7 * MB);
    // Que no entra: ok:false 'bytes', NO se registra (el pedido sigue sin comprobante) ni se descuenta.
    const b = await crearOk(items([calza, 1]));
    await base.db.query(`update public.bytes_comprobantes set bytes = $2 where clave = $1`, [k, 50 * MB - 10]);
    expect(await registrar(b, k, 11)).toEqual({ ok: false, error: 'bytes' });
    expect(await comprobantesDe(b.id)).toBe(0);
    expect(await usados(k)).toBe(50 * MB - 10);
    expect(await registrar(b, k, 10)).toMatchObject({ ok: true, cantidad: 1 }); // justo entra
    expect(await usados(k)).toBe(50 * MB);
    // Otra conexión tiene su propio presupuesto; sin clave (sin IP) no hay presupuesto.
    expect(await registrar(b, clave(3), 5 * MB)).toMatchObject({ ok: true, cantidad: 2 });
    expect(await usados(clave(3))).toBe(5 * MB);
    expect(await registrar(b, null, 5 * MB)).toMatchObject({ ok: true, cantidad: 3 });
  });

  it('es por día de Montevideo: lo de ayer no cuenta (y la limpieza borra lo de antes de ayer)', async () => {
    const k = clave(4);
    await base.db.query(
      `insert into public.bytes_comprobantes (clave, dia, bytes) values
         ($1, (now() at time zone 'America/Montevideo')::date - 1, $2),
         ($1, (now() at time zone 'America/Montevideo')::date - 2, $2)`,
      [k, 50 * MB],
    );
    expect(await consultar(k, 5 * MB)).toEqual({ ok: true, usados: 0 });
    await rpc('limpiar_rate_limits');
    expect(await filas(k)).toBe(1); // queda la de ayer
  });

  it('parámetros inválidos (la clave es siempre un HMAC, nunca la IP): error', async () => {
    for (const [k, bytes, max] of [
      ['190.64.1.2', 1, 10],
      [clave(9), -1, 10],
      [clave(9), 101 * MB, 200 * MB],
      [clave(9), 1, 0],
    ] as const) {
      await expect(consultar(k, bytes, max)).rejects.toThrow(/parámetros inválidos/);
    }
    const calza = await variante('calza-scrunch', { stock: 5 });
    const c = await crearOk(items([calza, 1]));
    for (const [k, bytes, max] of [
      ['190.64.1.2', 1, 10],
      [clave(9), 0, 10],
      [clave(9), 101 * MB, 200 * MB],
      [clave(9), 1, 0],
    ] as const) {
      await expect(registrar(c, k, bytes, max)).rejects.toThrow(/presupuesto de bytes inválido/);
    }
    expect(await comprobantesDe(c.id)).toBe(0);
  });
});

describe('N1 / N2: avisos a la admin (registrar_aviso_admin)', () => {
  const avisar = (tipo: string, max: number) => rpc('registrar_aviso_admin', { p_tipo: tipo, p_max_hora: max });

  it('sin settings.email_avisos_admin no se avisa ni se cuenta nada', async () => {
    expect(await avisar('comprobante', 30)).toEqual({ ok: false, motivo: 'sin_email' });
    const { rows } = await base.db.query<{ n: number }>(`select count(*)::int as n from public.avisos_admin`);
    expect(rows[0]!.n).toBe(0);
  });

  it('con el setting: hasta p_max_hora por hora y por tipo; los omitidos se informan en el próximo', async () => {
    await conSetting('email_avisos_admin', 'noe@sheglam.uy', async () => {
      const ok = (omitidos: number, omitidos_numeros: number[] = []) => ({
        ok: true,
        email: 'noe@sheglam.uy',
        omitidos,
        omitidos_numeros,
        alerta_cuota: false,
      });
      for (let i = 0; i < 3; i++) expect(await avisar('test-comprobante', 3)).toEqual(ok(0));
      expect(await avisar('test-comprobante', 3)).toEqual({ ok: false, motivo: 'presupuesto' });
      expect(await avisar('test-comprobante', 3)).toEqual({ ok: false, motivo: 'presupuesto' });
      // Otro tipo tiene su propio presupuesto (una alerta por hora).
      expect(await avisar('test-alerta', 1)).toMatchObject({ ok: true });
      expect(await avisar('test-alerta', 1)).toEqual({ ok: false, motivo: 'presupuesto' });
      // Ventana deslizante: cuando el más viejo tiene más de una hora, hay lugar para uno y trae los omitidos.
      await base.db.query(
        `update public.avisos_admin set enviados = array[now() - interval '61 minutes'] || enviados[2:] where tipo = 'test-comprobante'`,
      );
      expect(await avisar('test-comprobante', 3)).toEqual(ok(2));
      expect(await avisar('test-comprobante', 3)).toEqual({ ok: false, motivo: 'presupuesto' });
      const { rows } = await base.db.query<{ n: number; omitidos: number }>(
        `select cardinality(enviados) as n, omitidos from public.avisos_admin where tipo = 'test-comprobante'`,
      );
      expect(rows[0]).toEqual({ n: 3, omitidos: 1 });
    });
  });

  it('parámetros inválidos: error; las tablas nuevas no las ve nadie por la API', async () => {
    for (const [tipo, max] of [
      ['', 1],
      ['Con Espacios', 1],
      ['comprobante', 0],
      ['comprobante', 101],
    ] as const) {
      await expect(avisar(tipo, max)).rejects.toThrow(/parámetros inválidos/);
    }
    for (const tabla of ['avisos_admin', 'bytes_comprobantes']) {
      for (const rol of [{ tipo: 'anon' }, { tipo: 'authenticated', userId: usuarioId }] as const) {
        await expect(base.como(rol, () => base.db.query(`select * from public.${tabla}`))).rejects.toThrow(/permission denied/);
      }
    }
  });
});

describe('M1 (b): limitar_tasas con redes amplias: quien martilla se bloquea a sí misma y la red se libera sola', () => {
  // Ventanas de 600 s alineadas (epoch múltiplo de 600), como en los tests de limitar_tasa.
  const T0 = Date.UTC(2026, 10, 16, 12, 0, 0);
  const en = (segundos: number) => new Date(T0 + segundos * 1000).toISOString();
  type Nivel = { clave: string; max: number; amplio?: boolean };
  const tasas = async (niveles: Nivel[], segundos: number) =>
    (
      await base.db.query<{ espera: number }>(`select public.limitar_tasas_en($1::jsonb, $2::timestamptz) as espera`, [
        JSON.stringify(niveles.map((n) => ({ ...n, ventana_segundos: 600 }))),
        en(segundos),
      ])
    ).rows[0]!.espera;
  const contador = async (clave: string) =>
    (await base.db.query<{ n: number }>(`select coalesce(sum(contador), 0)::int as n from public.rate_limits where clave = $1`, [clave]))
      .rows[0]!.n;
  const filas = async (prefijo: string) =>
    (await base.db.query<{ n: number }>(`select count(*)::int as n from public.rate_limits where clave like $1`, [`${prefijo}%`])).rows[0]!
      .n;

  it('IPv4: con un /24 bloqueado, 300 requests desde una IP la bloquean a ELLA y el /24 se libera (≤ 2 ventanas)', async () => {
    const red = { clave: 'test:m1b4-24', max: 300, amplio: true };
    const ip = (n: string) => ({ clave: `test:m1b4-32-${n}`, max: 30 });
    expect(await tasas([ip('a'), red], 10)).toBe(0); // la IP "a" ya pidió algo: tiene fila
    // El /24 se llenó (300 de otras IPs del mismo CGNAT).
    await base.db.query(`update public.rate_limits set contador = 300 where clave = $1`, [red.clave]);
    for (let i = 0; i < 300; i++) expect(await tasas([ip('a'), red], 20)).toBeGreaterThan(0);
    // No se le sumó nada al /24 (no crece: se libera solo); todo lo sumó la conexión de quien martilla.
    expect(await contador(red.clave)).toBe(300);
    expect(await contador(ip('a').clave)).toBe(301);
    // Una IP nueva del /24, mientras está bloqueado: 429 sin crear filas.
    expect(await tasas([ip('b'), red], 30)).toBeGreaterThan(0);
    expect(await filas('test:m1b4-32-b')).toBe(0);
    // Ventana siguiente (100 s adentro): el /24 pesa 300 × 5/6 = 250 → la clienta "b" entra; "a" sigue bloqueada.
    expect(await tasas([ip('b'), red], 700)).toBe(0);
    expect(await tasas([ip('a'), red], 700)).toBeGreaterThan(0);
    // Aunque "a" siga martillando, el /24 no crece: dos ventanas después está libre para todas…
    for (let i = 0; i < 300; i++) expect(await tasas([ip('a'), red], 710)).toBeGreaterThan(0);
    expect(await contador(red.clave)).toBe(301); // 300 + la request aceptada de "b"
    expect(await tasas([ip('c'), red], 1210)).toBe(0);
    // …menos para "a", que se bloqueó a sí misma.
    expect(await tasas([ip('a'), red], 1210)).toBeGreaterThan(0);
  });

  it('el contraste: sin la marca amplio (lo de antes), el bloqueo de la red se sostenía solo y no bloqueaba a quien martilla', async () => {
    const red = { clave: 'test:m1bx-24', max: 300 };
    const ip = (n: string) => ({ clave: `test:m1bx-32-${n}`, max: 30 });
    expect(await tasas([ip('a'), red], 10)).toBe(0);
    await base.db.query(`update public.rate_limits set contador = 300 where clave = $1`, [red.clave]);
    for (let i = 0; i < 300; i++) await tasas([ip('a'), red], 20);
    expect(await contador(red.clave)).toBe(600); // creció el /24…
    expect(await contador(ip('a').clave)).toBe(1); // …y no la IP que martilla
    expect(await tasas([ip('b'), red], 700)).toBeGreaterThan(0); // la vecina sigue bloqueada
  });

  it('IPv6: rotando /64 dentro de un /48 bloqueado no se crean filas ni crece ningún nivel amplio; el /64 que insiste se bloquea', async () => {
    const niveles = (i: number): Nivel[] => [
      { clave: `test:m1b6-64-${String(i)}`, max: 20 },
      { clave: `test:m1b6-56-${String(i % 3)}`, max: 100, amplio: true },
      { clave: 'test:m1b6-48', max: 3, amplio: true },
    ];
    for (let i = 0; i < 3; i++) expect(await tasas(niveles(i), 10)).toBe(0);
    const antes = await filas('test:m1b6-');
    expect(antes).toBe(3 + 3 + 1);
    for (let i = 3; i < 53; i++) {
      const espera = await tasas(niveles(i), 20);
      expect(espera).toBeGreaterThan(0);
      expect(espera).toBeLessThanOrEqual(1200);
    }
    expect(await filas('test:m1b6-')).toBe(antes); // B-e: rotar no crea filas
    expect(await contador('test:m1b6-48')).toBe(3);
    for (let i = 0; i < 3; i++) expect(await contador(`test:m1b6-56-${String(i)}`)).toBe(1); // tampoco el /56
    // El /64 que ya tenía fila e insiste: suma en SU contador hasta bloquearse (y después, solo ahí).
    for (let i = 0; i < 30; i++) expect(await tasas(niveles(0), 30)).toBeGreaterThan(0);
    expect(await contador('test:m1b6-64-0')).toBe(31);
    expect(await contador('test:m1b6-48')).toBe(3);
    expect(await contador('test:m1b6-56-0')).toBe(1);
  });

  it('un contador global (amplio y solo) con el tope pasado no se le suma: se libera solo', async () => {
    const global = [{ clave: 'test:m1b-global', max: 2, amplio: true }];
    expect([await tasas(global, 10), await tasas(global, 10)]).toEqual([0, 0]);
    for (let i = 0; i < 50; i++) expect(await tasas(global, 20)).toBeGreaterThan(0);
    expect(await contador('test:m1b-global')).toBe(2);
    expect(await tasas(global, 1210)).toBe(0);
  });

  it('amplio tiene que ser boolean; limitar_tasas usa now() (y es la única que se expone)', async () => {
    await expect(tasas([{ clave: 'x', max: 1, amplio: 'si' as unknown as boolean }], 0)).rejects.toThrow(/parámetros inválidos/);
    expect(await rpc('limitar_tasas', { p_limites: [{ clave: 'test:m1b-ahora', max: 1, ventana_segundos: 60, amplio: true }] })).toBe(0);
    expect(await rpc('limitar_tasas', { p_limites: [{ clave: 'test:m1b-ahora', max: 1, ventana_segundos: 60, amplio: true }] })).toBeGreaterThan(0);
    expect(await contador('test:m1b-ahora')).toBe(1);
    // consultar_tasa mira sin contar.
    expect(await rpc('consultar_tasa', { p_clave: 'test:m1b-consulta', p_max: 1, p_ventana_segundos: 60 })).toBe(0);
    expect(await contador('test:m1b-consulta')).toBe(0);
    await rpc('limitar_tasa', { p_clave: 'test:m1b-consulta', p_max: 1, p_ventana_segundos: 60 });
    expect(await rpc('consultar_tasa', { p_clave: 'test:m1b-consulta', p_max: 1, p_ventana_segundos: 60 })).toBeGreaterThan(0);
    expect(await contador('test:m1b-consulta')).toBe(1);
    await expect(rpc('consultar_tasa', { p_clave: '', p_max: 1, p_ventana_segundos: 60 })).rejects.toThrow(/parámetros inválidos/);
  });
});

describe('B3: registrar_cupon_fallido (cupones que no sirven en el checkout)', () => {
  const contador = async (clave: string) =>
    (await base.db.query<{ n: number }>(`select coalesce(sum(contador), 0)::int as n from public.rate_limits where clave = $1`, [clave]))
      .rows[0]!.n;

  it('suma en la conexión y en el contador GLOBAL de la vista previa; dice cuál se pasó (sin cortar nada)', async () => {
    const k = 'cupon-checkout-v4-32:' + 'c'.repeat(32);
    // El estimado de la ventana deslizante (la hora anterior pesa según lo que queda de ella).
    const { rows } = await base.db.query<{ e: string }>(`select public.estimar_tasa_en('cupon-fallidos:global', 3600, now()) as e`);
    const global = Math.ceil(Number(rows[0]!.e));
    const antes = await contador('cupon-fallidos:global');
    const registrar = (maxGlobal: number) =>
      rpc('registrar_cupon_fallido', { p_clave: k, p_max: 2, p_ventana_segundos: 600, p_max_global_hora: maxGlobal });
    expect(await registrar(global + 100)).toEqual({ conexion_superada: false, global_superado: false });
    expect(await registrar(global + 100)).toEqual({ conexion_superada: false, global_superado: false });
    expect(await registrar(global + 2)).toEqual({ conexion_superada: true, global_superado: true });
    expect(await contador(k)).toBe(3);
    expect(await contador('cupon-fallidos:global')).toBe(antes + 3);
    // El global lo ve la vista previa: con ese tope, ya corta.
    expect(await rpc('validar_cupon', { p_codigo: 'BIENVENIDA10', p_max_fallidos_hora: global + 2 })).toEqual({ ok: false, error: 'limite_global' });
    await expect(
      rpc('registrar_cupon_fallido', { p_clave: 'cupon-fallidos:global', p_max: 2, p_ventana_segundos: 600, p_max_global_hora: 5 }),
    ).rejects.toThrow(/parámetros inválidos/);
  });
});

describe('B1: en las redes amplias, un PDF falso no esquiva la marca de red compartida', () => {
  const [, n56] = NIVELES_IP.ipv6 as [(typeof NIVELES_IP.ipv6)[number], (typeof NIVELES_IP.ipv6)[number]];
  const [, n24] = NIVELES_IP.ipv4 as [(typeof NIVELES_IP.ipv4)[number], (typeof NIVELES_IP.ipv4)[number]];

  async function marcas(id: string) {
    const { rows } = await base.db.query<{ revisar: boolean }>(`select para_revisar as revisar from public.orders where id = $1`, [id]);
    return { revisar: rows[0]!.revisar, horas: await horasReserva(id), eventos: (await eventos(id)).map((e) => e.nota) };
  }

  it.each([
    ['IPv6 /56', n56, (red: string) => nivelesNuevos([hashNuevo(), red, hashNuevo()])],
    ['IPv4 /24', n24, (red: string) => nivelesIpv4([hashNuevo(), red])],
  ] as const)('%s: TODOS sus pendientes (con o sin comprobante) contra 2× el tope', async (_caso, n, niveles) => {
    const calza = await variante('calza-scrunch', { stock: 100 });
    const red = hashNuevo();
    // n.maxPendientesTotales pedidos desde conexiones distintas de la misma red, cada uno con su comprobante
    // (PDF falso): sin comprobante quedan 0 (< n.maxPendientes), así que antes de B1 salían todos normales.
    const ids: string[] = [];
    for (let i = 0; i < n.maxPendientesTotales; i++) {
      const c = await crearOk(items([calza, 1]), { ip_niveles: niveles(red) });
      expect(await subirComprobante(c)).toMatchObject({ ok: true });
      ids.push(c.id);
    }
    expect(n.maxPendientesTotales).toBe(2 * n.maxPendientes);
    const { r } = await crear(items([calza, 1]), { metodo_pago: 'efectivo', ip_niveles: niveles(red) });
    expect(r).toMatchObject({ ok: true, red_compartida: true });
    expect(await marcas(r['id'] as string)).toEqual({
      revisar: true,
      horas: PLAZOS.redCompartida,
      eventos: ['Pedido creado (efectivo)', NOTA_REVISAR_RED],
    });
    // Las reservas vencidas (pg_cron no corrió) no cuentan: con uno vencido, el siguiente sale normal.
    await base.db.query(`update public.orders set reserva_vence_at = now() - interval '1 minute' where id = any ($1)`, [
      [ids[0], r['id']],
    ]);
    expect((await crear(items([calza, 1]), { metodo_pago: 'efectivo', ip_niveles: niveles(red) })).r).toMatchObject({
      ok: true,
      red_compartida: false,
    });
  });
});

describe('B4: cuota diaria de emails (settings.max_emails_dia) y avisos omitidos listados', () => {
  const topes = {
    p_intervalo_segundos: INTERVALO_EMAIL_PEDIDO_SEGUNDOS,
    p_max_por_destinatario_dia: MAX_EMAILS_POR_DESTINATARIO_DIA,
    p_max_por_ip_hora: MAX_EMAILS_POR_IP_HORA,
    p_max_global_hora: MAX_EMAILS_GLOBAL_HORA,
  };
  const confirmacion = async () => {
    const calza = await variante('calza-scrunch', { stock: 50 });
    const { id } = await crearOk(items([calza, 1]));
    return { id, r: (await rpc('registrar_email_pedido', { p_order_id: id, ...topes })) as Respuesta };
  };
  const aviso = (tipo: string, numero?: number) =>
    rpc('registrar_aviso_admin', { p_tipo: tipo, p_max_hora: 100, ...(numero ? { p_numero: numero } : {}) }) as Promise<Respuesta>;
  const enviadosHoy = async () =>
    (
      await base.db.query<{ n: number }>(
        `select coalesce(sum(enviados), 0)::int as n from public.emails_dia where dia = (now() at time zone 'UTC')::date`,
      )
    ).rows[0]!.n;

  it(`el DEFAULT es ${String(MAX_EMAILS_DIA_POR_DEFECTO)} (el plan gratis de Resend manda 100 por día), CHECK 1..10000; las constantes coinciden con limites.ts`, async () => {
    const { rows } = await base.db.query<{ d: string }>(
      `select column_default as d from information_schema.columns where table_name = 'settings' and column_name = 'max_emails_dia'`,
    );
    expect(rows[0]!.d).toBe(String(MAX_EMAILS_DIA_POR_DEFECTO));
    for (const malo of [0, 10001]) {
      await expect(base.db.query(`update public.settings set max_emails_dia = $1 where id = 1`, [malo])).rejects.toThrow(/max_emails_dia/);
    }
    expect(MIGRACION).toContain(`c_umbral_pct constant integer := ${String(UMBRAL_ALERTA_EMAILS_DIA_PCT)};`);
    expect(MIGRACION).toContain(`c_reserva_criticos constant integer := ${String(RESERVA_EMAILS_CRITICOS_DIA)};`);
    expect(MIGRACION).toContain(`c_max_listados constant integer := ${String(MAX_AVISOS_OMITIDOS_LISTADOS)};`);
    expect(MIGRACION).toContain(`c_max_alertas_dia constant integer := ${String(MAX_ALERTAS_ADMIN_DIA)};`);
    // La tabla de la cuota no la ve nadie por la API.
    for (const rol of [{ tipo: 'anon' }, { tipo: 'authenticated', userId: usuarioId }] as const) {
      await expect(base.como(rol, () => base.db.query(`select * from public.emails_dia`))).rejects.toThrow(/permission denied/);
    }
  });

  it('cuenta confirmaciones y avisos; al 80 %, UNA alerta; al llegar, se omiten confirmaciones y avisos y solo salen las alertas (por su propio cupo)', async () => {
    await base.db.query(`delete from public.emails_dia`);
    try {
      await conSetting('max_emails_dia', 5, () =>
        conSetting('email_avisos_admin', 'noe@sheglam.uy', async () => {
          // 1 a 3: confirmaciones.
          for (let i = 0; i < 3; i++) expect((await confirmacion()).r).toEqual({ ok: true, alerta_cuota: false });
          // 4.º (80 % de 5): un aviso de comprobante; trae la alerta (una sola vez).
          expect(await aviso('test-cuota-comprobante', 901)).toMatchObject({ ok: true, alerta_cuota: true });
          // 5.º: otra confirmación, ya sin alerta.
          expect((await confirmacion()).r).toEqual({ ok: true, alerta_cuota: false });
          expect(await enviadosHoy()).toBe(5);
          // Llegó: la confirmación se omite (y el pedido NO queda como "enviado")…
          const omitida = await confirmacion();
          expect(omitida.r).toEqual({ ok: false, motivo: 'cuota_dia' });
          const { rows } = await base.db.query<{ e: string | null }>(`select email_enviado_at as e from public.orders where id = $1`, [omitida.id]);
          expect(rows[0]!.e).toBeNull();
          // …el aviso de comprobante también (queda contado, con su número, para el próximo)…
          expect(await aviso('test-cuota-comprobante', 902)).toEqual({ ok: false, motivo: 'cuota_dia' });
          // …y las alertas salen, hasta RESERVA_EMAILS_CRITICOS_DIA por día en su propio contador (B5: de
          // varios tipos, porque cada uno tiene además su tope diario de MAX_ALERTAS_ADMIN_DIA).
          const tipoAlerta = (i: number) => `alerta-test-cuota-${String(Math.floor(i / MAX_ALERTAS_ADMIN_DIA))}`;
          for (let i = 0; i < RESERVA_EMAILS_CRITICOS_DIA; i++) expect(await aviso(tipoAlerta(i))).toMatchObject({ ok: true, alerta_cuota: false });
          expect(await aviso('alerta-test-cuota-otra')).toEqual({ ok: false, motivo: 'cuota_dia' });
          // No suman en la cuota normal.
          expect(await enviadosHoy()).toBe(5);
          // Al día siguiente (UTC), de cero; y el próximo aviso lista el que se omitió.
          await base.db.query(`update public.emails_dia set dia = dia - 1`);
          expect((await confirmacion()).r).toEqual({ ok: true, alerta_cuota: false });
          expect(await aviso('test-cuota-comprobante', 903)).toMatchObject({ ok: true, omitidos: 1, omitidos_numeros: [902] });
        }),
      );
    } finally {
      await base.db.query(`delete from public.emails_dia`);
    }
  });

  it(`B5: 24 h de alertas (como mucho ${String(MAX_ALERTAS_ADMIN_DIA)} por día por tipo) no reducen la cuota de confirmaciones`, async () => {
    const tipos = ['alerta-cupones', 'alerta-emails', 'alerta-turnstile'];
    const limpiar = async () => {
      await base.db.query(`delete from public.emails_dia`);
      await base.db.query(`delete from public.avisos_admin where tipo = any ($1)`, [tipos]);
    };
    await limpiar();
    try {
      await conSetting('max_emails_dia', 3, () =>
        conSetting('email_avisos_admin', 'noe@sheglam.uy', async () => {
          // Un ataque de 24 h: cada tipo intenta su alerta en cada hora.
          const salieron = Object.fromEntries(tipos.map((t) => [t, 0]));
          for (let hora = 0; hora < 24; hora++) {
            for (const tipo of tipos) {
              const r = (await rpc('registrar_aviso_admin', { p_tipo: tipo, p_max_hora: MAX_ALERTAS_ADMIN_HORA })) as Respuesta;
              if (r.ok) salieron[tipo] = (salieron[tipo] ?? 0) + 1;
              else expect(r).toEqual({ ok: false, motivo: 'presupuesto' });
            }
            // Pasa una hora (y un minuto): las fechas de los enviados se corren hacia atrás.
            await base.db.query(
              `update public.avisos_admin set enviados = array(select x - interval '61 minutes' from unnest(enviados) as x order by x) where tipo = any ($1)`,
              [tipos],
            );
          }
          expect(salieron).toEqual(Object.fromEntries(tipos.map((t) => [t, MAX_ALERTAS_ADMIN_DIA])));
          // Van por su propio contador: la cuota normal sigue en cero…
          const { rows } = await base.db.query<{ enviados: number; criticos: number }>(
            `select enviados, criticos from public.emails_dia where dia = (now() at time zone 'UTC')::date`,
          );
          expect(rows[0]).toEqual({ enviados: 0, criticos: tipos.length * MAX_ALERTAS_ADMIN_DIA });
          // …y las confirmaciones tienen la cuota entera.
          for (let i = 0; i < 3; i++) expect((await confirmacion()).r).toMatchObject({ ok: true });
          expect((await confirmacion()).r).toEqual({ ok: false, motivo: 'cuota_dia' });
        }),
      );
    } finally {
      await limpiar();
    }
  });

  it(`avisos omitidos: se guardan los números de pedido (sin repetir, hasta ${String(MAX_AVISOS_OMITIDOS_LISTADOS)}) y el próximo los lista`, async () => {
    await conSetting('email_avisos_admin', 'noe@sheglam.uy', async () => {
      const avisar = (numero?: number) =>
        rpc('registrar_aviso_admin', { p_tipo: 'test-omitidos', p_max_hora: 1, ...(numero ? { p_numero: numero } : {}) }) as Promise<Respuesta>;
      expect(await avisar(1)).toMatchObject({ ok: true, omitidos: 0, omitidos_numeros: [] });
      for (let n = 2; n <= 60; n++) expect(await avisar(n)).toEqual({ ok: false, motivo: 'presupuesto' });
      expect(await avisar(2)).toEqual({ ok: false, motivo: 'presupuesto' }); // repetido: no se lista dos veces
      expect(await avisar()).toEqual({ ok: false, motivo: 'presupuesto' }); // sin pedido: solo se cuenta
      // Pasó la hora: el próximo trae los 61 omitidos y los primeros 50 números.
      await base.db.query(`update public.avisos_admin set enviados = array[now() - interval '61 minutes'] where tipo = 'test-omitidos'`);
      const r = await avisar(70);
      expect(r).toMatchObject({ ok: true, omitidos: 61 });
      expect(r['omitidos_numeros']).toEqual(Array.from({ length: MAX_AVISOS_OMITIDOS_LISTADOS }, (_, i) => i + 2));
      // Y se vacía para el siguiente.
      await base.db.query(`update public.avisos_admin set enviados = '{}' where tipo = 'test-omitidos'`);
      expect(await avisar(71)).toMatchObject({ ok: true, omitidos: 0, omitidos_numeros: [] });
      await expect(rpc('registrar_aviso_admin', { p_tipo: 'test-omitidos', p_max_hora: 1, p_numero: 0 })).rejects.toThrow(/parámetros inválidos/);
    });
  });
});

describe('B8: limpiar_comprobantes_viejos (que Storage no se llene con comprobantes de pedidos que ya no sirven)', () => {
  const NOTA = 'Comprobantes desvinculados por antigüedad (se borran de Storage)';
  const comprobantesDe = async (id: string) =>
    (
      await base.db.query<{ comprobantes: string[]; comprobante_path: string | null }>(
        `select comprobantes, comprobante_path from public.orders where id = $1`,
        [id],
      )
    ).rows[0]!;
  /** Corre hacia atrás todos los eventos del pedido (la cancelación incluida). */
  const hace = (id: string, dias: number) =>
    base.db.query(`update public.order_events set created_at = now() - make_interval(days => $2) where order_id = $1`, [id, dias]);
  const limpiar = async (args: Record<string, unknown> = {}) => [...((await rpc('limpiar_comprobantes_viejos', args)) as string[])].sort();

  it('desvincula (con un evento) y devuelve los paths de los cancelados o vencidos hace más de N días; el resto no se toca', async () => {
    const calza = await variante('calza-scrunch', { stock: 50 });
    const conComprobantes = async (n: number) => {
      const c = await crearOk(items([calza, 1]));
      for (let i = 0; i < n; i++) expect(await subirComprobante(c)).toMatchObject({ ok: true });
      return c;
    };
    const cancelado = await conComprobantes(2);
    const vencido = await conComprobantes(1);
    const reciente = await conComprobantes(1);
    const pendiente = await conComprobantes(1);
    const antes = {
      cancelado: await comprobantesDe(cancelado.id),
      vencido: await comprobantesDe(vencido.id),
      reciente: await comprobantesDe(reciente.id),
    };
    expect(antes.cancelado.comprobantes).toHaveLength(2);

    expect(await rpc('liberar_reserva', { p_order_id: cancelado.id, p_motivo: 'Cancelado por la admin', p_actor: 'admin' })).toBe(true);
    expect(await rpc('liberar_reserva', { p_order_id: reciente.id, p_motivo: 'Cancelado por la admin', p_actor: 'admin' })).toBe(true);
    await base.db.query(`update public.orders set reserva_vence_at = now() - interval '1 minute' where id = $1`, [vencido.id]);
    await rpc('expirar_reservas');
    // 31 días desde la cancelación, 40 desde el vencimiento, 5 desde la reciente; el pendiente es viejo pero sigue pendiente.
    await hace(cancelado.id, 31);
    await hace(vencido.id, 40);
    await hace(reciente.id, 5);
    await hace(pendiente.id, 90);

    // De fábrica, 30 días.
    expect(await limpiar()).toEqual([...antes.cancelado.comprobantes, ...antes.vencido.comprobantes].sort());
    for (const c of [cancelado, vencido]) {
      expect(await comprobantesDe(c.id)).toEqual({ comprobantes: [], comprobante_path: null });
      expect((await eventos(c.id)).at(-1)).toEqual({ nota: NOTA, actor: 'sistema' });
    }
    expect(await comprobantesDe(reciente.id)).toEqual(antes.reciente);
    expect((await comprobantesDe(pendiente.id)).comprobantes).toHaveLength(1);
    // Ya desvinculados: no se devuelven otra vez.
    expect(await limpiar({ p_dias: 30 })).toEqual([]);
    // Con menos días, el reciente también.
    expect(await limpiar({ p_dias: 3 })).toEqual(antes.reciente.comprobantes);
    expect((await comprobantesDe(pendiente.id)).comprobantes).toHaveLength(1);
  });

  it('parámetros inválidos: error; solo la service role la puede llamar', async () => {
    for (const malo of [0, 3651, null]) {
      await expect(rpc('limpiar_comprobantes_viejos', { p_dias: malo })).rejects.toThrow(/parámetros inválidos/);
    }
    for (const rol of ['anon', 'authenticated'] as const) {
      await expect(rpc('limpiar_comprobantes_viejos', { p_dias: 30 }, rol)).rejects.toMatchObject({ codigo: '42501' });
    }
  });
});
