/**
 * GET /api/admin/clientas/suscriptoras.csv — CSV de las suscriptoras ACTIVAS (confirmadas y sin baja), con el
 * link de baja firmado de cada una. Solo la admin (src/middleware.ts + admin_exportar_suscriptoras con su
 * JWT); Cache-Control: no-store (lo pone también el middleware) y como descarga.
 */
import type { APIRoute } from 'astro';
import { ExportarSuscriptorasSchema, csvSuscriptoras, nombreArchivoCsv } from '../../../../lib/admin/clientas';
import { claveLinks, urlFirmada } from '../../../../lib/clientas/firmas';
import { secretoLinks } from '../../../../lib/clientas/servidor';
import { respuestaJson } from '../../../../lib/pedidos/http';

export const prerender = false;

export const GET: APIRoute = async ({ locals, url }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const secreto = secretoLinks();
  if (!secreto) return respuestaJson(503, { ok: false, error: 'no_disponible' });
  const { data, error } = await admin.supabase.rpc('admin_exportar_suscriptoras');
  if (error?.code === '42501') return respuestaJson(403, { ok: false, error: 'prohibido' });
  const filas = error ? null : ExportarSuscriptorasSchema.safeParse(data);
  if (!filas?.success) {
    console.error(`api/admin/clientas/suscriptoras.csv: ${error ? `rpc falló (${String(error.code)})` : 'respuesta inesperada'}`);
    return respuestaJson(503, { ok: false, error: 'no_disponible' });
  }
  const clave = await claveLinks(secreto);
  const conLinks = await Promise.all(filas.data.map(async (f) => ({ ...f, link_baja: await urlFirmada(clave, url.origin, 'baja-newsletter', f.id) })));
  return new Response(csvSuscriptoras(conLinks), {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${nombreArchivoCsv(new Date())}"`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
};
