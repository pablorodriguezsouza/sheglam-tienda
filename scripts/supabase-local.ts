/**
 * "Supabase" local para e2e, sin Docker: PGlite con las migraciones + seed reales, detrás de un
 * servidor HTTP que emula SOLO lo que usa la tienda:
 *
 *   POST   /rest/v1/rpc/:fn                → como PostgREST: body JSON = argumentos con nombre; devuelve
 *                                            el valor JSON de la función tal cual.
 *   POST   /storage/v1/object/:bucket/*    → guarda el archivo en memoria; devuelve { Key, Id }.
 *   DELETE /storage/v1/object/:bucket      → { prefixes: [paths] } (lo que usa supabase-js `remove`);
 *                                            devuelve los objetos borrados (los que no existen se ignoran).
 *   DELETE /storage/v1/object/:bucket/*    → borra uno; 404 si no existe.
 *   GET    /storage/v1/object/public/:bucket/*  → el archivo (solo buckets públicos, sin credenciales), para
 *                                            que las fotos que sube el panel se vean en la tienda local.
 *   POST   /storage/v1/object/sign/:bucket/*  → { expiresIn } (supabase-js `createSignedUrl`): URL firmada si el
 *                                            objeto existe y el rol lo puede LEER (RLS de storage.objects);
 *                                            si no, 400 "Object not found", como Supabase.
 *   POST   /storage/v1/object/sign/:bucket    → { expiresIn, paths } (`createSignedUrls`): una por path, con
 *                                            error en los que no existen o no se pueden leer.
 *   GET    /storage/v1/object/sign/:bucket/*?token=…  → el archivo, si el token (HMAC, con vencimiento) es de
 *                                            ese objeto y no venció (sin credenciales, como en Supabase).
 *
 *   /auth/v1/*                              → lo mínimo de Supabase Auth (scripts/supabase-local-auth.ts):
 *                                            login con contraseña, refresh, user, logout, recover, verify.
 *
 * Claves: 'local-anon-key' → rol anon, 'local-service-key' → service_role; cualquier otra → 401.
 * Authorization: Bearer <JWT de usuaria> (el access token del Auth local) → rol authenticated con
 * request.jwt.claims (auth.uid() = sub), en RPC y en Storage (con las políticas de storage.objects evaluadas
 * en PGlite, que para escribir exigen es_admin()). JWT inválido o vencido → 401.
 * La RLS y los GRANT son los de las migraciones (anon NO puede llamar crear_pedido, etc.).
 *
 * Con SUPABASE_LOCAL_ADMIN_PRUEBA=1 (dev:local y Playwright) crea al arrancar la admin de PRUEBA
 * (ADMIN_PRUEBA en supabase-local-auth.ts; SOLO LOCAL), antes de la foto del reset: sobrevive a /__test/reset.
 *
 * Solo para pruebas, y solo con SUPABASE_LOCAL_TEST=1 (Playwright lo pone solo):
 *   POST /__test/reset    vuelve la base a como estaba al arrancar (MISMOS uuids: el catálogo que
 *                         cachea el Worker sigue siendo válido) y vacía el storage
 *   POST /__test/sql      { sql, params? } como superusuario → { rows } (preparar datos)
 *   GET  /__test/storage  lista lo subido
 *   POST /__test/usuario  { email, password, admin? } → { id } (usuaria de Auth confirmada, con su perfil)
 *   GET  /__test/recuperaciones?email=…  links de recuperación "enviados" por /auth/v1/recover
 *   GET  /__test/emails?para=…  emails "enviados" al emulador de Resend (abajo), los más nuevos al final
 *
 * Emulador de la API de Resend (solo con SUPABASE_LOCAL_TEST=1): POST /resend/emails con el cuerpo de
 * https://api.resend.com/emails → { id }; no manda nada, los guarda en memoria (hasta 500). La tienda lo usa
 * con RESEND_API_URL=<este servidor>/resend (solo fuera de producción) para que los e2e lean los links.
 *
 * Protecciones (aunque sea solo para desarrollo, /__test/sql es SQL como superusuario):
 *   - Escucha solo en loopback (127.0.0.1, ::1, localhost) y rechaza un Host que no lo sea (DNS
 *     rebinding), salvo SUPABASE_LOCAL_PERMITIR_RED=1.
 *   - CORS solo para el sitio local (http://localhost:4321 y http://127.0.0.1:4321, o el puerto de
 *     PUERTO_ASTRO). Cualquier otro Origin → 403.
 *   - /__test/* y /rest/v1/rpc exigen content-type: application/json: desde otra página no se pueden
 *     mandar sin un preflight de CORS, que se rechaza.
 *
 *   npm run supabase-local       # http://127.0.0.1:54321 (PUERTO=… y HOST=… para cambiarlo)
 */
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { PGlite } from '@electric-sql/pglite';
import { crearBase, type Base } from '../tests/db/base.ts';
import { ErrorRpc, NOMBRE_SQL, llamarRpc, type RolRpc } from '../tests/db/rpc.ts';
import {
  ADMIN_PRUEBA,
  DURACION_TOKEN_SEGUNDOS,
  crearAuthLocal,
  crearUsuarioAuth,
  pareceJwt,
  type ClaimsUsuario,
  type RecuperacionRegistrada,
} from './supabase-local-auth.ts';

