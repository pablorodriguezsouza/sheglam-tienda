/**
 * POST /api/newsletter — alta con doble opt-in (src/lib/clientas/newsletter.ts).
 *   - JSON (el formulario con JavaScript): { email, consentimiento: true, origen, turnstile? } → JSON.
 *   - Formulario común (sin JavaScript): los mismos campos → 303 a /newsletter?r=<resultado> (textos fijos).
 * Mismo Origin, cuerpo acotado, Zod, rate limit por conexión, Turnstile si está configurado. La respuesta es
 * la misma exista o no el email.
 */
import type { APIRoute } from 'astro';
import { camposDe } from '../../lib/admin/formularios';
import { respuestaInterna, type RespuestaClientas } from '../../lib/clientas/comun';
import { MAX_BYTES_NEWSLETTER, procesarSuscripcion, solicitudNewsletterDesdeFormulario } from '../../lib/clientas/newsletter';
import { crearDepsClientas } from '../../lib/clientas/servidor';
import { emailsConfigurados } from '../../lib/email/servidor';
import { leerFormulario, leerJson, respuestaJson, verificarSolicitud } from '../../lib/pedidos/http';

export const prerender = false;

const ORIGEN = 'api/newsletter';

/** Resultado → código de /newsletter?r=… (la página tiene los textos; nunca muestra texto de la URL). */
function codigo(r: RespuestaClientas): string {
  if (r.status === 200) return 'ok';
  const error = r.cuerpo['error'];
  if (error === 'validacion') return r.cuerpo['campo'] === 'consentimiento' ? 'consentimiento' : 'email';
  if (error === 'turnstile' || error === 'limite') return error;
  return 'error';
}

export const POST: APIRoute = async ({ request, url, locals }) => {
  const esJson = (request.headers.get('content-type') ?? '').toLowerCase().startsWith('application/json');
  const rechazo = verificarSolicitud(request, url.origin, { tipo: esJson ? 'json' : 'formulario', maxBytes: MAX_BYTES_NEWSLETTER });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, error: 'solicitud', mensaje: rechazo.motivo });
  // Sin emails no hay altas (no se podría mandar la confirmación): no se lee ni se guarda nada.
  if (!emailsConfigurados()) {
    if (esJson) return respuestaJson(404, { ok: false, error: 'no_disponible', mensaje: 'La suscripción no está disponible.' });
    return new Response(null, { status: 303, headers: { location: '/newsletter', 'cache-control': 'no-store' } });
  }

  let cuerpo: unknown;
  if (esJson) {
    const leido = await leerJson(request, MAX_BYTES_NEWSLETTER);
    if (!leido.ok) return respuestaJson(leido.status, { ok: false, error: 'solicitud', mensaje: 'No pudimos leer los datos.' });
    cuerpo = leido.valor;
  } else {
    const leido = await leerFormulario(request, MAX_BYTES_NEWSLETTER);
    if (!leido.ok) return respuestaJson(leido.status, { ok: false, error: 'solicitud', mensaje: 'No pudimos leer los datos.' });
    cuerpo = solicitudNewsletterDesdeFormulario(camposDe(leido.formulario));
  }

  const deps = await crearDepsClientas(ORIGEN, { request, url, locals });
  const r = deps ? await procesarSuscripcion(cuerpo, deps) : respuestaInterna();
  if (esJson) return respuestaJson(r.status, r.cuerpo);
  return new Response(null, { status: 303, headers: { location: `/newsletter?r=${codigo(r)}`, 'cache-control': 'no-store' } });
};
