/**
 * Acceso al panel (/admin/** y /api/admin/**): qué rutas protege el middleware, a dónde se puede volver
 * después del login (sin open redirect), qué hacer según la sesión y el chequeo de Origin de las APIs.
 * Sin dependencias de Astro ni de Supabase, para testearlo (tests/unit/admin-acceso.test.ts). El middleware
 * (src/middleware.ts) y src/lib/admin/sesion.ts lo usan.
 */
import { z } from 'zod';

export const RUTA_INICIO_ADMIN = '/admin';
export const RUTA_LOGIN_ADMIN = '/admin/login';

/**
 * Páginas del panel que se ven SIN sesión. Todo lo demás de /admin/** exige sesión de admin.
 * (salir: cerrar sesión tiene que andar aunque la sesión ya no sirva.)
 */
export const RUTAS_PUBLICAS_ADMIN: readonly string[] = ['/admin/login', '/admin/recuperar', '/admin/recuperar/nueva', '/admin/salir'];

export type ZonaAdmin = 'publica' | 'pagina' | 'api';

/**
 * Ruta normalizada para comparar: decodificada (hasta que no cambie, como Astro), con '\' → '/', barras
 * repetidas juntas, en minúsculas y sin barra final. null si no se puede decodificar.
 */
export function normalizarRuta(pathname: string): string | null {
  let ruta = pathname;
  for (let i = 0; ; i++) {
    let decodificada: string;
    try {
      decodificada = decodeURIComponent(ruta);
    } catch {
      return null;
    }
    if (decodificada === ruta) break;
    if (i >= 5) return null;
    ruta = decodificada;
  }
  ruta = ruta.replaceAll('\\', '/').replace(/\/{2,}/g, '/').toLowerCase();
  if (ruta.length > 1) ruta = ruta.replace(/\/+$/, '');
  return ruta || '/';
}

/**
 * ¿Es del panel? Falla cerrado: cualquier ruta que (normalizada) empiece con /admin o /api/admin está
 * protegida, salvo las públicas exactas. Si no se puede normalizar, se usa tal cual (y no es pública).
 */
export function zonaAdmin(pathname: string): ZonaAdmin | null {
  const ruta = normalizarRuta(pathname) ?? pathname.toLowerCase();
  if (ruta.startsWith('/api/admin')) return 'api';
  if (!ruta.startsWith('/admin')) return null;
  return RUTAS_PUBLICAS_ADMIN.includes(ruta) ? 'publica' : 'pagina';
}

const BASE_FICTICIA = 'http://sitio.invalid';

/**
 * A dónde volver después del login: solo una PÁGINA protegida del panel (/admin o /admin/…; no las públicas
 * como el login, ni las APIs, ni otro sitio). Cualquier otra cosa → /admin. Devuelve path + query.
 */
export function rutaVolverSegura(valor: string | null | undefined): string {
  if (!valor || valor.length > 512) return RUTA_INICIO_ADMIN;
  // '//otro.sitio' y '/\otro.sitio' son URLs de otro origen para el navegador; los controles, por las dudas.
  if (!valor.startsWith('/') || valor.startsWith('//') || /[\\\u0000-\u001f\u007f]/.test(valor)) return RUTA_INICIO_ADMIN;
  let url: URL;
  try {
    url = new URL(valor, BASE_FICTICIA);
  } catch {
    return RUTA_INICIO_ADMIN;
  }
  if (url.origin !== BASE_FICTICIA) return RUTA_INICIO_ADMIN;
  const ruta = normalizarRuta(url.pathname);
  if (ruta === null || (ruta !== '/admin' && !ruta.startsWith('/admin/')) || zonaAdmin(url.pathname) !== 'pagina') {
    return RUTA_INICIO_ADMIN;
  }
  return url.pathname + url.search;
}

/** /admin/login (con ?volver= si no es el inicio del panel). */
export function urlLogin(rutaActual: string): string {
  const volver = rutaVolverSegura(rutaActual);
  return volver === RUTA_INICIO_ADMIN ? RUTA_LOGIN_ADMIN : `${RUTA_LOGIN_ADMIN}?volver=${encodeURIComponent(volver)}`;
}

