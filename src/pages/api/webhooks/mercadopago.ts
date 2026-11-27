/**
 * POST /api/webhooks/mercadopago — notificaciones de Mercado Pago (evento "Order", configurado en el panel:
 * Tus integraciones → Webhooks; ver README → Mercado Pago). Lógica en src/lib/mercadopago/pago.ts →
 * procesarWebhookMp: firma (MP_WEBHOOK_SECRET) → 401; sin secreto → 503; después SIEMPRE se consulta la order a
 * Mercado Pago (el cuerpo de la notificación no se usa). Sin chequeo de Origin: la llama el servidor de Mercado
 * Pago. Responde rápido (cada llamada a Mercado Pago tiene un timeout de 8 s; Mercado Pago espera 22 s) y los
 * emails van en segundo plano.
 */
import type { APIRoute } from 'astro';
import { RESEND_API_KEY } from 'astro:env/server';
import { crearEnviadorResend } from '../../../lib/email/resend';
import { procesarWebhookMp } from '../../../lib/mercadopago/pago';
import { enSegundoPlanoDe, respuestaJson } from '../../../lib/pedidos/http';
import { crearRepositorioSupabase, mercadoPagoServidor } from '../../../lib/pedidos/repositorio-supabase';

export const prerender = false;

export const POST: APIRoute = async ({ request, url, locals }) => {
  // El cuerpo no se usa: se descarta sin leerlo entero.
  await request.body?.cancel().catch(() => undefined);
  const repo = crearRepositorioSupabase('webhook mercadopago', url);
  const mp = mercadoPagoServidor('webhook mercadopago');
  if (!repo || !mp) return respuestaJson(503, { ok: false });

  const { status, cuerpo } = await procesarWebhookMp(
    { url, headers: request.headers },
    {
      repo,
      mp: mp.cliente,
      secreto: mp.webhookSecret,
      email: crearEnviadorResend(RESEND_API_KEY),
      origen: url.origin,
      enSegundoPlano: enSegundoPlanoDe(locals),
    },
  );
  return respuestaJson(status, cuerpo);
};
