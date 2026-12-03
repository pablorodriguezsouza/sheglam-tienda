/**
 * Temas de temporada (supabase/migrations/20261202000001_temas.sql) con las migraciones reales en PGlite:
 * permisos y RLS, cuál se ve (a mano, normal o por fechas en hora de Uruguay), fechas que no se pisan, frases y
 * registro en admin_eventos.
 */
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ConfiguracionSchema } from '../../src/lib/admin/configuracion';
import { AdminTemasSchema, RespuestaFechasSchema } from '../../src/lib/temas/admin';
import { CAMPOS_TEXTO, CLAVES_TEMA, MAX_TEXTO } from '../../src/lib/temas/definiciones';
import { leerTemaPublico } from '../../src/lib/temas/resolver';
import { crearBase, type Base } from './base';
import { ErrorRpc, llamarRpc } from './rpc';

let base: Base;
let admin: string;
let clienta: string;

const claims = (sub: string) => ({ sub, role: 'authenticated' });
const comoAdmin = <T = Record<string, unknown>>(fn: string, args: Record<string, unknown> = {}) =>
  llamarRpc(base.db, fn, args, { rol: 'authenticated', claims: claims(admin) }) as Promise<T>;
const publico = async () => leerTemaPublico(await llamarRpc(base.db, 'tema_publico', {}, { rol: 'anon' }));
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
const modo = (p_modo: string, p_clave: string | null = null) => comoAdmin<{ ok: boolean; cambiado: boolean }>('admin_modo_tema', { p_modo, p_clave });
const fechas = async (p_clave: string, p_desde: string | null, p_hasta: string | null) =>
  RespuestaFechasSchema.parse(await comoAdmin('admin_fechas_tema', { p_clave, p_desde, p_hasta }));
const frases = (p_clave: string, p_textos: Record<string, unknown>) => comoAdmin<{ ok: boolean; cambiado: boolean }>('admin_textos_tema', { p_clave, p_textos });
/** El tema que corresponde en un instante (la función interna: solo la usa la base). */
const vigenteEn = async (instante: string) => (await sql<{ t: string | null }>(`select public.tema_vigente_en($1::timestamptz) as t`, [instante]))[0]!.t;
const hoy = async (dias = 0) => (await sql<{ d: string }>(`select to_char((now() at time zone 'America/Montevideo')::date + $1::int, 'YYYY-MM-DD') as d`, [dias]))[0]!.d;

beforeAll(async () => {
  base = await crearBase();
  admin = await base.crearUsuario({ admin: true });
  clienta = await base.crearUsuario();
});

beforeEach(async () => {
  await sql(`update public.temas_estado set modo = 'auto', clave = null`);
  await sql(`update public.temas set desde = null, hasta = null, textos = '{}'`);
});

const API: [string, string, Record<string, unknown>][] = [
  ['admin_temas()', 'admin_temas', {}],
  ['admin_modo_tema(text, text)', 'admin_modo_tema', { p_modo: 'manual', p_clave: 'pascua' }],
  ['admin_fechas_tema(text, date, date)', 'admin_fechas_tema', { p_clave: 'pascua', p_desde: '2027-03-01', p_hasta: '2027-03-02' }],
  ['admin_textos_tema(text, jsonb)', 'admin_textos_tema', { p_clave: 'pascua', p_textos: { titulo: 'Hackeado' } }],
];

