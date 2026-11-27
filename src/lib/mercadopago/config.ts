/**
 * Configuración de Mercado Pago a partir de las variables de entorno. Funciones puras (sin `astro:env`) para
 * poder testearlas; las usa src/lib/pedidos/repositorio-supabase.ts.
 *
 *   MP_ACCESS_TOKEN    sin él, la opción "Tarjeta con Mercado Pago" no se ofrece y la API responde 503.
 *   MP_WEBHOOK_SECRET  la "firma secreta" del webhook. Sin ella el webhook responde 503 (y en producción
 *                      Mercado Pago no se ofrece: los pagos no se confirmarían solos).
 *   MP_API_URL         SOLO fuera de producción (el MP falso de los tests); en producción se ignora.
 *
 * Los mensajes van a los logs: nombran variables, nunca valores.
 */
import { URL_API_MP } from './api';

export interface ConfigMercadoPago {
  token: string;
  apiUrl: string;
  webhookSecret: string | null;
}

export type MercadoPagoResuelto =
  | { ok: true; config: ConfigMercadoPago; aviso: string | null }
  /** error null: simplemente no está configurado (no se ofrece, sin ensuciar el log en cada request). */
  | { ok: false; error: string | null };

export function resolverMercadoPago(entrada: {
  produccion: boolean;
  token?: string | undefined;
  webhookSecret?: string | undefined;
  apiUrl?: string | undefined;
}): MercadoPagoResuelto {
  const token = entrada.token?.trim() ?? '';
  const webhookSecret = entrada.webhookSecret?.trim() || null;
  const apiUrl = entrada.apiUrl?.trim() ?? '';
  if (!token) return { ok: false, error: null };
  if (/\s/.test(token) || token.length < 10) return { ok: false, error: 'MP_ACCESS_TOKEN no tiene el formato de un access token' };

  if (entrada.produccion) {
    if (!webhookSecret) {
      return {
        ok: false,
        error: 'falta MP_WEBHOOK_SECRET (obligatorio en producción: sin él no se confirman los pagos); Mercado Pago queda deshabilitado',
      };
    }
    return {
      ok: true,
      config: { token, apiUrl: URL_API_MP, webhookSecret },
      aviso: apiUrl ? 'MP_API_URL se ignora en producción (se usa la API real de Mercado Pago)' : null,
    };
  }

  let base = URL_API_MP;
  if (apiUrl) {
    try {
      const url = new URL(apiUrl);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('protocolo');
      base = url.origin;
    } catch {
      return { ok: false, error: 'MP_API_URL no es una URL http(s)' };
    }
  }
  return {
    ok: true,
    config: { token, apiUrl: base, webhookSecret },
    aviso: webhookSecret ? null : 'falta MP_WEBHOOK_SECRET: el webhook de Mercado Pago responde 503 (los pagos se confirman al volver o al reconciliar)',
  };
}

const DOMINIOS_CHECKOUT = /(^|\.)(mercadopago|mercadolibre)\.com(\.[a-z]{2})?$/;

/**
 * ¿Es razonable mandar a la clienta a esta checkout_url? En producción: https y un dominio de Mercado Pago
 * (nunca un redirect abierto a otro sitio). Fuera de producción también http (el MP falso).
 */
export function checkoutUrlValida(texto: string, { produccion }: { produccion: boolean }): boolean {
  let url: URL;
  try {
    url = new URL(texto);
  } catch {
    return false;
  }
  if (texto.length > 2048 || url.username || url.password) return false;
  if (produccion) return url.protocol === 'https:' && DOMINIOS_CHECKOUT.test(url.hostname);
  return url.protocol === 'https:' || url.protocol === 'http:';
}
