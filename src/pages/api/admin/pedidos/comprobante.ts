/**
 * GET /api/admin/pedidos/comprobante?numero=SG-000123&n=1 — "Ver comprobante": pide el path a la base
 * (admin_comprobante, con el JWT de la admin), lo firma en Storage con la MISMA sesión (la política del bucket
 * privado exige es_admin para leer) por 5 minutos y redirige (303) a esa URL. La URL firmada se genera al
 * tocar el link: no queda en el HTML ni en el historial de una página vieja. Protección: src/middleware.ts.
 */
import type { APIRoute } from 'astro';
import { SEGUNDOS_URL_FIRMADA, almacenDesdeSupabase } from '../../../../lib/admin/comprobantes';
import { ComprobanteEntradaSchema, avisoDeErrorRpc, urlDetalle } from '../../../../lib/admin/pedidos';
import { respuestaJson } from '../../../../lib/pedidos/http';

export const prerender = false;

export const GET: APIRoute = async ({ locals, url }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const entrada = ComprobanteEntradaSchema.safeParse({ numero: url.searchParams.get('numero') ?? '', n: url.searchParams.get('n') ?? '' });
  if (!entrada.success) return respuestaJson(422, { ok: false, error: 'validacion', mensaje: 'Pedido o comprobante inválido.' });
  const { numero, n } = entrada.data;
  const { data, error } = await admin.supabase.rpc('admin_comprobante', { p_numero: numero, p_indice: n });
  if (error) {
    const r = avisoDeErrorRpc(error);
    if (r.status === 503) console.error(`api/admin/pedidos/comprobante: rpc falló (${String(error.code)})`);
    return respuestaJson(r.status, { ok: false, error: r.aviso });
  }
  if (typeof data !== 'string' || data === '') {
    return new Response(null, { status: 303, headers: { location: urlDetalle(numero, 'comprobante-no-encontrado') } });
  }
  const firmada = await almacenDesdeSupabase(admin.supabase).firmar(data, SEGUNDOS_URL_FIRMADA);
  if (!firmada) {
    console.error('api/admin/pedidos/comprobante: Storage no firmó la URL (¿el archivo no está?)');
    return new Response(null, { status: 303, headers: { location: urlDetalle(numero, 'comprobante-no-encontrado') } });
  }
  return new Response(null, { status: 303, headers: { location: firmada, 'referrer-policy': 'no-referrer' } });
};
