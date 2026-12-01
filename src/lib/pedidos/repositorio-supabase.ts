/**
 * RepositorioPedidos de producción: Supabase con la SERVICE ROLE, más la configuración de seguridad
 * (PEDIDOS_HMAC_SECRET, Turnstile) leída en RUNTIME. Solo servidor: este módulo importa
 * `astro:env/server`, así que Astro no deja que termine en el bundle del navegador.
 *
 * En producción falla CERRADO: si falta algo obligatorio, devuelve null / ok:false y deja un error en el
 * log EN CADA REQUEST (sin datos personales: solo el nombre de la variable), y el endpoint responde 503.
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { PUBLIC_SUPABASE_URL } from 'astro:env/client';
import {
  CRON_SECRET,
  MP_ACCESS_TOKEN,
  MP_API_URL,
  MP_WEBHOOK_SECRET,
  PEDIDOS_HMAC_SECRET,
  PUBLIC_TURNSTILE_SITE_KEY,
  SUPABASE_SERVICE_ROLE_KEY,
  TURNSTILE_SECRET_KEY,
} from 'astro:env/server';
import { crearClienteMercadoPago, type ClienteMercadoPago } from '../mercadopago/api';
import { resolverMercadoPago } from '../mercadopago/config';
import { whatsappTienda } from '../catalogo/whatsapp-tienda';
import { urlWhatsApp } from '../whatsapp';
import {
  disponibilidadCheckout,
  errorEntornoPedidos,
  errorWhatsappTienda,
  resolverSecretoHmac,
  resolverTurnstile,
  type DisponibilidadCheckout,
  type TurnstileResuelto,
} from './config';
import type { LlamarRpc, RepositorioPedidos } from './repositorio';
import { repositorioDesdeSupabase, rpcDesdeSupabase } from './repositorio-supabase-cliente';

let cliente: SupabaseClient | null = null;

/** Avisos de configuración de desarrollo: una vez por isolate (no ensucian el log en cada request). */
const avisados = new Set<string>();
function avisarUnaVez(origen: string, aviso: string | null): void {
  if (!aviso || avisados.has(aviso)) return;
  avisados.add(aviso);
  console.warn(`${origen}: ${aviso}`);
}

export interface ServidorPedidos {
  repo: RepositorioPedidos;
  /** Secreto del que se derivan (HKDF) las claves HMAC de rate limit, tokens e idempotencia. */
  secreto: string;
  /** Link de WhatsApp de la tienda (settings.whatsapp) para los 429: pasarlo en deps.whatsapp. */
  whatsapp: string;
}

/**
 * ¿Puede este proceso atender pedidos en este host? Un build de desarrollo solo en localhost: si no, error
 * fuerte en el log (en cada request) y false (el endpoint responde 503). Ver errorEntornoPedidos.
 */
export function entornoPedidosPermitido(origen: string, url: URL): boolean {
  const error = errorEntornoPedidos({ produccion: import.meta.env.PROD, hostname: url.hostname });
  if (error) console.error(`${origen}: ${error}`);
  return error === null;
}

/**
 * Solo el repositorio (la página del pedido, que no necesita claves HMAC). null si falta Supabase o si es
 * un build de desarrollo fuera de localhost.
 */
