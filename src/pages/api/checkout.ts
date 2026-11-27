/**
 * POST /api/checkout — crea un pedido con transferencia o efectivo (contrato: src/lib/checkout/contrato.ts).
 * Toda la lógica está en src/lib/pedidos/checkout.ts; acá solo se valida la solicitud HTTP, se resuelve
 * la configuración de seguridad (falla cerrada en producción: 503) y se deja la cookie del pedido.
 */
import type { APIRoute } from 'astro';
import { RESEND_API_KEY } from 'astro:env/server';
import type { CheckoutRespuesta } from '../../lib/checkout/contrato';
import { crearEnviadorResend } from '../../lib/email/resend';
import { parsearNumeroPedido } from '../../lib/formato/numeroPedido';
import { procesarCheckout } from '../../lib/pedidos/checkout';
import { nombreCookiePedido, opcionesCookiePedido } from '../../lib/pedidos/consulta';
import { enSegundoPlanoDe, ipDe, leerJson, respuestaJson, verificarSolicitud } from '../../lib/pedidos/http';
import { crearServidorPedidos, turnstileServidor } from '../../lib/pedidos/repositorio-supabase';

export const prerender = false;

/** Una solicitud real pesa ~2 KB (20 ítems + datos de contacto y envío). */
const MAX_BYTES = 32 * 1024;

const rechazar = (status: number, motivo: string) =>
  respuestaJson(status, { ok: false, error: 'validacion', campos: { solicitud: motivo } } satisfies CheckoutRespuesta);

const noDisponible = () => respuestaJson(503, { ok: false, error: 'interno' } satisfies CheckoutRespuesta);

export const POST: APIRoute = async ({ request, url, locals, cookies }) => {
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'json', maxBytes: MAX_BYTES });
  if (rechazo) return rechazar(rechazo.status, rechazo.motivo);

  // Falla cerrada: sin la configuración de seguridad no se crea ningún pedido. Se resuelven las dos
  // antes de cortar para que el log de cada request nombre TODO lo que falta.
  const servidor = await crearServidorPedidos('checkout', url);
  const turnstile = turnstileServidor('checkout');
  if (!servidor || !turnstile.ok) return noDisponible();

  const cuerpo = await leerJson(request, MAX_BYTES);
  if (!cuerpo.ok) {
    return cuerpo.status === 413
      ? rechazar(413, 'La solicitud es demasiado grande')
      : rechazar(400, 'No pudimos leer tu pedido. Recargá la página y probá de nuevo.');
  }

  const { status, cuerpo: respuesta } = await procesarCheckout(cuerpo.valor, {
    repo: servidor.repo,
    secreto: servidor.secreto,
    whatsapp: servidor.whatsapp,
    ip: ipDe(request),
    turnstile: turnstile.verificar,
    hostname: url.hostname,
    email: crearEnviadorResend(RESEND_API_KEY),
    origen: url.origin,
    enSegundoPlano: enSegundoPlanoDe(locals),
  });

  // La cookie del pedido viaja en esta respuesta: urlConfirmacion no lleva el token.
  if (respuesta.ok) {
    const numero = parsearNumeroPedido(respuesta.pedido.numero);
    if (numero !== null) cookies.set(nombreCookiePedido(numero), respuesta.pedido.token, opcionesCookiePedido(url, numero));
  }
  return respuestaJson(status, respuesta);
};
