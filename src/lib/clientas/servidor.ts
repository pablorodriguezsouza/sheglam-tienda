/**
 * Dependencias de los endpoints de clientas en el servidor (Supabase con la service role, secreto HMAC,
 * WhatsApp de la tienda, Turnstile y el enviador de emails), leídas en RUNTIME. Falla CERRADO como los
 * pedidos: si falta algo obligatorio en producción, null (el endpoint responde 503 y queda un error en el log).
 * Solo servidor (importa astro:env a través de los módulos de pedidos).
 */
import { PEDIDOS_HMAC_SECRET, PUBLIC_TURNSTILE_SITE_KEY, SUPABASE_SERVICE_ROLE_KEY, TURNSTILE_SECRET_KEY } from 'astro:env/server';
import { enviadorEmailServidor } from '../email/servidor';
import { resolverSecretoHmac, resolverTurnstile } from '../pedidos/config';
import { enSegundoPlanoDe, ipDe } from '../pedidos/http';
import { crearRpcServicio, crearServidorPedidos, turnstileServidor } from '../pedidos/repositorio-supabase';
import type { DepsClientas } from './comun';
import { repositorioClientasDesdeRpc } from './repositorio';

export async function crearDepsClientas(
  origen: string,
  contexto: { request: Request; url: URL; locals: unknown },
): Promise<DepsClientas | null> {
  const servidor = await crearServidorPedidos(origen, contexto.url);
  const rpc = crearRpcServicio(origen, contexto.url);
  if (!servidor || !rpc) return null;
  const turnstile = turnstileServidor(origen);
  if (!turnstile.ok) return null;
  return {
    repo: servidor.repo,
    clientas: repositorioClientasDesdeRpc(rpc),
    secreto: servidor.secreto,
    whatsapp: servidor.whatsapp,
    ip: ipDe(contexto.request),
    hostname: contexto.url.hostname,
    origen: contexto.url.origin,
    turnstile: turnstile.verificar,
    email: enviadorEmailServidor(),
    enSegundoPlano: enSegundoPlanoDe(contexto.locals),
    // Solo en desarrollo y sin RESEND_API_KEY: el link que se habría mandado queda en la consola.
    ...(import.meta.env.PROD ? {} : { linkDesarrollo: (descripcion: string, url: string) => console.warn(`[desarrollo] ${descripcion}: ${url}`) }),
  };
}

/**
 * Site key de Turnstile para los widgets de la tienda (newsletter, avisos, seguimiento), o null si no se pide
 * token. Se lee en runtime (no se incrusta en el build).
 */
export function siteKeyTurnstile(): string | null {
  const t = resolverTurnstile({ produccion: import.meta.env.PROD, siteKey: PUBLIC_TURNSTILE_SITE_KEY, secreto: TURNSTILE_SECRET_KEY });
  return t.ok ? t.siteKey : null;
}

/** Solo el secreto de los links firmados (para mostrar el botón de confirmar / dar de baja sin tocar la base). */
export function secretoLinks(): string | null {
  const r = resolverSecretoHmac({ produccion: import.meta.env.PROD, hmacSecret: PEDIDOS_HMAC_SECRET, serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY });
  return r.ok ? r.secreto : null;
}
