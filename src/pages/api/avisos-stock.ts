/**
 * POST /api/avisos-stock — "Avisame cuando vuelva" (src/lib/clientas/avisos-stock.ts). JSON
 * { varianteId, email, consentimiento: true, turnstile? }. Mismo Origin, cuerpo acotado, Zod, rate limit por
 * conexión, Turnstile si está configurado; la respuesta no revela nada del email.
 */
import type { APIRoute } from 'astro';
import { respuestaInterna } from '../../lib/clientas/comun';
import { MAX_BYTES_AVISO_STOCK, procesarAvisoStock } from '../../lib/clientas/avisos-stock';
import { crearDepsClientas } from '../../lib/clientas/servidor';
import { emailsConfigurados } from '../../lib/email/servidor';
import { leerJson, respuestaJson, verificarSolicitud } from '../../lib/pedidos/http';

export const prerender = false;

export const POST: APIRoute = async ({ request, url, locals }) => {
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'json', maxBytes: MAX_BYTES_AVISO_STOCK });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, error: 'solicitud', mensaje: rechazo.motivo });
  // Sin emails no hay altas: el aviso no podría salir.
  if (!emailsConfigurados()) return respuestaJson(404, { ok: false, error: 'no_disponible', mensaje: 'Los avisos no están disponibles. Escribinos por WhatsApp.' });
  const leido = await leerJson(request, MAX_BYTES_AVISO_STOCK);
  if (!leido.ok) return respuestaJson(leido.status, { ok: false, error: 'solicitud', mensaje: 'No pudimos leer los datos.' });
  const deps = await crearDepsClientas('api/avisos-stock', { request, url, locals });
  const r = deps ? await procesarAvisoStock(leido.valor, deps) : respuestaInterna();
  return respuestaJson(r.status, r.cuerpo);
};
