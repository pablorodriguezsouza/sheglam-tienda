/**
 * POST /pedido/SG-000123/comprobante  (multipart: "archivo"; token en la cookie sg_pedido_<numero> o en "token")
 * Sube el comprobante de transferencia al bucket privado. Validaciones en src/lib/pedidos/comprobante.ts.
 * Está bajo /pedido/<numero> (y no en /api) para que el navegador mande la cookie del pedido, que tiene
 * Path=/pedido/<numero>. CSRF: Origin obligatorio del mismo sitio + cookie SameSite=Lax.
 */
import type { APIRoute } from 'astro';
import { RESEND_API_KEY } from 'astro:env/server';
import type { ComprobanteRespuesta } from '../../../lib/checkout/contrato';
import { crearEnviadorResend } from '../../../lib/email/resend';
import { parsearNumeroPedido } from '../../../lib/formato/numeroPedido';
import { MAX_CUERPO_COMPROBANTE, procesarComprobante } from '../../../lib/pedidos/comprobante';
import { nombreCookiePedido } from '../../../lib/pedidos/consulta';
import { enSegundoPlanoDe, ipDe, leerFormulario, respuestaJson, verificarSolicitud } from '../../../lib/pedidos/http';
import { crearServidorPedidos } from '../../../lib/pedidos/repositorio-supabase';

export const prerender = false;

const rechazar = (status: number, motivo: string) =>
  respuestaJson(status, { ok: false, motivo } satisfies ComprobanteRespuesta);

export const POST: APIRoute = async ({ request, url, params, cookies, locals }) => {
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'multipart', maxBytes: MAX_CUERPO_COMPROBANTE });
  if (rechazo) {
    return rechazar(rechazo.status, rechazo.status === 413 ? 'El archivo pesa más de 5 MB' : rechazo.motivo);
  }

  const servidor = await crearServidorPedidos('comprobante', url);
  if (!servidor) {
    return rechazar(503, 'No pudimos subir el comprobante. Probá de nuevo o mandalo por WhatsApp.');
  }

  const numeroTexto = params['numero'] ?? '';
  const numero = parsearNumeroPedido(numeroTexto);
  const { status, cuerpo } = await procesarComprobante(
    {
      numero: numeroTexto,
      tokenCookie: numero === null ? null : cookies.get(nombreCookiePedido(numero))?.value,
      leerFormulario: () => leerFormulario(request, MAX_CUERPO_COMPROBANTE),
    },
    {
      repo: servidor.repo,
      secreto: servidor.secreto,
      whatsapp: servidor.whatsapp,
      ip: ipDe(request),
      // Aviso a la admin de cada comprobante (si está settings.email_avisos_admin).
      email: crearEnviadorResend(RESEND_API_KEY),
      origen: url.origin,
      enSegundoPlano: enSegundoPlanoDe(locals),
    },
  );
  return respuestaJson(status, cuerpo);
};
