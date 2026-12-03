/**
 * Fase 6b (supabase/migrations/20261130000001_clientas.sql) con las migraciones y el seed reales en PGlite:
 * permisos (anon no lee las tablas ni llama nada; RPCs admin solo con es_admin), newsletter con doble opt-in y
 * presupuestos por buzón / subtope / cuota, avisos de stock (encolado al volver el stock por cualquier camino,
 * UNA notificación por alta, reintentos, bajas), seguimiento de pedido (lo mínimo, la misma respuesta si no
 * coincide), la sección del panel y la limpieza. Más la integración con src/lib/clientas (firmas + SQL).
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_AVISOS_STOCK_POR_EMAIL_POR_DEFECTO,
  MAX_CONFIRMACIONES_NEWSLETTER_DIA,
  MAX_EMAILS_SUSCRIPCIONES_DIA_POR_DEFECTO,
  NIVELES_IP,
} from '../../src/lib/checkout/limites';
import { enviarAvisosStock, procesarAvisoStock } from '../../src/lib/clientas/avisos-stock';
import type { DepsClientas } from '../../src/lib/clientas/comun';
import { procesarBajaNewsletter, procesarConfirmacion, procesarSuscripcion } from '../../src/lib/clientas/newsletter';
import { repositorioClientasDesdeRpc } from '../../src/lib/clientas/repositorio';
import type { MensajeEmail } from '../../src/lib/email/resend';
import type { ItemPedidoNuevo, PedidoNuevo } from '../../src/lib/pedidos/repositorio';
import { crearBase, type Base } from './base';
import { SECRETO_TEST, crearRepositorioPglite } from './repositorio-pglite';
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
const sql = async <T = Fila>(texto: string, params: unknown[] = []) => (await base.db.query<T>(texto, params)).rows;
const servicio = (fn: string, args: Record<string, unknown> = {}) => llamarRpc(base.db, fn, args, { rol: 'service_role' }) as Promise<Fila>;
const comoAdmin = (fn: string, args: Record<string, unknown> = {}) =>
  llamarRpc(base.db, fn, args, { rol: 'authenticated', claims: { sub: admin, role: 'authenticated' } }) as Promise<Fila>;

async function codigoDe(promesa: Promise<unknown>): Promise<string | null> {
  try {
    await promesa;
    return null;
  } catch (error) {
    return error instanceof ErrorRpc ? error.codigo : 'otro';
  }
}

const suscribir = (email: string, origen = 'footer') =>
  servicio('suscribir_newsletter', {
    p_email: email,
    p_origen: origen,
    p_version: '2026-11',
    p_intervalo_segundos: 600,
    p_max_por_destinatario_dia: MAX_CONFIRMACIONES_NEWSLETTER_DIA,
  });

/** confirmar_newsletter con lo que firma el link de esa alta: el id y el consentimiento que devolvió suscribir. */
const confirmar = (alta: Fila) => servicio('confirmar_newsletter', { p_id: alta['id'], p_consentimiento: alta['consentimiento'] });

/**
 * PGlite mide now() en milisegundos y dos llamadas seguidas suelen caer en el mismo instante (en Postgres son
 * microsegundos, y una re-alta llega minutos después de la baja). Un empate entre la baja y la re-alta no
 * reactiva (lado seguro), así que los tests que necesitan "después" dejan pasar unos milisegundos.
 */
const unInstante = () => new Promise((listo) => setTimeout(listo, 15));

/** Pasado el intervalo entre confirmaciones al mismo buzón (para que la re-alta mande el email). */
const pasadoElIntervalo = (id: unknown) =>
  sql(`update public.newsletter_subscribers set confirmacion_enviada_at = now() - interval '1 hour' where id = $1`, [id]);

/** Una variante de un producto publicado con el stock disponible pedido (sin reservas). */
async function variante(disponible: number, indice = 0): Promise<{ id: string; slug: string; productId: string; precio: number }> {
  const [fila] = await sql<{ id: string; slug: string; product_id: string; precio: number }>(
    `select v.id, p.slug, p.id as product_id, p.precio_lista as precio
     from public.product_variants v join public.products p on p.id = v.product_id
     where p.estado = 'publicado' and v.archivada_at is null order by p.slug, v.sku offset $1 limit 1`,
    [indice],
  );
  await sql(`update public.product_variants set stock = $2, stock_reservado = 0 where id = $1`, [fila!.id, disponible]);
  return { id: fila!.id, slug: fila!.slug, productId: fila!.product_id, precio: fila!.precio };
}

async function aviso(varianteId: string, email: string) {
  return sql<{ encolado_at: string | null; notificado_at: string | null; baja_at: string | null; intentos: number }>(
    `select encolado_at, notificado_at, baja_at, intentos from public.stock_alerts where variant_id = $1 and email = $2`,
    [varianteId, email],
  ).then((f) => f[0]);
}

beforeEach(async () => {
  // Cada test arranca con la cuota del día vacía y los topes de fábrica.
  await sql(`delete from public.emails_dia`);
  await sql(`update public.settings set max_emails_suscripciones_dia = 30, max_avisos_stock_por_email = 10, max_emails_dia = 90 where id = 1`);
});

