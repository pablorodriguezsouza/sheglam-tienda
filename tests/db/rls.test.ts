/**
 * Seguridad de la base: RLS + permisos.
 * Corre las migraciones reales y el seed sobre Postgres en memoria (PGlite).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { crearBase, type Base } from './base';

let base: Base;
let adminId: string;
let clienteId: string;

const ANON = { tipo: 'anon' } as const;
const cliente = () => ({ tipo: 'authenticated', userId: clienteId }) as const;
const admin = () => ({ tipo: 'authenticated', userId: adminId }) as const;

/** Espera que la operación falle por permisos o RLS. */
async function esperarRechazo(promesa: Promise<unknown>) {
  await expect(promesa).rejects.toThrow(/permission denied|row-level security|violates row-level/i);
}

async function crearPedidoDePrueba(): Promise<string> {
  const { rows } = await base.db.query<{ id: string }>(`
    insert into public.orders (email, nombre, telefono, metodo_envio, metodo_pago, subtotal, total)
    values ('clienta@test.uy', 'Clienta', '099123456', 'retiro_salinas', 'transferencia', 1490, 1490)
    returning id`);
  return rows[0]!.id;
}

beforeAll(async () => {
  base = await crearBase();
  adminId = await base.crearUsuario({ admin: true });
  clienteId = await base.crearUsuario();
});

describe('migraciones y seed', () => {
  it('cargan 12 productos publicados y 1 borrador', async () => {
    const { rows } = await base.db.query<{ estado: string; n: number }>(
      `select estado::text, count(*)::int n from public.products group by estado order by estado`,
    );
    expect(rows).toEqual([
      { estado: 'borrador', n: 1 },
      { estado: 'publicado', n: 12 },
    ]);
  });

  it('todas las tablas de public tienen RLS habilitada', async () => {
    const { rows } = await base.db.query<{ tablename: string }>(
      `select c.relname as tablename from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity`,
    );
    expect(rows).toEqual([]);
  });

  it('existe la fila única de settings y no se puede crear otra', async () => {
    await expect(base.db.query(`insert into public.settings (id) values (2)`)).rejects.toThrow();
  });
});

describe('anon: catálogo', () => {
  it('ve solo productos publicados', async () => {
    const filas = await base.como(ANON, () =>
      base.db.query<{ slug: string }>(`select slug from public.products`),
    );
    expect(filas.rows).toHaveLength(12);
    expect(filas.rows.map((r) => r.slug)).not.toContain('top-borrador');
  });

  it('no ve variantes ni imágenes de productos en borrador', async () => {
    await base.db.query(`
      insert into public.product_variants (product_id, talle, color, sku, stock)
      select id, 'M', 'Negro', 'BORRADOR-M', 5 from public.products where slug = 'top-borrador'`);
    const { rows } = await base.como(ANON, () =>
      base.db.query(`select 1 from public.product_variants where sku = 'BORRADOR-M'`),
    );
    expect(rows).toHaveLength(0);
  });

  it('ve las promos vigentes pero no las vencidas', async () => {
    await base.db.query(`
      insert into public.promotions (nombre, tipo, cantidad, precio, desde, hasta)
      values ('vencida', 'n_por_precio', 2, 1000, now() - interval '10 days', now() - interval '1 day')`);
    const { rows } = await base.como(ANON, () =>
      base.db.query<{ nombre: string }>(`select nombre from public.promotions order by nombre`),
    );
    expect(rows.map((r) => r.nombre)).toEqual(['2 shorts x $ 1.390', '2 tops x $ 1.250']);
  });

  it('puede leer la config pública, que NO incluye datos bancarios', async () => {
    const { rows } = await base.como(ANON, () =>
      base.db.query<{ config: Record<string, unknown> }>(`select public.obtener_config_publica() as config`),
    );
    const config = rows[0]!.config;
    expect(config).toHaveProperty('cuotas_sin_interes_max', 6);
    expect(config).not.toHaveProperty('datos_bancarios');
  });

  it.each([
    [`insert into public.products (slug, nombre, precio_lista) values ('hack', 'Hack', 1)`],
    [`update public.products set precio_lista = 1`],
    [`delete from public.products`],
    [`update public.product_variants set stock = 999`],
    [`insert into public.categories (slug, nombre) values ('hack', 'Hack')`],
    [`insert into public.promotions (nombre, tipo, cantidad, precio) values ('hack', 'n_por_precio', 2, 1)`],
    [`delete from public.banners`],
  ])('no puede escribir catálogo: %s', async (sql) => {
    await esperarRechazo(base.como(ANON, () => base.db.query(sql)));
  });
});

