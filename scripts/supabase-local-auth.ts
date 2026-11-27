/**
 * Emulador MÍNIMO de Supabase Auth (GoTrue) para el Supabase local (scripts/supabase-local.ts). Solo lo que
 * usan supabase-js y @supabase/ssr en el panel de la admin. SOLO desarrollo y tests:
 *
 *   POST /auth/v1/token?grant_type=password       { email, password } → sesión
 *   POST /auth/v1/token?grant_type=refresh_token  { refresh_token }   → sesión nueva (el refresh token rota)
 *   GET  /auth/v1/user                            Bearer <access_token> → usuario (verifica firma, vencimiento
 *                                                 y que la sesión siga existiendo, como GoTrue)
 *   PUT  /auth/v1/user                            Bearer + { password } → cambia la contraseña
 *   POST /auth/v1/logout?scope=global|local|others Bearer → 204
 *   POST /auth/v1/recover                         { email } (+ ?redirect_to=) → 200 {} SIEMPRE. No manda
 *                                                 nada: registra el link (recuperaciones) para los tests y,
 *                                                 en dev:local, lo muestra en la consola.
 *   POST /auth/v1/verify                          { type: 'recovery', token_hash } → sesión (el token se usa
 *                                                 una vez y vence a la hora)
 *
 * Sesión con la forma que espera supabase-js: { access_token, token_type: 'bearer', expires_in, expires_at,
 * refresh_token, user }. El access token es un JWT HS256 firmado con una clave local (aud y role
 * 'authenticated', sub, email, exp, session_id); el refresh token es opaco (en la base solo su SHA-256). Las
 * contraseñas se guardan con scrypt (node:crypto) en auth.users.encrypted_password del PGlite.
 *
 * Lo que NO emula (no lo usa la tienda): registro, magic links, OTP por SMS, OAuth, MFA, el flujo PKCE de
 * recuperación (?code=…: la tienda usa token_hash + verifyOtp, el flujo para SSR de la doc de Supabase),
 * /auth/v1/admin/* (create-admin es solo para el Supabase real) y los límites de envío de emails.
 */
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { PGlite } from '@electric-sql/pglite';

/**
 * Admin de PRUEBA del Supabase local (dev:local y Playwright la crean al arrancar). SOLO LOCAL: no es la
 * cuenta de nadie y no existe en ningún Supabase real.
 */
export const ADMIN_PRUEBA = { email: 'admin@sheglam.test', password: 'prueba-local-sheglam' } as const;

/** Vida del access token (como GoTrue por defecto). */
export const DURACION_TOKEN_SEGUNDOS = 3600;
/** Un refresh token ya usado sigue sirviendo este tiempo (requests concurrentes que refrescan a la vez). */
export const INTERVALO_REUSO_REFRESH_SEGUNDOS = 10;
/** El link de recuperación vence a la hora (GoTrue: mailer_otp_exp = 3600). */
export const VENCIMIENTO_RECUPERACION_SEGUNDOS = 3600;
/** Mínimo de GoTrue de fábrica (el panel exige 12: src/lib/admin/formularios.ts). */
const MIN_CONTRASENA_GOTRUE = 6;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------------------------------------------------------------------------
// JWT HS256
// ---------------------------------------------------------------------------
export interface ClaimsUsuario {
  sub: string;
  email: string;
  role: 'authenticated';
  aud: 'authenticated';
  exp: number;
  iat: number;
  session_id: string;
  [clave: string]: unknown;
}

const base64url = (texto: string) => Buffer.from(texto, 'utf8').toString('base64url');

export function firmarJwt(secreto: string, payload: Record<string, unknown>): string {
  const cabecera = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const cuerpo = base64url(JSON.stringify(payload));
  const firma = createHmac('sha256', secreto).update(`${cabecera}.${cuerpo}`).digest('base64url');
  return `${cabecera}.${cuerpo}.${firma}`;
}

/** ¿Tiene forma de JWT (tres partes base64url)? Las claves de prueba ('local-anon-key') no. */
export function pareceJwt(token: string): boolean {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token);
}

/**
 * Claims de un JWT de usuaria válido: firma HS256 con `secreto` (cualquier otro alg, incluido 'none', se
 * rechaza), sin vencer, aud/role 'authenticated', sub y session_id uuid. null si algo no cumple.
 */
