/**
 * POST /api/checkout/mercadopago — crea el pedido y la order de Mercado Pago (Checkout Pro) y devuelve el link
 * de pago (contrato: src/lib/checkout/contrato.ts → CheckoutMercadoPagoRespuesta). Toda la lógica está en
 * src/lib/mercadopago/pago.ts; acá solo se valida la solicitud HTTP, se resuelve la configuración (falla
 * cerrada: 503) y se dejan las cookies del pedido (la de /pedido/<numero> y la de /pago/resultado).
 */
import type { APIRoute } from 'astro';
import { RESEND_API_KEY } from 'astro:env/server';
import type { CheckoutMercadoPagoRespuesta } from '../../../lib/checkout/contrato';
import { crearEnviadorResend } from '../../../lib/email/resend';
import { parsearNumeroPedido } from '../../../lib/formato/numeroPedido';
import { procesarCheckoutMercadoPago } from '../../../lib/mercadopago/pago';
import { nombreCookiePago, nombreCookiePedido, opcionesCookiePago, opcionesCookiePedido } from '../../../lib/pedidos/consulta';
import { enSegundoPlanoDe, ipDe, leerJson, respuestaJson, verificarSolicitud } from '../../../lib/pedidos/http';
import { crearServidorPedidos, mercadoPagoServidor, turnstileServidor } from '../../../lib/pedidos/repositorio-supabase';

export const prerender = false;

/** Igual que /api/checkout: una solicitud real pesa ~2 KB. */
const MAX_BYTES = 32 * 1024;

const rechazar = (status: number, motivo: string) =>
  respuestaJson(status, { ok: false, error: 'validacion', campos: { solicitud: motivo } } satisfies CheckoutMercadoPagoRespuesta);

const noDisponible = () => respuestaJson(503, { ok: false, error: 'interno' } satisfies CheckoutMercadoPagoRespuesta);

export const POST: APIRoute = async ({ request, url, locals, cookies }) => {
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'json', maxBytes: MAX_BYTES });
  if (rechazo) return rechazar(rechazo.status, rechazo.motivo);

  // Falla cerrada (se resuelve todo antes de cortar, para que el log nombre TODO lo que falta).
  const servidor = await crearServidorPedidos('checkout mercadopago', url);
  const turnstile = turnstileServidor('checkout mercadopago');
  const mp = mercadoPagoServidor('checkout mercadopago');
  if (!servidor || !turnstile.ok || !mp) return noDisponible();

  const cuerpo = await leerJson(request, MAX_BYTES);
  if (!cuerpo.ok) {
    return cuerpo.status === 413
      ? rechazar(413, 'La solicitud es demasiado grande')
      : rechazar(400, 'No pudimos leer tu pedido. Recargá la página y probá de nuevo.');
  }

  const { status, cuerpo: respuesta } = await procesarCheckoutMercadoPago(cuerpo.valor, {
    repo: servidor.repo,
    secreto: servidor.secreto,
    whatsapp: servidor.whatsapp,
    ip: ipDe(request),
    turnstile: turnstile.verificar,
    hostname: url.hostname,
    email: crearEnviadorResend(RESEND_API_KEY),
    origen: url.origin,
    enSegundoPlano: enSegundoPlanoDe(locals),
    mp: mp.cliente,
    produccion: import.meta.env.PROD,
  });

  if (respuesta.ok) {
    const numero = parsearNumeroPedido(respuesta.pedido.numero);
    if (numero !== null) {
      cookies.set(nombreCookiePedido(numero), respuesta.pedido.token, opcionesCookiePedido(url, numero));
      cookies.set(nombreCookiePago(numero), respuesta.pedido.token, opcionesCookiePago(url));
    }
  }
  return respuestaJson(status, respuesta);
};
