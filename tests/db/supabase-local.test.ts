/**
 * Supabase local (scripts/supabase-local.ts): lo levanta en un puerto al azar y lo usa con
 * supabase-js, igual que la tienda. Incluye un checkout completo con el adaptador de producción
 * (repositorioDesdeSupabase) pasando por HTTP.
 */
import { randomUUID } from 'node:crypto';
import { request as pedirHttp } from 'node:http';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CLAVE_ANON,
  CLAVE_SERVICIO,
  esLoopback,
  hostnameDe,
  iniciarSupabaseLocal,
  rolDeClaves,
  type SupabaseLocal,
} from '../../scripts/supabase-local';
import { procesarCheckout } from '../../src/lib/pedidos/checkout';
import { procesarComprobante } from '../../src/lib/pedidos/comprobante';
import { obtenerPedidoCliente } from '../../src/lib/pedidos/consulta';
import { repositorioDesdeSupabase } from '../../src/lib/pedidos/repositorio-supabase-cliente';
import { SECRETO_TEST } from './repositorio-pglite';

let local: SupabaseLocal;
let anon: SupabaseClient;
let servicio: SupabaseClient;

const opcionesCliente = { auth: { persistSession: false, autoRefreshToken: false } };

beforeAll(async () => {
  local = await iniciarSupabaseLocal({ puerto: 0, permitirTest: true });
  anon = createClient(local.url, CLAVE_ANON, opcionesCliente);
  servicio = createClient(local.url, CLAVE_SERVICIO, opcionesCliente);
});

afterAll(async () => {
  await local?.cerrar();
});

