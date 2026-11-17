/**
 * Configuración de seguridad de los pedidos, resuelta a partir de las variables de entorno. Funciones
 * puras (sin `astro:env`) para poder testearlas; las usan src/lib/pedidos/repositorio-supabase.ts y las
 * páginas. En producción todo falla CERRADO: si falta algo, el checkout no se ofrece (503 en la API y un
 * aviso en /checkout) en lugar de funcionar sin la protección.
 *
 *   PEDIDOS_HMAC_SECRET   secreto propio para las claves HMAC (HKDF: token del pedido, idempotencia y
 *                         rate limit). Obligatorio en producción (32+ caracteres: `openssl rand -base64 32`).
 *                         En desarrollo, si falta, se deriva de SUPABASE_SERVICE_ROLE_KEY con un aviso.
 *   TURNSTILE_SECRET_KEY  si está (en cualquier entorno), el token de Turnstile se exige SIEMPRE.
 *   PUBLIC_TURNSTILE_SITE_KEY  la del widget. En producción, las dos son obligatorias (y las de prueba de
 *                         Cloudflare, 1x…/2x…/3x…, cuentan como si faltaran).
 *
 * Además, un build de desarrollo solo atiende pedidos en localhost (errorEntornoPedidos).
 *
 * Los mensajes de error/aviso van a los logs: nombran variables, nunca valores ni datos de clientas.
 */
import type { ConfigTurnstile } from './turnstile';

/** Largo mínimo de PEDIDOS_HMAC_SECRET (`openssl rand -base64 32` da 44 caracteres). */
export const LARGO_MINIMO_SECRETO_HMAC = 32;

/** Prefijo del secreto de desarrollo derivado de la service role key (cambia todas las claves HKDF). */
const PREFIJO_FALLBACK = 'sg-dev-fallback:';

export type SecretoHmac =
  | { ok: true; secreto: string; aviso: string | null }
  | { ok: false; error: string };

export function resolverSecretoHmac(entrada: {
  produccion: boolean;
  hmacSecret?: string | undefined;
  serviceRoleKey?: string | undefined;
}): SecretoHmac {
  const propio = entrada.hmacSecret?.trim() ?? '';
  if (propio.length >= LARGO_MINIMO_SECRETO_HMAC) return { ok: true, secreto: propio, aviso: null };
  if (entrada.produccion) {
    return {
      ok: false,
      error: propio
        ? `PEDIDOS_HMAC_SECRET es demasiado corto (mínimo ${String(LARGO_MINIMO_SECRETO_HMAC)} caracteres: openssl rand -base64 32); el checkout queda deshabilitado`
        : 'falta PEDIDOS_HMAC_SECRET (obligatorio en producción: openssl rand -base64 32); el checkout queda deshabilitado',
    };
  }
  if (propio) {
    return {
      ok: true,
      secreto: propio,
      aviso: `PEDIDOS_HMAC_SECRET tiene menos de ${String(LARGO_MINIMO_SECRETO_HMAC)} caracteres (en producción no se acepta)`,
    };
  }
  const servicio = entrada.serviceRoleKey?.trim() ?? '';
  if (!servicio) return { ok: false, error: 'faltan PEDIDOS_HMAC_SECRET y SUPABASE_SERVICE_ROLE_KEY' };
  return {
    ok: true,
    secreto: `${PREFIJO_FALLBACK}${servicio}`,
    aviso: 'falta PEDIDOS_HMAC_SECRET: en desarrollo se derivan las claves HMAC de SUPABASE_SERVICE_ROLE_KEY (en producción es obligatorio)',
  };
}

/**
 * Claves de PRUEBA de Cloudflare Turnstile (1x… siempre aprueba, 2x… siempre rechaza, 3x… fuerza el
 * desafío): site keys '1x00000000000000000000AA' y secrets '1x0000000000000000000000000000000AA'.
 * Sirven para desarrollo; en producción dejarían pasar a cualquiera.
 */
export function esClavePruebaTurnstile(clave: string | null | undefined): boolean {
  return /^[123]x0+/.test(clave?.trim() ?? '');
}

export type TurnstileResuelto =
  | {
      ok: true;
      /** Con qué verificar el token en el servidor (null: no se pide token). */
      verificar: ConfigTurnstile | null;
      /** Site key para el widget (null: no se muestra). */
      siteKey: string | null;
      aviso: string | null;
    }
  | { ok: false; error: string };

export function resolverTurnstile(entrada: {
  produccion: boolean;
  siteKey?: string | undefined;
  secreto?: string | undefined;
}): TurnstileResuelto {
  const siteKey = entrada.siteKey?.trim() || null;
  const secreto = entrada.secreto?.trim() || null;
  if (entrada.produccion && (!siteKey || !secreto)) {
    const faltan = [!siteKey && 'PUBLIC_TURNSTILE_SITE_KEY', !secreto && 'TURNSTILE_SECRET_KEY'].filter(Boolean);
    return {
      ok: false,
      error: `Turnstile es obligatorio en producción y falta ${faltan.join(' y ')}; el checkout queda deshabilitado`,
    };
  }
  // En producción, las claves de prueba de Cloudflare son como no tener nada (falla cerrada).
  if (entrada.produccion && (esClavePruebaTurnstile(siteKey) || esClavePruebaTurnstile(secreto))) {
    const prueba = [esClavePruebaTurnstile(siteKey) && 'PUBLIC_TURNSTILE_SITE_KEY', esClavePruebaTurnstile(secreto) && 'TURNSTILE_SECRET_KEY'].filter(
      Boolean,
    );
    return {
      ok: false,
      error: `${prueba.join(' y ')} ${prueba.length > 1 ? 'son claves' : 'es una clave'} de PRUEBA de Cloudflare (aprueban a cualquiera); en producción el checkout queda deshabilitado`,
    };
  }
  if (secreto) {
    return {
      ok: true,
      verificar: { secreto },
      siteKey,
      aviso: siteKey
        ? null
        : 'TURNSTILE_SECRET_KEY sin PUBLIC_TURNSTILE_SITE_KEY: se exige el token pero el widget no se puede mostrar',
    };
  }
  return {
    ok: true,
    verificar: null,
    siteKey: null,
    aviso: siteKey ? 'PUBLIC_TURNSTILE_SITE_KEY sin TURNSTILE_SECRET_KEY: en desarrollo no se verifica Turnstile' : null,
  };
}

