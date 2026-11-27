/**
 * Fase 5c: pedidos en el panel (supabase/migrations/20261127000003_admin_pedidos.sql) con las migraciones y el
 * seed reales en PGlite: permisos, listado y detalle, transiciones válidas e inválidas, marcar pagado
 * (idempotente), cancelar pendiente (libera la reserva) y pagado (devuelve el stock y deja la ALERTA de
 * reembolso), reactivar vencidos y pagos tardíos de Mercado Pago, notas, "para revisar", comprobantes (path solo
 * para la admin, cola de borrado y política de Storage) y la reserva del email de estado.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { NIVELES_IP } from '../../src/lib/checkout/limites';
import type { ItemPedidoNuevo, PedidoNuevo } from '../../src/lib/pedidos/repositorio';
import { crearBase, type Base } from './base';
import { ErrorRpc, llamarRpc } from './rpc';

let base: Base;
let admin: string;
let clienta: string;

beforeAll(async () => {
  base = await crearBase();
  admin = await base.crearUsuario({ admin: true });
  clienta = await base.crearUsuario();
});

type Fila = Record<string, unknown>;
const claims = (sub: string) => ({ sub, role: 'authenticated' });
const comoAdmin = (fn: string, args: Record<string, unknown> = {}) =>
  llamarRpc(base.db, fn, args, { rol: 'authenticated', claims: claims(admin) }) as Promise<Fila>;
const sql = async <T = Fila>(texto: string, params: unknown[] = []) => (await base.db.query<T>(texto, params)).rows;

async function codigoDe(promesa: Promise<unknown>): Promise<string | null> {
  try {
    await promesa;
    return null;
  } catch (error) {
    return error instanceof ErrorRpc ? error.codigo : 'otro';
  }
}

// ---------------------------------------------------------------------------
// Pedidos reales (crear_pedido como el servidor, con la service role)
// ---------------------------------------------------------------------------
let contador = 0;
const hash = () => (++contador).toString(16).padStart(64, '0');

interface Variante {
  id: string;
  precio: number;
  productId: string;
}

async function variante(slug: string, { stock = 5, indice = 0 } = {}): Promise<Variante> {
  const [fila] = await sql<{ id: string; precio: number; product_id: string }>(
    `select v.id, p.precio_lista as precio, p.id as product_id
     from public.product_variants v join public.products p on p.id = v.product_id
     where p.slug = $1 order by v.sku offset $2 limit 1`,
    [slug, indice],
  );
  await sql(`update public.product_variants set stock = $2, stock_reservado = 0, archivada_at = null where id = $1`, [fila!.id, stock]);
  return { id: fila!.id, precio: fila!.precio, productId: fila!.product_id };
}

async function stockDe(id: string) {
  return (await sql<{ stock: number; stock_reservado: number }>(`select stock, stock_reservado from public.product_variants where id = $1`, [id]))[0]!;
}

async function crearPedido(
  v: Variante,
  cantidad = 1,
  cambios: Partial<PedidoNuevo> = {},
): Promise<{ id: string; numero: number }> {
  contador += 1;
  const items: ItemPedidoNuevo[] = [{ variante_id: v.id, cantidad, precio_unitario: v.precio }];
  const subtotal = v.precio * cantidad;
  const pedido: PedidoNuevo = {
    email: `clienta${String(contador)}@test.uy`,
    telefono: `5989${String(contador).padStart(7, '0')}`,
    ip_niveles: NIVELES_IP.ipv6.map((n) => ({ hash: hash(), max: n.maxPendientes, rechaza: n.rechazaPendientes, max_total: n.maxPendientesTotales })),
    nombre: `Clienta ${String(contador)}`,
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
    token_consulta_hash: hash(),
    clave_idempotencia_hash: hash(),
    solicitud_hash: hash(),
    ...cambios,
  };
  const r = (await llamarRpc(base.db, 'crear_pedido', { p_pedido: pedido, p_items: items }, { rol: 'service_role' })) as Fila;
  expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
  return { id: r['id'] as string, numero: r['numero'] as number };
}

async function pedidoDb(id: string) {
  return (await sql<Fila>(`select * from public.orders where id = $1`, [id]))[0]!;
}

async function eventos(id: string) {
  return sql<{ estado: string; nota: string; actor: string }>(`select estado, nota, actor from public.order_events where order_id = $1 order by id`, [id]);
}

const cambiar = (numero: number, accion: string, desde: string, extra: Record<string, unknown> = {}) =>
  comoAdmin('admin_cambiar_estado', { p_numero: numero, p_accion: accion, p_desde: desde, ...extra });

// ---------------------------------------------------------------------------
describe('permisos', () => {
  const API = [
    'admin_listar_pedidos(text, text, text, boolean, text, date, date, integer, integer)',
    'admin_pedido(bigint)',
    'admin_comprobante(bigint, integer)',
    'admin_cambiar_estado(bigint, text, text, text, text, boolean)',
    'admin_nota_pedido(bigint, text)',
    'admin_marcar_revisado(bigint, text)',
    'admin_limpiar_comprobantes(integer)',
    'admin_confirmar_comprobantes_borrados(text[])',
  ];
  const HELPERS = [
    'pedido_para_revisar_en(public.orders, timestamptz)',
    'admin_mp_pago_tardio(public.orders)',
    'etiqueta_estado_pedido(public.estado_pedido)',
    'texto_precio(integer)',
    'con_comprobante(public.orders)',
    'admin_pedido_tarjeta(public.orders, timestamptz)',
    'admin_resumen_en(timestamptz)',
  ];

  it('las de la API: solo authenticated, SECURITY DEFINER y search_path vacío; los helpers, nadie', async () => {
    for (const f of [...API, ...HELPERS, 'comprobante_por_borrar(text)']) {
      const [fila] = await sql<{ anon: boolean; auth: boolean; servicio: boolean; publico: boolean; definer: boolean; config: string | null }>(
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
      const api = API.includes(f) || f === 'comprobante_por_borrar(text)';
      expect({ ...fila, definer: API.includes(f) ? fila!.definer : true }, f).toEqual({
        anon: false,
        auth: api,
        servicio: false,
        publico: false,
        definer: true,
        config: 'search_path=""',
      });
    }
  });

  it('anon, service_role y una usuaria que no es admin reciben 42501 en todas', async () => {
    const llamadas: [string, Record<string, unknown>][] = [
      ['admin_listar_pedidos', {}],
      ['admin_pedido', { p_numero: 1 }],
      ['admin_comprobante', { p_numero: 1, p_indice: 1 }],
      ['admin_cambiar_estado', { p_numero: 1, p_accion: 'pagado', p_desde: 'pendiente_pago' }],
      ['admin_nota_pedido', { p_numero: 1, p_nota: 'x' }],
      ['admin_marcar_revisado', { p_numero: 1 }],
      ['admin_limpiar_comprobantes', {}],
      ['admin_confirmar_comprobantes_borrados', { p_paths: [] }],
    ];
    for (const [fn, args] of llamadas) {
      expect(await codigoDe(llamarRpc(base.db, fn, args, { rol: 'anon' })), `${fn} anon`).toBe('42501');
      expect(await codigoDe(llamarRpc(base.db, fn, args, { rol: 'service_role' })), `${fn} service`).toBe('42501');
      expect(await codigoDe(llamarRpc(base.db, fn, args, { rol: 'authenticated', claims: claims(clienta) })), `${fn} clienta`).toBe('42501');
    }
  });

  it('authenticated no lee la cola de comprobantes por borrar', async () => {
    const [fila] = await sql<{ puede: boolean }>(`select has_table_privilege('authenticated', 'public.comprobantes_por_borrar', 'select') as puede`);
    expect(fila!.puede).toBe(false);
  });
});

// ---------------------------------------------------------------------------
describe('transferencia: marcar pagado, preparar, enviar, entregar', () => {
  it('marcar pagado descuenta el stock una sola vez (idempotente) y deja el evento de la admin', async () => {
    const v = await variante('top-basico', { stock: 5 });
    const p = await crearPedido(v, 2);
    expect(await stockDe(v.id)).toEqual({ stock: 5, stock_reservado: 2 });
    const [antes] = await sql<{ ventas: number }>(`select ventas_count as ventas from public.products where id = $1`, [v.productId]);

    const r = await cambiar(p.numero, 'pagado', 'pendiente_pago', { p_nota: 'Lo vi en el banco' });
    expect(r).toEqual({ ok: true, cambiado: true, numero: p.numero, estado: 'pagado', email: null });
    expect(await stockDe(v.id)).toEqual({ stock: 3, stock_reservado: 0 });
    expect((await pedidoDb(p.id))['paid_at']).not.toBeNull();
    // Dos toques (o dos pestañas): no descuenta de nuevo.
    expect(await cambiar(p.numero, 'pagado', 'pendiente_pago')).toEqual({ ok: true, cambiado: false, numero: p.numero, estado: 'pagado', email: null });
    expect(await stockDe(v.id)).toEqual({ stock: 3, stock_reservado: 0 });
    const [despues] = await sql<{ ventas: number }>(`select ventas_count as ventas from public.products where id = $1`, [v.productId]);
    expect(despues!.ventas).toBe(antes!.ventas + 2);
    const ev = await eventos(p.id);
    expect(ev.filter((e) => e.estado === 'pagado')).toEqual([{ estado: 'pagado', nota: 'Pago confirmado por la tienda (transferencia): Lo vi en el banco', actor: 'admin' }]);
    const [audit] = await sql<{ actor: string; accion: string; detalle: Fila }>(
      `select actor, accion, detalle from public.admin_eventos where entidad = 'pedido' and entidad_id = $1`,
      [p.id],
    );
    expect(audit).toMatchObject({ actor: admin, accion: 'estado', detalle: { numero: p.numero, accion: 'pagado', desde: 'pendiente_pago', hasta: 'pagado' } });
  });

  it('pagado → preparando → enviado (con seguimiento) → entregado; los saltos y lo viejo se rechazan sin tocar nada', async () => {
    const v = await variante('top-basico', { stock: 5, indice: 1 });
    const p = await crearPedido(v, 1, { metodo_envio: 'agencia_interior', agencia: 'DAC', departamento: 'Salto', localidad: 'Salto', direccion: 'Calle 1' });
    // Saltos inválidos
    expect(await cambiar(p.numero, 'preparando', 'pendiente_pago')).toMatchObject({ ok: false, error: 'transicion' });
    expect(await cambiar(p.numero, 'entregado', 'pendiente_pago')).toMatchObject({ ok: false, error: 'transicion' });
    // Lo que vio la admin ya no es así
    expect(await cambiar(p.numero, 'pagado', 'preparando')).toMatchObject({ ok: false, error: 'cambio', estado: 'pendiente_pago' });
    expect((await pedidoDb(p.id))['estado']).toBe('pendiente_pago');

    await cambiar(p.numero, 'pagado', 'pendiente_pago');
    expect(await cambiar(p.numero, 'enviado', 'pagado')).toMatchObject({ ok: false, error: 'transicion' });
    expect(await cambiar(p.numero, 'preparando', 'pagado')).toMatchObject({ ok: true, cambiado: true, estado: 'preparando' });
    // Seguimiento solo al enviar (22023: lo valida la API).
    expect(await codigoDe(cambiar(p.numero, 'entregado', 'preparando', { p_seguimiento: 'X' }))).toBe('22023');
    expect(await cambiar(p.numero, 'enviado', 'preparando', { p_seguimiento: ' DAC-123456 ' })).toMatchObject({ ok: true, estado: 'enviado' });
    expect((await pedidoDb(p.id))['seguimiento']).toBe('DAC-123456');
    expect(await cambiar(p.numero, 'cancelar', 'enviado', { p_nota: 'x' })).toMatchObject({ ok: false, error: 'transicion' });
    expect(await cambiar(p.numero, 'entregado', 'enviado')).toMatchObject({ ok: true, estado: 'entregado' });
    expect(await cambiar(p.numero, 'reactivar', 'entregado')).toMatchObject({ ok: false, error: 'transicion' });
    const notas = (await eventos(p.id)).filter((e) => e.actor === 'admin').map((e) => e.nota);
    expect(notas).toEqual([
      'Pago confirmado por la tienda (transferencia)',
      'Pedido en preparación',
      'Enviado por DAC (seguimiento: DAC-123456)',
      'Pedido entregado',
    ]);
  });

  it('parámetros inválidos → 22023; pedido inexistente → no_encontrado', async () => {
    expect(await codigoDe(cambiar(1, 'volar', 'pendiente_pago'))).toBe('22023');
    expect(await codigoDe(cambiar(1, 'pagado', 'otro'))).toBe('22023');
    expect(await codigoDe(cambiar(1, 'pagado', 'pendiente_pago', { p_nota: 'x'.repeat(301) }))).toBe('22023');
    expect(await cambiar(999_999, 'pagado', 'pendiente_pago')).toMatchObject({ ok: false, error: 'no_encontrado' });
  });

  it('email de estado: con p_reservar_email, uno por tipo (pagado, enviado) y con la cuota diaria', async () => {
    const v = await variante('top-basico', { stock: 5, indice: 2 });
    const p = await crearPedido(v);
    const r = await cambiar(p.numero, 'pagado', 'pendiente_pago', { p_reservar_email: true });
    expect(r['email']).toEqual({ para: (await pedidoDb(p.id))['email'], tipo: 'pagado', alerta_cuota: false });
    expect((await pedidoDb(p.id))['emails_estado']).toEqual(['pagado']);
    await cambiar(p.numero, 'preparando', 'pagado', { p_reservar_email: true }).then((x) => expect(x['email']).toBeNull());
    // Cuota del día agotada: no se reserva (y no queda marcado).
    const [cuota] = await sql<{ max: number }>(`select max_emails_dia as max from public.settings where id = 1`);
    await sql(`insert into public.emails_dia (dia, enviados) values ((now() at time zone 'UTC')::date, $1)
               on conflict (dia) do update set enviados = excluded.enviados`, [cuota!.max]);
    expect((await cambiar(p.numero, 'enviado', 'preparando', { p_reservar_email: true }))['email']).toEqual({ omitido: 'cuota_dia' });
    expect((await pedidoDb(p.id))['emails_estado']).toEqual(['pagado']);
    await sql(`delete from public.emails_dia`);
  });
});

// ---------------------------------------------------------------------------
describe('cancelar', () => {
  it('un pendiente: libera la reserva (liberar_reserva, actor admin) y es idempotente', async () => {
    const v = await variante('calza-capri', { stock: 4 });
    const p = await crearPedido(v, 3);
    expect(await stockDe(v.id)).toEqual({ stock: 4, stock_reservado: 3 });
    expect(await cambiar(p.numero, 'cancelar', 'pendiente_pago', { p_nota: 'La clienta avisó que no lo quiere' })).toMatchObject({ ok: true, cambiado: true, estado: 'cancelado' });
    expect(await stockDe(v.id)).toEqual({ stock: 4, stock_reservado: 0 });
    expect(await cambiar(p.numero, 'cancelar', 'pendiente_pago')).toMatchObject({ ok: true, cambiado: false });
    expect(await stockDe(v.id)).toEqual({ stock: 4, stock_reservado: 0 });
    expect((await eventos(p.id)).at(-1)).toEqual({ estado: 'cancelado', nota: 'Cancelado por la tienda: La clienta avisó que no lo quiere', actor: 'admin' });
    // No es reactivable (no venció).
    expect(await cambiar(p.numero, 'reactivar', 'cancelado')).toMatchObject({ ok: false, error: 'no_reactivable' });
  });

  it('uno ya pagado: exige explicación, devuelve el stock, las ventas y el cupón, y queda para revisar con la ALERTA de reembolso', async () => {
    const v = await variante('calza-capri', { stock: 6, indice: 1 });
    await sql(`insert into public.coupons (codigo, tipo, valor, minimo_compra, combinable_con_promos) values ('ADMIN5C', 'monto_fijo', 100, 0, true)`);
    const [cupon] = await sql<{ id: string }>(`select id from public.coupons where codigo = 'ADMIN5C'`);
    const p = await crearPedido(v, 2);
    await sql(`update public.orders set coupon_id = $2 where id = $1`, [p.id, cupon!.id]);
    await cambiar(p.numero, 'pagado', 'pendiente_pago');
    await cambiar(p.numero, 'preparando', 'pagado');
    expect(await stockDe(v.id)).toEqual({ stock: 4, stock_reservado: 0 });
    const [ventas] = await sql<{ n: number }>(`select ventas_count as n from public.products where id = $1`, [v.productId]);
    expect((await sql<{ n: number }>(`select usos_count as n from public.coupons where codigo = 'ADMIN5C'`))[0]!.n).toBe(1);

    expect(await cambiar(p.numero, 'cancelar', 'preparando')).toMatchObject({ ok: false, error: 'falta_nota' });
    expect(await stockDe(v.id)).toEqual({ stock: 4, stock_reservado: 0 });

    expect(await cambiar(p.numero, 'cancelar', 'preparando', { p_nota: 'No me queda el talle' })).toMatchObject({ ok: true, cambiado: true, estado: 'cancelado' });
    expect(await stockDe(v.id)).toEqual({ stock: 6, stock_reservado: 0 });
    expect((await sql<{ n: number }>(`select ventas_count as n from public.products where id = $1`, [v.productId]))[0]!.n).toBe(ventas!.n - 2);
    expect((await sql<{ n: number }>(`select usos_count as n from public.coupons where codigo = 'ADMIN5C'`))[0]!.n).toBe(0);
    // Idempotente: no devuelve el stock dos veces.
    expect(await cambiar(p.numero, 'cancelar', 'preparando', { p_nota: 'otra vez' })).toMatchObject({ ok: true, cambiado: false });
    expect(await stockDe(v.id)).toEqual({ stock: 6, stock_reservado: 0 });

    const ev = (await eventos(p.id)).slice(-2);
    expect(ev[0]).toEqual({ estado: 'cancelado', nota: 'Cancelado por la tienda (ya estaba pagado; el stock volvió): No me queda el talle', actor: 'admin' });
    expect(ev[1]!.nota).toMatch(/^ALERTA reembolso: falta devolverle \$ [\d.]+ a la clienta por transferencia\./);
    const detalle = await comoAdmin('admin_pedido', { p_numero: p.numero });
    expect(detalle['pedido']).toMatchObject({ estado: 'cancelado', para_revisar: true, reactivable: false });
    expect((detalle['alertas'] as Fila[]).map((a) => a['vigente'])).toEqual([true]);

    // Marcar como revisado (ya se devolvió la plata): sale de "para revisar".
    expect(await comoAdmin('admin_marcar_revisado', { p_numero: p.numero, p_nota: 'Reembolsado por transferencia' })).toEqual({ ok: true, cambiado: true });
    expect(await comoAdmin('admin_marcar_revisado', { p_numero: p.numero })).toEqual({ ok: true, cambiado: false });
    const otra = await comoAdmin('admin_pedido', { p_numero: p.numero });
    expect(otra['pedido']).toMatchObject({ para_revisar: false });
    expect((otra['alertas'] as Fila[]).map((a) => a['vigente'])).toEqual([false]);
    expect((await eventos(p.id)).at(-1)).toEqual({ estado: 'cancelado', nota: 'Revisado: Reembolsado por transferencia', actor: 'admin' });
  });
});

// ---------------------------------------------------------------------------
describe('reactivar y Mercado Pago', () => {
  async function vencer(id: string) {
    await sql(`update public.orders set reserva_vence_at = now() - interval '1 minute' where id = $1`, [id]);
    await sql(`select public.expirar_reservas()`);
    expect((await pedidoDb(id))['estado']).toBe('cancelado');
  }

  it('un vencido con stock vuelve a pendiente y reserva; sin stock (o con la variante archivada) explica qué falta y no cambia nada', async () => {
    const v = await variante('short-running', { stock: 2 });
    const p = await crearPedido(v, 2);
    await vencer(p.id);
    expect(await stockDe(v.id)).toEqual({ stock: 2, stock_reservado: 0 });
    expect((await comoAdmin('admin_pedido', { p_numero: p.numero }))['pedido']).toMatchObject({ reactivable: true });

    // Se vendió una unidad mientras tanto: no alcanza.
    await sql(`update public.product_variants set stock = 1 where id = $1`, [v.id]);
    const sinStock = await cambiar(p.numero, 'reactivar', 'cancelado');
    expect(sinStock).toMatchObject({ ok: false, error: 'sin_stock' });
    expect(sinStock['mensaje']).toMatch(/pide 2, hay 1/);
    expect((await pedidoDb(p.id))['estado']).toBe('cancelado');
    // Archivada: lo explica.
    await sql(`update public.product_variants set stock = 5, archivada_at = now() where id = $1`, [v.id]);
    expect((await cambiar(p.numero, 'reactivar', 'cancelado'))['mensaje']).toMatch(/variante archivada/);
    await sql(`update public.product_variants set archivada_at = null, stock = 2 where id = $1`, [v.id]);

    expect(await cambiar(p.numero, 'reactivar', 'cancelado', { p_nota: 'Me mandó el comprobante tarde' })).toMatchObject({ ok: true, cambiado: true, estado: 'pendiente_pago' });
    expect(await stockDe(v.id)).toEqual({ stock: 2, stock_reservado: 2 });
    const fila = await pedidoDb(p.id);
    expect(fila['vencido_at']).toBeNull();
    expect(new Date(fila['reserva_vence_at'] as string).getTime()).toBeGreaterThan(Date.now());
    expect((await eventos(p.id)).at(-1)).toEqual({
      estado: 'pendiente_pago',
      nota: 'Pedido reactivado: el pago llegó después del vencimiento: Me mandó el comprobante tarde',
      actor: 'admin',
    });
    // Doble toque: nada.
    expect(await cambiar(p.numero, 'reactivar', 'cancelado')).toMatchObject({ ok: true, cambiado: false });
    expect(await stockDe(v.id)).toEqual({ stock: 2, stock_reservado: 2 });
  });

  it('Mercado Pago: no se marca pagado a mano; un pago tardío acreditado sin stock se resuelve con "Reactivar" (queda pagado)', async () => {
    const v = await variante('chaqueta-rompevientos', { stock: 3 });
    const p = await crearPedido(v, 1, { metodo_pago: 'mercadopago' });
    expect(await cambiar(p.numero, 'pagado', 'pendiente_pago')).toMatchObject({ ok: false, error: 'mercadopago' });
    expect((await pedidoDb(p.id))['estado']).toBe('pendiente_pago');

    // La order venció sin pago y después se acreditó: aplicar_order_mp no encontró stock (pago_sin_stock).
    await sql(`update public.orders set mp_order_id = 'ORDTEST5C' where id = $1`, [p.id]);
    await llamarRpc(base.db, 'aplicar_order_mp', { p_order_id: p.id, p_mp: { id: 'ORDTEST5C', status: 'expired', status_detail: 'expired', external_reference: p.id } }, { rol: 'service_role' });
    expect((await pedidoDb(p.id))['estado']).toBe('cancelado');
    await sql(`update public.product_variants set stock = 0 where id = $1`, [v.id]);
    const total = (await pedidoDb(p.id))['total'] as number;
    const acreditado = {
      id: 'ORDTEST5C',
      status: 'processed',
      status_detail: 'accredited',
      external_reference: p.id,
      currency: 'UYU',
      total_centavos: String(total * 100),
      pagado_centavos: String(total * 100),
      acreditado_centavos: String(total * 100),
    };
    const aplicado = (await llamarRpc(base.db, 'aplicar_order_mp', { p_order_id: p.id, p_mp: acreditado }, { rol: 'service_role' })) as Fila;
    expect(aplicado).toMatchObject({ ok: true, accion: 'pago_sin_stock' });
    let detalle = await comoAdmin('admin_pedido', { p_numero: p.numero });
    expect(detalle['pedido']).toMatchObject({ mp_pago_tardio: true, reactivable: true, para_revisar: true, mp_estado: 'processed' });

    expect(await cambiar(p.numero, 'reactivar', 'cancelado')).toMatchObject({ ok: false, error: 'sin_stock' });
    await sql(`update public.product_variants set stock = 1 where id = $1`, [v.id]);
    expect(await cambiar(p.numero, 'reactivar', 'cancelado')).toMatchObject({ ok: true, cambiado: true, estado: 'pagado' });
    expect(await stockDe(v.id)).toEqual({ stock: 0, stock_reservado: 0 });
    detalle = await comoAdmin('admin_pedido', { p_numero: p.numero });
    expect(detalle['pedido']).toMatchObject({ estado: 'pagado', para_revisar: false });
    // Idempotente.
    expect(await cambiar(p.numero, 'reactivar', 'cancelado')).toMatchObject({ ok: true, cambiado: false, estado: 'pagado' });
  });

  it('Mercado Pago: un pago acreditado de un pedido que canceló la tienda (pago_cancelado) también se reactiva y queda pagado', async () => {
    const v = await variante('chaqueta-rompevientos', { stock: 3, indice: 1 });
    const p = await crearPedido(v, 1, { metodo_pago: 'mercadopago' });
    await sql(`update public.orders set mp_order_id = 'ORDTEST5D' where id = $1`, [p.id]);
    await cambiar(p.numero, 'cancelar', 'pendiente_pago');
    const total = (await pedidoDb(p.id))['total'] as number;
    const c = String(total * 100);
    await llamarRpc(base.db, 'aplicar_order_mp', {
      p_order_id: p.id,
      p_mp: { id: 'ORDTEST5D', status: 'processed', status_detail: 'accredited', external_reference: p.id, currency: 'UYU', total_centavos: c, pagado_centavos: c, acreditado_centavos: c },
    }, { rol: 'service_role' });
    expect((await pedidoDb(p.id))['vencido_at']).toBeNull();
    expect(await cambiar(p.numero, 'reactivar', 'cancelado')).toMatchObject({ ok: true, estado: 'pagado' });
    expect(await stockDe(v.id)).toEqual({ stock: 2, stock_reservado: 0 });
  });
});

// ---------------------------------------------------------------------------
describe('listado, detalle, notas y para revisar', () => {
  it('pestañas con contadores, filtros, búsqueda y páginas', async () => {
    const v = await variante('top-espalda-abierta', { stock: 20 });
    const a = await crearPedido(v, 1, { nombre: 'Lucía Fernández', metodo_pago: 'efectivo' });
    const b = await crearPedido(v, 1, { nombre: 'Martina Gómez' });
    await sql(`update public.orders set comprobantes = array['pedidos/' || numero || '/0f8fad5b-d9cb-469f-a165-70394a6f0001.pdf'],
                                       comprobante_path = 'pedidos/' || numero || '/0f8fad5b-d9cb-469f-a165-70394a6f0001.pdf' where id = $1`, [b.id]);
    await cambiar(a.numero, 'pagado', 'pendiente_pago');

    const listar = (args: Record<string, unknown>) => comoAdmin('admin_listar_pedidos', args);
    const todos = await listar({ p_vista: 'todos', p_por_pagina: 100 });
    const contadores = todos['contadores'] as Record<string, number>;
    expect(contadores['todos']).toBe(todos['total']);
    const [conteo] = await sql<Fila>(
      `select count(*) filter (where estado = 'pendiente_pago')::int as pendientes,
              count(*) filter (where estado in ('pagado', 'preparando'))::int as preparar,
              count(*) filter (where estado = 'enviado')::int as enviados from public.orders`,
    );
    expect(contadores).toMatchObject(conteo!);

    const pendientes = await listar({ p_vista: 'pendientes', p_por_pagina: 100 });
    const numeros = (pendientes['pedidos'] as Fila[]).map((x) => x['numero']);
    expect(numeros).toContain(b.numero);
    expect(numeros).not.toContain(a.numero);
    expect([...numeros].sort((x, y) => (y as number) - (x as number))).toEqual(numeros);
    const tarjeta = (pendientes['pedidos'] as Fila[]).find((x) => x['numero'] === b.numero)!;
    expect(tarjeta).toMatchObject({ nombre: 'Martina Gómez', con_comprobante: true, estado: 'pendiente_pago', metodo_pago: 'transferencia', unidades: 1 });
    expect(tarjeta['reserva_vence_at']).not.toBeNull();

    expect(((await listar({ p_vista: 'preparar', p_por_pagina: 100 }))['pedidos'] as Fila[]).map((x) => x['numero'])).toContain(a.numero);
    // Búsqueda por número (SG-…), nombre (sin importar mayúsculas), email y teléfono (como lo escribe la admin).
    const buscar = async (q: string, extra: Record<string, unknown> = {}) =>
      ((await listar({ p_vista: 'todos', p_busqueda: q, ...extra }))['pedidos'] as Fila[]).map((x) => x['numero']);
    expect(await buscar(`SG-${String(b.numero).padStart(6, '0')}`)).toEqual([b.numero]);
    expect(await buscar('lucía fern')).toEqual([a.numero]);
    const fila = await pedidoDb(b.id);
    expect(await buscar(fila['email'] as string)).toEqual([b.numero]);
    expect(await buscar(`0${(fila['telefono'] as string).slice(3)}`)).toEqual([b.numero]);
    expect(await buscar('100%_x')).toEqual([]);
    // Filtros
    expect(await buscar('Martina', { p_comprobante: false })).toEqual([]);
    expect(await buscar('Martina', { p_comprobante: true, p_metodo: 'transferencia', p_estado: 'pendiente_pago' })).toEqual([b.numero]);
    expect(await buscar('Lucía', { p_metodo: 'transferencia' })).toEqual([]);
    expect(await buscar('Lucía', { p_desde: '2000-01-01', p_hasta: '2000-01-02' })).toEqual([]);
    // Páginas
    const pagina1 = await listar({ p_vista: 'todos', p_por_pagina: 2, p_pagina: 1 });
    const pagina2 = await listar({ p_vista: 'todos', p_por_pagina: 2, p_pagina: 2 });
    expect((pagina1['pedidos'] as Fila[]).length).toBe(2);
    expect((pagina1['pedidos'] as Fila[]).map((x) => x['id'])).not.toEqual((pagina2['pedidos'] as Fila[]).map((x) => x['id']));
    // Parámetros inválidos
    expect(await codigoDe(listar({ p_vista: 'otra' }))).toBe('22023');
    expect(await codigoDe(listar({ p_por_pagina: 101 }))).toBe('22023');
    expect(await codigoDe(listar({ p_desde: '2026-02-01', p_hasta: '2026-01-01' }))).toBe('22023');
  });

  it('detalle: snapshot de ítems, totales, comprobantes sin paths, historial y alertas; null si no existe', async () => {
    const v = await variante('top-espalda-abierta', { stock: 20, indice: 1 });
    const p = await crearPedido(v, 2, { notas_cliente: 'Timbre 2' });
    const paths = [1, 2].map((n) => `pedidos/${String(p.numero)}/0f8fad5b-d9cb-469f-a165-70394a6f000${String(n)}.${n === 1 ? 'jpg' : 'pdf'}`);
    await sql(`update public.orders set comprobantes = $2, comprobante_path = $3 where id = $1`, [p.id, paths, paths[1]]);
    const d = await comoAdmin('admin_pedido', { p_numero: p.numero });
    expect(d['pedido']).toMatchObject({ numero: p.numero, estado: 'pendiente_pago', notas_cliente: 'Timbre 2', metodo_pago: 'transferencia', mp_pago_tardio: false, reactivable: false });
    expect(d['items']).toEqual([expect.objectContaining({ cantidad: 2, precio_unitario: v.precio, subtotal: v.precio * 2, variant_id: v.id, disponible: 18, archivada: false })]);
    expect(d['comprobantes']).toEqual([
      { indice: 1, extension: 'jpg', vigente: false },
      { indice: 2, extension: 'pdf', vigente: true },
    ]);
    expect(JSON.stringify(d)).not.toContain(paths[0]);
    expect((d['eventos'] as Fila[]).length).toBeGreaterThan(0);
    expect(await comoAdmin('admin_pedido', { p_numero: 999_999 })).toBeNull();

    // El path de cada comprobante, solo para la admin (para firmarlo).
    expect(await comoAdmin('admin_comprobante', { p_numero: p.numero, p_indice: 1 })).toBe(paths[0]);
    expect(await comoAdmin('admin_comprobante', { p_numero: p.numero, p_indice: 3 })).toBeNull();
    expect(await codigoDe(llamarRpc(base.db, 'admin_comprobante', { p_numero: p.numero, p_indice: 1 }, { rol: 'authenticated', claims: claims(clienta) }))).toBe('42501');
  });

  it('notas internas: guarda, no repite el evento si no cambió y se pueden borrar', async () => {
    const v = await variante('top-espalda-abierta', { stock: 20, indice: 2 });
    const p = await crearPedido(v);
    expect(await comoAdmin('admin_nota_pedido', { p_numero: p.numero, p_nota: '  Quiere bolsa de regalo  ' })).toEqual({ ok: true, cambiado: true });
    expect(await comoAdmin('admin_nota_pedido', { p_numero: p.numero, p_nota: 'Quiere bolsa de regalo' })).toEqual({ ok: true, cambiado: false });
    expect((await pedidoDb(p.id))['notas_admin']).toBe('Quiere bolsa de regalo');
    expect(await comoAdmin('admin_nota_pedido', { p_numero: p.numero, p_nota: '' })).toEqual({ ok: true, cambiado: true });
    expect((await pedidoDb(p.id))['notas_admin']).toBeNull();
    expect((await eventos(p.id)).slice(-2).map((e) => e.nota)).toEqual(['Nota interna: Quiere bolsa de regalo', 'Nota interna borrada']);
    expect(await codigoDe(comoAdmin('admin_nota_pedido', { p_numero: p.numero, p_nota: 'x'.repeat(2001) }))).toBe('22023');
  });

  it('para revisar: marcar revisado lo saca del resumen y de la pestaña; una señal nueva lo vuelve a poner', async () => {
    const v = await variante('top-espalda-abierta', { stock: 20, indice: 3 });
    const p = await crearPedido(v);
    await sql(`update public.orders set para_revisar = true where id = $1`, [p.id]);
    await sql(`insert into public.order_events (order_id, estado, nota, actor) values ($1, 'pendiente_pago', 'revisar: muchos pendientes con este contacto', 'sistema')`, [p.id]);
    const enRevisar = async () => ((await comoAdmin('admin_listar_pedidos', { p_vista: 'revisar', p_por_pagina: 100 }))['pedidos'] as Fila[]).some((x) => x['id'] === p.id);
    const resumen = async () => ((await comoAdmin('admin_resumen'))['para_revisar'] as { cantidad: number }).cantidad;
    expect(await enRevisar()).toBe(true);
    const antes = await resumen();
    expect(await comoAdmin('admin_marcar_revisado', { p_numero: p.numero, p_nota: 'Es la misma clienta de siempre' })).toEqual({ ok: true, cambiado: true });
    expect(await enRevisar()).toBe(false);
    expect(await resumen()).toBe(antes - 1);
    // Una ALERTA posterior lo vuelve a poner.
    await sql(`insert into public.order_events (order_id, estado, nota, actor, created_at) values ($1, 'pendiente_pago', 'ALERTA Mercado Pago: algo', 'mp', now() + interval '1 second')`, [p.id]);
    expect(await enRevisar()).toBe(true);
  });
});

// ---------------------------------------------------------------------------
describe('comprobantes viejos', () => {
  it('desvincula, encola, la admin solo puede borrar de Storage lo encolado, y se confirma lo borrado', async () => {
    const v = await variante('campera-polar', { stock: 10 });
    const viejo = await crearPedido(v);
    const reciente = await crearPedido(v);
    const pathViejo = `pedidos/${String(viejo.numero)}/0f8fad5b-d9cb-469f-a165-70394a6f00aa.pdf`;
    const pathReciente = `pedidos/${String(reciente.numero)}/0f8fad5b-d9cb-469f-a165-70394a6f00bb.pdf`;
    await sql(`update public.orders set comprobantes = array[$2], comprobante_path = $2 where id = $1`, [viejo.id, pathViejo]);
    await sql(`update public.orders set comprobantes = array[$2], comprobante_path = $2 where id = $1`, [reciente.id, pathReciente]);
    await cambiar(viejo.numero, 'cancelar', 'pendiente_pago');
    await cambiar(reciente.numero, 'cancelar', 'pendiente_pago');
    await sql(`update public.order_events set created_at = now() - interval '31 days' where order_id = $1 and estado = 'cancelado'`, [viejo.id]);
    await sql(`insert into storage.objects (bucket_id, name) values ('comprobantes', $1), ('comprobantes', $2)`, [pathViejo, pathReciente]);

    expect(await codigoDe(comoAdmin('admin_limpiar_comprobantes', { p_dias: 7 }))).toBe('22023');
    const r = await comoAdmin('admin_limpiar_comprobantes', { p_dias: 30 });
    expect(r).toEqual({ paths: [pathViejo], pendientes: 1 });
    expect((await pedidoDb(viejo.id))['comprobantes']).toEqual([]);
    expect((await pedidoDb(reciente.id))['comprobantes']).toEqual([pathReciente]);

    // Política de Storage: la admin borra el encolado; el de un pedido reciente, no; una clienta, nada.
    const borrar = (sub: string, path: string) =>
      base.como({ tipo: 'authenticated', userId: sub }, async () =>
        (await base.db.query<{ name: string }>(`delete from storage.objects where bucket_id = 'comprobantes' and name = $1 returning name`, [path])).rows.length,
      );
    expect(await borrar(clienta, pathViejo)).toBe(0);
    expect(await borrar(admin, pathReciente)).toBe(0);
    expect(await borrar(admin, pathViejo)).toBe(1);

    // Si el servidor no confirmó (falló el borrado), la próxima vez lo vuelve a dar.
    expect(await comoAdmin('admin_limpiar_comprobantes', { p_dias: 30 })).toEqual({ paths: [pathViejo], pendientes: 1 });
    expect(await comoAdmin('admin_confirmar_comprobantes_borrados', { p_paths: [pathViejo] })).toEqual({ confirmados: 1, pendientes: 0 });
    expect(await comoAdmin('admin_limpiar_comprobantes', { p_dias: 30 })).toEqual({ paths: [], pendientes: 0 });
    const [intentos] = await sql<{ n: number }>(`select count(*)::int as n from public.comprobantes_por_borrar`);
    expect(intentos!.n).toBe(0);
  });

  it('storage: una clienta no ve los comprobantes (la URL firmada solo se puede pedir con la sesión de la admin)', async () => {
    await sql(`insert into storage.objects (bucket_id, name) values ('comprobantes', 'pedidos/9/zz.pdf')`);
    const ver = (sub: string) =>
      base.como({ tipo: 'authenticated', userId: sub }, async () =>
        (await base.db.query<{ name: string }>(`select name from storage.objects where bucket_id = 'comprobantes' and name = 'pedidos/9/zz.pdf'`)).rows.length,
      );
    expect(await ver(clienta)).toBe(0);
    expect(await ver(admin)).toBe(1);
    expect(await base.como({ tipo: 'anon' }, async () => (await base.db.query(`select 1 from storage.objects where bucket_id = 'comprobantes'`)).rows.length)).toBe(0);
  });
});