describe('permisos', () => {
  const privilegios = async (firma: string) =>
    (await sql(
      `select has_function_privilege('anon', $1::text, 'execute') as anon, has_function_privilege('authenticated', $1::text, 'execute') as auth,
              has_function_privilege('service_role', $1::text, 'execute') as servicio,
              (select prosecdef from pg_proc where oid = $1::text::regprocedure) as definer,
              (select proconfig::text from pg_proc where oid = $1::text::regprocedure) as config`,
      [`public.${firma}`],
    ))[0]!;

  it('las del panel: solo authenticated, SECURITY DEFINER y search_path vacío', async () => {
    for (const [firma] of API) {
      expect(await privilegios(firma), firma).toEqual({ anon: false, auth: true, servicio: false, definer: true, config: '{"search_path=\\"\\""}' });
    }
  });

  it('tema_publico la puede llamar la tienda; la interna, nadie', async () => {
    expect(await privilegios('tema_publico()')).toMatchObject({ anon: true, auth: true, definer: true });
    expect(await privilegios('tema_vigente_en(timestamptz)')).toMatchObject({ anon: false, auth: false, servicio: false });
  });

  it('anon y una usuaria sin rol no pueden usar las del panel', async () => {
    for (const [, fn, args] of API) {
      expect((await errorDe(llamarRpc(base.db, fn, args, { rol: 'anon' })))?.codigo, fn).toBe('42501');
      expect((await errorDe(llamarRpc(base.db, fn, args, { rol: 'authenticated', claims: claims(clienta) })))?.codigo, fn).toBe('42501');
    }
    expect(await publico()).toBeNull();
  });

  it('las tablas tienen RLS y nadie las lee ni escribe por API (tampoco la admin)', async () => {
    const rls = await sql<{ relname: string; rls: boolean }>(`select relname, relrowsecurity as rls from pg_class where relname in ('temas', 'temas_estado') order by relname`);
    expect(rls).toEqual([{ relname: 'temas', rls: true }, { relname: 'temas_estado', rls: true }]);
    for (const rol of [{ tipo: 'anon' }, { tipo: 'authenticated', userId: clienta }, { tipo: 'authenticated', userId: admin }] as const) {
      for (const consulta of [`select * from public.temas`, `select * from public.temas_estado`, `update public.temas_estado set modo = 'normal'`]) {
        await expect(base.como(rol, () => base.db.query(consulta))).rejects.toThrow(/permission denied/);
      }
    }
  });
});

describe('cuál se ve', () => {
  it('de fábrica: automático, sin ninguna fecha cargada y diseño normal', async () => {
    const d = AdminTemasSchema.parse(await comoAdmin('admin_temas'));
    expect(d).toMatchObject({ modo: 'auto', clave_manual: null, vigente: null, hoy: await hoy() });
    expect(d.temas.map((t) => t.clave).sort()).toEqual([...CLAVES_TEMA].sort());
    expect(d.temas.every((t) => t.desde === null && t.hasta === null)).toBe(true);
    expect(await publico()).toBeNull();
  });

  it('por fechas: se prende y se apaga a la medianoche de Uruguay, con los dos días incluidos', async () => {
    expect(await fechas('navidad-bordo', '2026-12-08', '2026-12-25')).toMatchObject({ ok: true, cambiado: true, modo: 'auto' });
    // Montevideo es UTC−3: el 8/12 empieza a las 03:00 UTC y el 25/12 termina el 26 a las 02:59:59 UTC.
    expect(await vigenteEn('2026-12-08T02:59:59Z')).toBeNull();
    expect(await vigenteEn('2026-12-08T03:00:00Z')).toBe('navidad-bordo');
    expect(await vigenteEn('2026-12-26T02:59:59Z')).toBe('navidad-bordo');
    expect(await vigenteEn('2026-12-26T03:00:00Z')).toBeNull();
  });

  it('un solo día, y programaciones seguidas sin hueco', async () => {
    await fechas('san-valentin', '2027-02-14', '2027-02-14');
    expect((await fechas('pascua', '2027-02-15', '2027-02-20')).ok).toBe(true);
    expect(await vigenteEn('2027-02-14T12:00:00-03:00')).toBe('san-valentin');
    expect(await vigenteEn('2027-02-15T00:00:00-03:00')).toBe('pascua');
  });

  it('la tienda ve el tema de hoy y nada de los programados para después', async () => {
    await fechas('anio-nuevo', await hoy(), await hoy());
    await fechas('pascua', await hoy(5), await hoy(9));
    await frases('pascua', { titulo: 'Secreto de Pascua' });
    expect(await publico()).toEqual({ clave: 'anio-nuevo', textos: {} });
    expect(JSON.stringify(await llamarRpc(base.db, 'tema_publico', {}, { rol: 'anon' }))).not.toContain('pascua');
    await fechas('anio-nuevo', await hoy(1), await hoy(2));
    expect(await publico()).toBeNull();
  });

  it('lo que activa a mano manda sobre las fechas, y "volver al normal" se respeta', async () => {
    await fechas('navidad-bordo', await hoy(-1), await hoy(1));
    expect((await publico())?.clave).toBe('navidad-bordo');

    expect(await modo('manual', 'pascua')).toEqual({ ok: true, cambiado: true });
    expect((await publico())?.clave).toBe('pascua');
    expect(await vigenteEn('2031-07-01T12:00:00Z')).toBe('pascua');

    expect(await modo('normal')).toEqual({ ok: true, cambiado: true });
    expect(await publico()).toBeNull();
    // Programar mientras está fijo en normal no lo prende (y lo avisa con el modo).
    expect(await fechas('navidad-rojo', await hoy(2), await hoy(3))).toMatchObject({ ok: true, modo: 'normal' });
    expect(await publico()).toBeNull();

    expect(await modo('auto')).toEqual({ ok: true, cambiado: true });
    expect((await publico())?.clave).toBe('navidad-bordo');
    expect(await modo('auto')).toEqual({ ok: true, cambiado: false });
  });

  it('parámetros inválidos', async () => {
    for (const args of [{ p_modo: 'manual', p_clave: null }, { p_modo: 'auto', p_clave: 'pascua' }, { p_modo: 'otro', p_clave: null }, { p_modo: 'manual', p_clave: 'navidad-rosa' }]) {
      expect((await errorDe(comoAdmin('admin_modo_tema', args)))?.codigo, JSON.stringify(args)).toBe('22023');
    }
  });
});