export const CLAVE_ANON = 'local-anon-key';
export const CLAVE_SERVICIO = 'local-service-key';
const CLAVES = new Map<string, RolRpc>([
  [CLAVE_ANON, 'anon'],
  [CLAVE_SERVICIO, 'service_role'],
]);

const MAX_JSON = 1024 * 1024;
const MAX_ARCHIVO = 50 * 1024 * 1024;

export interface ObjetoGuardado {
  bucket: string;
  path: string;
  contentType: string;
  bytes: Buffer;
}

export interface EmailEmulado {
  id: string;
  para: string[];
  asunto: string;
  html: string;
  texto: string;
  cabeceras: Record<string, string>;
  fecha: string;
}

export interface SupabaseLocal {
  url: string;
  puerto: number;
  /** La base actual (cambia con /__test/reset). */
  base(): Base;
  objetos: Map<string, ObjetoGuardado>;
  /** Emails recibidos por el emulador de Resend (POST /resend/emails). */
  emails: EmailEmulado[];
  auth: {
    /** Clave HS256 de los access tokens (para que los tests armen JWT vencidos o adulterados). */
    secretoJwt: string;
    /** Links de recuperación "enviados" (no se manda nada). */
    recuperaciones: RecuperacionRegistrada[];
  };
  cerrar(): Promise<void>;
}

export interface OpcionesSupabaseLocal {
  /** 0 = puerto libre al azar. */
  puerto?: number;
  host?: string;
  /** Endpoints /__test/*. Por defecto, solo con SUPABASE_LOCAL_TEST=1. */
  permitirTest?: boolean;
  /** Escuchar en una interfaz de red y aceptar cualquier Host. Por defecto, solo con SUPABASE_LOCAL_PERMITIR_RED=1. */
  permitirRed?: boolean;
  /** Puertos del sitio local que pueden usarlo desde el navegador (CORS). Por defecto 4321 y PUERTO_ASTRO. */
  puertosSitio?: number[];
  /** Crear la admin de PRUEBA (ADMIN_PRUEBA) al arrancar. Por defecto, solo con SUPABASE_LOCAL_ADMIN_PRUEBA=1. */
  adminPrueba?: boolean;
  auth?: {
    /** Clave HS256 de los JWT. Por defecto, una al azar por proceso. */
    secretoJwt?: string;
    /** Vida del access token (s). Por defecto 3600, como GoTrue. */
    duracionSegundos?: number;
    /** Mostrar en la consola los links de recuperación de contraseña. */
    mostrarLinks?: boolean;
  };
}

/** Rol + claims con que se ejecuta un RPC o una operación de Storage. */
interface Credencial {
  rol: RolRpc;
  claims?: ClaimsUsuario;
}

const HOSTS_LOOPBACK = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);

export function esLoopback(host: string): boolean {
  return HOSTS_LOOPBACK.has(host.trim().toLowerCase());
}

/** Hostname de un header Host ('localhost:54321' → 'localhost', '[::1]:54321' → '[::1]'). */
export function hostnameDe(host: string | undefined): string {
  if (!host) return '';
  const h = host.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(0, h.indexOf(']') + 1);
  return h.split(':')[0] ?? '';
}

/** Orígenes del sitio local que pueden usar el Supabase local desde el navegador. */
export function origenesPermitidos(puertos: readonly number[]): Set<string> {
  const origenes = new Set<string>();
  for (const puerto of puertos) {
    origenes.add(`http://localhost:${String(puerto)}`);
    origenes.add(`http://127.0.0.1:${String(puerto)}`);
  }
  return origenes;
}

function puertosSitioPorDefecto(): number[] {
  const puertos = [4321];
  const astro = Number(process.env['PUERTO_ASTRO']);
  if (Number.isInteger(astro) && astro > 0 && !puertos.includes(astro)) puertos.push(astro);
  return puertos;
}

class ErrorHttp extends Error {
  constructor(
    readonly status: number,
    readonly cuerpo: Record<string, unknown>,
  ) {
    super(String(cuerpo['message'] ?? status));
  }
}

const errorPostgrest = (status: number, code: string, message: string) =>
  new ErrorHttp(status, { code, message, details: null, hint: null });
const errorStorage = (status: number, statusCode: string, error: string, message: string) =>
  new ErrorHttp(status, { statusCode, error, message });

function cabecera(req: IncomingMessage, nombre: string): string | undefined {
  const valor = req.headers[nombre];
  return Array.isArray(valor) ? valor[0] : valor;
}