export function crearRepositorioSupabase(origen: string, url: URL): RepositorioPedidos | null {
  if (!entornoPedidosPermitido(origen, url)) return null;
  if (!PUBLIC_SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) return null;
  cliente ??= createClient(PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  return repositorioDesdeSupabase(cliente);
}

/**
 * Las funciones SQL con la service role (las de la fase 6b, src/lib/clientas/repositorio.ts). null en los
 * mismos casos que crearRepositorioSupabase.
 */
export function crearRpcServicio(origen: string, url: URL): LlamarRpc | null {
  if (!crearRepositorioSupabase(origen, url) || !cliente) return null;
  return rpcDesdeSupabase(cliente);
}

/**
 * Repositorio + secreto HMAC. null (y error en el log) si es un build de desarrollo fuera de localhost,
 * si falta Supabase o, en producción, PEDIDOS_HMAC_SECRET: el endpoint responde 503. `origen` identifica
 * el endpoint en el log; `url` es la de la request.
 */
export async function crearServidorPedidos(origen: string, url: URL): Promise<ServidorPedidos | null> {
  if (!entornoPedidosPermitido(origen, url)) return null;
  const repo = crearRepositorioSupabase(origen, url);
  if (!repo) {
    console.error(`${origen}: faltan PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY`);
    return null;
  }
  const secreto = resolverSecretoHmac({
    produccion: import.meta.env.PROD,
    hmacSecret: PEDIDOS_HMAC_SECRET,
    serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
  });
  if (!secreto.ok) {
    console.error(`${origen}: ${secreto.error}`);
    return null;
  }
  // B7: el WhatsApp que acompaña a todo 429 es el de settings (en producción, sin uno válido: 503).
  const numero = await whatsappTienda();
  const errorWhatsapp = errorWhatsappTienda({ produccion: import.meta.env.PROD, whatsapp: numero });
  if (errorWhatsapp || !numero) {
    console.error(`${origen}: ${errorWhatsapp ?? 'no hay WhatsApp de la tienda'}`);
    return null;
  }
  avisarUnaVez(origen, secreto.aviso);
  return { repo, secreto: secreto.secreto, whatsapp: urlWhatsApp(numero) };
}

/** Turnstile del checkout. ok:false (y error en el log) si en producción falta alguna clave. */
export function turnstileServidor(origen: string): TurnstileResuelto {
  const turnstile = resolverTurnstile({
    produccion: import.meta.env.PROD,
    siteKey: PUBLIC_TURNSTILE_SITE_KEY,
    secreto: TURNSTILE_SECRET_KEY,
  });
  if (!turnstile.ok) console.error(`${origen}: ${turnstile.error}`);
  else avisarUnaVez(origen, turnstile.aviso);
  return turnstile;
}

/**
 * Para /checkout: ¿se muestra el formulario? (y con qué site key de Turnstile, leída en runtime). `whatsapp`:
 * el de la tienda ya resuelto (whatsappTienda()).
 */
export function disponibilidadCheckoutServidor(origen: string, url: URL, whatsapp: string | null): DisponibilidadCheckout {
  const disponibilidad = disponibilidadCheckout({
    produccion: import.meta.env.PROD,
    hostname: url.hostname,
    hmacSecret: PEDIDOS_HMAC_SECRET,
    serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
    turnstileSiteKey: PUBLIC_TURNSTILE_SITE_KEY,
    turnstileSecreto: TURNSTILE_SECRET_KEY,
    whatsapp,
  });
  if (!disponibilidad.ok) for (const error of disponibilidad.errores) console.error(`${origen}: ${error}`);
  return disponibilidad;
}

export interface ServidorMercadoPago {
  cliente: ClienteMercadoPago;
  /** MP_WEBHOOK_SECRET (obligatorio en producción; en desarrollo puede faltar y el webhook responde 503). */
  webhookSecret: string | null;
}

/**
 * Mercado Pago (MP_ACCESS_TOKEN, MP_WEBHOOK_SECRET y, solo fuera de producción, MP_API_URL), leído en runtime.
 * null si no está configurado (la opción no se ofrece y la API responde 503): sin ruido en el log si
 * simplemente no se cargó el token; ERROR en cada request si está mal configurado.
 */
export function mercadoPagoServidor(origen: string): ServidorMercadoPago | null {
  const mp = resolverMercadoPago({
    produccion: import.meta.env.PROD,
    token: MP_ACCESS_TOKEN,
    webhookSecret: MP_WEBHOOK_SECRET,
    apiUrl: MP_API_URL,
  });
  if (!mp.ok) {
    if (mp.error) console.error(`${origen}: ${mp.error}`);
    return null;
  }
  avisarUnaVez(origen, mp.aviso);
  return { cliente: crearClienteMercadoPago({ token: mp.config.token, apiUrl: mp.config.apiUrl }), webhookSecret: mp.config.webhookSecret };
}

/** CRON_SECRET (Bearer del endpoint de reconciliación); null si no está. */
export function secretoCron(): string | null {
  return CRON_SECRET?.trim() || null;
}