/** El número de ejemplo de src/config/site.ts (TODO(marca)): ningún 429 puede mandar a la clienta ahí. */
export const WHATSAPP_PLACEHOLDER = '59800000000';

/**
 * B7: todo 429 de pedidos le ofrece a la clienta el WhatsApp de site.whatsapp (WHATSAPP_TIENDA). En
 * producción, si sigue siendo el número de ejemplo, los endpoints de pedidos fallan CERRADO (503 + error en
 * el log), igual que sin PEDIDOS_HMAC_SECRET: nadie queda con una salida que no existe. null si está bien.
 * TODO(fase 5): unificar con settings.whatsapp (el que ya usan /checkout y la página del pedido).
 */
export function errorWhatsappTienda(entrada: { produccion: boolean; whatsapp: string }): string | null {
  if (!entrada.produccion || entrada.whatsapp.trim() !== WHATSAPP_PLACEHOLDER) return null;
  return `site.whatsapp (src/config/site.ts) sigue siendo el número de ejemplo ${WHATSAPP_PLACEHOLDER}: los 429 mandarían a la clienta a un WhatsApp que no existe; los pedidos quedan deshabilitados (503) hasta cargar el número real`;
}

/** Hosts de loopback: los únicos que puede atender un build de desarrollo (`astro dev`). */
const HOSTS_LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/**
 * Un build de DESARROLLO (sin las protecciones de producción: Turnstile y PEDIDOS_HMAC_SECRET opcionales,
 * IP de cf-connecting-ip sin Cloudflare adelante) nunca debe atender tráfico real. Si no es producción y
 * el host de la request no es loopback, devuelve el error para el log (los endpoints de pedidos responden
 * 503). null si está todo bien.
 */
export function errorEntornoPedidos(entrada: { produccion: boolean; hostname: string }): string | null {
  if (entrada.produccion) return null;
  const host = entrada.hostname.trim().toLowerCase();
  if (HOSTS_LOOPBACK.has(host)) return null;
  return `BUILD DE DESARROLLO atendiendo el host "${host.slice(0, 100)}" (no es localhost): los pedidos quedan deshabilitados (503). Desplegá un build de producción (astro build)`;
}

export type DisponibilidadCheckout = { ok: true; turnstileSiteKey: string | null } | { ok: false; errores: string[] };

/**
 * ¿Se puede ofrecer el checkout? (/checkout muestra el formulario o "Estamos con un problema técnico").
 * No se ofrece si en producción falta la configuración de seguridad, ni (en cualquier entorno) si el
 * servidor exige Turnstile pero no hay site key para mostrar el widget: ningún pedido podría pasar.
 * Sin Supabase en desarrollo (modo demo) sí se muestra: la API responde 503 como siempre.
 */
export function disponibilidadCheckout(entrada: {
  produccion: boolean;
  /** Host de la request (para el corte de builds de desarrollo fuera de localhost). */
  hostname?: string | undefined;
  hmacSecret?: string | undefined;
  serviceRoleKey?: string | undefined;
  turnstileSiteKey?: string | undefined;
  turnstileSecreto?: string | undefined;
  /** site.whatsapp (B7: en producción, el número de ejemplo deshabilita los pedidos). */
  whatsapp?: string | undefined;
}): DisponibilidadCheckout {
  const errores: string[] = [];
  if (entrada.hostname !== undefined) {
    const entorno = errorEntornoPedidos({ produccion: entrada.produccion, hostname: entrada.hostname });
    if (entorno) errores.push(entorno);
  }
  if (entrada.produccion) {
    const hmac = resolverSecretoHmac(entrada);
    if (!hmac.ok) errores.push(hmac.error);
  }
  if (entrada.whatsapp !== undefined) {
    const whatsapp = errorWhatsappTienda({ produccion: entrada.produccion, whatsapp: entrada.whatsapp });
    if (whatsapp) errores.push(whatsapp);
  }
  const turnstile = resolverTurnstile({
    produccion: entrada.produccion,
    siteKey: entrada.turnstileSiteKey,
    secreto: entrada.turnstileSecreto,
  });
  if (!turnstile.ok) errores.push(turnstile.error);
  else if (turnstile.verificar && !turnstile.siteKey) errores.push(turnstile.aviso ?? 'falta la site key de Turnstile');
  if (errores.length > 0 || !turnstile.ok) return { ok: false, errores };
  return { ok: true, turnstileSiteKey: turnstile.verificar ? turnstile.siteKey : null };
}