/** Rol según apikey / Authorization (como el gateway de Supabase). null = clave inválida o ausente. */
export function rolDeClaves(apikey: string | undefined, authorization: string | undefined): RolRpc | null {
  const bearer = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!apikey && !bearer) return null;
  if (apikey !== undefined && !CLAVES.has(apikey)) return null;
  return CLAVES.get((bearer ?? apikey) as string) ?? null;
}

async function leerCuerpo(req: IncomingMessage, max: number): Promise<Buffer> {
  const partes: Buffer[] = [];
  let total = 0;
  for await (const parte of req as AsyncIterable<Buffer>) {
    total += parte.length;
    if (total > max)
      throw errorStorage(413, '413', 'Payload too large', 'The object exceeded the maximum allowed size');
    partes.push(parte);
  }
  return Buffer.concat(partes);
}

const json = (valor: unknown) => JSON.stringify(valor, (_k, v: unknown) => (typeof v === 'bigint' ? Number(v) : v));

export async function iniciarSupabaseLocal(opciones: OpcionesSupabaseLocal = {}): Promise<SupabaseLocal> {
  const permitirTest = opciones.permitirTest ?? process.env['SUPABASE_LOCAL_TEST'] === '1';
  const permitirRed = opciones.permitirRed ?? process.env['SUPABASE_LOCAL_PERMITIR_RED'] === '1';
  const origenes = origenesPermitidos(opciones.puertosSitio ?? puertosSitioPorDefecto());
  const host = opciones.host ?? '127.0.0.1';
  if (!permitirRed && !esLoopback(host)) {
    throw new Error(
      `supabase-local: HOST=${host} no es loopback (127.0.0.1, ::1, localhost). ` +
        'Expone SQL como superusuario: si de verdad lo querés en la red, SUPABASE_LOCAL_PERMITIR_RED=1.',
    );
  }
  let base = await crearBase();
  if (opciones.adminPrueba ?? process.env['SUPABASE_LOCAL_ADMIN_PRUEBA'] === '1') {
    await crearUsuarioAuth(base.db, { ...ADMIN_PRUEBA, admin: true });
  }
  // Foto inicial: el reset la restaura, así los ids de productos y variantes no cambian entre tests.
  const volcado = await base.db.dumpDataDir('none');
  const objetos = new Map<string, ObjetoGuardado>();
  const emails: EmailEmulado[] = [];

  // PGlite es una sola conexión: todo lo que toca la base va de a uno (incluido el reset).
  let cola: Promise<unknown> = Promise.resolve();
  const enExclusiva = <T>(fn: () => Promise<T>): Promise<T> => {
    const resultado = cola.then(fn, fn);
    cola = resultado.catch(() => undefined);
    return resultado;
  };

  let urlPublica = '';
  const secretoJwt = opciones.auth?.secretoJwt ?? randomBytes(32).toString('base64url');
  const auth = crearAuthLocal({
    secreto: secretoJwt,
    duracionSegundos: opciones.auth?.duracionSegundos ?? DURACION_TOKEN_SEGUNDOS,
    emisor: () => `${urlPublica}/auth/v1`,
    conBase: (fn) => enExclusiva(() => fn(base.db)),
    mostrarLinks: opciones.auth?.mostrarLinks ?? false,
  });

  /**
   * Como el gateway de Supabase: apikey (si viene) tiene que ser una clave del proyecto; un Bearer con forma
   * de JWT es una usuaria (firma y vencimiento, como PostgREST: no mira la sesión); si no, rolDeClaves.
   */
  function credencialDe(req: IncomingMessage): Credencial | null {
    const apikey = cabecera(req, 'apikey');
    const authorization = cabecera(req, 'authorization');
    const bearer = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1];
    if (bearer && !CLAVES.has(bearer) && pareceJwt(bearer)) {
      if (apikey !== undefined && !CLAVES.has(apikey)) return null;
      const claims = auth.verificar(bearer);
      return claims ? { rol: 'authenticated', claims } : null;
    }
    const rol = rolDeClaves(apikey, authorization);
    return rol ? { rol } : null;
  }

  type Tx = Parameters<Parameters<PGlite['transaction']>[0]>[0];
  /** Corre fn con el rol (y los claims) de la credencial, en una transacción: la RLS de storage.objects aplica. */
  function comoCredencial<T>(cred: Credencial, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return base.db.transaction(async (tx) => {
      await tx.exec(`set local role ${cred.rol}`);
      await tx.query(`select set_config('request.jwt.claims', $1, true)`, [cred.claims ? JSON.stringify(cred.claims) : '']);
      return fn(tx);
    });
  }

  async function rpc(req: IncomingMessage, cred: Credencial, fn: string): Promise<unknown> {
    const { rol } = cred;
    if (!NOMBRE_SQL.test(fn)) throw errorPostgrest(404, 'PGRST202', `No existe la función public.${fn}`);
    const texto = (await leerCuerpo(req, MAX_JSON)).toString('utf8').trim();
    let args: unknown = {};
    try {
      if (texto) args = JSON.parse(texto);
    } catch {
      throw errorPostgrest(400, 'PGRST102', 'El cuerpo no es JSON válido');
    }
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
      throw errorPostgrest(400, 'PGRST102', 'Los argumentos tienen que ser un objeto JSON');
    }
    for (const clave of Object.keys(args)) {
      if (!NOMBRE_SQL.test(clave)) throw errorPostgrest(400, 'PGRST202', `Argumento inválido: ${clave}`);
    }
    try {
      return await enExclusiva(() =>
        llamarRpc(base.db, fn, args as Record<string, unknown>, { rol, ...(cred.claims ? { claims: cred.claims } : {}) }),
      );
    } catch (error) {
      if (!(error instanceof ErrorRpc)) throw error;
      if (error.codigo === '42501') throw errorPostgrest(rol === 'anon' ? 401 : 403, error.codigo, error.message);
      if (error.codigo === 'PGRST202') throw errorPostgrest(404, error.codigo, error.message);
      throw errorPostgrest(400, error.codigo, error.message);
    }
  }

  const pathValido = (path: string) =>
    !!path && !path.split('/').some((p) => p === '' || p === '.' || p === '..') && /^[A-Za-z0-9._\-/]+$/.test(path);

  const sinPermiso = () => errorStorage(403, '403', 'Unauthorized', 'new row violates row-level security policy');

  async function subir(req: IncomingMessage, cred: Credencial, resto: string): Promise<unknown> {
    const [bucket = '', ...partes] = resto.split('/');
    const path = partes.map((p) => decodeURIComponent(p)).join('/');
    if (!/^[a-z0-9_-]+$/.test(bucket) || !pathValido(path)) {
      throw errorStorage(400, '400', 'InvalidKey', 'Nombre de archivo inválido');
    }
    // La clave anon nunca escribe (lo hace el servidor con la service role). Una usuaria (JWT) pasa por las
    // políticas de storage.objects: los buckets públicos los escribe solo la admin (es_admin()).
    if (cred.rol === 'anon') throw sinPermiso();
    const contentType = (cabecera(req, 'content-type') ?? 'application/octet-stream').split(';')[0]!.trim();
    if (contentType === 'multipart/form-data') {
      throw errorStorage(
        400,
        '400',
        'InvalidRequest',
        'El emulador solo acepta subidas binarias (Uint8Array / ArrayBuffer)',
      );
    }
    const bytes = await leerCuerpo(req, MAX_ARCHIVO);
    return enExclusiva(async () => {
      const { rows } = await base.db.query<{ file_size_limit: number | null; allowed_mime_types: string[] | null }>(
        `select file_size_limit::int, allowed_mime_types from storage.buckets where id = $1`,
        [bucket],
      );
      const config = rows[0];
      if (!config) throw errorStorage(404, '404', 'Bucket not found', 'Bucket not found');
      if (config.file_size_limit !== null && bytes.length > config.file_size_limit) {
        throw errorStorage(413, '413', 'Payload too large', 'The object exceeded the maximum allowed size');
      }
      if (config.allowed_mime_types && !config.allowed_mime_types.includes(contentType)) {
        throw errorStorage(400, '415', 'invalid_mime_type', `mime type ${contentType} is not supported`);
      }
      const clave = `${bucket}/${path}`;
      const existe = objetos.has(clave);
      if (existe && cabecera(req, 'x-upsert') !== 'true') {
        throw errorStorage(400, '409', 'Duplicate', 'The resource already exists');
      }
      const owner = cred.claims?.sub ?? null;
      let id: string;
      try {
        id = await comoCredencial(cred, async (tx) => {
          if (existe) {
            // upsert: como en Supabase, hace falta poder ver (SELECT) y actualizar (UPDATE) la fila.
            const { rows } = await tx.query<{ id: string }>(
              `update storage.objects set owner = $3 where bucket_id = $1 and name = $2 returning id`,
              [bucket, path, owner],
            );
            if (!rows[0]) throw sinPermiso();
            return rows[0].id;
          }
          const nuevo = randomUUID();
          await tx.query(`insert into storage.objects (id, bucket_id, name, owner) values ($1, $2, $3, $4)`, [
            nuevo,
            bucket,
            path,
            owner,
          ]);
          return nuevo;
        });
      } catch (error) {
        // 42501: new row violates row-level security policy
        if ((error as { code?: unknown }).code === '42501') throw sinPermiso();
        throw error;
      }
      objetos.set(clave, { bucket, path, contentType, bytes });
      return { Key: clave, Id: id };
    });
  }

  /**
   * DELETE /storage/v1/object/:bucket con { prefixes } (supabase-js `remove`): devuelve los borrados.
   * DELETE /storage/v1/object/:bucket/*path: borra uno (404 si no existe).
   */
  async function borrar(req: IncomingMessage, cred: Credencial, resto: string): Promise<unknown> {
    const [bucket = '', ...partes] = resto.split('/');
    if (!/^[a-z0-9_-]+$/.test(bucket)) throw errorStorage(400, '400', 'InvalidKey', 'Bucket inválido');
    if (cred.rol === 'anon') throw sinPermiso();
    const uno = partes.some((p) => p !== '');
    let paths: string[];
    if (uno) {
      paths = [partes.map((p) => decodeURIComponent(p)).join('/')];
    } else {
      let cuerpo: unknown;
      try {
        cuerpo = JSON.parse((await leerCuerpo(req, MAX_JSON)).toString('utf8'));
      } catch {
        throw errorStorage(400, '400', 'InvalidRequest', 'El cuerpo no es JSON válido');
      }
      const prefixes = (cuerpo as { prefixes?: unknown } | null)?.prefixes;
      if (!Array.isArray(prefixes) || prefixes.length === 0 || prefixes.some((p) => typeof p !== 'string')) {
        throw errorStorage(400, '400', 'InvalidRequest', 'Falta "prefixes"');
      }
      paths = prefixes as string[];
    }
    if (!paths.every(pathValido)) throw errorStorage(400, '400', 'InvalidKey', 'Nombre de archivo inválido');
    return enExclusiva(async () => {
      // Con las políticas del rol: como en Supabase, borrar exige DELETE y SELECT sobre la fila. Lo que la
      // RLS no deja ver no se borra (y no se informa como borrado).
      const nombres = await comoCredencial(cred, async (tx) => {
        const { rows } = await tx.query<{ name: string }>(
          `delete from storage.objects
           where bucket_id = $1 and name in (select jsonb_array_elements_text($2::jsonb)) returning name`,
          [bucket, JSON.stringify(paths)],
        );
        return new Set(rows.map((r) => r.name));
      });
      const borrados: { bucket_id: string; name: string }[] = [];
      for (const path of paths) {
        if (!nombres.has(path) || !objetos.delete(`${bucket}/${path}`)) continue;
        borrados.push({ bucket_id: bucket, name: path });
      }
      if (!uno) return borrados;
      if (borrados.length === 0) throw errorStorage(404, '404', 'not_found', 'Object not found');
      return { message: 'Successfully deleted' };
    });
  }

  // URLs firmadas (como Supabase: un token con el objeto y el vencimiento, firmado con una clave del servidor).
  const claveFirmas = `${secretoJwt}:storage-sign`;
  const firmaDe = (cuerpo: string) => createHmac('sha256', claveFirmas).update(cuerpo).digest('base64url');
  function tokenFirmado(clave: string, segundos: number): string {
    const cuerpo = Buffer.from(JSON.stringify({ url: clave, exp: Math.floor(Date.now() / 1000) + segundos }), 'utf8').toString('base64url');
    return `${cuerpo}.${firmaDe(cuerpo)}`;
  }
  function tokenValido(token: string, clave: string): boolean {
    const [cuerpo = '', firma = ''] = token.split('.');
    const esperada = Buffer.from(firmaDe(cuerpo), 'base64url');
    const recibida = Buffer.from(firma, 'base64url');
    if (!cuerpo || recibida.length !== esperada.length || !timingSafeEqual(recibida, esperada)) return false;
    try {
      const datos = JSON.parse(Buffer.from(cuerpo, 'base64url').toString('utf8')) as { url?: unknown; exp?: unknown };
      return datos.url === clave && typeof datos.exp === 'number' && datos.exp > Date.now() / 1000;
    } catch {
      return false;
    }
  }

  /** POST /storage/v1/object/sign/:bucket[/*path]: firma si existe y el rol lo puede leer (RLS). */
  async function firmar(req: IncomingMessage, cred: Credencial, resto: string): Promise<unknown> {
    const [bucket = '', ...partes] = resto.split('/');
    if (!/^[a-z0-9_-]+$/.test(bucket)) throw errorStorage(400, '400', 'InvalidKey', 'Bucket inválido');
    let cuerpo: { expiresIn?: unknown; paths?: unknown };
    try {
      cuerpo = JSON.parse((await leerCuerpo(req, MAX_JSON)).toString('utf8') || '{}') as typeof cuerpo;
    } catch {
      throw errorStorage(400, '400', 'InvalidRequest', 'El cuerpo no es JSON válido');
    }
    const segundos = cuerpo.expiresIn;
    if (typeof segundos !== 'number' || !Number.isInteger(segundos) || segundos < 1) {
      throw errorStorage(400, '400', 'InvalidRequest', 'expiresIn inválido');
    }
    const uno = partes.some((p) => p !== '');
    let paths: string[];
    if (uno) paths = [partes.map((p) => decodeURIComponent(p)).join('/')];
    else if (Array.isArray(cuerpo.paths) && cuerpo.paths.length > 0 && cuerpo.paths.every((p) => typeof p === 'string')) paths = cuerpo.paths as string[];
    else throw errorStorage(400, '400', 'InvalidRequest', 'Falta "paths"');
    if (!paths.every(pathValido)) throw errorStorage(400, '400', 'InvalidKey', 'Nombre de archivo inválido');
    const visibles = await enExclusiva(() =>
      comoCredencial(cred, async (tx) => {
        const { rows } = await tx.query<{ name: string }>(
          `select name from storage.objects where bucket_id = $1 and name in (select jsonb_array_elements_text($2::jsonb))`,
          [bucket, JSON.stringify(paths)],
        );
        return new Set(rows.map((r) => r.name));
      }),
    );
    const firmadas = paths.map((path) => {
      const existe = visibles.has(path) && objetos.has(`${bucket}/${path}`);
      return {
        path,
        error: existe ? null : 'Either the object does not exist or you do not have access to it',
        signedURL: existe ? `/object/sign/${bucket}/${path}?token=${tokenFirmado(`${bucket}/${path}`, segundos)}` : null,
      };
    });
    if (!uno) return firmadas;
    const [firmada] = firmadas;
    if (!firmada?.signedURL) throw errorStorage(400, '404', 'not_found', 'Object not found');
    return { signedURL: firmada.signedURL };
  }

  async function manejar(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const responder = (status: number, cuerpo: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(json(cuerpo));
    };

    // DNS rebinding: una página ajena que resuelva su dominio a 127.0.0.1 manda su propio Host.
    if (!permitirRed && !esLoopback(hostnameDe(cabecera(req, 'host')))) {
      responder(403, { message: 'Host no permitido (solo loopback)' });
      return;
    }
    // CORS solo para el sitio local. Sin Origin (Node, curl, el Worker) no es un navegador: pasa.
    const origen = cabecera(req, 'origin');
    if (origen !== undefined) {
      if (!origenes.has(origen)) {
        responder(403, { message: 'Origen no permitido' });
        return;
      }
      res.setHeader('access-control-allow-origin', origen);
      res.setHeader('vary', 'Origin');
      res.setHeader('access-control-allow-methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader(
        'access-control-allow-headers',
        'apikey, authorization, content-type, x-client-info, x-upsert, x-supabase-api-version',
      );
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlPedido = new URL(req.url ?? '/', 'http://localhost');
    const ruta = urlPedido.pathname;
    const esJson = (cabecera(req, 'content-type') ?? '').split(';')[0]?.trim().toLowerCase() === 'application/json';
    const leerObjetoJson = async (): Promise<Record<string, unknown>> => {
      const texto = (await leerCuerpo(req, MAX_JSON)).toString('utf8').trim();
      if (!texto) return {};
      let valor: unknown;
      try {
        valor = JSON.parse(texto);
      } catch {
        throw new ErrorHttp(400, { code: 'bad_json', msg: 'El cuerpo no es JSON válido' });
      }
      if (typeof valor !== 'object' || valor === null || Array.isArray(valor)) {
        throw new ErrorHttp(400, { code: 'bad_json', msg: 'El cuerpo tiene que ser un objeto JSON' });
      }
      return valor as Record<string, unknown>;
    };
    try {
      if (req.method === 'GET' && (ruta === '/' || ruta === '/rest/v1/')) {
        responder(200, { ok: true, servicio: 'supabase-local' });
        return;
      }

      if (ruta.startsWith('/auth/v1/')) {
        // Como el gateway: sin una clave del proyecto en apikey, 401.
        const apikey = cabecera(req, 'apikey');
        if (!apikey || !CLAVES.has(apikey)) throw new ErrorHttp(401, { message: 'Invalid API key' });
        // application/json obligatorio para escribir: desde otra página no se puede sin preflight (CORS).
        if ((req.method === 'POST' || req.method === 'PUT') && !esJson) {
          throw new ErrorHttp(415, { code: 'validation_failed', msg: 'Se espera content-type: application/json' });
        }
        const r = await auth.manejar({
          metodo: req.method ?? 'GET',
          ruta: ruta.slice('/auth/v1'.length),
          query: urlPedido.searchParams,
          bearer: cabecera(req, 'authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1],
          leerJson: leerObjetoJson,
        });
        res.writeHead(r.status, {
          'content-type': 'application/json; charset=utf-8',
          'x-supabase-api-version': '2024-01-01',
        });
        res.end(r.cuerpo === null ? undefined : json(r.cuerpo));
        return;
      }

      // Emulador de Resend (como https://api.resend.com/emails). Solo en modo test.
      if (permitirTest && req.method === 'POST' && ruta === '/resend/emails') {
        if (!esJson) throw new ErrorHttp(415, { message: 'Se espera content-type: application/json' });
        if (!/^Bearer \S+$/.test(cabecera(req, 'authorization') ?? '')) throw new ErrorHttp(401, { message: 'Falta la API key' });
        const cuerpo = await leerObjetoJson();
        const texto = (v: unknown) => (typeof v === 'string' ? v : '');
        const para = Array.isArray(cuerpo['to']) ? cuerpo['to'].filter((x): x is string => typeof x === 'string').map((x) => x.toLowerCase()) : [];
        if (para.length === 0 || !texto(cuerpo['subject'])) throw new ErrorHttp(422, { message: 'Faltan to / subject' });
        const cabeceras = typeof cuerpo['headers'] === 'object' && cuerpo['headers'] !== null ? (cuerpo['headers'] as Record<string, string>) : {};
        const email: EmailEmulado = { id: randomUUID(), para, asunto: texto(cuerpo['subject']), html: texto(cuerpo['html']), texto: texto(cuerpo['text']), cabeceras, fecha: new Date().toISOString() };
        emails.push(email);
        if (emails.length > 500) emails.splice(0, emails.length - 500);
        responder(200, { id: email.id });
        return;
      }

      if (permitirTest && ruta.startsWith('/__test/')) {
        // application/json obligatorio: desde otra página no se puede mandar sin preflight (que se rechaza).
        if (!esJson) throw new ErrorHttp(415, { message: 'Los endpoints /__test/* exigen content-type: application/json' });
        if (req.method === 'POST' && ruta === '/__test/reset') {
          await enExclusiva(async () => {
            const vieja = base;
            base = await crearBase({ desdeVolcado: volcado });
            objetos.clear();
            await vieja.db.close();
          });
          responder(200, { ok: true });
          return;
        }
        if (req.method === 'POST' && ruta === '/__test/sql') {
          let cuerpo: { sql?: unknown; params?: unknown };
          try {
            cuerpo = JSON.parse((await leerCuerpo(req, MAX_JSON)).toString('utf8') || '{}') as typeof cuerpo;
          } catch {
            throw new ErrorHttp(400, { message: 'El cuerpo no es JSON válido' });
          }
          if (typeof cuerpo.sql !== 'string') throw new ErrorHttp(400, { message: 'Falta "sql"' });
          const { sql, params } = cuerpo;
          try {
            const rows = await enExclusiva(async () => {
              if (Array.isArray(params)) return (await base.db.query(sql, params)).rows;
              const resultados = await base.db.exec(sql);
              return resultados.at(-1)?.rows ?? [];
            });
            responder(200, { rows });
          } catch (error) {
            throw new ErrorHttp(400, { message: (error as Error).message });
          }
          return;
        }
        if (req.method === 'POST' && ruta === '/__test/usuario') {
          const cuerpo = await leerObjetoJson();
          const { email, password, admin } = cuerpo;
          if (typeof email !== 'string' || typeof password !== 'string' || (admin !== undefined && typeof admin !== 'boolean')) {
            throw new ErrorHttp(400, { message: 'Se espera { email, password, admin? }' });
          }
          try {
            const id = await enExclusiva(() => crearUsuarioAuth(base.db, { email, password, admin: admin === true }));
            responder(200, { id });
          } catch (error) {
            throw new ErrorHttp(400, { message: (error as Error).message });
          }
          return;
        }
        if (req.method === 'GET' && ruta === '/__test/emails') {
          const para = urlPedido.searchParams.get('para')?.trim().toLowerCase();
          responder(
            200,
            emails.filter((e) => !para || e.para.includes(para)),
          );
          return;
        }
        if (req.method === 'GET' && ruta === '/__test/recuperaciones') {
          const email = urlPedido.searchParams.get('email')?.trim().toLowerCase();
          responder(
            200,
            auth.recuperaciones.filter((r) => !email || r.email === email),
          );
          return;
        }
        if (req.method === 'GET' && ruta === '/__test/storage') {
          responder(
            200,
            [...objetos.values()].map((o) => ({
              bucket: o.bucket,
              path: o.path,
              contentType: o.contentType,
              bytes: o.bytes.length,
            })),
          );
          return;
        }
      }

      // Lectura pública (como la URL pública de Supabase): solo buckets public, sin credenciales.
      if ((req.method === 'GET' || req.method === 'HEAD') && ruta.startsWith('/storage/v1/object/public/')) {
        const [bucket = '', ...partes] = ruta.slice('/storage/v1/object/public/'.length).split('/');
        let path: string;
        try {
          path = partes.map((p) => decodeURIComponent(p)).join('/');
        } catch {
          throw errorStorage(400, '400', 'InvalidKey', 'Nombre de archivo inválido');
        }
        if (!/^[a-z0-9_-]+$/.test(bucket) || !pathValido(path)) throw errorStorage(400, '400', 'InvalidKey', 'Nombre de archivo inválido');
        const publico = await enExclusiva(async () => {
          const { rows } = await base.db.query<{ public: boolean | null }>(`select public from storage.buckets where id = $1`, [bucket]);
          return rows[0]?.public === true;
        });
        const objeto = objetos.get(`${bucket}/${path}`);
        if (!publico || !objeto) throw errorStorage(404, '404', 'not_found', 'Object not found');
        res.writeHead(200, {
          'content-type': objeto.contentType,
          'content-length': String(objeto.bytes.length),
          'cache-control': 'no-cache',
        });
        res.end(req.method === 'HEAD' ? undefined : objeto.bytes);
        return;
      }

      if (ruta.startsWith('/storage/v1/object/sign/')) {
        const resto = ruta.slice('/storage/v1/object/sign/'.length);
        if (req.method === 'GET' || req.method === 'HEAD') {
          const [bucket = '', ...partes] = resto.split('/');
          let path: string;
          try {
            path = partes.map((p) => decodeURIComponent(p)).join('/');
          } catch {
            throw errorStorage(400, '400', 'InvalidKey', 'Nombre de archivo inválido');
          }
          const clave = `${bucket}/${path}`;
          if (!tokenValido(urlPedido.searchParams.get('token') ?? '', clave)) {
            throw errorStorage(400, '400', 'InvalidJWT', 'invalid signature');
          }
          const objeto = objetos.get(clave);
          if (!objeto) throw errorStorage(404, '404', 'not_found', 'Object not found');
          res.writeHead(200, {
            'content-type': objeto.contentType,
            'content-length': String(objeto.bytes.length),
            'cache-control': 'no-store',
          });
          res.end(req.method === 'HEAD' ? undefined : objeto.bytes);
          return;
        }
        if (req.method === 'POST') {
          const cred = credencialDe(req);
          if (!cred) throw errorStorage(401, '401', 'Unauthorized', 'Invalid JWT');
          responder(200, await firmar(req, cred, resto));
          return;
        }
      }

      const esRpc = ruta.startsWith('/rest/v1/rpc/');
      const esStorage = ruta.startsWith('/storage/v1/object/');
      if ((req.method === 'POST' && (esRpc || esStorage)) || (req.method === 'DELETE' && esStorage)) {
        const cred = credencialDe(req);
        if (!cred) {
          if (esRpc) throw errorPostgrest(401, 'PGRST301', 'Clave o JWT inválido (o vencido)');
          throw errorStorage(401, '401', 'Unauthorized', 'Invalid JWT');
        }
        const resto = ruta.slice('/storage/v1/object/'.length);
        if (esRpc) {
          if (!esJson) throw errorPostgrest(415, 'PGRST107', 'El rpc exige content-type: application/json');
          responder(200, await rpc(req, cred, decodeURIComponent(ruta.slice('/rest/v1/rpc/'.length))));
        } else if (req.method === 'DELETE') responder(200, await borrar(req, cred, resto));
        else responder(200, await subir(req, cred, resto));
        return;
      }

      responder(404, { code: 'PGRST000', message: `No existe ${req.method ?? ''} ${ruta} en el Supabase local` });
    } catch (error) {
      if (error instanceof ErrorHttp) responder(error.status, error.cuerpo);
      else {
        console.error('supabase-local:', error);
        responder(500, { message: 'Error interno del Supabase local' });
      }
    }
  }

  const servidor = createServer((req, res) => {
    void manejar(req, res);
  });
  await new Promise<void>((resolver, rechazar) => {
    servidor.once('error', rechazar);
    servidor.listen(opciones.puerto ?? 54321, host, () => resolver());
  });
  const { port } = servidor.address() as AddressInfo;
  urlPublica = `http://${host.includes(':') ? `[${host}]` : host}:${String(port)}`;

  return {
    url: urlPublica,
    puerto: port,
    base: () => base,
    objetos,
    emails,
    auth: { secretoJwt, recuperaciones: auth.recuperaciones },
    cerrar: async () => {
      await new Promise<void>((resolver) => {
        servidor.close(() => resolver());
        servidor.closeAllConnections();
      });
      await enExclusiva(() => base.db.close());
    },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const puerto = Number(process.env['PUERTO'] ?? 54321);
  const local = await iniciarSupabaseLocal({
    puerto,
    host: process.env['HOST'] ?? '127.0.0.1',
    auth: { mostrarLinks: true },
  });
  console.log(`Supabase local listo en ${local.url}`);
  console.log(`  PUBLIC_SUPABASE_URL=${local.url}`);
  console.log(`  PUBLIC_SUPABASE_ANON_KEY=${CLAVE_ANON}`);
  console.log(`  SUPABASE_SERVICE_ROLE_KEY=${CLAVE_SERVICIO}`);
  if (process.env['SUPABASE_LOCAL_TEST'] === '1') console.log('  Endpoints /__test/* habilitados (SUPABASE_LOCAL_TEST=1)');
  if (process.env['SUPABASE_LOCAL_ADMIN_PRUEBA'] === '1') {
    console.log(`  Admin de PRUEBA (solo local): ${ADMIN_PRUEBA.email} / ${ADMIN_PRUEBA.password} → http://localhost:4321/admin`);
  }
  const salir = () => {
    void local.cerrar().finally(() => process.exit(0));
  };
  process.once('SIGINT', salir);
  process.once('SIGTERM', salir);
}