export function verificarJwt(secreto: string, token: string, ahoraSegundos = Math.floor(Date.now() / 1000)): ClaimsUsuario | null {
  if (!pareceJwt(token)) return null;
  const [cabecera = '', cuerpo = '', firma = ''] = token.split('.');
  let header: unknown;
  let payload: unknown;
  try {
    header = JSON.parse(Buffer.from(cabecera, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(cuerpo, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof header !== 'object' || header === null || (header as { alg?: unknown }).alg !== 'HS256') return null;
  const esperada = createHmac('sha256', secreto).update(`${cabecera}.${cuerpo}`).digest();
  const recibida = Buffer.from(firma, 'base64url');
  if (recibida.length !== esperada.length || !timingSafeEqual(recibida, esperada)) return null;
  if (typeof payload !== 'object' || payload === null) return null;
  const p = payload as Partial<ClaimsUsuario>;
  if (p.role !== 'authenticated' || p.aud !== 'authenticated') return null;
  if (typeof p.sub !== 'string' || !UUID.test(p.sub)) return null;
  if (typeof p.session_id !== 'string' || !UUID.test(p.session_id)) return null;
  if (typeof p.exp !== 'number' || p.exp <= ahoraSegundos) return null;
  return p as ClaimsUsuario;
}

// ---------------------------------------------------------------------------
// Contraseñas (scrypt)
// ---------------------------------------------------------------------------
const SCRYPT = { N: 16384, r: 8, p: 1 } as const;

function derivar(contrasena: string, sal: Buffer, parametros: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolver, rechazar) => {
    scrypt(contrasena.normalize('NFKC'), sal, 32, { ...parametros, maxmem: 64 * 1024 * 1024 }, (error, clave) =>
      error ? rechazar(error) : resolver(clave),
    );
  });
}

/** 'scrypt$N$r$p$<sal base64url>$<hash base64url>' */
export async function hashContrasena(contrasena: string): Promise<string> {
  const sal = randomBytes(16);
  const hash = await derivar(contrasena, sal, SCRYPT);
  return `scrypt$${String(SCRYPT.N)}$${String(SCRYPT.r)}$${String(SCRYPT.p)}$${sal.toString('base64url')}$${hash.toString('base64url')}`;
}

let hashFalso: Promise<string> | null = null;

/**
 * Compara en tiempo constante. Sin hash (usuaria inexistente) igual calcula un scrypt contra uno falso: el
 * tiempo de respuesta no dice si el email existe.
 */
export async function verificarContrasena(contrasena: string, guardado: string | null | undefined): Promise<boolean> {
  hashFalso ??= hashContrasena(randomBytes(16).toString('hex'));
  const real = typeof guardado === 'string' && guardado.startsWith('scrypt$');
  const partes = (real ? guardado : await hashFalso).split('$');
  const [, n, r, p, sal = '', hash = ''] = partes;
  const esperado = Buffer.from(hash, 'base64url');
  const calculado = await derivar(contrasena, Buffer.from(sal, 'base64url'), { N: Number(n), r: Number(r), p: Number(p) });
  return real && esperado.length === calculado.length && timingSafeEqual(esperado, calculado);
}

export interface NuevoUsuarioAuth {
  email: string;
  password: string;
  admin?: boolean;
}

/** Crea una usuaria confirmada en auth.users (y su perfil, admin o no). Devuelve el id. */
export async function crearUsuarioAuth(db: PGlite, { email, password, admin = false }: NuevoUsuarioAuth): Promise<string> {
  const hash = await hashContrasena(password);
  const { rows } = await db.query<{ id: string }>(
    `insert into auth.users (email, encrypted_password, email_confirmed_at) values ($1, $2, now()) returning id`,
    [email.trim().toLowerCase(), hash],
  );
  const id = rows[0]!.id;
  await db.query(`insert into public.profiles (id, rol) values ($1, $2)`, [id, admin ? 'admin' : null]);
  return id;
}

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------
export class ErrorAuth extends Error {
  constructor(
    readonly status: number,
    readonly codigo: string,
    mensaje: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(mensaje);
  }
}

export interface RecuperacionRegistrada {
  email: string;
  tokenHash: string;
  redirectTo: string | null;
  /** El link que mandaría el email (plantilla: <redirect_to>?token_hash=…&type=recovery). */
  enlace: string | null;
  creadaAt: string;
}

export interface OpcionesAuthLocal {
  secreto: string;
  duracionSegundos: number;
  /** iss del JWT: <url del Supabase local>/auth/v1 (se conoce recién al escuchar). */
  emisor: () => string;
  /** Corre fn con la base, de a uno (PGlite es una sola conexión; la base cambia con /__test/reset). */
  conBase: <T>(fn: (db: PGlite) => Promise<T>) => Promise<T>;
  /** Mostrar los links de recuperación en la consola (dev:local). */
  mostrarLinks: boolean;
}

export interface PedidoAuth {
  metodo: string;
  /** Lo que sigue a /auth/v1 ('/token', '/user', …). */
  ruta: string;
  query: URLSearchParams;
  bearer: string | undefined;
  leerJson: () => Promise<Record<string, unknown>>;
}

/** cuerpo null = sin cuerpo (204). */
export interface RespuestaAuth {
  status: number;
  cuerpo: unknown;
}

interface FilaUsuario {
  id: string;
  email: string;
  encrypted_password: string | null;
  email_confirmed_at: Date | null;
  last_sign_in_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const sha256 = (texto: string) => createHash('sha256').update(texto).digest('hex');
const COLUMNAS = 'id, email, encrypted_password, email_confirmed_at, last_sign_in_at, created_at, updated_at';

export interface AuthLocal {
  manejar(pedido: PedidoAuth): Promise<RespuestaAuth>;
  /** Links de recuperación "enviados" (los últimos 100). */
  recuperaciones: RecuperacionRegistrada[];
  /** Verifica un access token (para RPC y Storage, como PostgREST: firma y vencimiento, no la sesión). */
  verificar(token: string): ClaimsUsuario | null;
}

export function crearAuthLocal(op: OpcionesAuthLocal): AuthLocal {
  const recuperaciones: RecuperacionRegistrada[] = [];
  const ahora = () => Math.floor(Date.now() / 1000);

  const usuarioJson = (u: FilaUsuario) => ({
    id: u.id,
    aud: 'authenticated',
    role: 'authenticated',
    email: u.email,
    email_confirmed_at: u.email_confirmed_at,
    phone: '',
    confirmed_at: u.email_confirmed_at,
    last_sign_in_at: u.last_sign_in_at,
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: {},
    identities: [],
    created_at: u.created_at,
    updated_at: u.updated_at,
    is_anonymous: false,
  });

  /** Emite access + refresh token para la sesión (la crea si no viene). */
  async function emitirSesion(db: PGlite, u: FilaUsuario, sesionExistente?: string) {
    let sesion = sesionExistente;
    if (!sesion) {
      const { rows } = await db.query<{ id: string }>(`insert into auth.sessions (user_id) values ($1) returning id`, [u.id]);
      sesion = rows[0]!.id;
    }
    const refresh = randomBytes(32).toString('base64url');
    await db.query(`insert into auth.refresh_tokens (token_hash, session_id) values ($1, $2)`, [sha256(refresh), sesion]);
    const iat = ahora();
    const exp = iat + op.duracionSegundos;
    const accessToken = firmarJwt(op.secreto, {
      aud: 'authenticated',
      exp,
      iat,
      iss: op.emisor(),
      sub: u.id,
      email: u.email,
      phone: '',
      app_metadata: { provider: 'email', providers: ['email'] },
      user_metadata: {},
      role: 'authenticated',
      aal: 'aal1',
      amr: [{ method: 'password', timestamp: iat }],
      session_id: sesion,
      is_anonymous: false,
    });
    return {
      access_token: accessToken,
      token_type: 'bearer',
      expires_in: op.duracionSegundos,
      expires_at: exp,
      refresh_token: refresh,
      user: usuarioJson(u),
    };
  }

  async function usuarioPorEmail(db: PGlite, email: string): Promise<FilaUsuario | null> {
    const { rows } = await db.query<FilaUsuario>(`select ${COLUMNAS} from auth.users where email = $1`, [email]);
    return rows[0] ?? null;
  }

  /** Bearer válido + sesión existente + usuaria existente (lo que exige GoTrue en /user y /logout). */
  async function autenticada(db: PGlite, bearer: string | undefined): Promise<{ claims: ClaimsUsuario; usuario: FilaUsuario }> {
    if (!bearer) throw new ErrorAuth(401, 'no_authorization', 'This endpoint requires a valid Bearer token');
    const claims = verificarJwt(op.secreto, bearer);
    if (!claims) throw new ErrorAuth(403, 'bad_jwt', 'invalid JWT: unable to parse or verify signature, token is expired or invalid');
    const { rows: sesiones } = await db.query(`select 1 from auth.sessions where id = $1 and user_id = $2`, [
      claims.session_id,
      claims.sub,
    ]);
    if (sesiones.length === 0) throw new ErrorAuth(403, 'session_not_found', 'Session from session_id claim in JWT does not exist');
    const { rows } = await db.query<FilaUsuario>(`select ${COLUMNAS} from auth.users where id = $1`, [claims.sub]);
    if (!rows[0]) throw new ErrorAuth(403, 'user_not_found', 'User from sub claim in JWT does not exist');
    return { claims, usuario: rows[0] };
  }

  const texto = (valor: unknown) => (typeof valor === 'string' ? valor : '');

  async function token(p: PedidoAuth): Promise<RespuestaAuth> {
    const tipo = p.query.get('grant_type');
    const cuerpo = await p.leerJson();
    if (tipo === 'password') {
      const email = texto(cuerpo['email']).trim().toLowerCase();
      const password = texto(cuerpo['password']);
      const usuario = email ? await op.conBase((db) => usuarioPorEmail(db, email)) : null;
      // scrypt fuera de la cola de la base (no la frena) y siempre, exista o no la usuaria.
      const ok = await verificarContrasena(password, usuario?.encrypted_password);
      if (!usuario || !ok || !password) throw new ErrorAuth(400, 'invalid_credentials', 'Invalid login credentials');
      if (!usuario.email_confirmed_at) throw new ErrorAuth(400, 'email_not_confirmed', 'Email not confirmed');
      const sesion = await op.conBase(async (db) => {
        const { rows } = await db.query<FilaUsuario>(
          `update auth.users set last_sign_in_at = now() where id = $1 returning ${COLUMNAS}`,
          [usuario.id],
        );
        return emitirSesion(db, rows[0]!);
      });
      return { status: 200, cuerpo: sesion };
    }
    if (tipo === 'refresh_token') {
      const refresh = texto(cuerpo['refresh_token']);
      if (!refresh) throw new ErrorAuth(400, 'validation_failed', 'refresh_token required');
      const sesion = await op.conBase(async (db) => {
        const { rows } = await db.query<{ session_id: string; reusable: boolean | null; revocado: boolean }>(
          `select session_id, revocado_at is not null as revocado,
                  revocado_at > now() - make_interval(secs => $2) as reusable
           from auth.refresh_tokens where token_hash = $1`,
          [sha256(refresh), INTERVALO_REUSO_REFRESH_SEGUNDOS],
        );
        const fila = rows[0];
        if (!fila) throw new ErrorAuth(400, 'refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found');
        if (fila.revocado && !fila.reusable) {
          // Reuso fuera del intervalo: como GoTrue, se cierra la sesión entera (alguien copió el token).
          await db.query(`delete from auth.sessions where id = $1`, [fila.session_id]);
          throw new ErrorAuth(400, 'refresh_token_already_used', 'Invalid Refresh Token: Already Used');
        }
        if (!fila.revocado) {
          await db.query(`update auth.refresh_tokens set revocado_at = now() where token_hash = $1`, [sha256(refresh)]);
        }
        const { rows: usuarios } = await db.query<FilaUsuario>(
          `select ${COLUMNAS.split(', ').map((c) => `u.${c}`).join(', ')}
           from auth.sessions s join auth.users u on u.id = s.user_id where s.id = $1`,
          [fila.session_id],
        );
        if (!usuarios[0]) throw new ErrorAuth(400, 'refresh_token_not_found', 'Invalid Refresh Token: Refresh Token Not Found');
        return emitirSesion(db, usuarios[0], fila.session_id);
      });
      return { status: 200, cuerpo: sesion };
    }
    throw new ErrorAuth(400, 'unsupported_grant_type', 'unsupported_grant_type');
  }

  async function recover(p: PedidoAuth): Promise<RespuestaAuth> {
    const email = texto((await p.leerJson())['email']).trim().toLowerCase();
    if (!email) throw new ErrorAuth(422, 'validation_failed', 'Password recovery requires an email');
    const redirectTo = p.query.get('redirect_to');
    await op.conBase(async (db) => {
      const usuario = await usuarioPorEmail(db, email);
      if (!usuario) return;
      const tokenHash = randomBytes(28).toString('hex');
      await db.query(`update auth.users set recovery_token = $1, recovery_sent_at = now() where id = $2`, [tokenHash, usuario.id]);
      let enlace: string | null = null;
      if (redirectTo) {
        try {
          const url = new URL(redirectTo);
          if (url.protocol === 'http:' || url.protocol === 'https:') {
            url.searchParams.set('token_hash', tokenHash);
            url.searchParams.set('type', 'recovery');
            enlace = url.toString();
          }
        } catch {
          enlace = null;
        }
      }
      recuperaciones.push({ email, tokenHash, redirectTo, enlace, creadaAt: new Date().toISOString() });
      if (recuperaciones.length > 100) recuperaciones.shift();
      if (op.mostrarLinks) console.log(`[supabase-local] Recuperar contraseña de ${email}: ${enlace ?? tokenHash}`);
    });
    // Siempre lo mismo: no dice si el email existe.
    return { status: 200, cuerpo: {} };
  }

  async function verify(p: PedidoAuth): Promise<RespuestaAuth> {
    const cuerpo = await p.leerJson();
    if (cuerpo['type'] !== 'recovery') {
      throw new ErrorAuth(400, 'validation_failed', 'El Supabase local solo verifica type=recovery con token_hash');
    }
    const tokenHash = texto(cuerpo['token_hash']);
    if (!/^[0-9a-f]{56}$/.test(tokenHash)) throw new ErrorAuth(403, 'otp_expired', 'Email link is invalid or has expired');
    const sesion = await op.conBase(async (db) => {
      const { rows } = await db.query<FilaUsuario>(
        `update auth.users set recovery_token = null, last_sign_in_at = now()
         where recovery_token = $1 and recovery_sent_at > now() - make_interval(secs => $2)
         returning ${COLUMNAS}`,
        [tokenHash, VENCIMIENTO_RECUPERACION_SEGUNDOS],
      );
      if (!rows[0]) throw new ErrorAuth(403, 'otp_expired', 'Email link is invalid or has expired');
      return emitirSesion(db, rows[0]);
    });
    return { status: 200, cuerpo: sesion };
  }

  async function actualizarUsuario(p: PedidoAuth): Promise<RespuestaAuth> {
    const cuerpo = await p.leerJson();
    const { usuario } = await op.conBase((db) => autenticada(db, p.bearer));
    const password = cuerpo['password'];
    if (password === undefined) return { status: 200, cuerpo: usuarioJson(usuario) };
    if (typeof password !== 'string' || password.length < MIN_CONTRASENA_GOTRUE) {
      throw new ErrorAuth(422, 'weak_password', `Password should be at least ${String(MIN_CONTRASENA_GOTRUE)} characters.`, {
        weak_password: { reasons: ['length'] },
      });
    }
    if (await verificarContrasena(password, usuario.encrypted_password)) {
      throw new ErrorAuth(422, 'same_password', 'New password should be different from the old password.');
    }
    const hash = await hashContrasena(password);
    const actualizado = await op.conBase(async (db) => {
      const { rows } = await db.query<FilaUsuario>(
        `update auth.users set encrypted_password = $1, updated_at = now() where id = $2 returning ${COLUMNAS}`,
        [hash, usuario.id],
      );
      return rows[0]!;
    });
    return { status: 200, cuerpo: usuarioJson(actualizado) };
  }

  async function logout(p: PedidoAuth): Promise<RespuestaAuth> {
    const scope = p.query.get('scope') ?? 'global';
    if (scope !== 'global' && scope !== 'local' && scope !== 'others') {
      throw new ErrorAuth(400, 'validation_failed', 'scope inválido');
    }
    await op.conBase(async (db) => {
      const { claims } = await autenticada(db, p.bearer);
      if (scope === 'local') await db.query(`delete from auth.sessions where id = $1`, [claims.session_id]);
      else if (scope === 'others') {
        await db.query(`delete from auth.sessions where user_id = $1 and id <> $2`, [claims.sub, claims.session_id]);
      } else await db.query(`delete from auth.sessions where user_id = $1`, [claims.sub]);
    });
    return { status: 204, cuerpo: null };
  }

  async function manejar(p: PedidoAuth): Promise<RespuestaAuth> {
    try {
      if (p.metodo === 'POST' && p.ruta === '/token') return await token(p);
      if (p.metodo === 'GET' && p.ruta === '/user') {
        const { usuario } = await op.conBase((db) => autenticada(db, p.bearer));
        return { status: 200, cuerpo: usuarioJson(usuario) };
      }
      if (p.metodo === 'PUT' && p.ruta === '/user') return await actualizarUsuario(p);
      if (p.metodo === 'POST' && p.ruta === '/logout') return await logout(p);
      if (p.metodo === 'POST' && p.ruta === '/recover') return await recover(p);
      if (p.metodo === 'POST' && p.ruta === '/verify') return await verify(p);
      throw new ErrorAuth(404, 'not_found', `El Supabase local no emula ${p.metodo} /auth/v1${p.ruta}`);
    } catch (error) {
      if (!(error instanceof ErrorAuth)) throw error;
      return { status: error.status, cuerpo: { code: error.codigo, error_code: error.codigo, msg: error.message, ...error.extra } };
    }
  }

  return { manejar, recuperaciones, verificar: (t) => verificarJwt(op.secreto, t) };
}
