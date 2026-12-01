/**
 * POST /api/avisos-stock/enviar — lo llama un cron cada 30 minutos (GitHub Actions:
 * .github/workflows/avisos-stock.yml; o un Cron Trigger de Cloudflare: README → Clientas) con
 * `Authorization: Bearer <CRON_SECRET>`. Manda los avisos de stock encolados cuya variante tiene stock
 * (src/lib/clientas/avisos-stock.ts → enviarAvisosStock), con la cuota diaria de emails.
 * Sin CRON_SECRET (o con menos de 32 caracteres) responde 503; con otro Bearer, 401.
 */
import type { APIRoute } from 'astro';
import { enviarAvisosStock } from '../../../lib/clientas/avisos-stock';
import { crearDepsClientas } from '../../../lib/clientas/servidor';
import { respuestaJson } from '../../../lib/pedidos/http';
import { secretoCron } from '../../../lib/pedidos/repositorio-supabase';
import { bearerValido, describirError } from '../../../lib/pedidos/seguridad';

export const prerender = false;

export const POST: APIRoute = async ({ request, url, locals }) => {
  await request.body?.cancel().catch(() => undefined);
  const secreto = secretoCron();
  if (!secreto || secreto.length < 32) {
    console.error('avisos de stock (enviar): falta CRON_SECRET (32 caracteres o más)');
    return respuestaJson(503, { ok: false });
  }
  if (!(await bearerValido(request.headers.get('authorization'), secreto))) return respuestaJson(401, { ok: false });

  const deps = await crearDepsClientas('avisos de stock (enviar)', { request, url, locals });
  if (!deps) return respuestaJson(503, { ok: false });
  try {
    const r = await enviarAvisosStock(deps);
    return respuestaJson(200, { ok: true, ...r });
  } catch (error) {
    console.error(`avisos de stock (enviar): error interno (${describirError(error)})`);
    return respuestaJson(500, { ok: false });
  }
};
