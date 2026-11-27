/**
 * Emulador de Supabase Auth del Supabase local (scripts/supabase-local-auth.ts) con supabase-js y
 * @supabase/ssr de verdad: login, refresh, getUser, logout, recuperar contraseña y RPC/Storage con el JWT
 * de la usuaria (rol authenticated + las políticas de storage evaluadas en PGlite).
 */
import { createServerClient } from '@supabase/ssr';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLAVE_ANON, CLAVE_SERVICIO, iniciarSupabaseLocal, type SupabaseLocal } from '../../scripts/supabase-local';
import { ADMIN_PRUEBA, firmarJwt, hashContrasena, verificarContrasena, verificarJwt } from '../../scripts/supabase-local-auth';

let local: SupabaseLocal;
const SECRETO = 'secreto-jwt-de-los-tests-del-supabase-local';
const CLIENTA = { email: 'clienta@sheglam.test', password: 'clienta-local-123' };
let idAdmin: string;

const opcionesCliente = { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } };
const nuevoCliente = () => createClient(local.url, CLAVE_ANON, opcionesCliente);

async function crearUsuario(email: string, password: string, admin: boolean): Promise<string> {
  const r = await fetch(`${local.url}/__test/usuario`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, admin }),
  });
  expect(r.status).toBe(200);
  return ((await r.json()) as { id: string }).id;
}

/** Cliente logueado (con supabase-js) y su access token. */
async function logueado(email: string, password: string): Promise<{ cliente: SupabaseClient; token: string }> {
  const cliente = createClient(local.url, CLAVE_ANON, { auth: { autoRefreshToken: false, detectSessionInUrl: false, persistSession: true, storage: memoria() } });
  const { data, error } = await cliente.auth.signInWithPassword({ email, password });
  expect(error).toBeNull();
  return { cliente, token: data.session!.access_token };
}

function memoria() {
  const mapa = new Map<string, string>();
  return {
    getItem: (k: string) => mapa.get(k) ?? null,
    setItem: (k: string, v: string) => void mapa.set(k, v),
    removeItem: (k: string) => void mapa.delete(k),
  };
}

beforeAll(async () => {
  local = await iniciarSupabaseLocal({ puerto: 0, permitirTest: true, adminPrueba: true, auth: { secretoJwt: SECRETO } });
  await crearUsuario(CLIENTA.email, CLIENTA.password, false);
  const { rows } = await local.base().db.query<{ id: string }>(`select id from auth.users where email = $1`, [ADMIN_PRUEBA.email]);
  idAdmin = rows[0]!.id;
});

afterAll(async () => {
  await local?.cerrar();
});

