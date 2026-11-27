/**
 * Acceso al panel (src/lib/admin/acceso.ts y formularios.ts): rutas protegidas, redirect seguro después del
 * login, decisión del middleware según la sesión y chequeo de Origin de las APIs.
 */
import { describe, expect, it } from 'vitest';
import {
  decidirAcceso,
  normalizarRuta,
  rechazoOrigenApi,
  resolverEstadoSesion,
  rutaVolverSegura,
  urlLogin,
  zonaAdmin,
  type EstadoSesion,
  type FuentesSesion,
} from '../../src/lib/admin/acceso';
import {
  LoginSchema,
  NuevaContrasenaSchema,
  RecuperarSchema,
  avisoDe,
  camposDe,
  mensajeEsperaAdmin,
  primerError,
} from '../../src/lib/admin/formularios';

describe('zonaAdmin: qué protege el middleware', () => {
  it.each([
    ['/admin', 'pagina'],
    ['/admin/', 'pagina'],
    ['/admin/pedidos', 'pagina'],
    ['/admin/pedidos/SG-000001', 'pagina'],
    ['/ADMIN', 'pagina'],
    ['/Admin/Pedidos', 'pagina'],
    ['//admin', 'pagina'],
    ['/%61dmin', 'pagina'],
    ['/%2561dmin', 'pagina'],
    ['/admin%2Fpedidos', 'pagina'],
    ['/administrar', 'pagina'],
    ['/admin/loginx', 'pagina'],
    ['/admin/login/otra', 'pagina'],
    ['/admin/login', 'publica'],
    ['/admin/login/', 'publica'],
    ['/admin/LOGIN', 'publica'],
    ['/admin/recuperar', 'publica'],
    ['/admin/recuperar/nueva', 'publica'],
    ['/admin/salir', 'publica'],
    ['/api/admin', 'api'],
    ['/api/admin/resumen', 'api'],
    ['/API/Admin/resumen', 'api'],
    ['/api//admin/resumen', 'api'],
    ['/', null],
    ['/producto/top-basico', null],
    ['/api/checkout', null],
    ['/pedido/SG-000001', null],
  ] as const)('%s → %s', (ruta, zona) => {
    expect(zonaAdmin(ruta)).toBe(zona);
  });

  it('lo que no se puede decodificar falla cerrado (protegido, nunca público)', () => {
    expect(normalizarRuta('/admin/%E0%A4%A')).toBeNull();
    expect(zonaAdmin('/admin/%E0%A4%A')).toBe('pagina');
    expect(zonaAdmin('/admin/login%E0%A4%A')).toBe('pagina');
    // Codificado de más (más vueltas de las que Astro decodifica): protegido.
    expect(normalizarRuta(`/${'%25'.repeat(8)}61dmin`)).toBeNull();
  });

  it('normalizarRuta junta barras, saca la final y pasa a minúsculas', () => {
    expect(normalizarRuta('//Admin///Pedidos//')).toBe('/admin/pedidos');
    expect(normalizarRuta('/admin\\login')).toBe('/admin/login');
    expect(normalizarRuta('/')).toBe('/');
  });
});

describe('rutaVolverSegura: sin open redirect', () => {
  it.each([
    ['/admin', '/admin'],
    ['/admin/pedidos', '/admin/pedidos'],
    ['/admin/pedidos?estado=pagado&revisar=1', '/admin/pedidos?estado=pagado&revisar=1'],
    ['/admin/pedidos/SG-000123', '/admin/pedidos/SG-000123'],
  ])('acepta %s', (valor, esperado) => {
    expect(rutaVolverSegura(valor)).toBe(esperado);
  });

  it.each([
    null,
    undefined,
    '',
    'https://malo.example/admin',
    '//malo.example/admin',
    '/\\malo.example/admin',
    '\\\\malo.example',
    'javascript:alert(1)',
    '/admin\u0000',
    '/admin\n/x',
    '/adminx',
    '/administrar',
    '/admin/login',
    '/admin/login?volver=/admin',
    '/admin/salir',
    '/admin/recuperar/nueva?token_hash=abc',
    '/api/admin/resumen',
    '/',
    '/producto/top',
    '/admin/../producto/top',
    'admin/pedidos',
    `/admin/${'x'.repeat(600)}`,
  ])('rechaza %s → /admin', (valor) => {
    expect(rutaVolverSegura(valor)).toBe('/admin');
  });

  it('urlLogin: con ?volver= salvo para el inicio', () => {
    expect(urlLogin('/admin')).toBe('/admin/login');
    expect(urlLogin('/admin/pedidos?estado=pagado')).toBe('/admin/login?volver=%2Fadmin%2Fpedidos%3Festado%3Dpagado');
    expect(urlLogin('https://malo.example')).toBe('/admin/login');
  });
});