describe('fechas', () => {
  it('no deja que dos temas compartan ni un día (y dice con cuál se pisa)', async () => {
    await fechas('navidad-bordo', '2026-12-08', '2026-12-25');
    for (const [desde, hasta] of [['2026-12-25', '2027-01-06'], ['2026-12-01', '2026-12-08'], ['2026-12-10', '2026-12-12'], ['2026-11-01', '2027-02-01']]) {
      expect(await fechas('anio-nuevo', desde!, hasta!), `${desde!} a ${hasta!}`).toEqual({ ok: false, error: 'se_pisa', con: 'navidad-bordo', desde: '2026-12-08', hasta: '2026-12-25' });
    }
    expect((await fechas('anio-nuevo', '2026-12-26', '2027-01-06')).ok).toBe(true);
    // El mismo tema sí puede correr sus propias fechas.
    expect(await fechas('navidad-bordo', '2026-12-01', '2026-12-25')).toMatchObject({ ok: true, cambiado: true });
    expect(await fechas('navidad-bordo', '2026-12-01', '2026-12-25')).toMatchObject({ ok: true, cambiado: false });
    // Defensa en profundidad: ni escribiendo la tabla directo.
    await expect(sql(`update public.temas set desde = '2026-12-20', hasta = '2026-12-30' where clave = 'pascua'`)).rejects.toThrow(/temas_sin_pisarse/);
  });

  it('quitar las fechas', async () => {
    await fechas('pascua', await hoy(), await hoy());
    expect(await fechas('pascua', null, null)).toMatchObject({ ok: true, cambiado: true });
    expect(await publico()).toBeNull();
  });

  it('rechaza una sola fecha, el orden al revés, años raros y temas desconocidos', async () => {
    for (const [clave, desde, hasta] of [
      ['pascua', '2027-03-01', null],
      ['pascua', null, '2027-03-01'],
      ['pascua', '2027-03-02', '2027-03-01'],
      ['pascua', '2019-12-31', '2027-03-01'],
      ['pascua', '2027-03-01', '2101-01-01'],
      ['navidad-rosa', '2027-03-01', '2027-03-02'],
    ] as const) {
      expect((await errorDe(comoAdmin('admin_fechas_tema', { p_clave: clave, p_desde: desde, p_hasta: hasta })))?.codigo, `${clave} ${String(desde)} ${String(hasta)}`).toBe('22023');
    }
    expect((await errorDe(comoAdmin('admin_fechas_tema', { p_clave: 'pascua', p_desde: '2027-02-30', p_hasta: '2027-03-01' })))?.codigo).toMatch(/^22/);
  });
});