// ---------------------------------------------------------------------------
describe('permisos', () => {
  it('anon no lee ni escribe las tablas de clientas', async () => {
    for (const tabla of ['newsletter_subscribers', 'stock_alerts']) {
      await expect(base.como({ tipo: 'anon' }, () => base.db.query(`select * from public.${tabla}`))).rejects.toThrow(/permission denied/i);
      await expect(base.como({ tipo: 'anon' }, () => base.db.query(`insert into public.${tabla} (email) values ('x@y.uy')`))).rejects.toThrow(
        /permission denied/i,
      );
    }
  });

  it('una usuaria sin rol no ve ninguna fila', async () => {
    await suscribir('visible-solo-admin@test.uy');
    const filas = await base.como({ tipo: 'authenticated', userId: clienta }, () => base.db.query(`select * from public.newsletter_subscribers`));
    expect(filas.rows).toEqual([]);
  });

  it('las funciones del servidor son solo de la service role; las admin_*, solo de la admin', async () => {
    const delServidor: [string, Record<string, unknown>][] = [
      ['suscribir_newsletter', { p_email: 'a@b.uy', p_origen: 'footer', p_version: 'v', p_intervalo_segundos: 1, p_max_por_destinatario_dia: 1 }],
      ['confirmar_newsletter', { p_id: '00000000-0000-0000-0000-000000000000', p_consentimiento: 1 }],
      ['baja_newsletter', { p_id: '00000000-0000-0000-0000-000000000000', p_origen: 'link' }],
      ['crear_aviso_stock', { p_variant_id: '00000000-0000-0000-0000-000000000000', p_email: 'a@b.uy' }],
      ['reclamar_avisos_stock', { p_limite: 1 }],
      ['devolver_aviso_stock', { p_id: '00000000-0000-0000-0000-000000000000' }],
      ['baja_avisos_stock', { p_id: '00000000-0000-0000-0000-000000000000' }],
      ['seguimiento_pedido', { p_numero: 1, p_email: 'a@b.uy' }],
      ['limpiar_datos_clientas', {}],
    ];
    for (const [fn, args] of delServidor) {
      expect(await codigoDe(llamarRpc(base.db, fn, args, { rol: 'anon' })), fn).toBe('42501');
      expect(await codigoDe(llamarRpc(base.db, fn, args, { rol: 'authenticated', claims: { sub: admin } })), fn).toBe('42501');
    }
    const delPanel: [string, Record<string, unknown>][] = [
      ['admin_clientas', {}],
      ['admin_listar_suscriptoras', { p_estado: 'activas', p_pagina: 1, p_por_pagina: 10 }],
      ['admin_exportar_suscriptoras', {}],
      ['admin_baja_suscriptora', { p_id: '00000000-0000-0000-0000-000000000000' }],
      ['admin_guardar_ajustes_clientas', { p_max_emails_suscripciones_dia: 1, p_max_avisos_stock_por_email: 1, p_version: new Date().toISOString() }],
    ];
    for (const [fn, args] of delPanel) {
      expect(await codigoDe(llamarRpc(base.db, fn, args, { rol: 'anon' })), fn).toBe('42501');
      expect(await codigoDe(llamarRpc(base.db, fn, args, { rol: 'authenticated', claims: { sub: clienta } })), fn).toBe('42501');
      expect(await codigoDe(llamarRpc(base.db, fn, args, { rol: 'service_role' })), fn).toBe('42501');
    }
    // Helpers internos: nadie.
    for (const [fn, args] of [
      ['reservar_email_suscripcion', {}],
      ['email_clienta_valido', { p_email: 'a@b.uy' }],
    ] as const) {
      expect(await codigoDe(llamarRpc(base.db, fn, args, { rol: 'service_role' })), fn).toBe('42501');
    }
  });

  it('los topes de fábrica coinciden con src/lib/checkout/limites.ts', async () => {
    const [d] = await sql<{ a: string; b: string }>(
      `select column_default as a, (select column_default from information_schema.columns where table_name = 'settings' and column_name = 'max_avisos_stock_por_email') as b
       from information_schema.columns where table_name = 'settings' and column_name = 'max_emails_suscripciones_dia'`,
    );
    expect(Number(d!.a)).toBe(MAX_EMAILS_SUSCRIPCIONES_DIA_POR_DEFECTO);
    expect(Number(d!.b)).toBe(MAX_AVISOS_STOCK_POR_EMAIL_POR_DEFECTO);
  });
});