describe('contraseñas y JWT', () => {
  it('scrypt con sal: nunca la contraseña en claro; verificar en tiempo constante', async () => {
    const hash = await hashContrasena('una-contraseña-larga');
    expect(hash).toMatch(/^scrypt\$16384\$8\$1\$[\w-]+\$[\w-]+$/);
    expect(hash).not.toContain('una-contraseña-larga');
    expect(await hashContrasena('una-contraseña-larga')).not.toBe(hash);
    expect(await verificarContrasena('una-contraseña-larga', hash)).toBe(true);
    expect(await verificarContrasena('otra', hash)).toBe(false);
    expect(await verificarContrasena('x', null)).toBe(false);
    const { rows } = await local.base().db.query<{ encrypted_password: string }>(`select encrypted_password from auth.users where email = $1`, [ADMIN_PRUEBA.email]);
    expect(rows[0]!.encrypted_password).toMatch(/^scrypt\$/);
  });

  it('verificarJwt: rechaza otra firma, alg none, vencido, otro rol y sin session_id', () => {
    const ahora = Math.floor(Date.now() / 1000);
    const base = { aud: 'authenticated', role: 'authenticated', sub: idAdmin, email: 'x', session_id: '00000000-0000-4000-8000-000000000000', iat: ahora, exp: ahora + 60 };
    expect(verificarJwt(SECRETO, firmarJwt(SECRETO, base))).toMatchObject({ sub: idAdmin });
    expect(verificarJwt(SECRETO, firmarJwt('otro-secreto', base))).toBeNull();
    expect(verificarJwt(SECRETO, firmarJwt(SECRETO, { ...base, exp: ahora - 1 }))).toBeNull();
    expect(verificarJwt(SECRETO, firmarJwt(SECRETO, { ...base, role: 'service_role' }))).toBeNull();
    expect(verificarJwt(SECRETO, firmarJwt(SECRETO, { ...base, session_id: undefined }))).toBeNull();
    const [, cuerpo] = firmarJwt(SECRETO, base).split('.');
    const none = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${cuerpo}.`;
    expect(verificarJwt(SECRETO, none)).toBeNull();
    expect(verificarJwt(SECRETO, 'no-es-un-jwt')).toBeNull();
  });
});

describe('login, sesión y logout con supabase-js', () => {
  it('signInWithPassword devuelve la sesión con la forma de Supabase y un JWT HS256 con los claims', async () => {
    const { data, error } = await nuevoCliente().auth.signInWithPassword(ADMIN_PRUEBA);
    expect(error).toBeNull();
    const s = data.session!;
    expect(s).toMatchObject({ token_type: 'bearer', expires_in: 3600, refresh_token: expect.any(String) });
    expect(s.expires_at).toBeGreaterThan(Date.now() / 1000 + 3500);
    expect(data.user).toMatchObject({ id: idAdmin, email: ADMIN_PRUEBA.email, aud: 'authenticated', role: 'authenticated' });
    const claims = verificarJwt(SECRETO, s.access_token)!;
    expect(claims).toMatchObject({ aud: 'authenticated', role: 'authenticated', sub: idAdmin, email: ADMIN_PRUEBA.email });
    expect(claims.exp).toBe(s.expires_at);
    const cabecera = JSON.parse(Buffer.from(s.access_token.split('.')[0]!, 'base64url').toString()) as unknown;
    expect(cabecera).toEqual({ alg: 'HS256', typ: 'JWT' });
    // El refresh token es opaco y en la base solo está su hash.
    const { rows } = await local.base().db.query(`select 1 from auth.refresh_tokens where token_hash = $1`, [s.refresh_token]);
    expect(rows).toHaveLength(0);
  });

  it('contraseña mala o email inexistente: el mismo error invalid_credentials (400)', async () => {
    const malo = await nuevoCliente().auth.signInWithPassword({ email: ADMIN_PRUEBA.email, password: 'no-es-esta-1234' });
    const inexistente = await nuevoCliente().auth.signInWithPassword({ email: 'nadie@sheglam.test', password: 'no-es-esta-1234' });
    for (const r of [malo, inexistente]) {
      expect(r.data.session).toBeNull();
      expect(r.error).toMatchObject({ status: 400, code: 'invalid_credentials', message: 'Invalid login credentials' });
    }
  });

  it('getUser verifica el token contra Auth: válido → usuaria; adulterado o vencido → error', async () => {
    const { cliente, token } = await logueado(ADMIN_PRUEBA.email, ADMIN_PRUEBA.password);
    expect((await cliente.auth.getUser()).data.user?.id).toBe(idAdmin);
    const anon = nuevoCliente();
    expect((await anon.auth.getUser(token)).data.user?.email).toBe(ADMIN_PRUEBA.email);
    const adulterado = `${token.slice(0, -4)}AAAA`;
    expect((await anon.auth.getUser(adulterado)).error).toMatchObject({ status: 403, code: 'bad_jwt' });
    const claims = verificarJwt(SECRETO, token)!;
    const vencido = firmarJwt(SECRETO, { ...claims, exp: Math.floor(Date.now() / 1000) - 10 });
    expect((await anon.auth.getUser(vencido)).error).toMatchObject({ status: 403, code: 'bad_jwt' });
  });

  it('refresh: rota el refresh token; reusarlo enseguida sirve (requests concurrentes); uno inventado no', async () => {
    const { data } = await nuevoCliente().auth.signInWithPassword(ADMIN_PRUEBA);
    const primero = data.session!.refresh_token;
    const anon = nuevoCliente();
    const r1 = await anon.auth.refreshSession({ refresh_token: primero });
    expect(r1.error).toBeNull();
    expect(r1.data.session!.refresh_token).not.toBe(primero);
    expect(verificarJwt(SECRETO, r1.data.session!.access_token)).toMatchObject({ sub: idAdmin });
    // Dentro del intervalo de reuso (10 s), como GoTrue.
    const r2 = await nuevoCliente().auth.refreshSession({ refresh_token: primero });
    expect(r2.error).toBeNull();
    const inventado = await nuevoCliente().auth.refreshSession({ refresh_token: 'no-existe-este-token' });
    expect(inventado.error).toMatchObject({ status: 400, code: 'refresh_token_not_found' });
    // Fuera del intervalo: se cierra la sesión entera.
    await local.base().db.query(`update auth.refresh_tokens set revocado_at = now() - interval '1 minute' where revocado_at is not null`);
    const viejo = await nuevoCliente().auth.refreshSession({ refresh_token: primero });
    expect(viejo.error).toMatchObject({ status: 400, code: 'refresh_token_already_used' });
    const hijo = await nuevoCliente().auth.refreshSession({ refresh_token: r1.data.session!.refresh_token });
    expect(hijo.error).not.toBeNull();
  });

  it('logout (local) cierra ESA sesión: el access token ya no pasa getUser y el refresh no sirve; las otras siguen', async () => {
    const a = await logueado(ADMIN_PRUEBA.email, ADMIN_PRUEBA.password);
    const b = await logueado(ADMIN_PRUEBA.email, ADMIN_PRUEBA.password);
    const { data: sesionA } = await a.cliente.auth.getSession();
    expect((await a.cliente.auth.signOut({ scope: 'local' })).error).toBeNull();
    const anon = nuevoCliente();
    expect((await anon.auth.getUser(a.token)).error).toMatchObject({ name: 'AuthSessionMissingError' });
    expect((await anon.auth.refreshSession({ refresh_token: sesionA.session!.refresh_token })).error).not.toBeNull();
    expect((await anon.auth.getUser(b.token)).data.user?.id).toBe(idAdmin);
    // scope 'others' deja solo la actual.
    const c = await logueado(ADMIN_PRUEBA.email, ADMIN_PRUEBA.password);
    expect((await c.cliente.auth.signOut({ scope: 'others' })).error).toBeNull();
    expect((await anon.auth.getUser(b.token)).error).toMatchObject({ name: 'AuthSessionMissingError' });
    expect((await anon.auth.getUser(c.token)).data.user?.id).toBe(idAdmin);
  });

  it('exige una clave del proyecto en apikey y content-type JSON para escribir', async () => {
    const sinClave = await fetch(`${local.url}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(ADMIN_PRUEBA),
    });
    expect(sinClave.status).toBe(401);
    const texto = await fetch(`${local.url}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: { apikey: CLAVE_ANON, 'content-type': 'text/plain' },
      body: JSON.stringify(ADMIN_PRUEBA),
    });
    expect(texto.status).toBe(415);
  });
});

describe('RPC y Storage con el JWT de la usuaria', () => {
  const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);

  it('admin_yo / admin_resumen: la admin sí; una clienta autenticada 42501 (403); JWT vencido o inválido 401', async () => {
    const admin = await logueado(ADMIN_PRUEBA.email, ADMIN_PRUEBA.password);
    expect(await admin.cliente.rpc('admin_yo')).toMatchObject({ error: null, data: { id: idAdmin, email: ADMIN_PRUEBA.email } });
    const resumen = await admin.cliente.rpc('admin_resumen');
    expect(resumen.error).toBeNull();
    expect(resumen.data).toMatchObject({ ventas: expect.any(Object), cron: expect.any(Object) });

    const clienta = await logueado(CLIENTA.email, CLIENTA.password);
    const prohibido = await clienta.cliente.rpc('admin_yo');
    expect(prohibido.status).toBe(403);
    expect(prohibido.error?.code).toBe('42501');
    expect((await clienta.cliente.rpc('admin_resumen')).error?.code).toBe('42501');

    const claims = verificarJwt(SECRETO, admin.token)!;
    const conToken = (token: string) =>
      fetch(`${local.url}/rest/v1/rpc/admin_yo`, {
        method: 'POST',
        headers: { apikey: CLAVE_ANON, authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      });
    expect((await conToken(firmarJwt(SECRETO, { ...claims, exp: Math.floor(Date.now() / 1000) - 1 }))).status).toBe(401);
    expect((await conToken(firmarJwt('otra-clave', claims))).status).toBe(401);
    expect((await conToken(`${admin.token}x`)).status).toBe(401);
    // auth.uid() sale del JWT: una RPC pública sigue andando con el rol authenticated.
    expect((await admin.cliente.rpc('catalogo_publico')).error).toBeNull();
  });

  it('Storage: la admin sube y borra en productos (políticas con es_admin()); la clienta no; nadie sube comprobantes con su JWT', async () => {
    const admin = await logueado(ADMIN_PRUEBA.email, ADMIN_PRUEBA.password);
    const subida = await admin.cliente.storage.from('productos').upload('test/a.webp', WEBP, { contentType: 'image/webp' });
    expect(subida.error).toBeNull();
    expect(local.objetos.has('productos/test/a.webp')).toBe(true);
    const { rows } = await local.base().db.query<{ owner: string }>(`select owner from storage.objects where bucket_id = 'productos' and name = 'test/a.webp'`);
    expect(rows[0]!.owner).toBe(idAdmin);
    // upsert (SELECT + UPDATE)
    expect((await admin.cliente.storage.from('productos').upload('test/a.webp', WEBP, { contentType: 'image/webp', upsert: true })).error).toBeNull();
    // URL pública (sin credenciales): los buckets públicos sí; los privados y lo que no existe, 404.
    const publica = await fetch(admin.cliente.storage.from('productos').getPublicUrl('test/a.webp').data.publicUrl);
    expect(publica.status).toBe(200);
    expect(publica.headers.get('content-type')).toBe('image/webp');
    expect(new Uint8Array(await publica.arrayBuffer())).toEqual(new Uint8Array(WEBP));
    expect((await fetch(`${local.url}/storage/v1/object/public/productos/test/no-existe.webp`)).status).toBe(404);
    expect((await fetch(`${local.url}/storage/v1/object/public/comprobantes/test/a.webp`)).status).toBe(404);
    expect((await fetch(`${local.url}/storage/v1/object/public/productos/..%2Fx`)).status).toBe(400);

    const clienta = await logueado(CLIENTA.email, CLIENTA.password);
    const prohibida = await clienta.cliente.storage.from('productos').upload('test/b.webp', WEBP, { contentType: 'image/webp' });
    expect(prohibida.error).not.toBeNull();
    expect(local.objetos.has('productos/test/b.webp')).toBe(false);
    // La clienta no ve (ni borra) lo de la admin.
    expect((await clienta.cliente.storage.from('productos').remove(['test/a.webp'])).data).toEqual([]);
    expect(local.objetos.has('productos/test/a.webp')).toBe(true);

    const comprobante = await admin.cliente.storage
      .from('comprobantes')
      .upload('pedidos/1/x.pdf', new TextEncoder().encode('%PDF-1.4'), { contentType: 'application/pdf' });
    expect(comprobante.error).not.toBeNull();

    const borrado = await admin.cliente.storage.from('productos').remove(['test/a.webp']);
    expect(borrado.error).toBeNull();
    expect(borrado.data).toEqual([expect.objectContaining({ name: 'test/a.webp' })]);
    expect(local.objetos.has('productos/test/a.webp')).toBe(false);

    const vencido = firmarJwt(SECRETO, { ...verificarJwt(SECRETO, admin.token)!, exp: 1 });
    const r = await fetch(`${local.url}/storage/v1/object/productos/test/c.webp`, {
      method: 'POST',
      headers: { apikey: CLAVE_ANON, authorization: `Bearer ${vencido}`, 'content-type': 'image/webp' },
      body: WEBP,
    });
    expect(r.status).toBe(401);
  });
});

describe('comprobantes (bucket privado): URL firmada y borrado con la sesión de la admin', () => {
  const PDF = new TextEncoder().encode('%PDF-1.4\n%%EOF');
  const PATH = 'pedidos/77/0f8fad5b-d9cb-469f-a165-70394a6f0077.pdf';

  it('solo la admin firma (y la URL vence o no sirve para otro archivo); borrar exige que esté en la cola', async () => {
    const servicio = createClient(local.url, CLAVE_SERVICIO, opcionesCliente);
    expect((await servicio.storage.from('comprobantes').upload(PATH, PDF, { contentType: 'application/pdf' })).error).toBeNull();
    const admin = await logueado(ADMIN_PRUEBA.email, ADMIN_PRUEBA.password);
    const clienta = await logueado(CLIENTA.email, CLIENTA.password);

    const firmada = await admin.cliente.storage.from('comprobantes').createSignedUrl(PATH, 300);
    expect(firmada.error).toBeNull();
    const archivo = await fetch(firmada.data!.signedUrl);
    expect(archivo.status).toBe(200);
    expect(archivo.headers.get('content-type')).toBe('application/pdf');
    expect(new Uint8Array(await archivo.arrayBuffer())).toEqual(PDF);
    // El token es de ESE archivo; adulterado o de otro path no sirve.
    const url = new URL(firmada.data!.signedUrl);
    expect((await fetch(`${url.origin}${url.pathname.replace('0077.pdf', '0078.pdf')}${url.search}`)).status).toBe(400);
    expect((await fetch(`${url.origin}${url.pathname}?token=${url.searchParams.get('token')!}x`)).status).toBe(400);
    expect((await fetch(`${url.origin}${url.pathname}`)).status).toBe(400);

    // La clienta (y la clave anon) no pueden firmar: para ellas el archivo "no existe".
    expect((await clienta.cliente.storage.from('comprobantes').createSignedUrl(PATH, 300)).error?.message).toBe('Object not found');
    expect((await nuevoCliente().storage.from('comprobantes').createSignedUrl(PATH, 300)).error).not.toBeNull();
    // Varias: por path, con error en las que no existen.
    const varias = await admin.cliente.storage.from('comprobantes').createSignedUrls([PATH, 'pedidos/77/no-existe.pdf'], 60);
    expect(varias.data?.map((d) => [d.path, d.signedUrl !== null, d.error !== null])).toEqual([
      [PATH, true, false],
      ['pedidos/77/no-existe.pdf', false, true],
    ]);

    // Borrar: ni la admin puede si el path no está en comprobantes_por_borrar.
    expect((await admin.cliente.storage.from('comprobantes').remove([PATH])).data).toEqual([]);
    expect(local.objetos.has(`comprobantes/${PATH}`)).toBe(true);
    await local.base().db.query(`insert into public.comprobantes_por_borrar (path) values ($1)`, [PATH]);
    expect((await clienta.cliente.storage.from('comprobantes').remove([PATH])).data).toEqual([]);
    expect((await admin.cliente.storage.from('comprobantes').remove([PATH])).data).toEqual([expect.objectContaining({ name: PATH })]);
    expect(local.objetos.has(`comprobantes/${PATH}`)).toBe(false);
    await local.base().db.query(`delete from public.comprobantes_por_borrar`);
  });
});

describe('recuperar contraseña (token_hash + verifyOtp, el flujo de SSR)', () => {
  it('recover siempre responde lo mismo; el link se usa una vez y permite cambiar la contraseña', async () => {
    const email = 'recupera@sheglam.test';
    await crearUsuario(email, 'contraseña-vieja-123', true);
    const anon = createClient(local.url, CLAVE_ANON, { auth: { ...opcionesCliente.auth, flowType: 'implicit' } });
    const existe = await anon.auth.resetPasswordForEmail(email, { redirectTo: 'http://localhost:4321/admin/recuperar/nueva' });
    const noExiste = await anon.auth.resetPasswordForEmail('nadie@sheglam.test', { redirectTo: 'http://localhost:4321/admin/recuperar/nueva' });
    expect(existe).toEqual(noExiste);
    expect(existe.error).toBeNull();

    const r = await fetch(`${local.url}/__test/recuperaciones?email=${encodeURIComponent(email)}`, { headers: { 'content-type': 'application/json' } });
    const [rec] = (await r.json()) as { tokenHash: string; enlace: string }[];
    expect(rec!.enlace).toBe(`http://localhost:4321/admin/recuperar/nueva?token_hash=${rec!.tokenHash}&type=recovery`);
    expect(local.auth.recuperaciones.some((x) => x.email === 'nadie@sheglam.test')).toBe(false);

    // Con @supabase/ssr y un frasco de cookies, como el servidor de la tienda.
    const frasco = new Map<string, string>();
    const servidor = createServerClient(local.url, CLAVE_ANON, {
      cookieOptions: { name: 'sg-admin' },
      cookies: {
        getAll: () => [...frasco].map(([name, value]) => ({ name, value })),
        setAll: (lista) => {
          for (const c of lista) {
            if (c.options.maxAge === 0) frasco.delete(c.name);
            else frasco.set(c.name, c.value);
          }
        },
      },
    });
    const verificado = await servidor.auth.verifyOtp({ type: 'recovery', token_hash: rec!.tokenHash });
    expect(verificado.error).toBeNull();
    expect([...frasco.keys()].some((k) => k.startsWith('sg-admin'))).toBe(true);
    expect((await servidor.auth.updateUser({ password: 'contraseña-nueva-456' })).error).toBeNull();
    expect((await servidor.auth.updateUser({ password: 'contraseña-nueva-456' })).error).toMatchObject({ code: 'same_password' });

    // Usado una vez: no vuelve a servir.
    expect((await nuevoCliente().auth.verifyOtp({ type: 'recovery', token_hash: rec!.tokenHash })).error).toMatchObject({ status: 403, code: 'otp_expired' });
    expect((await nuevoCliente().auth.signInWithPassword({ email, password: 'contraseña-vieja-123' })).error?.code).toBe('invalid_credentials');
    expect((await nuevoCliente().auth.signInWithPassword({ email, password: 'contraseña-nueva-456' })).error).toBeNull();
  });

  it('un link vencido (más de una hora) no sirve', async () => {
    const email = 'vencida@sheglam.test';
    await crearUsuario(email, 'contraseña-vieja-123', true);
    await createClient(local.url, CLAVE_ANON, { auth: { ...opcionesCliente.auth, flowType: 'implicit' } }).auth.resetPasswordForEmail(email);
    const rec = local.auth.recuperaciones.find((x) => x.email === email)!;
    await local.base().db.query(`update auth.users set recovery_sent_at = now() - interval '61 minutes' where email = $1`, [email]);
    expect((await nuevoCliente().auth.verifyOtp({ type: 'recovery', token_hash: rec.tokenHash })).error).toMatchObject({ code: 'otp_expired' });
  });
});

