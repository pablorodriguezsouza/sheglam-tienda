/**
 * POST /api/admin/clientas/accion — formularios de /admin/clientas: { accion: 'baja', id } →
 * admin_baja_suscriptora; { accion: 'ajustes', … } → admin_guardar_ajustes_clientas (con la versión de
 * settings). Siempre 303 de vuelta con ?aviso=<código>. Protección: src/middleware.ts + la base con el JWT.
 */
import type { APIRoute } from 'astro';
import { AccionClientasSchema, urlClientas } from '../../../../lib/admin/clientas';
import { camposDe } from '../../../../lib/admin/formularios';
import { leerFormulario, respuestaJson, verificarSolicitud } from '../../../../lib/pedidos/http';

export const prerender = false;

const ORIGEN = 'api/admin/clientas/accion';
const MAX_BYTES = 4 * 1024;
const redirigir = (location: string) => new Response(null, { status: 303, headers: { location } });

export const POST: APIRoute = async ({ locals, request, url }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'formulario', maxBytes: MAX_BYTES });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, error: 'solicitud', mensaje: rechazo.motivo });
  const leido = await leerFormulario(request, MAX_BYTES);
  if (!leido.ok) return respuestaJson(leido.status, { ok: false, error: 'solicitud', mensaje: 'No pudimos leer los datos.' });
  const entrada = AccionClientasSchema.safeParse(camposDe(leido.formulario));
  if (!entrada.success) return redirigir(urlClientas('activas', 1, 'datos-invalidos'));
  const e = entrada.data;

  if (e.accion === 'baja') {
    const { data, error } = await admin.supabase.rpc('admin_baja_suscriptora', { p_id: e.id });
    if (error?.code === '42501') return respuestaJson(403, { ok: false, error: 'prohibido' });
    if (error) {
      console.error(`${ORIGEN}: rpc falló (${String(error.code)})`);
      return redirigir(urlClientas(e.estado, 1, 'clientas-error'));
    }
    const r = data as { ok?: boolean; cambiado?: boolean } | null;
    return redirigir(urlClientas(e.estado, 1, r?.cambiado ? 'suscriptora-baja' : 'suscriptora-sin-cambios'));
  }

  const { data, error } = await admin.supabase.rpc('admin_guardar_ajustes_clientas', {
    p_max_emails_suscripciones_dia: e.max_emails_suscripciones_dia,
    p_max_avisos_stock_por_email: e.max_avisos_stock_por_email,
    p_version: e.version,
  });
  if (error?.code === '42501') return respuestaJson(403, { ok: false, error: 'prohibido' });
  if (error) {
    console.error(`${ORIGEN}: rpc falló (${String(error.code)})`);
    return redirigir(urlClientas('activas', 1, error.code === '22023' ? 'datos-invalidos' : 'clientas-error'));
  }
  const r = data as { ok?: boolean; error?: string; cambiado?: boolean } | null;
  if (!r?.ok) return redirigir(urlClientas('activas', 1, r?.error === 'version' ? 'clientas-version' : 'clientas-error'));
  return redirigir(urlClientas('activas', 1, r.cambiado ? 'clientas-ajustes-guardados' : 'config-sin-cambios'));
};
