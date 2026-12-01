/**
 * POST /api/mercadopago/reconciliar — lo llama un cron cada 15 minutos (GitHub Actions:
 * .github/workflows/reconciliar-mp.yml; ver README → Mercado Pago) con `Authorization: Bearer <CRON_SECRET>`.
 * Concilia contra Mercado Pago los pedidos de Mercado Pago con la reserva vencida (expirar_reservas no los
 * toca): cancela los que nadie pagó y confirma los que se pagaron sin que llegara el webhook.
 * Sin CRON_SECRET (o con uno de menos de 32 caracteres) responde 503; con otro Bearer, 401.
 */
import type { APIRoute } from 'astro';
import { enviadorEmailServidor } from '../../../lib/email/servidor';
import { reconciliarMercadoPago } from '../../../lib/mercadopago/pago';
import { enSegundoPlanoDe, respuestaJson } from '../../../lib/pedidos/http';
import { crearRepositorioSupabase, mercadoPagoServidor, secretoCron } from '../../../lib/pedidos/repositorio-supabase';
import { bearerValido } from '../../../lib/pedidos/seguridad';

export const prerender = false;

export const POST: APIRoute = async ({ request, url, locals }) => {
  await request.body?.cancel().catch(() => undefined);
  const secreto = secretoCron();
  if (!secreto || secreto.length < 32) {
    console.error('reconciliar mercadopago: falta CRON_SECRET (32 caracteres o más)');
    return respuestaJson(503, { ok: false });
  }
  if (!(await bearerValido(request.headers.get('authorization'), secreto))) return respuestaJson(401, { ok: false });

  const repo = crearRepositorioSupabase('reconciliar mercadopago', url);
  const mp = mercadoPagoServidor('reconciliar mercadopago');
  if (!repo || !mp) return respuestaJson(503, { ok: false });
  try {
    const resultado = await reconciliarMercadoPago({
      repo,
      mp: mp.cliente,
      email: enviadorEmailServidor(),
      origen: url.origin,
      enSegundoPlano: enSegundoPlanoDe(locals),
    });
    return respuestaJson(200, { ok: true, ...resultado });
  } catch (error) {
    console.error(`reconciliar mercadopago: error interno (${error instanceof Error ? error.name : 'error'})`);
    return respuestaJson(500, { ok: false });
  }
};