describe('decidirAcceso', () => {
  const admin: EstadoSesion = { tipo: 'admin', id: 'x', email: 'a@b.c' };
  it('admin: pasa (páginas y APIs)', () => {
    expect(decidirAcceso('pagina', admin, '/admin')).toEqual({ tipo: 'permitir' });
    expect(decidirAcceso('api', admin, '/api/admin/resumen')).toEqual({ tipo: 'permitir' });
  });
  it('sin sesión: página → login con volver; API → 401', () => {
    expect(decidirAcceso('pagina', { tipo: 'sin_sesion' }, '/admin/pedidos?estado=pagado')).toEqual({
      tipo: 'redirigir',
      destino: '/admin/login?volver=%2Fadmin%2Fpedidos%3Festado%3Dpagado',
    });
    expect(decidirAcceso('api', { tipo: 'sin_sesion' }, '/api/admin/resumen')).toEqual({ tipo: 'rechazar', status: 401 });
  });
  it('con sesión sin rol: página → 404; API → 403', () => {
    expect(decidirAcceso('pagina', { tipo: 'no_admin' }, '/admin')).toEqual({ tipo: 'rechazar', status: 404 });
    expect(decidirAcceso('api', { tipo: 'no_admin' }, '/api/admin/resumen')).toEqual({ tipo: 'rechazar', status: 403 });
  });
  it('error de Auth o de la base: 503 (no se la manda al login por un corte)', () => {
    expect(decidirAcceso('pagina', { tipo: 'error' }, '/admin')).toEqual({ tipo: 'rechazar', status: 503 });
    expect(decidirAcceso('api', { tipo: 'error' }, '/api/admin/x')).toEqual({ tipo: 'rechazar', status: 503 });
  });
});

describe('resolverEstadoSesion: getUser + admin_yo', () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  const fuentes = (usuario: Awaited<ReturnType<FuentesSesion['usuario']>> | Error, yo?: Awaited<ReturnType<FuentesSesion['adminYo']>> | Error): FuentesSesion & { llamadasYo: number } => {
    const f = {
      llamadasYo: 0,
      usuario: () => (usuario instanceof Error ? Promise.reject(usuario) : Promise.resolve(usuario)),
      adminYo: () => {
        f.llamadasYo++;
        if (yo instanceof Error) return Promise.reject(yo);
        return Promise.resolve(yo ?? { ok: false as const, codigo: 'X' });
      },
    };
    return f;
  };

  it('sin usuaria: sin_sesion (y no consulta el rol)', async () => {
    const f = fuentes(null);
    expect(await resolverEstadoSesion(f)).toEqual({ tipo: 'sin_sesion' });
    expect(f.llamadasYo).toBe(0);
  });
  it('Auth caído o que tira: error', async () => {
    expect(await resolverEstadoSesion(fuentes('error'))).toEqual({ tipo: 'error' });
    expect(await resolverEstadoSesion(fuentes(new Error('red')))).toEqual({ tipo: 'error' });
  });
  it('admin_yo 42501: no_admin; otro error: error', async () => {
    expect(await resolverEstadoSesion(fuentes({ id: ID }, { ok: false, codigo: '42501' }))).toEqual({ tipo: 'no_admin' });
    expect(await resolverEstadoSesion(fuentes({ id: ID }, { ok: false, codigo: 'PGRST301' }))).toEqual({ tipo: 'error' });
    expect(await resolverEstadoSesion(fuentes({ id: ID }, { ok: false, codigo: undefined }))).toEqual({ tipo: 'error' });
    expect(await resolverEstadoSesion(fuentes({ id: ID }, new Error('red')))).toEqual({ tipo: 'error' });
  });
  it('admin: con su id y email; si la base devuelve otra cosa u otro id, error', async () => {
    expect(await resolverEstadoSesion(fuentes({ id: ID }, { ok: true, datos: { id: ID, email: 'a@b.c' } }))).toEqual({
      tipo: 'admin',
      id: ID,
      email: 'a@b.c',
    });
    const otro = '22222222-2222-4222-8222-222222222222';
    expect(await resolverEstadoSesion(fuentes({ id: ID }, { ok: true, datos: { id: otro, email: 'a@b.c' } }))).toEqual({ tipo: 'error' });
    expect(await resolverEstadoSesion(fuentes({ id: ID }, { ok: true, datos: true }))).toEqual({ tipo: 'error' });
  });
});

