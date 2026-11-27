/**
 * POST /api/admin/pedidos/nota — formulario: { numero, nota } → admin_nota_pedido (notas internas; la clienta
 * nunca las ve) → 303 al detalle. Protección: src/middleware.ts + la base con el JWT de la admin.
 */
import type { APIRoute } from 'astro';
import { camposDe } from '../../../../lib/admin/formularios';
import { NotaEntradaSchema, ResultadoSimpleSchema, avisoDeErrorRpc, urlDetalle } from '../../../../lib/admin/pedidos';
import { parsearNumeroPedido } from '../../../../lib/formato/numeroPedido';
import { leerFormulario, respuestaJson, verificarSolicitud } from '../../../../lib/pedidos/http';

export const prerender = false;

const MAX_BYTES = 16 * 1024;
const redirigir = (location: string) => new Response(null, { status: 303, headers: { location } });

export const POST: APIRoute = async ({ locals, request, url }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'formulario', maxBytes: MAX_BYTES });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, error: 'solicitud', mensaje: rechazo.motivo });
  const leido = await leerFormulario(request, MAX_BYTES);
  if (!leido.ok) return respuestaJson(leido.status, { ok: false, error: 'solicitud', mensaje: 'No pudimos leer los datos.' });
  const campos = camposDe(leido.formulario);
  const entrada = NotaEntradaSchema.safeParse(campos);
  if (!entrada.success) {
    const numero = parsearNumeroPedido(campos['numero'] ?? '');
    return redirigir(numero ? urlDetalle(numero, 'datos-invalidos') : '/admin/pedidos?aviso=datos-invalidos');
  }
  const { numero, nota } = entrada.data;
  const { data, error } = await admin.supabase.rpc('admin_nota_pedido', { p_numero: numero, p_nota: nota });
  if (error) {
    const r = avisoDeErrorRpc(error);
    if (r.status === 503) console.error(`api/admin/pedidos/nota: rpc falló (${String(error.code)})`);
    if (r.status === 403) return respuestaJson(403, { ok: false, error: 'prohibido' });
    return redirigir(urlDetalle(numero, r.aviso));
  }
  const salida = ResultadoSimpleSchema.safeParse(data);
  if (!salida.success) return redirigir(urlDetalle(numero, 'pedido-error'));
  if (!salida.data.ok) return redirigir(urlDetalle(numero, 'pedido-no-encontrado'));
  return redirigir(urlDetalle(numero, salida.data.cambiado ? 'nota-guardada' : 'pedido-sin-cambios'));
};
