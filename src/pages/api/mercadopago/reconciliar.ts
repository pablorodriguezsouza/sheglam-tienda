/**
 * POST /api/mercadopago/reconciliar — lo llama un cron cada 15 minutos (GitHub Actions:
 * .github/workflows/reconciliar-mp.yml; ver README → Mercado Pago) con `Authorization: Bearer <CRON_SECRET>`.
 * Concilia contra Mercado Pago los pedidos de Mercado Pago con la reserva vencida (expirar_reservas no los
 * toca): cancela los que nadie pagó y confirma los que se pagaron sin que llegara el webhook.
 * Sin CRON_SECRET (o con uno de menos de 32 caracteres) responde 503; con otro Bearer, 401.
 */
import type { APIRoute } from 'astro';
import { RESEND_API_KEY } from 'astro:env/server';
import { crearEnviadorResend } from '../../../lib/email/resend';
import { reconciliarMercadoPago } from '../../../lib/mercadopago/pago';
import { enSegundoPlanoDe, respuestaJson } from '../../../lib/pedidos/http';
import { crearRepositorioSupabase, mercadoPagoServidor, secretoCron } from '../../../lib/pedidos/repositorio-supabase';
import { sha256Hex } from '../../../lib/pedidos/seguridad';

export const prerender = false;

/** Compara los SHA-256 (mismo largo siempre): no se filtra el secreto por el tiempo de comparación. */
async function bearerValido(header: string | null, secreto: string): Promise<boolean> {
  const recibido = /^Bearer (.{1,512})$/.exec(header ?? '')?.[1] ?? '';
  const [a, b] = await Promise.all([sha256Hex(recibido), sha256Hex(secreto)]);
  let distinto = 0;
  for (let i = 0; i < a.length; i++) distinto |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return distinto === 0 && recibido.length > 0;
}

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
      email: crearEnviadorResend(RESEND_API_KEY),
      origen: url.origin,
      enSegundoPlano: enSegundoPlanoDe(locals),
    });
    return respuestaJson(200, { ok: true, ...resultado });
  } catch (error) {
    console.error(`reconciliar mercadopago: error interno (${error instanceof Error ? error.name : 'error'})`);
    return respuestaJson(500, { ok: false });
  }
};