// ---------------------------------------------------------------------------
describe('newsletter (doble opt-in)', () => {
  it('alta: pendiente con fecha, origen y versión del consentimiento; reserva la confirmación en la cuota', async () => {
    const r = await suscribir('ana@test.uy', 'inicio');
    expect(r).toMatchObject({ enviar: true, motivo: 'enviar', alerta_cuota: false });
    const [fila] = await sql(`select * from public.newsletter_subscribers where id = $1`, [r['id']]);
    expect(fila).toMatchObject({ email: 'ana@test.uy', consentimiento_origen: 'inicio', consentimiento_version: '2026-11', confirmado_at: null, baja_at: null });
    expect(fila!['consentimiento_at']).not.toBeNull();
    const [dia] = await sql<{ enviados: number; suscripciones: number }>(`select enviados, suscripciones from public.emails_dia`);
    expect(dia).toEqual({ enviados: 1, suscripciones: 1 });
  });

  it('presupuesto por buzón: intervalo y tope de 24 h sumando las variantes (+etiqueta, puntos de Gmail)', async () => {
    const primera = await suscribir('flor.ramos@gmail.com');
    expect(primera['enviar']).toBe(true);
    expect(await suscribir('flor.ramos@gmail.com')).toMatchObject({ enviar: false, motivo: 'intervalo', id: primera['id'] });
    // Otra dirección del mismo buzón: mismo intervalo.
    expect(await suscribir('florramos+promo@gmail.com')).toMatchObject({ enviar: false, motivo: 'intervalo' });
    // Pasado el intervalo, hasta MAX por día entre todas.
    let enviados = 1;
    for (const email of ['f.lorramos@gmail.com', 'flo.rramos@gmail.com', 'flor.r.amos@gmail.com']) {
      await sql(`update public.newsletter_subscribers set confirmacion_enviada_at = now() - interval '1 hour' where email_normalizado = 'florramos@gmail.com'`);
      const r = await suscribir(email);
      if (r['enviar']) enviados += 1;
      else expect(r['motivo']).toBe('destinatario');
    }
    expect(enviados).toBe(MAX_CONFIRMACIONES_NEWSLETTER_DIA);
  });

  it('confirmar, volver a anotarse (no manda nada) y baja', async () => {
    const r = await suscribir('bea@test.uy');
    const id = r['id'] as string;
    // El consentimiento (consentimiento_at en µs) es lo que firma el link de confirmación.
    expect(Number.isSafeInteger(r['consentimiento'])).toBe(true);
    expect(await confirmar(r)).toEqual({ ok: true, estado: 'confirmada' });
    expect(await confirmar(r)).toEqual({ ok: true, estado: 'ya_confirmada' });
    expect(await suscribir('BEA@test.uy'.toLowerCase())).toMatchObject({ enviar: false, motivo: 'activa', id });

    expect(await servicio('baja_newsletter', { p_id: id, p_origen: 'link' })).toEqual({ ok: true, estado: 'baja' });
    expect(await servicio('baja_newsletter', { p_id: id, p_origen: 'un_clic' })).toEqual({ ok: true, estado: 'ya_baja' });
    // Un link de confirmación viejo no revive una baja.
    expect(await confirmar(r)).toEqual({ ok: false, estado: 'baja' });
    const [baja] = await sql(`select baja_origen, confirmado_at from public.newsletter_subscribers where id = $1`, [id]);
    expect(baja!['baja_origen']).toBe('link');
    expect(await servicio('confirmar_newsletter', { p_id: '00000000-0000-0000-0000-000000000000', p_consentimiento: 1 })).toEqual({ ok: false, estado: 'no_existe' });
    for (const malo of [null, 0, -5]) {
      expect(await codigoDe(servicio('confirmar_newsletter', { p_id: id, p_consentimiento: malo })), String(malo)).toBe('22023');
    }
  });

  it('re-alta tras una baja: NO borra la baja; registra el consentimiento nuevo y manda otra confirmación', async () => {
    const alta = await suscribir('realta@test.uy', 'inicio');
    const id = alta['id'] as string;
    await confirmar(alta);
    await servicio('baja_newsletter', { p_id: id, p_origen: 'un_clic' });
    const estado = async () =>
      (
        await sql(
          `select baja_at::text as baja_at, baja_origen, confirmado_at::text as confirmado_at, consentimiento_origen,
                  consentimiento_at > baja_at as consentimiento_posterior
           from public.newsletter_subscribers where id = $1`,
          [id],
        )
      )[0]!;
    const antes = await estado();
    expect(antes).toMatchObject({ baja_origen: 'un_clic', consentimiento_origen: 'inicio', consentimiento_posterior: false });

    // Cualquiera que sepa el email la vuelve a anotar: para el servidor es igual que un alta nueva (manda la
    // confirmación y la respuesta al público no cambia).
    await unInstante();
    await pasadoElIntervalo(id);
    const realta = await suscribir('realta@test.uy', 'pagina');
    expect(realta).toEqual({ enviar: true, motivo: 'enviar', id, consentimiento: expect.any(Number), alerta_cuota: false });
    expect(Object.keys(realta).sort()).toEqual(Object.keys(await suscribir('realta-nueva@test.uy')).sort());
    expect(Number(realta['consentimiento'])).toBeGreaterThan(Number(alta['consentimiento']));

    // La baja sigue: misma fecha y origen, confirmado_at intacto; el consentimiento nuevo queda pendiente.
    expect(await estado()).toEqual({
      baja_at: antes['baja_at'],
      baja_origen: 'un_clic',
      confirmado_at: antes['confirmado_at'],
      consentimiento_origen: 'pagina',
      consentimiento_posterior: true,
    });
    // Sigue contando como baja: ni activa ni pendiente, y fuera del CSV.
    const bajas = await comoAdmin('admin_listar_suscriptoras', { p_estado: 'bajas', p_pagina: 1, p_por_pagina: 100 });
    expect((bajas['filas'] as Fila[]).map((f) => f['email'])).toContain('realta@test.uy');
    for (const p_estado of ['activas', 'pendientes']) {
      const otras = await comoAdmin('admin_listar_suscriptoras', { p_estado, p_pagina: 1, p_por_pagina: 100 });
      expect((otras['filas'] as Fila[]).map((f) => f['email']), p_estado).not.toContain('realta@test.uy');
    }
    expect(((await comoAdmin('admin_exportar_suscriptoras')) as unknown as Fila[]).map((f) => f['email'])).not.toContain('realta@test.uy');

    // Otra re-alta dentro del intervalo: no manda nada y la baja sigue igual.
    expect(await suscribir('realta@test.uy')).toMatchObject({ enviar: false, motivo: 'intervalo', id });
    expect(await estado()).toMatchObject({ baja_at: antes['baja_at'], baja_origen: 'un_clic' });
  });

  it('confirmación posterior: el link de la re-alta (consentimiento posterior a la baja) la levanta', async () => {
    const alta = await suscribir('vuelve@test.uy');
    const id = alta['id'] as string;
    await confirmar(alta);
    await servicio('baja_newsletter', { p_id: id, p_origen: 'link' });
    await unInstante();
    await pasadoElIntervalo(id);
    const realta = await suscribir('vuelve@test.uy', 'inicio');

    expect(await confirmar(realta)).toEqual({ ok: true, estado: 'confirmada' });
    const [fila] = await sql(
      `select baja_at, baja_origen, confirmado_at is not null as confirmada, consentimiento_origen
       from public.newsletter_subscribers where id = $1`,
      [id],
    );
    expect(fila).toEqual({ baja_at: null, baja_origen: null, confirmada: true, consentimiento_origen: 'inicio' });
    expect(await confirmar(realta)).toEqual({ ok: true, estado: 'ya_confirmada' });
    // Activa otra vez: anotarse de nuevo no manda nada.
    expect(await suscribir('vuelve@test.uy')).toMatchObject({ enviar: false, motivo: 'activa', id });
  });

  it('link de confirmación viejo: el de antes de la baja no la revive, ni con una re-alta pendiente', async () => {
    // Pendiente que se da de baja con el link del mismo email de confirmación.
    const alta = await suscribir('link-viejo@test.uy');
    const id = alta['id'] as string;
    await servicio('baja_newsletter', { p_id: id, p_origen: 'link' });
    expect(await confirmar(alta)).toEqual({ ok: false, estado: 'baja' });

    // Alguien vuelve a anotar el email: hay un consentimiento posterior a la baja, pendiente…
    await unInstante();
    await pasadoElIntervalo(id);
    const realta = await suscribir('link-viejo@test.uy');
    expect(realta).toMatchObject({ enviar: true, id });
    // …pero el link viejo confirma el consentimiento de ANTES de la baja: no sirve.
    expect(await confirmar(alta)).toEqual({ ok: false, estado: 'baja' });
    // Un consentimiento que la fila no tuvo (posterior al último) tampoco (defensa en profundidad: el link va firmado).
    expect(await confirmar({ ...realta, consentimiento: Number(realta['consentimiento']) + 1 })).toEqual({ ok: false, estado: 'baja' });
    const [fila] = await sql(`select baja_at is not null as con_baja, baja_origen, confirmado_at from public.newsletter_subscribers where id = $1`, [id]);
    expect(fila).toEqual({ con_baja: true, baja_origen: 'link', confirmado_at: null });

    // El link de la re-alta sí; y si después se vuelve a dar de baja, ese link pasa a ser viejo.
    expect(await confirmar(realta)).toEqual({ ok: true, estado: 'confirmada' });
    expect(await servicio('baja_newsletter', { p_id: id, p_origen: 'un_clic' })).toEqual({ ok: true, estado: 'baja' });
    expect(await confirmar(realta)).toEqual({ ok: false, estado: 'baja' });
    expect(await confirmar(alta)).toEqual({ ok: false, estado: 'baja' });
  });

  it('subtope de suscripciones y cuota diaria: no manda (la alta queda igual)', async () => {
    await sql(`update public.settings set max_emails_suscripciones_dia = 0 where id = 1`);
    expect(await suscribir('subtope@test.uy')).toMatchObject({ enviar: false, motivo: 'subtope' });
    await sql(`update public.settings set max_emails_suscripciones_dia = 30, max_emails_dia = 5 where id = 1`);
    await sql(`insert into public.emails_dia (dia, enviados) values ((now() at time zone 'UTC')::date, 5) on conflict (dia) do update set enviados = 5`);
    expect(await suscribir('cuota@test.uy')).toMatchObject({ enviar: false, motivo: 'cuota' });
    expect((await sql(`select 1 from public.newsletter_subscribers where email in ('subtope@test.uy', 'cuota@test.uy')`)).length).toBe(2);
  });

  it('valida en la base (defensa en profundidad)', async () => {
    for (const email of ['sin-arroba', 'Mayus@test.uy', ' espacio@test.uy', 'a@b', `${'x'.repeat(120)}@test.uy`]) {
      expect(await codigoDe(suscribir(email)), email).toBe('22023');
    }
    expect(await codigoDe(suscribir('ok@test.uy', 'otro-origen'))).toBe('22023');
  });
});