describe('@supabase/ssr en el servidor: cookies, getUser y refresh automático', () => {
  it('login → cookies → otra request con esas cookies: getUser ok; con el token por vencer, refresca y reescribe las cookies', async () => {
    const corto = await iniciarSupabaseLocal({ puerto: 0, permitirTest: true, adminPrueba: true, auth: { duracionSegundos: 60 } });
    try {
      const frasco = new Map<string, string>();
      const escritas: string[] = [];
      const cliente = () =>
        createServerClient(corto.url, CLAVE_ANON, {
          cookieOptions: { name: 'sg-admin', httpOnly: true, sameSite: 'lax', path: '/' },
          cookies: {
            getAll: () => [...frasco].map(([name, value]) => ({ name, value })),
            setAll: (lista) => {
              for (const c of lista) {
                escritas.push(c.name);
                if (c.options.maxAge === 0) frasco.delete(c.name);
                else frasco.set(c.name, c.value);
              }
            },
          },
        });
      expect((await cliente().auth.signInWithPassword(ADMIN_PRUEBA)).error).toBeNull();
      const antes = new Map(frasco);
      expect(antes.size).toBeGreaterThan(0);
      escritas.length = 0;
      // 60 s de vida < margen de 90 s de supabase-js: el próximo getUser refresca primero.
      const segunda = cliente();
      const { data, error } = await segunda.auth.getUser();
      expect(error).toBeNull();
      expect(data.user?.email).toBe(ADMIN_PRUEBA.email);
      expect(escritas.length).toBeGreaterThan(0);
      expect([...frasco.values()].join()).not.toBe([...antes.values()].join());
      // RPC con la sesión refrescada.
      expect((await segunda.rpc('admin_yo')).error).toBeNull();
      // Sin cookies: sin sesión.
      frasco.clear();
      expect((await cliente().auth.getUser()).error).toMatchObject({ name: 'AuthSessionMissingError' });
    } finally {
      await corto.cerrar();
    }
  });
});