const post = (ruta: string, cuerpo: unknown, headers: Record<string, string> = {}) =>
  fetch(`${local.url}${ruta}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo),
  });

const sinFecha = (c: unknown) => ({ ...(c as object), generado_at: '<fecha>' });

describe('rpc', () => {
  it('catalogo_publico con supabase-js (anon) devuelve lo mismo que PGlite directo', async () => {
    const { data, error } = await anon.rpc('catalogo_publico');
    expect(error).toBeNull();
    const b = local.base();
    const { rows } = await b.como({ tipo: 'anon' }, () =>
      b.db.query<{ c: unknown }>('select public.catalogo_publico() as c'),
    );
    expect(sinFecha(data)).toEqual(sinFecha(rows[0]!.c));
    expect((data as { productos: unknown[] }).productos).toHaveLength(12);
  });

  it('respeta los permisos: anon no puede llamar funciones de pedidos, service_role sí', async () => {
    const args = { p_clave: 'test', p_max: 5, p_ventana_segundos: 60 };
    const comoAnon = await anon.rpc('limitar_tasa', args);
    expect(comoAnon.error?.code).toBe('42501');
    expect(comoAnon.status).toBe(401);
    const comoServicio = await servicio.rpc('limitar_tasa', args);
    expect(comoServicio).toMatchObject({ error: null, data: 0 });
  });

  it('pasa los argumentos con su tipo (arrays, null, jsonb) y devuelve null tal cual', async () => {
    const { data, error } = await servicio.rpc('datos_checkout', { p_variantes: [], p_cupon: null });
    expect(error).toBeNull();
    expect(data).toMatchObject({ variantes: [], cupon: null, envio_gratis_umbral: 3500 });
    const nulo = await servicio.rpc('pedido_cliente', { p_numero: 1, p_token_hash: 'x' });
    expect(nulo).toMatchObject({ error: null, data: null });
  });

  it('errores de SQL vuelven como errores de PostgREST', async () => {
    const r = await servicio.rpc('limitar_tasa', { p_clave: '', p_max: 1, p_ventana_segundos: 1 });
    expect(r.status).toBe(400);
    expect(r.error?.message).toMatch(/parámetros inválidos/);
  });

  it('rechaza claves inválidas con 401', async () => {
    const otra = createClient(local.url, 'cualquier-cosa', opcionesCliente);
    const r = await otra.rpc('catalogo_publico');
    expect(r.status).toBe(401);
    expect((await post('/rest/v1/rpc/catalogo_publico', {})).status).toBe(401);
    expect(
      (await post('/rest/v1/rpc/catalogo_publico', {}, { apikey: CLAVE_ANON, authorization: 'Bearer otra' })).status,
    ).toBe(401);
    expect(rolDeClaves(undefined, `Bearer ${CLAVE_SERVICIO}`)).toBe('service_role');
    expect(rolDeClaves(CLAVE_ANON, undefined)).toBe('anon');
    expect(rolDeClaves('constructor', undefined)).toBeNull();
  });

  it('valida nombres de función y de argumentos (no hay inyección de SQL)', async () => {
    const h = { apikey: CLAVE_SERVICIO };
    expect((await post('/rest/v1/rpc/pg_sleep%3Bselect', {}, h)).status).toBe(404);
    expect((await post('/rest/v1/rpc/no_existe', {}, h)).status).toBe(404);
    expect((await post('/rest/v1/rpc/validar_cupon', { 'p_codigo"=>1);--': 'x' }, h)).status).toBe(400);
    expect((await post('/rest/v1/rpc/validar_cupon', { p_otro: 'x' }, h)).status).toBe(404);
    expect((await post('/rest/v1/rpc/validar_cupon', '{roto', h)).status).toBe(400);
    expect((await post('/rest/v1/rpc/validar_cupon', '[1]', h)).status).toBe(400);
  });
});

describe('storage', () => {
  const PDF = new TextEncoder().encode('%PDF-1.7 prueba');

  it('service_role sube al bucket privado; anon no', async () => {
    const ok = await servicio.storage
      .from('comprobantes')
      .upload('pedidos/1/a.pdf', PDF, { contentType: 'application/pdf' });
    expect(ok.error).toBeNull();
    expect(ok.data).toMatchObject({ path: 'pedidos/1/a.pdf', fullPath: 'comprobantes/pedidos/1/a.pdf' });
    expect(local.objetos.get('comprobantes/pedidos/1/a.pdf')?.bytes.toString()).toBe('%PDF-1.7 prueba');

    const comoAnon = await anon.storage
      .from('comprobantes')
      .upload('pedidos/1/b.pdf', PDF, { contentType: 'application/pdf' });
    expect(comoAnon.error).not.toBeNull();
    expect(local.objetos.has('comprobantes/pedidos/1/b.pdf')).toBe(false);

    const listado = (await (
      await fetch(`${local.url}/__test/storage`, { headers: { 'content-type': 'application/json' } })
    ).json()) as unknown[];
    expect(listado).toContainEqual({
      bucket: 'comprobantes',
      path: 'pedidos/1/a.pdf',
      contentType: 'application/pdf',
      bytes: PDF.length,
    });
    const { rows } = await local
      .base()
      .db.query(`select 1 from storage.objects where bucket_id = 'comprobantes' and name = 'pedidos/1/a.pdf'`);
    expect(rows).toHaveLength(1);
  });

  it('no pisa archivos, respeta tipos permitidos y rechaza paths raros o claves inválidas', async () => {
    await servicio.storage.from('comprobantes').upload('pedidos/2/a.pdf', PDF, { contentType: 'application/pdf' });
    const duplicado = await servicio.storage
      .from('comprobantes')
      .upload('pedidos/2/a.pdf', PDF, { contentType: 'application/pdf' });
    expect(duplicado.error).not.toBeNull();
    const tipo = await servicio.storage
      .from('comprobantes')
      .upload('pedidos/2/b.html', PDF, { contentType: 'text/html' });
    expect(tipo.error).not.toBeNull();
    const sinBucket = await servicio.storage.from('no-existe').upload('x.pdf', PDF, { contentType: 'application/pdf' });
    expect(sinBucket.error).not.toBeNull();
    const raro = await fetch(`${local.url}/storage/v1/object/comprobantes/pedidos/..%2F..%2Fx.pdf`, {
      method: 'POST',
      headers: { apikey: CLAVE_SERVICIO, 'content-type': 'application/pdf' },
      body: PDF,
    });
    expect(raro.status).toBe(400);
    const sinClave = await fetch(`${local.url}/storage/v1/object/comprobantes/pedidos/3/a.pdf`, {
      method: 'POST',
      body: PDF,
    });
    expect(sinClave.status).toBe(401);
  });
});

describe('endpoints de test', () => {
  it('/__test/sql corre SQL como superusuario y /__test/reset deja todo como al principio', async () => {
    const r = await post('/__test/sql', {
      sql: `update public.products set precio_lista = 999 where slug = $1 returning precio_lista`,
      params: ['top-basico'],
    });
    expect(await r.json()).toEqual({ rows: [{ precio_lista: 999 }] });
    const multi = await post('/__test/sql', { sql: `select 1 as a; select 2 as b` });
    expect(await multi.json()).toEqual({ rows: [{ b: 2 }] });
    expect((await post('/__test/sql', { sql: 'select * from no_existe' })).status).toBe(400);

    const idsAntes = await local.base().db.query<{ id: string }>(`select id from public.product_variants order by id`);
    expect((await post('/__test/reset', {})).status).toBe(200);
    // Mismos uuids después del reset (el catálogo cacheado por el Worker sigue sirviendo).
    const idsDespues = await local
      .base()
      .db.query<{ id: string }>(`select id from public.product_variants order by id`);
    expect(idsDespues.rows).toEqual(idsAntes.rows);
    const { rows: pedidos } = await local.base().db.query(`select 1 from public.orders`);
    expect(pedidos).toHaveLength(0);
    const { rows } = await local
      .base()
      .db.query<{ p: number }>(`select precio_lista as p from public.products where slug = 'top-basico'`);
    expect(rows[0]!.p).toBe(790);
    expect(local.objetos.size).toBe(0);
  });

  it('sin permitirTest, los endpoints /__test no existen', async () => {
    const produccion = await iniciarSupabaseLocal({ puerto: 0, permitirTest: false });
    try {
      expect((await fetch(`${produccion.url}/__test/reset`, { method: 'POST' })).status).toBe(404);
      expect((await fetch(`${produccion.url}/rest/v1/`)).status).toBe(200);
    } finally {
      await produccion.cerrar();
    }
  });
});

describe('checkout de punta a punta por HTTP (adaptador de producción)', () => {
  it('crea el pedido, lo consulta y sube el comprobante', async () => {
    const repo = repositorioDesdeSupabase(servicio);
    const b = local.base();
    const { rows } = await b.db.query<{ id: string }>(
      `select v.id from public.product_variants v join public.products p on p.id = v.product_id
       where p.slug = 'calza-scrunch' order by v.sku limit 1`,
    );
    const varianteId = rows[0]!.id;
    await b.db.query(`update public.product_variants set stock = 3, stock_reservado = 0 where id = $1`, [varianteId]);

    const { status, cuerpo } = await procesarCheckout(
      {
        items: [{ varianteId, cantidad: 1 }],
        contacto: { nombre: 'Noelia Pérez', email: 'noe@test.uy', telefono: '099123456' },
        envio: { metodo: 'retiro_salinas' },
        metodoPago: 'transferencia',
        aceptaTerminos: true,
        totalEsperado: 1341,
        claveIdempotencia: randomUUID(),
      },
      { repo, ip: '127.0.0.1', secreto: SECRETO_TEST },
    );
    expect(status).toBe(201);
    if (!cuerpo.ok) throw new Error(JSON.stringify(cuerpo));

    const pedido = await obtenerPedidoCliente(cuerpo.pedido.numero, cuerpo.pedido.token, repo);
    expect(pedido).toMatchObject({ total: 1341, datosBancarios: { numero: '000000000' } });

    const form = new FormData();
    form.set('token', cuerpo.pedido.token);
    form.set(
      'archivo',
      new File([new TextEncoder().encode('%PDF-1.4 comprobante')], 'x.pdf', { type: 'application/pdf' }),
    );
    const subida = await procesarComprobante(
      { numero: cuerpo.pedido.numero, leerFormulario: () => Promise.resolve({ ok: true, formulario: form }) },
      { repo, secreto: SECRETO_TEST },
    );
    // La reserva se extiende al subir el comprobante (settings.horas_reserva_con_comprobante).
    expect(subida).toEqual({ status: 200, cuerpo: { ok: true, reservaVenceAt: expect.any(String) } });
    expect(
      [...local.objetos.keys()].some((k) =>
        k.startsWith(`comprobantes/pedidos/${cuerpo.pedido.numero.slice(3).replace(/^0+/, '')}/`),
      ),
    ).toBe(true);
  });

  it('B5: borrarComprobante (supabase-js remove) borra del Storage local; anon no puede', async () => {
    const repo = repositorioDesdeSupabase(servicio);
    await repo.subirComprobante('pedidos/77/a.pdf', new TextEncoder().encode('%PDF-1.4'), 'application/pdf');
    expect(local.objetos.has('comprobantes/pedidos/77/a.pdf')).toBe(true);
    await repositorioDesdeSupabase(anon)
      .borrarComprobante('pedidos/77/a.pdf')
      .then(
        () => expect.unreachable('anon no debería poder borrar'),
        (error: unknown) => expect(String(error)).toMatch(/storage falló/),
      );
    expect(local.objetos.has('comprobantes/pedidos/77/a.pdf')).toBe(true);
    await repo.borrarComprobante('pedidos/77/a.pdf');
    expect(local.objetos.has('comprobantes/pedidos/77/a.pdf')).toBe(false);
    const { rows } = await local
      .base()
      .db.query(`select 1 from storage.objects where bucket_id = 'comprobantes' and name = 'pedidos/77/a.pdf'`);
    expect(rows).toHaveLength(0);
    // Borrar algo que ya no está no es un error (como Supabase).
    await expect(repo.borrarComprobante('pedidos/77/a.pdf')).resolves.toBeUndefined();
  });

  it('los errores del rpc se convierten en ErrorRepositorio sin datos de la clienta', async () => {
    const repo = repositorioDesdeSupabase(servicio);
    await expect(repo.limitarTasa('', 1, 1)).rejects.toThrow(/rpc limitar_tasa falló \(22023\)/);
    const repoAnon = repositorioDesdeSupabase(anon);
    await expect(repoAnon.subirComprobante('pedidos/9/a.pdf', new Uint8Array([1]), 'application/pdf')).rejects.toThrow(
      /storage falló/,
    );
  });
});

describe('storage: DELETE de un objeto por path', () => {
  it('borra uno (404 si no existe) y valida el path', async () => {
    await servicio.storage.from('comprobantes').upload('pedidos/88/a.pdf', new TextEncoder().encode('%PDF-1'), {
      contentType: 'application/pdf',
    });
    const borrar = (path: string, apikey = CLAVE_SERVICIO) =>
      fetch(`${local.url}/storage/v1/object/comprobantes/${path}`, { method: 'DELETE', headers: { apikey } });
    expect((await borrar('pedidos/88/a.pdf', CLAVE_ANON)).status).toBe(403);
    expect((await borrar('pedidos/88/a.pdf')).status).toBe(200);
    expect(local.objetos.has('comprobantes/pedidos/88/a.pdf')).toBe(false);
    expect((await borrar('pedidos/88/a.pdf')).status).toBe(404);
    expect((await borrar('pedidos/..%2F..%2Fx.pdf')).status).toBe(400);
    const sinPrefixes = await fetch(`${local.url}/storage/v1/object/comprobantes`, {
      method: 'DELETE',
      headers: { apikey: CLAVE_SERVICIO, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(sinPrefixes.status).toBe(400);
  });
});

describe('B7: protecciones del Supabase local', () => {
  /** node:http para poder mandar cualquier Host (fetch no deja cambiarlo). */
  function conHost(host: string): Promise<number> {
    const url = new URL(local.url);
    return new Promise((resolver, rechazar) => {
      const req = pedirHttp(
        { hostname: url.hostname, port: url.port, path: '/rest/v1/', method: 'GET', headers: { host } },
        (res) => {
          res.resume();
          resolver(res.statusCode ?? 0);
        },
      );
      req.on('error', rechazar);
      req.end();
    });
  }

  it('rechaza un Host que no sea loopback (DNS rebinding)', async () => {
    expect(await conHost(`127.0.0.1:${String(local.puerto)}`)).toBe(200);
    expect(await conHost(`localhost:${String(local.puerto)}`)).toBe(200);
    expect(await conHost(`[::1]:${String(local.puerto)}`)).toBe(200);
    expect(await conHost('malo.example:54321')).toBe(403);
    expect(await conHost('127.0.0.1.malo.example')).toBe(403);
    expect(hostnameDe('[::1]:54321')).toBe('[::1]');
    expect(hostnameDe(undefined)).toBe('');
    expect(esLoopback('LOCALHOST')).toBe(true);
    expect(esLoopback('0.0.0.0')).toBe(false);
  });

  it('CORS solo para el sitio local: otro Origin → 403 (también el preflight)', async () => {
    const preflight = (origin: string) =>
      fetch(`${local.url}/__test/sql`, {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
      });
    const malo = await preflight('https://malo.example');
    expect(malo.status).toBe(403);
    expect(malo.headers.get('access-control-allow-origin')).toBeNull();
    const sitio = await preflight('http://localhost:4321');
    expect(sitio.status).toBe(204);
    expect(sitio.headers.get('access-control-allow-origin')).toBe('http://localhost:4321');
    expect((await preflight('http://127.0.0.1:4321')).status).toBe(204);
    expect((await preflight('http://localhost:9999')).status).toBe(403);
    // Una página ajena no puede ni mandar la solicitud (aunque no lea la respuesta).
    const simple = await fetch(`${local.url}/__test/sql`, {
      method: 'POST',
      headers: { origin: 'https://malo.example', 'content-type': 'application/json' },
      body: JSON.stringify({ sql: 'select 1' }),
    });
    expect(simple.status).toBe(403);
  });

  it('/__test/* y /rest/v1/rpc exigen content-type: application/json (si no, 415)', async () => {
    const comoTexto = (ruta: string, headers: Record<string, string> = {}) =>
      fetch(`${local.url}${ruta}`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', ...headers },
        body: JSON.stringify({ sql: 'select 1' }),
      });
    expect((await comoTexto('/__test/sql')).status).toBe(415);
    expect((await comoTexto('/__test/reset')).status).toBe(415);
    expect((await fetch(`${local.url}/__test/storage`)).status).toBe(415);
    expect((await comoTexto('/rest/v1/rpc/catalogo_publico', { apikey: CLAVE_ANON })).status).toBe(415);
  });

  it('no arranca en una interfaz de red sin SUPABASE_LOCAL_PERMITIR_RED=1; /__test/* solo con SUPABASE_LOCAL_TEST=1', async () => {
    await expect(iniciarSupabaseLocal({ puerto: 0, host: '0.0.0.0' })).rejects.toThrow(/no es loopback/);
    const anterior = process.env['SUPABASE_LOCAL_TEST'];
    delete process.env['SUPABASE_LOCAL_TEST'];
    const sinTest = await iniciarSupabaseLocal({ puerto: 0 });
    try {
      const r = await fetch(`${sinTest.url}/__test/sql`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sql: 'select 1' }),
      });
      expect(r.status).toBe(404);
    } finally {
      await sinTest.cerrar();
      if (anterior !== undefined) process.env['SUPABASE_LOCAL_TEST'] = anterior;
    }
  });
});