// ---------------------------------------------------------------------------
describe('avisos de stock', () => {
  it('solo para variantes agotadas de productos publicados; repetido y tope por buzón dan la misma respuesta', async () => {
    const conStock = await variante(3, 0);
    expect(await servicio('crear_aviso_stock', { p_variant_id: conStock.id, p_email: 'carla@test.uy' })).toEqual({ ok: false, motivo: 'hay_stock' });

    await sql(`update public.settings set max_avisos_stock_por_email = 2 where id = 1`);
    const a = await variante(0, 1);
    const b = await variante(0, 2);
    const c = await variante(0, 3);
    expect(await servicio('crear_aviso_stock', { p_variant_id: a.id, p_email: 'carla@test.uy' })).toEqual({ ok: true, motivo: 'creado' });
    expect(await servicio('crear_aviso_stock', { p_variant_id: a.id, p_email: 'carla@test.uy' })).toEqual({ ok: true, motivo: 'ya_existe' });
    expect(await servicio('crear_aviso_stock', { p_variant_id: b.id, p_email: 'carla+otra@test.uy' })).toEqual({ ok: true, motivo: 'creado' });
    // El mismo buzón (normalizado) ya tiene 2 pendientes.
    expect(await servicio('crear_aviso_stock', { p_variant_id: c.id, p_email: 'carla@test.uy' })).toEqual({ ok: true, motivo: 'maximo' });
    expect(await aviso(c.id, 'carla@test.uy')).toBeUndefined();

    await sql(`update public.product_variants set archivada_at = now() where id = $1`, [c.id]);
    expect(await servicio('crear_aviso_stock', { p_variant_id: c.id, p_email: 'otra@test.uy' })).toEqual({ ok: false, motivo: 'variante' });
    await sql(`update public.product_variants set archivada_at = null where id = $1`, [c.id]);
  });

  it('se encola cuando la variante vuelve a tener stock y se notifica UNA sola vez por alta', async () => {
    const v = await variante(0, 4);
    await servicio('crear_aviso_stock', { p_variant_id: v.id, p_email: 'dani@test.uy' });
    expect((await aviso(v.id, 'dani@test.uy'))!.encolado_at).toBeNull();
    // Sin stock no hay nada para mandar.
    expect((await servicio('reclamar_avisos_stock', { p_limite: 50 }))['avisos']).toEqual([]);

    // Guardado en el panel (o cualquier UPDATE): vuelve el stock → se encola.
    await sql(`update public.product_variants set stock = 2 where id = $1`, [v.id]);
    expect((await aviso(v.id, 'dani@test.uy'))!.encolado_at).not.toBeNull();

    const r = await servicio('reclamar_avisos_stock', { p_limite: 50 });
    const avisos = r['avisos'] as Fila[];
    expect(avisos.filter((x) => x['email'] === 'dani@test.uy')).toEqual([
      expect.objectContaining({ email: 'dani@test.uy', slug: v.slug, talle: expect.any(String), color: expect.any(String), alta: expect.any(String) }),
    ]);
    expect((await aviso(v.id, 'dani@test.uy'))!.notificado_at).not.toBeNull();
    // Otra corrida, o el stock que sube otra vez: no se repite.
    await sql(`update public.product_variants set stock = 0 where id = $1`, [v.id]);
    await sql(`update public.product_variants set stock = 5 where id = $1`, [v.id]);
    expect(((await servicio('reclamar_avisos_stock', { p_limite: 50 }))['avisos'] as Fila[]).filter((x) => x['email'] === 'dani@test.uy')).toEqual([]);
    const [dia] = await sql<{ suscripciones: number }>(`select suscripciones from public.emails_dia`);
    expect(dia!.suscripciones).toBe(1);

    // Volver a pedirlo es un alta nueva (una notificación más).
    await sql(`update public.product_variants set stock = 0 where id = $1`, [v.id]);
    expect(await servicio('crear_aviso_stock', { p_variant_id: v.id, p_email: 'dani@test.uy' })).toEqual({ ok: true, motivo: 'creado' });
    expect(await aviso(v.id, 'dani@test.uy')).toMatchObject({ notificado_at: null, encolado_at: null, intentos: 0 });
  });

  it('también se encola al liberar una reserva (pedido cancelado o vencido)', async () => {
    const v = await variante(1, 5);
    const subtotal = v.precio;
    const pedido: PedidoNuevo = {
      email: 'compra-ultima@test.uy',
      telefono: '59899111222',
      ip_niveles: NIVELES_IP.ipv6.map((n, i) => ({ hash: `${'e'.repeat(63)}${String(i)}`, max: n.maxPendientes, rechaza: n.rechazaPendientes, max_total: n.maxPendientesTotales })),
      nombre: 'Clienta Prueba',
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
      token_consulta_hash: 'a'.repeat(64),
      clave_idempotencia_hash: 'b'.repeat(64),
      solicitud_hash: 'c'.repeat(64),
    };
    const items: ItemPedidoNuevo[] = [{ variante_id: v.id, cantidad: 1, precio_unitario: v.precio }];
    const creado = await servicio('crear_pedido', { p_pedido: pedido, p_items: items });
    expect(creado).toMatchObject({ ok: true });
    // La última unidad quedó reservada: disponible 0 → se puede pedir el aviso.
    expect(await servicio('crear_aviso_stock', { p_variant_id: v.id, p_email: 'eli@test.uy' })).toEqual({ ok: true, motivo: 'creado' });
    await servicio('liberar_reserva', { p_order_id: creado['id'], p_motivo: 'test', p_actor: 'admin' });
    expect((await aviso(v.id, 'eli@test.uy'))!.encolado_at).not.toBeNull();
  });

  it('encolado pero agotado otra vez: espera; si Resend falla, vuelve a la cola (hasta 3 intentos)', async () => {
    const v = await variante(0, 6);
    await servicio('crear_aviso_stock', { p_variant_id: v.id, p_email: 'fede@test.uy' });
    await sql(`update public.product_variants set stock = 1 where id = $1`, [v.id]);
    await sql(`update public.product_variants set stock = 0 where id = $1`, [v.id]);
    const deFede = async () => ((await servicio('reclamar_avisos_stock', { p_limite: 50 }))['avisos'] as Fila[]).filter((x) => x['email'] === 'fede@test.uy');
    expect(await deFede()).toEqual([]);
    await sql(`update public.product_variants set stock = 1 where id = $1`, [v.id]);
    const [primero] = await deFede();
    expect(primero).toBeDefined();

    for (let i = 1; i <= 3; i++) {
      expect(await servicio('devolver_aviso_stock', { p_id: primero!['id'] })).toBe(true);
      expect((await aviso(v.id, 'fede@test.uy'))!.intentos).toBe(i);
      if (i < 3) expect(await deFede()).toHaveLength(1);
    }
    // Con 3 intentos fallidos ya no se reclama.
    expect(await deFede()).toEqual([]);
  });

  it('cuota agotada: corta y deja el resto encolado', async () => {
    const v = await variante(0, 7);
    for (const n of [1, 2, 3]) await servicio('crear_aviso_stock', { p_variant_id: v.id, p_email: `cuota${String(n)}@test.uy` });
    await sql(`update public.settings set max_emails_suscripciones_dia = 2 where id = 1`);
    await sql(`update public.product_variants set stock = 4 where id = $1`, [v.id]);
    const r = await servicio('reclamar_avisos_stock', { p_limite: 50 });
    expect((r['avisos'] as Fila[]).length).toBe(2);
    expect(r['cuota_agotada']).toBe(true);
    expect(Number(r['quedan'])).toBeGreaterThanOrEqual(1);
  });

  it('baja por link: los pendientes del mismo buzón no se mandan', async () => {
    const a = await variante(0, 8);
    const b = await variante(0, 9);
    await servicio('crear_aviso_stock', { p_variant_id: a.id, p_email: 'gabi@test.uy' });
    await servicio('crear_aviso_stock', { p_variant_id: b.id, p_email: 'gabi+x@test.uy' });
    const [fila] = await sql<{ id: string }>(`select id from public.stock_alerts where variant_id = $1 and email = 'gabi@test.uy'`, [a.id]);
    expect(await servicio('baja_avisos_stock', { p_id: fila!.id })).toEqual({ ok: true, estado: 'baja', cantidad: 2 });
    await sql(`update public.product_variants set stock = 3 where id in ($1, $2)`, [a.id, b.id]);
    expect(((await servicio('reclamar_avisos_stock', { p_limite: 50 }))['avisos'] as Fila[]).filter((x) => String(x['email']).startsWith('gabi'))).toEqual([]);
    expect(await servicio('baja_avisos_stock', { p_id: '00000000-0000-0000-0000-000000000000' })).toEqual({ ok: false, estado: 'no_existe', cantidad: 0 });
  });
});

