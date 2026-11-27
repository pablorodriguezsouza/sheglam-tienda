/**
 * Sesión de la admin del lado del servidor con @supabase/ssr: el cliente lee y escribe la sesión en cookies
 * HttpOnly (SameSite=Lax, Secure en https, persistentes: 400 días, se renuevan solas con el refresh token).
 * Un cliente NUEVO por request (lo pide @supabase/ssr: los headers anti-caché van con la primera escritura).
 * Solo servidor: importa `astro:env`.
 */
import { createServerClient, parseCookieHeader } from '@supabase/ssr';
import { createClient, isAuthApiError, isAuthSessionMissingError, type SupabaseClient } from '@supabase/supabase-js';
import type { AstroCookies } from 'astro';
import { PUBLIC_SUPABASE_ANON_KEY, PUBLIC_SUPABASE_URL } from 'astro:env/client';
import { resolverEstadoSesion, type EstadoSesion } from './acceso';

/** Nombre (y storageKey) de la cookie de sesión; con sesiones grandes, @supabase/ssr la parte en .0, .1, … */
export const COOKIE_SESION_ADMIN = 'sg-admin';

export interface ContextoCookies {
  request: Request;
  cookies: AstroCookies;
  url: URL;
}

const esCookieSesion = (nombre: string) => nombre === COOKIE_SESION_ADMIN || nombre.startsWith(`${COOKIE_SESION_ADMIN}.`) || nombre.startsWith(`${COOKIE_SESION_ADMIN}-`);

function cookiesDe(request: Request): { name: string; value: string }[] {
  return parseCookieHeader(request.headers.get('cookie') ?? '').map((c) => ({ name: c.name, value: c.value ?? '' }));
}

/** ¿Trae alguna cookie de sesión del panel? (para no llamar a Auth si no hay nada que verificar). */
export function tieneCookieSesion(request: Request): boolean {
  return cookiesDe(request).some((c) => esCookieSesion(c.name));
}

/** Cliente de Supabase con la sesión de la admin en cookies. null si falta la configuración de Supabase. */
export function crearClienteSesion(ctx: ContextoCookies): SupabaseClient | null {
  if (!PUBLIC_SUPABASE_URL || !PUBLIC_SUPABASE_ANON_KEY) return null;
  const opciones = { path: '/', sameSite: 'lax', httpOnly: true, secure: ctx.url.protocol === 'https:' } as const;
  return createServerClient(PUBLIC_SUPABASE_URL, PUBLIC_SUPABASE_ANON_KEY, {
    cookieOptions: { name: COOKIE_SESION_ADMIN, ...opciones },
    cookies: {
      getAll: () => cookiesDe(ctx.request).filter((c) => esCookieSesion(c.name)),
      setAll: (lista) => {
        for (const { name, value, options } of lista) {
          if (!esCookieSesion(name)) continue;
          ctx.cookies.set(name, value, {
            ...opciones,
            ...(options.maxAge !== undefined ? { maxAge: options.maxAge } : {}),
            ...(options.expires !== undefined ? { expires: options.expires } : {}),
          });
        }
      },
    },
  });
}

/** Cliente SIN sesión (para pedir el link de recuperación: no deja cookies ni verificador PKCE). */
export function crearClienteAnonimo(): SupabaseClient | null {
  if (!PUBLIC_SUPABASE_URL || !PUBLIC_SUPABASE_ANON_KEY) return null;
  return createClient(PUBLIC_SUPABASE_URL, PUBLIC_SUPABASE_ANON_KEY, {
    auth: { flowType: 'implicit', persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

/** Borra las cookies de sesión del panel (cerrar sesión aunque Auth no responda). */
export function borrarCookiesSesion(ctx: ContextoCookies): void {
  for (const { name } of cookiesDe(ctx.request)) {
    if (esCookieSesion(name)) ctx.cookies.delete(name, { path: '/' });
  }
}

/**
 * ¿Es un error de Auth "de sesión" (no hay, venció, se cerró, el refresh token no sirve) y no un corte?
 * Un 5xx, un 429 o un error de red NO es "sin sesión": es 503 (no se manda a la admin al login por un corte).
 */
export function esErrorDeSesion(error: unknown): boolean {
  if (isAuthSessionMissingError(error)) return true;
  return isAuthApiError(error) && error.status >= 400 && error.status < 500 && error.status !== 429;
}

/** auth.getUser() (verificado contra Supabase Auth, nunca solo el JWT) + rol con el RPC admin_yo(). */
export function estadoSesionDe(cliente: SupabaseClient): Promise<EstadoSesion> {
  return resolverEstadoSesion({
    usuario: async () => {
      const { data, error } = await cliente.auth.getUser();
      if (error) return esErrorDeSesion(error) ? null : 'error';
      return data.user ? { id: data.user.id } : null;
    },
    adminYo: async () => {
      const { data, error } = await cliente.rpc('admin_yo');
      return error ? { ok: false, codigo: error.code } : { ok: true, datos: data };
    },
  });
}