describe('frases', () => {
  it('guarda solo lo cambiado, las ve la tienda con ese tema y {} restaura las originales', async () => {
    await modo('manual', 'san-valentin');
    expect(await frases('san-valentin', { titulo: '  Con mucho amor ', frase: '', bajada: null, sin_extra: true })).toEqual({ ok: true, cambiado: true });
    expect(await publico()).toEqual({ clave: 'san-valentin', textos: { titulo: 'Con mucho amor', sin_extra: true } });
    expect(await frases('san-valentin', { titulo: 'Con mucho amor', sin_extra: true })).toEqual({ ok: true, cambiado: false });
    expect(await frases('san-valentin', {})).toEqual({ ok: true, cambiado: true });
    expect(await publico()).toEqual({ clave: 'san-valentin', textos: {} });
  });

  it('los topes de largo son los mismos que en el código', async () => {
    for (const campo of CAMPOS_TEXTO) {
      expect((await frases('pascua', { [campo]: 'á'.repeat(MAX_TEXTO[campo]) })).ok, campo).toBe(true);
      expect((await errorDe(frases('pascua', { [campo]: 'a'.repeat(MAX_TEXTO[campo] + 1) })))?.codigo, campo).toBe('22023');
    }
  });

  it('rechaza claves de más, tipos raros, saltos de línea y temas desconocidos', async () => {
    for (const textos of [{ color: 'rojo' }, { titulo: 5 }, { titulo: 'dos\nrenglones' }, { sin_extra: 'si' }]) {
      expect((await errorDe(frases('pascua', textos)))?.codigo, JSON.stringify(textos)).toBe('22023');
    }
    expect((await errorDe(frases('otro', {})))?.codigo).toBe('22023');
    expect((await errorDe(comoAdmin('admin_textos_tema', { p_clave: 'pascua', p_textos: [] })))?.codigo).toBe('22023');
  });
});

describe('registro', () => {
  it('cada cambio queda en admin_eventos con quién, y Configuración lo sigue pudiendo mostrar', async () => {
    await sql(`delete from public.admin_eventos`);
    await modo('manual', 'pascua');
    await modo('manual', 'pascua'); // sin cambios: no se registra
    await modo('normal');
    await modo('auto');
    await fechas('anio-nuevo', '2027-01-01', '2027-01-02');
    await fechas('anio-nuevo', null, null);
    await frases('anio-nuevo', { titulo: 'Otro' });
    await frases('anio-nuevo', {});
    const eventos = await sql<{ accion: string; actor: string; entidad: string; entidad_id: string | null; clave: string | null }>(
      `select accion, actor, entidad, entidad_id, detalle ->> 'clave' as clave from public.admin_eventos order by id`,
    );
    expect(eventos.map((e) => [e.accion, e.clave])).toEqual([
      ['activar', 'pascua'],
      ['volver_al_normal', null],
      ['automatico_por_fechas', null],
      ['programar', 'anio-nuevo'],
      ['quitar_fechas', 'anio-nuevo'],
      ['cambiar_frases', 'anio-nuevo'],
      ['restaurar_frases', 'anio-nuevo'],
    ]);
    expect(eventos.every((e) => e.actor === admin && e.entidad === 'tema' && e.entidad_id === null)).toBe(true);
    const configuracion = ConfiguracionSchema.parse(await comoAdmin('admin_configuracion'));
    expect(configuracion.historial[0]).toMatchObject({ entidad: 'tema', accion: 'restaurar_frases' });
  });

  it('las demás entidades siguen exigiendo su id', async () => {
    await expect(sql(`insert into public.admin_eventos (entidad, accion) values ('producto', 'x')`)).rejects.toThrow(/admin_eventos_entidad_id_check/);
  });
});