// ---------------------------------------------------------------------------
describe('seguimiento de pedido', () => {
  let numero = 0;
  beforeAll(async () => {
    const [o] = await sql<{ id: string; numero: number }>(`
      insert into public.orders (email, nombre, telefono, direccion, metodo_envio, agencia, metodo_pago, subtotal, total, estado, seguimiento)
      values ('Ana.Lopez@Gmail.com', 'Ana López', '099123456', 'Calle Secreta 1234', 'agencia_interior', 'DAC', 'transferencia', 1490, 1490, 'enviado', 'DAC-998877')
      returning id, numero`);
    numero = Number(o!.numero);
    await sql(`insert into public.order_items (order_id, nombre, talle, color, sku, precio_unitario, cantidad, subtotal) values ($1, 'Top Lila', 'S', 'Lila', 'SKU-1', 1490, 1, 1490)`, [o!.id]);
    await sql(
      `insert into public.order_events (order_id, estado, nota, actor, created_at) values
        ($1, 'pendiente_pago', 'Pedido creado (transferencia)', 'sistema', now() - interval '3 days'),
        ($1, 'pendiente_pago', 'revisar: nota interna', 'sistema', now() - interval '3 days'),
        ($1, 'pagado', 'Pago confirmado', 'admin', now() - interval '2 days'),
        ($1, 'preparando', null, 'admin', now() - interval '1 day'),
        ($1, 'enviado', 'Enviado por DAC', 'admin', now())`,
      [o!.id],
    );
  });

  it('con el número y el email (normalizado) devuelve solo lo mínimo, sin notas internas', async () => {
    const r = await servicio('seguimiento_pedido', { p_numero: numero, p_email: 'analopez@gmail.com' });
    expect(r).toMatchObject({ estado: 'enviado', metodo_envio: 'agencia_interior', agencia: 'DAC', seguimiento: 'DAC-998877', total: 1490 });
    expect(r['items']).toEqual([{ nombre: 'Top Lila', talle: 'S', color: 'Lila', cantidad: 1 }]);
    expect((r['eventos'] as Fila[]).map((e) => e['estado'])).toEqual(['pendiente_pago', 'pagado', 'preparando', 'enviado']);
    const texto = JSON.stringify(r);
    for (const privado of ['Ana López', '099123456', 'Calle Secreta', 'Gmail', 'revisar', 'nota']) expect(texto).not.toContain(privado);
  });

  it('email equivocado o pedido inexistente: null (la misma respuesta)', async () => {
    expect(await servicio('seguimiento_pedido', { p_numero: numero, p_email: 'otra@gmail.com' })).toBeNull();
    expect(await servicio('seguimiento_pedido', { p_numero: 99_999_999, p_email: 'analopez@gmail.com' })).toBeNull();
    expect(await servicio('seguimiento_pedido', { p_numero: 0, p_email: 'analopez@gmail.com' })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
describe('panel: Clientas', () => {
  it('resumen, listado por estado, CSV solo de activas, baja desde el panel y ajustes con versión', async () => {
    const altaActiva = await suscribir('panel-activa@test.uy');
    await confirmar(altaActiva);
    const pendiente = (await suscribir('panel-pendiente@test.uy'))['id'] as string;

    const resumen = await comoAdmin('admin_clientas');
    expect(resumen['suscriptoras']).toMatchObject({ activas: expect.any(Number), pendientes: expect.any(Number), bajas: expect.any(Number) });
    expect(resumen['ajustes']).toMatchObject({ max_emails_suscripciones_dia: 30, max_avisos_stock_por_email: 10 });
    expect(Array.isArray(resumen['avisos_por_variante'])).toBe(true);

    const activas = await comoAdmin('admin_listar_suscriptoras', { p_estado: 'activas', p_pagina: 1, p_por_pagina: 100 });
    const emails = (activas['filas'] as Fila[]).map((f) => f['email']);
    expect(emails).toContain('panel-activa@test.uy');
    expect(emails).not.toContain('panel-pendiente@test.uy');
    expect(await codigoDe(comoAdmin('admin_listar_suscriptoras', { p_estado: 'todas', p_pagina: 1, p_por_pagina: 10 }))).toBe('22023');

    const csv = (await comoAdmin('admin_exportar_suscriptoras')) as unknown as Fila[];
    expect(csv.map((f) => f['email'])).toContain('panel-activa@test.uy');
    expect(csv.map((f) => f['email'])).not.toContain('panel-pendiente@test.uy');

    expect(await comoAdmin('admin_baja_suscriptora', { p_id: pendiente })).toEqual({ ok: true, cambiado: true });
    expect(await comoAdmin('admin_baja_suscriptora', { p_id: pendiente })).toEqual({ ok: true, cambiado: false });
    const [evento] = await sql(`select entidad, accion, detalle from public.admin_eventos where entidad_id = $1`, [pendiente]);
    expect(evento).toEqual({ entidad: 'suscriptora', accion: 'baja', detalle: {} });

    const version = (resumen['ajustes'] as Fila)['version'] as string;
    expect(await comoAdmin('admin_guardar_ajustes_clientas', { p_max_emails_suscripciones_dia: 40, p_max_avisos_stock_por_email: 5, p_version: version })).toMatchObject({
      ok: true,
      cambiado: true,
    });
    // Con la versión vieja (otra pestaña): no pisa.
    expect(await comoAdmin('admin_guardar_ajustes_clientas', { p_max_emails_suscripciones_dia: 41, p_max_avisos_stock_por_email: 5, p_version: version })).toMatchObject({
      ok: false,
      error: 'version',
    });
    expect(await codigoDe(comoAdmin('admin_guardar_ajustes_clientas', { p_max_emails_suscripciones_dia: -1, p_max_avisos_stock_por_email: 5, p_version: version }))).toBe('22023');
    const [s] = await sql(`select max_emails_suscripciones_dia, max_avisos_stock_por_email from public.settings`);
    expect(s).toEqual({ max_emails_suscripciones_dia: 40, max_avisos_stock_por_email: 5 });
  });
});

describe('limpieza (minimización)', () => {
  it('borra las suscripciones sin confirmar de más de 30 días y los avisos viejos; conserva las bajas', async () => {
    const vieja = (await suscribir('vieja-sin-confirmar@test.uy'))['id'] as string;
    const reciente = (await suscribir('reciente-sin-confirmar@test.uy'))['id'] as string;
    const altaActiva = await suscribir('activa-vieja@test.uy');
    await confirmar(altaActiva);
    const baja = (await suscribir('baja-vieja@test.uy'))['id'] as string;
    await servicio('baja_newsletter', { p_id: baja, p_origen: 'link' });
    // Una baja con una re-alta que nadie confirmó (consentimiento posterior a la baja, pendiente hace más de 30 días).
    const altaRealta = await suscribir('baja-con-realta@test.uy');
    const realta = altaRealta['id'] as string;
    await confirmar(altaRealta);
    await servicio('baja_newsletter', { p_id: realta, p_origen: 'un_clic' });
    await unInstante();
    await pasadoElIntervalo(realta);
    expect(await suscribir('baja-con-realta@test.uy')).toMatchObject({ enviar: true, id: realta });
    await sql(`update public.newsletter_subscribers set baja_at = now() - interval '40 days' where id = $1`, [realta]);

    await sql(`update public.newsletter_subscribers set consentimiento_at = now() - interval '31 days' where id in ($1, $2, $3, $4)`, [
      vieja,
      altaActiva['id'],
      baja,
      realta,
    ]);
    const r = await servicio('limpiar_datos_clientas');
    expect(Number(r['suscripciones'])).toBeGreaterThanOrEqual(1);
    const quedan = async (id: unknown) => (await sql(`select 1 from public.newsletter_subscribers where id = $1`, [id])).length === 1;
    expect(await quedan(vieja)).toBe(false);
    expect(await quedan(reciente)).toBe(true);
    expect(await quedan(altaActiva['id'])).toBe(true);
    expect(await quedan(baja)).toBe(true);
    const [conRealta] = await sql(`select baja_at is not null as con_baja, baja_origen from public.newsletter_subscribers where id = $1`, [realta]);
    expect(conRealta).toEqual({ con_baja: true, baja_origen: 'un_clic' });
  });
});

// ---------------------------------------------------------------------------
// Integración: src/lib/clientas (firmas, Zod, presupuestos) contra las funciones reales.
// ---------------------------------------------------------------------------
describe('integración con el servidor', () => {
  function deps(enviados: MensajeEmail[], ip = '2001:db8:aa:1::1'): DepsClientas {
    return {
      repo: crearRepositorioPglite(base),
      clientas: repositorioClientasDesdeRpc((fn, args) => llamarRpc(base.db, fn, args, { rol: 'service_role' })),
      secreto: SECRETO_TEST,
      ip,
      hostname: 'localhost',
      origen: 'http://localhost:4321',
      whatsapp: 'https://wa.me/59899000000',
      email: { enviar: async (m) => void enviados.push(m) },
      esperar: async () => undefined,
    };
  }
  const parametros = (url: string) => {
    const u = new URL(url);
    return { id: u.searchParams.get('id'), vence: u.searchParams.get('v'), consentimiento: u.searchParams.get('c'), firma: u.searchParams.get('f') };
  };
  const linkConfirmar = (m: MensajeEmail) => /http:\/\/localhost:4321\/newsletter\/confirmar\?[^\s"]+/.exec(m.texto)![0];
  const linkBaja = (m: MensajeEmail) => /http:\/\/localhost:4321\/newsletter\/baja\?[^\s"]+/.exec(m.texto)![0];

  it('suscribirse → email con el link firmado → confirmar → baja con el link del email', async () => {
    const enviados: MensajeEmail[] = [];
    const d = deps(enviados);
    const r = await procesarSuscripcion({ email: '  Integra@Test.UY ', consentimiento: true, origen: 'footer' }, d);
    expect(r).toEqual({ status: 200, cuerpo: { ok: true, mensaje: expect.stringContaining('Si el email es correcto') } });
    expect(enviados).toHaveLength(1);
    expect(enviados[0]!.para).toBe('integra@test.uy');
    const confirmar = linkConfirmar(enviados[0]!);
    const baja = linkBaja(enviados[0]!);
    expect(enviados[0]!.encabezados?.['List-Unsubscribe']).toBe(`<${baja}>`);

    // Una firma adulterada no confirma; tampoco el link con otro consentimiento (va firmado).
    const malo = { ...parametros(confirmar), firma: 'A'.repeat(43) };
    expect(await procesarConfirmacion(malo, d)).toEqual({ resultado: 'invalido' });
    const otroConsentimiento = { ...parametros(confirmar), consentimiento: String(Number(parametros(confirmar).consentimiento) + 1_000_000) };
    expect(await procesarConfirmacion(otroConsentimiento, d)).toEqual({ resultado: 'invalido' });
    expect(await procesarConfirmacion(parametros(confirmar), d)).toEqual({ resultado: 'confirmada' });
    // Otra vez: la misma respuesta que da un email ya suscripto (sin mandar nada).
    expect(await procesarSuscripcion({ email: 'integra@test.uy', consentimiento: true, origen: 'pagina' }, d)).toEqual(r);
    expect(enviados).toHaveLength(1);

    // La firma de baja no sirve para confirmar (ni al revés).
    const { vence, consentimiento } = parametros(confirmar);
    expect(await procesarConfirmacion({ ...parametros(baja), vence, consentimiento }, d)).toEqual({ resultado: 'invalido' });
    expect(await procesarBajaNewsletter(parametros(baja), 'link', d)).toEqual({ resultado: 'baja' });
  });

  it('re-alta anónima después de la baja: la misma respuesta; el link viejo no la revive, el nuevo sí', async () => {
    const enviados: MensajeEmail[] = [];
    const d = deps(enviados, '2001:db8:aa:4::1');
    const nueva = await procesarSuscripcion({ email: 'Realta.Integra@test.uy', consentimiento: true, origen: 'footer' }, d);
    const viejo = parametros(linkConfirmar(enviados[0]!));
    expect(await procesarConfirmacion(viejo, d)).toEqual({ resultado: 'confirmada' });
    expect(await procesarBajaNewsletter(parametros(linkBaja(enviados[0]!)), 'un_clic', d)).toEqual({ resultado: 'baja' });

    // Otra persona vuelve a anotar el email: la respuesta es la misma que para un email que nunca estuvo.
    await unInstante();
    await sql(`update public.newsletter_subscribers set confirmacion_enviada_at = now() - interval '1 hour' where email = 'realta.integra@test.uy'`);
    expect(await procesarSuscripcion({ email: 'realta.integra@test.uy', consentimiento: true, origen: 'pagina' }, d)).toEqual(nueva);
    expect(enviados).toHaveLength(2);
    const [fila] = await sql(`select baja_at is not null as con_baja, baja_origen from public.newsletter_subscribers where email = 'realta.integra@test.uy'`);
    expect(fila).toEqual({ con_baja: true, baja_origen: 'un_clic' });

    // El link de antes de la baja (todavía sin vencer) no la levanta…
    expect(await procesarConfirmacion(viejo, d)).toEqual({ resultado: 'baja_previa' });
    // …el del email nuevo sí.
    const nuevo = parametros(linkConfirmar(enviados[1]!));
    expect(nuevo.id).toBe(viejo.id);
    expect(Number(nuevo.consentimiento)).toBeGreaterThan(Number(viejo.consentimiento));
    expect(await procesarConfirmacion(nuevo, d)).toEqual({ resultado: 'confirmada' });
    const [activa] = await sql(`select baja_at, baja_origen, confirmado_at is not null as confirmada from public.newsletter_subscribers where email = 'realta.integra@test.uy'`);
    expect(activa).toEqual({ baja_at: null, baja_origen: null, confirmada: true });
  });

  it('avisame cuando vuelva → la admin carga stock → el envío manda el email con la ficha y la baja', async () => {
    const enviados: MensajeEmail[] = [];
    const d = deps(enviados, '2001:db8:aa:2::1');
    const v = await variante(0, 10);
    const r = await procesarAvisoStock({ varianteId: v.id, email: 'Hana@Test.uy', consentimiento: true }, d);
    expect(r.status).toBe(200);
    await sql(`update public.product_variants set stock = 2 where id = $1`, [v.id]);
    const envio = await enviarAvisosStock(d);
    expect(envio.fallidos).toBe(0);
    const email = enviados.find((m) => m.para === 'hana@test.uy');
    expect(email?.asunto).toMatch(/^¡Volvió /);
    expect(email?.texto).toContain(`http://localhost:4321/producto/${v.slug}?color=`);
    expect(email?.texto).toMatch(/\/avisos-stock\/baja\?id=[0-9a-f-]{36}&f=/);
    // Una sola notificación: otra corrida no lo vuelve a mandar.
    await enviarAvisosStock(d);
    expect(enviados.filter((m) => m.para === 'hana@test.uy')).toHaveLength(1);
  });

  it('dos envíos a la vez (Cron Trigger y workflow de GitHub): un solo email por aviso', async () => {
    const v = await variante(0, 12);
    const enviados: MensajeEmail[] = [];
    const d = deps(enviados, '2001:db8:aa:4::1');
    await procesarAvisoStock({ varianteId: v.id, email: 'julia@test.uy', consentimiento: true }, d);
    await sql(`update public.product_variants set stock = 1 where id = $1`, [v.id]);
    await Promise.all([enviarAvisosStock(d), enviarAvisosStock(d)]);
    expect(enviados.filter((m) => m.para === 'julia@test.uy')).toHaveLength(1);
  });

  it('si Resend falla, el aviso vuelve a la cola y sale en la corrida siguiente', async () => {
    const v = await variante(0, 11);
    const enviados: MensajeEmail[] = [];
    const d = deps(enviados, '2001:db8:aa:3::1');
    await procesarAvisoStock({ varianteId: v.id, email: 'ines@test.uy', consentimiento: true }, d);
    await sql(`update public.product_variants set stock = 1 where id = $1`, [v.id]);
    const falla = { ...d, email: { enviar: async () => Promise.reject(new Error('Resend caído')) } };
    expect(await enviarAvisosStock(falla)).toMatchObject({ fallidos: expect.any(Number) });
    expect((await aviso(v.id, 'ines@test.uy'))!.intentos).toBe(1);
    await enviarAvisosStock(d);
    expect(enviados.filter((m) => m.para === 'ines@test.uy')).toHaveLength(1);
  });
});