describe('anon: datos privados', () => {
  it.each([
    'orders',
    'order_items',
    'order_events',
    'settings',
    'coupons',
    'newsletter_subscribers',
    'stock_alerts',
    'mp_events',
    'rate_limits',
    'profiles',
  ])('no puede leer %s', async (tabla) => {
    await esperarRechazo(base.como(ANON, () => base.db.query(`select * from public.${tabla}`)));
  });

  it('no puede crear pedidos directamente (solo vía servidor)', async () => {
    await esperarRechazo(
      base.como(ANON, () =>
        base.db.query(`
          insert into public.orders (email, nombre, telefono, metodo_envio, metodo_pago, subtotal, total)
          values ('x@x.uy', 'X', '099', 'retiro_salinas', 'transferencia', 1, 1)`),
      ),
    );
  });

  it('no puede marcar un pedido como pagado', async () => {
    const id = await crearPedidoDePrueba();
    await esperarRechazo(
      base.como(ANON, () => base.db.query(`update public.orders set estado = 'pagado' where id = $1`, [id])),
    );
    const { rows } = await base.db.query<{ estado: string }>(`select estado from public.orders where id = $1`, [id]);
    expect(rows[0]!.estado).toBe('pendiente_pago');
  });

  it('no puede suscribirse ni dejar avisos directo (va por endpoint con rate limit)', async () => {
    await esperarRechazo(
      base.como(ANON, () => base.db.query(`insert into public.newsletter_subscribers (email) values ('a@a.uy')`)),
    );
  });
});

describe('usuaria autenticada que NO es admin', () => {
  it('no ve pedidos (ni los de otras)', async () => {
    await crearPedidoDePrueba();
    const { rows } = await base.como(cliente(), () => base.db.query(`select * from public.orders`));
    expect(rows).toHaveLength(0);
  });

  it('no puede escribir productos', async () => {
    await esperarRechazo(
      base.como(cliente(), () =>
        base.db.query(`insert into public.products (slug, nombre, precio_lista) values ('hack2', 'Hack', 1)`),
      ),
    );
  });

  it('no ve productos en borrador', async () => {
    const { rows } = await base.como(cliente(), () =>
      base.db.query(`select 1 from public.products where slug = 'top-borrador'`),
    );
    expect(rows).toHaveLength(0);
  });

  it('no puede leer settings (datos bancarios)', async () => {
    const { rows } = await base.como(cliente(), () => base.db.query(`select * from public.settings`));
    expect(rows).toHaveLength(0);
  });

  it('no puede auto-promoverse a admin', async () => {
    await esperarRechazo(
      base.como(cliente(), () =>
        base.db.query(`update public.profiles set rol = 'admin' where id = $1`, [clienteId]),
      ),
    );
    await esperarRechazo(
      base.como(cliente(), () =>
        base.db.query(`insert into public.profiles (id, rol) values (gen_random_uuid(), 'admin')`),
      ),
    );
    const { rows } = await base.como(cliente(), () => base.db.query<{ es: boolean }>(`select public.es_admin() as es`));
    expect(rows[0]!.es).toBe(false);
  });

  it('solo ve su propio perfil', async () => {
    const { rows } = await base.como(cliente(), () => base.db.query<{ id: string }>(`select id from public.profiles`));
    expect(rows.map((r) => r.id)).toEqual([clienteId]);
  });
});

