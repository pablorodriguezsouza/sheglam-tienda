/**
 * Fase 5a: funciones del panel (supabase/migrations/20261127000001_admin.sql) — permisos y contenido del
 * resumen, con las migraciones reales en PGlite.
 */
import { beforeAll, describe, expect, it } from 'vitest';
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

const claims = (sub: string) => ({ sub, role: 'authenticated' });

async function codigoDe(promesa: Promise<unknown>): Promise<string | null> {
  try {
    await promesa;
    return null;
  } catch (error) {
    return error instanceof ErrorRpc ? error.codigo : 'otro';
  }
}

describe('permisos de las funciones del panel', () => {
  it('admin_yo y admin_resumen: solo authenticated; SECURITY DEFINER y search_path vacío; el helper, nadie', async () => {
    const firmas = ['admin_yo()', 'admin_resumen()', 'admin_resumen_en(timestamptz)'];
    for (const f of firmas) {
      const { rows } = await base.db.query<{
        anon: boolean;
        auth: boolean;
        servicio: boolean;
        publico: boolean;
        definer: boolean;
        config: string | null;
      }>(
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
      const esApi = f !== 'admin_resumen_en(timestamptz)';
      expect(rows[0], f).toEqual({ anon: false, auth: esApi, servicio: false, publico: false, definer: true, config: 'search_path=""' });
    }
  });

  it('anon no las puede ejecutar (42501)', async () => {
    expect(await codigoDe(llamarRpc(base.db, 'admin_yo', {}, { rol: 'anon' }))).toBe('42501');
    expect(await codigoDe(llamarRpc(base.db, 'admin_resumen', {}, { rol: 'anon' }))).toBe('42501');
  });

  it('service_role tampoco (el panel usa el JWT de la admin, no la service role)', async () => {
    expect(await codigoDe(llamarRpc(base.db, 'admin_resumen', {}, { rol: 'service_role' }))).toBe('42501');
  });

  it('authenticated que no es admin (o sin perfil) recibe 42501', async () => {
    expect(await codigoDe(llamarRpc(base.db, 'admin_yo', {}, { rol: 'authenticated', claims: claims(clienta) }))).toBe('42501');
    expect(await codigoDe(llamarRpc(base.db, 'admin_resumen', {}, { rol: 'authenticated', claims: claims(clienta) }))).toBe('42501');
    const sinPerfil = '00000000-0000-4000-8000-000000000001';
    expect(await codigoDe(llamarRpc(base.db, 'admin_resumen', {}, { rol: 'authenticated', claims: claims(sinPerfil) }))).toBe('42501');
    // Sin claims (authenticated sin sub) tampoco.
    expect(await codigoDe(llamarRpc(base.db, 'admin_yo', {}, { rol: 'authenticated' }))).toBe('42501');
  });

  it('la admin sí: admin_yo devuelve su id y email', async () => {
    const yo = await llamarRpc(base.db, 'admin_yo', {}, { rol: 'authenticated', claims: claims(admin) });
    const { rows } = await base.db.query<{ email: string }>(`select email from auth.users where id = $1`, [admin]);
    expect(yo).toEqual({ id: admin, email: rows[0]!.email });
  });

  it('authenticated no lee auth.users ni las sesiones del emulador de Auth', async () => {
    for (const tabla of ['auth.users', 'auth.sessions', 'auth.refresh_tokens']) {
      const { rows } = await base.db.query<{ puede: boolean }>(`select has_table_privilege('authenticated', $1, 'select') as puede`, [tabla]);
      expect(rows[0]!.puede, tabla).toBe(false);
    }
  });

  it('storage: la admin puede ver los objetos de los buckets públicos (para borrar/reemplazar fotos); una clienta no', async () => {
    await base.db.query(`insert into storage.objects (bucket_id, name) values ('productos', 'p/1.webp'), ('comprobantes', 'pedidos/1/a.pdf')`);
    const ver = (sub: string) =>
      base.como({ tipo: 'authenticated', userId: sub }, async () => (await base.db.query<{ name: string }>(`select name from storage.objects order by name`)).rows.map((r) => r.name));
    expect(await ver(admin)).toEqual(['p/1.webp', 'pedidos/1/a.pdf']);
    expect(await ver(clienta)).toEqual([]);
    await base.db.query(`delete from storage.objects`);
  });
});

describe('admin_resumen', () => {
  // Jueves 2026-11-26 10:00 en Montevideo (UTC-3) = 13:00 UTC. La semana empezó el lunes 23; el mes, el 1.
  const AHORA = '2026-11-26T13:00:00Z';

  async function pedido(opciones: {
    estado: string;
    total: number;
    paidAt?: string;
    createdAt?: string;
    comprobantes?: string[];
    paraRevisar?: boolean;
    metodo?: string;
  }): Promise<string> {
    const { rows } = await base.db.query<{ id: string }>(
      `insert into public.orders (email, nombre, telefono, metodo_envio, metodo_pago, subtotal, total, estado, paid_at,
                                  created_at, comprobantes, para_revisar)
       values ('a@test.uy', 'Clienta', '099123456', 'retiro_salinas', $1::public.metodo_pago, $2, $2,
               $3::public.estado_pedido, $4::timestamptz, coalesce($5::timestamptz, now()),
               (select coalesce(array_agg(x), '{}') from jsonb_array_elements_text($6::jsonb) as x), $7)
       returning id`,
      [
        opciones.metodo ?? 'transferencia',
        opciones.total,
        opciones.estado,
        opciones.paidAt ?? null,
        opciones.createdAt ?? null,
        JSON.stringify(opciones.comprobantes ?? []),
        opciones.paraRevisar ?? false,
      ],
    );
    return rows[0]!.id;
  }

  const resumenEn = async (ahora: string) =>
    (await base.db.query<{ r: Record<string, unknown> }>(`select public.admin_resumen_en($1::timestamptz) as r`, [ahora])).rows[0]!.r;

  beforeAll(async () => {
    await base.db.exec(`delete from public.order_events; delete from public.order_items; delete from public.orders;`);
    // Hoy (Montevideo): 00:30 local = 03:30 UTC.
    await pedido({ estado: 'pagado', total: 1000, paidAt: '2026-11-26T03:30:00Z' });
    // Ayer 23:30 local (= hoy 02:30 UTC): NO es de hoy, sí de la semana.
    await pedido({ estado: 'preparando', total: 2000, paidAt: '2026-11-26T02:30:00Z' });
    // Lunes 23 00:10 local: semana y mes.
    await pedido({ estado: 'entregado', total: 400, paidAt: '2026-11-23T03:10:00Z' });
    // Domingo 22 23:50 local: mes, no semana.
    await pedido({ estado: 'enviado', total: 300, paidAt: '2026-11-23T02:50:00Z' });
    // 31 de octubre 23:59 local (= 1/11 02:59 UTC): ni mes.
    await pedido({ estado: 'pagado', total: 50, paidAt: '2026-11-01T02:59:00Z' });
    // Pagado y después cancelado: no cuenta como venta.
    await pedido({ estado: 'cancelado', total: 9999, paidAt: '2026-11-26T04:00:00Z' });
    // Pendientes: uno con comprobante, otro para revisar.
    await pedido({ estado: 'pendiente_pago', total: 700, comprobantes: ['pedidos/1/a.pdf'] });
    const revisar = await pedido({ estado: 'pendiente_pago', total: 800 });
    await base.db.query(`insert into public.order_events (order_id, estado, nota, actor) values ($1, 'pendiente_pago', 'revisar: muchos pendientes con este contacto', 'sistema')`, [revisar]);
    // Cancelado con una ALERTA de Mercado Pago reciente: para revisar. Uno viejo: no.
    const alerta = await pedido({ estado: 'cancelado', total: 500, paraRevisar: true, metodo: 'mercadopago' });
    await base.db.query(`insert into public.order_events (order_id, estado, nota, actor, created_at) values ($1, 'cancelado', 'ALERTA URGENTE Mercado Pago: x', 'mp', '2026-11-25T12:00:00Z')`, [alerta]);
    const vieja = await pedido({ estado: 'cancelado', total: 500, paraRevisar: true });
    await base.db.query(`insert into public.order_events (order_id, estado, nota, actor, created_at) values ($1, 'cancelado', 'ALERTA Mercado Pago: y', 'mp', '2026-10-01T12:00:00Z')`, [vieja]);
    // Entregado marcado: ya no está para revisar.
    await pedido({ estado: 'entregado', total: 100, paraRevisar: true });
  });

  it('ventas de hoy, la semana y el mes en hora de Montevideo (solo los que siguen pagados)', async () => {
    const r = await resumenEn(AHORA);
    expect(r['ventas']).toEqual({
      hoy: { cantidad: 1, monto: 1000 },
      semana: { cantidad: 3, monto: 3400 },
      mes: { cantidad: 4, monto: 3700 },
    });
    expect(r['zona_horaria']).toBe('America/Montevideo');
    expect(r['desde']).toMatchObject({ hoy: expect.stringMatching(/^2026-11-26T03:00:00/), semana: expect.stringMatching(/^2026-11-23T03:00:00/), mes: expect.stringMatching(/^2026-11-01T03:00:00/) });
  });

  it('pendientes de pago (con comprobante), para preparar y para revisar', async () => {
    const r = await resumenEn(AHORA);
    expect(r['pendientes_pago']).toEqual({ cantidad: 2, con_comprobante: 1, monto: 1500 });
    // pagado (2: el de hoy y el de octubre) + preparando (1)
    expect(r['para_preparar']).toEqual({ cantidad: 2, preparando: 1 });
    // el pendiente con evento 'revisar: …' + el cancelado con ALERTA reciente (no el de la alerta vieja ni el entregado)
    expect(r['para_revisar']).toEqual({ cantidad: 2 });
  });

  it('últimos 10 pedidos, del más nuevo al más viejo, sin datos de más', async () => {
    const r = await resumenEn(AHORA);
    const ultimos = r['ultimos_pedidos'] as Record<string, unknown>[];
    expect(ultimos).toHaveLength(10);
    const numeros = ultimos.map((p) => p['numero'] as number);
    expect([...numeros].sort((a, b) => b - a)).toEqual(numeros);
    expect(Object.keys(ultimos[0]!).sort()).toEqual(
      ['con_comprobante', 'created_at', 'estado', 'id', 'metodo_pago', 'nombre', 'numero', 'para_revisar', 'total'].sort(),
    );
  });

  it('stock bajo: disponible (stock - reservado) <= settings.stock_bajo_umbral, sin archivados', async () => {
    const { rows: variantes } = await base.db.query<{ id: string; product_id: string }>(
      `select v.id, v.product_id from public.product_variants v order by v.sku limit 3`,
    );
    const [a, b, c] = variantes as [{ id: string; product_id: string }, { id: string; product_id: string }, { id: string; product_id: string }];
    await base.db.query(`update public.product_variants set stock = 100, stock_reservado = 0`);
    await base.db.query(`update public.settings set stock_bajo_umbral = 2 where id = 1`);
    await base.db.query(`update public.product_variants set stock = 5, stock_reservado = 3 where id = $1`, [a.id]); // disponible 2
    await base.db.query(`update public.product_variants set stock = 0, stock_reservado = 0 where id = $1`, [b.id]); // agotada
    await base.db.query(`update public.product_variants set stock = 3, stock_reservado = 0 where id = $1`, [c.id]); // 3: no
    let r = await resumenEn(AHORA);
    const stock = r['stock_bajo'] as { umbral: number; cantidad: number; variantes: { variante_id: string; disponible: number }[] };
    expect(stock.umbral).toBe(2);
    expect(stock.cantidad).toBe(2);
    expect(stock.variantes.map((v) => [v.variante_id, v.disponible])).toEqual([
      [b.id, 0],
      [a.id, 2],
    ]);
    // Un producto archivado no aparece.
    await base.db.query(`update public.products set estado = 'archivado' where id = $1`, [b.product_id]);
    r = await resumenEn(AHORA);
    expect((r['stock_bajo'] as { variantes: { variante_id: string }[] }).variantes.map((v) => v.variante_id)).not.toContain(b.id);
    await base.db.query(`update public.products set estado = 'publicado' where id = $1`, [b.product_id]);
  });

  it('incluye estado_cron() (sin pg_cron: el aviso claro)', async () => {
    const r = await resumenEn(AHORA);
    expect(r['cron']).toMatchObject({ ok: false, pg_cron_instalado: false, mensaje: expect.stringMatching(/pg_cron no está instalado/) });
  });

  it('admin_resumen() como la admin (con su JWT) devuelve lo mismo que el helper con now()', async () => {
    const r = (await llamarRpc(base.db, 'admin_resumen', {}, { rol: 'authenticated', claims: claims(admin) })) as Record<string, unknown>;
    expect(Object.keys(r).sort()).toEqual(
      ['cron', 'desde', 'generado_at', 'para_preparar', 'para_revisar', 'pendientes_pago', 'stock_bajo', 'ultimos_pedidos', 'ventas', 'zona_horaria'].sort(),
    );
    expect(r['pendientes_pago']).toEqual({ cantidad: 2, con_comprobante: 1, monto: 1500 });
  });

  it('sin fecha: 22023', async () => {
    await expect(base.db.query(`select public.admin_resumen_en(null)`)).rejects.toMatchObject({ code: '22023' });
  });
});
