/**
 * POST /api/cupones/validar  { codigo } → vista previa del cupón en el carrito.
 * El checkout lo revalida siempre; esto es solo para mostrarlo antes.
 */
import type { APIRoute } from 'astro';
import { RESEND_API_KEY } from 'astro:env/server';
import type { ValidarCuponRespuesta } from '../../../lib/checkout/contrato';
import { crearEnviadorResend } from '../../../lib/email/resend';
import { validarCuponPreview } from '../../../lib/pedidos/cupones';
import { enSegundoPlanoDe, ipDe, leerJson, respuestaJson, verificarSolicitud } from '../../../lib/pedidos/http';
import { crearServidorPedidos } from '../../../lib/pedidos/repositorio-supabase';

export const prerender = false;

const MAX_BYTES = 2 * 1024;

export const POST: APIRoute = async ({ request, url, locals }) => {
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'json', maxBytes: MAX_BYTES });
  if (rechazo)
    return respuestaJson(rechazo.status, { ok: false, motivo: rechazo.motivo } satisfies ValidarCuponRespuesta);

  const servidor = await crearServidorPedidos('cupones', url);
  if (!servidor) {
    return respuestaJson(503, {
      ok: false,
      motivo: 'No pudimos validar el cupón. Probá de nuevo en un rato.',
    } satisfies ValidarCuponRespuesta);
  }

  const cuerpo = await leerJson(request, MAX_BYTES);
  if (!cuerpo.ok)
    return respuestaJson(cuerpo.status, {
      ok: false,
      motivo: cuerpo.status === 413 ? 'La solicitud es demasiado grande' : 'Revisá el código del cupón',
    } satisfies ValidarCuponRespuesta);

  const { status, cuerpo: respuesta } = await validarCuponPreview(cuerpo.valor, {
    repo: servidor.repo,
    secreto: servidor.secreto,
    whatsapp: servidor.whatsapp,
    ip: ipDe(request),
    // Alerta a la admin si se pasa el contador global (y está settings.email_avisos_admin).
    email: crearEnviadorResend(RESEND_API_KEY),
    origen: url.origin,
    enSegundoPlano: enSegundoPlanoDe(locals),
  });
  return respuestaJson(status, respuesta);
};