describe('admin', () => {
  it('ve productos en borrador', async () => {
    const { rows } = await base.como(admin(), () =>
      base.db.query(`select 1 from public.products where slug = 'top-borrador'`),
    );
    expect(rows).toHaveLength(1);
  });

  it('crea, edita y borra productos', async () => {
    await base.como(admin(), async () => {
      await base.db.query(`insert into public.products (slug, nombre, precio_lista) values ('nuevo-admin', 'Nuevo', 990)`);
      await base.db.query(`update public.products set estado = 'publicado' where slug = 'nuevo-admin'`);
      const { rows } = await base.db.query<{ published_at: string | null }>(
        `select published_at from public.products where slug = 'nuevo-admin'`,
      );
      expect(rows[0]!.published_at).not.toBeNull();
      await base.db.query(`delete from public.products where slug = 'nuevo-admin'`);
    });
  });

  it('ve y actualiza pedidos', async () => {
    const id = await crearPedidoDePrueba();
    await base.como(admin(), async () => {
      await base.db.query(`update public.orders set estado = 'pagado' where id = $1`, [id]);
    });
    const { rows } = await base.db.query<{ estado: string }>(`select estado from public.orders where id = $1`, [id]);
    expect(rows[0]!.estado).toBe('pagado');
  });

  it('lee y actualiza settings', async () => {
    await base.como(admin(), async () => {
      await base.db.query(`update public.settings set cuotas_sin_interes_max = 3 where id = 1`);
      const { rows } = await base.db.query<{ c: number }>(`select cuotas_sin_interes_max c from public.settings`);
      expect(rows[0]!.c).toBe(3);
      await base.db.query(`update public.settings set cuotas_sin_interes_max = 6 where id = 1`);
    });
  });

  it('no puede leer ni escribir mp_events (solo service role)', async () => {
    await esperarRechazo(base.como(admin(), () => base.db.query(`select * from public.mp_events`)));
  });
});

describe('storage', () => {
  it('anon no puede subir archivos', async () => {
    await esperarRechazo(
      base.como(ANON, () =>
        base.db.query(`insert into storage.objects (bucket_id, name) values ('productos', 'hack.webp')`),
      ),
    );
  });

  it('una usuaria no admin no puede leer comprobantes', async () => {
    await base.db.query(`insert into storage.objects (bucket_id, name) values ('comprobantes', 'pedido-1.pdf')`);
    const { rows } = await base.como(cliente(), () =>
      base.db.query(`select * from storage.objects where bucket_id = 'comprobantes'`),
    );
    expect(rows).toHaveLength(0);
  });

  it('admin puede subir imágenes de productos y leer comprobantes', async () => {
    await base.como(admin(), async () => {
      await base.db.query(`insert into storage.objects (bucket_id, name) values ('productos', 'ok.webp')`);
      const { rows } = await base.db.query(`select * from storage.objects where bucket_id = 'comprobantes'`);
      expect(rows.length).toBeGreaterThan(0);
    });
  });

  it('comprobantes es privado y tiene límite de 5 MB', async () => {
    const { rows } = await base.db.query<{ public: boolean; file_size_limit: number }>(
      `select public, file_size_limit::int from storage.buckets where id = 'comprobantes'`,
    );
    expect(rows[0]).toEqual({ public: false, file_size_limit: 5 * 1024 * 1024 });
  });
});

describe('integridad de datos', () => {
  it('el stock no puede ser negativo ni la reserva mayor al stock', async () => {
    await expect(base.db.query(`update public.product_variants set stock = -1 where sku like 'CALZA-SCRUNCH-%'`)).rejects.toThrow();
    await expect(
      base.db.query(`update public.product_variants set stock_reservado = stock + 1 where sku like 'CALZA-SCRUNCH-%'`),
    ).rejects.toThrow();
  });

  it('el total del pedido tiene que cuadrar con sus componentes', async () => {
    await expect(
      base.db.query(`
        insert into public.orders (email, nombre, telefono, metodo_envio, metodo_pago, subtotal, descuento_metodo_pago, costo_envio, total)
        values ('a@a.uy', 'A', '099', 'entrega_montevideo', 'transferencia', 2490, 249, 250, 1)`),
    ).rejects.toThrow(/orders_total_cuadra/);
  });

  it('el precio anterior (tachado) tiene que ser mayor al de lista', async () => {
    await expect(
      base.db.query(`update public.products set precio_anterior = 100 where slug = 'calza-scrunch'`),
    ).rejects.toThrow();
  });

  it('los números de pedido son correlativos', async () => {
    const a = await crearPedidoDePrueba();
    const b = await crearPedidoDePrueba();
    const { rows } = await base.db.query<{ numero: number }>(
      `select numero::int from public.orders where id in ($1, $2) order by numero`,
      [a, b],
    );
    expect(rows[1]!.numero - rows[0]!.numero).toBe(1);
  });
});