describe('rechazoOrigenApi: mismo origen', () => {
  const SITIO = 'https://sheglam.uy';
  const pedido = (metodo: string, headers: Record<string, string>) => new Request(`${SITIO}/api/admin/x`, { method: metodo, headers });
  it('escrituras: Origin del sitio obligatorio', () => {
    expect(rechazoOrigenApi(pedido('POST', { origin: SITIO }), SITIO)).toBeNull();
    expect(rechazoOrigenApi(pedido('POST', {}), SITIO)).not.toBeNull();
    expect(rechazoOrigenApi(pedido('DELETE', { origin: 'https://malo.example' }), SITIO)).not.toBeNull();
    expect(rechazoOrigenApi(pedido('PATCH', { origin: 'null' }), SITIO)).not.toBeNull();
  });
  it('lecturas: sin Origin pasa; otro Origin o Sec-Fetch-Site de otro sitio, no', () => {
    expect(rechazoOrigenApi(pedido('GET', {}), SITIO)).toBeNull();
    expect(rechazoOrigenApi(pedido('GET', { 'sec-fetch-site': 'same-origin' }), SITIO)).toBeNull();
    expect(rechazoOrigenApi(pedido('GET', { 'sec-fetch-site': 'none' }), SITIO)).toBeNull();
    expect(rechazoOrigenApi(pedido('GET', { 'sec-fetch-site': 'cross-site' }), SITIO)).not.toBeNull();
    expect(rechazoOrigenApi(pedido('GET', { 'sec-fetch-site': 'same-site' }), SITIO)).not.toBeNull();
    expect(rechazoOrigenApi(pedido('GET', { origin: 'https://malo.example' }), SITIO)).not.toBeNull();
    expect(rechazoOrigenApi(pedido('POST', { origin: SITIO, 'sec-fetch-site': 'cross-site' }), SITIO)).not.toBeNull();
  });
});

describe('formularios de acceso', () => {
  it('login: email normalizado; vacíos o raros no pasan', () => {
    expect(LoginSchema.parse({ email: '  Admin@SheGlam.UY ', password: 'x' })).toEqual({ email: 'admin@sheglam.uy', password: 'x' });
    expect(LoginSchema.safeParse({ email: 'sin-arroba', password: 'x' }).success).toBe(false);
    expect(LoginSchema.safeParse({ email: 'a@b.c', password: '' }).success).toBe(false);
    expect(LoginSchema.safeParse({ email: 'a@b.c', password: 'x'.repeat(201) }).success).toBe(false);
    expect(RecuperarSchema.safeParse({ email: 'a b@c.d' }).success).toBe(false);
  });

  it('contraseña nueva: 12+ caracteres, hasta 72 bytes, las dos iguales, token_hash con formato', () => {
    const token = 'a'.repeat(56);
    expect(NuevaContrasenaSchema.safeParse({ token_hash: token, password: 'doce-letras!', confirmacion: 'doce-letras!' }).success).toBe(true);
    expect(NuevaContrasenaSchema.safeParse({ token_hash: `pkce_${token}`, password: 'doce-letras!', confirmacion: 'doce-letras!' }).success).toBe(true);
    const corta = NuevaContrasenaSchema.safeParse({ token_hash: token, password: 'corta', confirmacion: 'corta' });
    expect(!corta.success && primerError(corta.error)).toMatch(/al menos 12/);
    const distintas = NuevaContrasenaSchema.safeParse({ token_hash: token, password: 'doce-letras!', confirmacion: 'otra-cosa-12' });
    expect(!distintas.success && primerError(distintas.error)).toMatch(/no coinciden/);
    const larga = 'ñ'.repeat(40); // 80 bytes
    expect(NuevaContrasenaSchema.safeParse({ token_hash: token, password: larga, confirmacion: larga }).success).toBe(false);
    expect(NuevaContrasenaSchema.safeParse({ token_hash: 'x<script>', password: 'doce-letras!', confirmacion: 'doce-letras!' }).success).toBe(false);
  });

  it('camposDe ignora archivos; mensajes y avisos', () => {
    const f = new FormData();
    f.set('email', 'a@b.c');
    f.set('archivo', new File(['x'], 'x.txt'));
    expect(camposDe(f)).toEqual({ email: 'a@b.c' });
    expect(mensajeEsperaAdmin(30)).toMatch(/Esperá 1 min/);
    expect(mensajeEsperaAdmin(601)).toMatch(/Esperá 11 min/);
    expect(avisoDe('sesion-cerrada')?.tipo).toBe('exito');
    expect(avisoDe('<script>')).toBeUndefined();
    expect(avisoDe('constructor')).toBeUndefined();
    expect(avisoDe(null)).toBeUndefined();
  });
});