// ---------------------------------------------------------------------------
// Sesión → decisión
// ---------------------------------------------------------------------------
export type EstadoSesion =
  | { tipo: 'sin_sesion' }
  | { tipo: 'no_admin' }
  | { tipo: 'admin'; id: string; email: string }
  /** Auth o la base no respondieron: 503 (no es "sin sesión": no se la manda al login por un corte). */
  | { tipo: 'error' };

export type Decision =
  | { tipo: 'permitir' }
  | { tipo: 'redirigir'; destino: string }
  | { tipo: 'rechazar'; status: 401 | 403 | 404 | 503 };

/**
 * Sin sesión: página → 303 al login con ?volver=; API → 401. Con sesión sin rol: página → 404 (el panel ni
 * existe para ella); API → 403. Error de Auth o de la base → 503.
 */
export function decidirAcceso(zona: 'pagina' | 'api', estado: EstadoSesion, rutaActual: string): Decision {
  switch (estado.tipo) {
    case 'admin':
      return { tipo: 'permitir' };
    case 'sin_sesion':
      return zona === 'pagina' ? { tipo: 'redirigir', destino: urlLogin(rutaActual) } : { tipo: 'rechazar', status: 401 };
    case 'no_admin':
      return { tipo: 'rechazar', status: zona === 'pagina' ? 404 : 403 };
    case 'error':
      return { tipo: 'rechazar', status: 503 };
  }
}

const AdminYoSchema = z.object({ id: z.uuid(), email: z.string() });

export interface FuentesSesion {
  /** auth.getUser() (verificado contra Auth). null = sin sesión válida; 'error' = Auth no respondió. */
  usuario(): Promise<{ id: string } | null | 'error'>;
  /** RPC admin_yo() con el JWT de la usuaria. */
  adminYo(): Promise<{ ok: true; datos: unknown } | { ok: false; codigo: string | undefined }>;
}

/** Estado de la sesión: primero Auth (getUser), después el rol en la base (admin_yo: 42501 = no es admin). */
export async function resolverEstadoSesion(fuentes: FuentesSesion): Promise<EstadoSesion> {
  let usuario: Awaited<ReturnType<FuentesSesion['usuario']>>;
  try {
    usuario = await fuentes.usuario();
  } catch {
    return { tipo: 'error' };
  }
  if (usuario === 'error') return { tipo: 'error' };
  if (!usuario) return { tipo: 'sin_sesion' };
  let yo: Awaited<ReturnType<FuentesSesion['adminYo']>>;
  try {
    yo = await fuentes.adminYo();
  } catch {
    return { tipo: 'error' };
  }
  if (!yo.ok) return yo.codigo === '42501' ? { tipo: 'no_admin' } : { tipo: 'error' };
  const datos = AdminYoSchema.safeParse(yo.datos);
  if (!datos.success || datos.data.id !== usuario.id) return { tipo: 'error' };
  return { tipo: 'admin', id: datos.data.id, email: datos.data.email };
}

// ---------------------------------------------------------------------------
// APIs del panel: mismo origen
// ---------------------------------------------------------------------------
const METODOS_SEGUROS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Las APIs de /api/admin/** solo aceptan pedidos del mismo sitio: si escriben (POST, PUT, PATCH, DELETE…),
 * el Origin tiene que ser el del sitio (el navegador lo manda siempre y una página ajena no lo puede
 * falsificar); y en cualquier método, si el navegador dice que viene de otro sitio (Sec-Fetch-Site) o trae
 * otro Origin, se rechaza. Devuelve el motivo o null.
 */
export function rechazoOrigenApi(request: Request, origenSitio: string): string | null {
  const origen = request.headers.get('origin');
  const sitio = request.headers.get('sec-fetch-site');
  if (sitio !== null && sitio !== 'same-origin' && sitio !== 'none') return 'Origen no permitido';
  if (origen !== null && origen !== origenSitio) return 'Origen no permitido';
  if (!METODOS_SEGUROS.has(request.method.toUpperCase()) && origen !== origenSitio) return 'Origen no permitido';
  return null;
}

/** Headers de TODA respuesta del panel (páginas y APIs, con o sin sesión). */
export const HEADERS_ADMIN: Readonly<Record<string, string>> = {
  'cache-control': 'no-store',
  'x-robots-tag': 'noindex, nofollow',
};
