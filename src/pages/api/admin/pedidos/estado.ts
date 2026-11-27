/**
 * POST /api/admin/pedidos/estado — formulario del detalle del pedido: { numero, accion, desde, nota?,
 * seguimiento? } → admin_cambiar_estado con el JWT de la admin → 303 al detalle con ?aviso=<código> (toast).
 * Protección: src/middleware.ts (sesión de admin, mismo origen, no-store) + la base (es_admin, transiciones,
 * idempotencia). Al pasar a pagado o enviado, si hay RESEND_API_KEY, sale el email de estado a la clienta
 * (en segundo plano; nunca hace fallar el cambio).
 */
import type { APIRoute } from 'astro';
import { RESEND_API_KEY } from 'astro:env/server';
import { enviarEmailEstado } from '../../../../lib/admin/emails-pedido';
import { camposDe } from '../../../../lib/admin/formularios';
import { CambioEstadoEntradaSchema, CambioEstadoSalidaSchema, DetalleSchema, avisoDeCambio, avisoDeErrorRpc, urlDetalle } from '../../../../lib/admin/pedidos';
import { crearEnviadorResend } from '../../../../lib/email/resend';
import { parsearNumeroPedido } from '../../../../lib/formato/numeroPedido';
import { avisarCuotaEmails } from '../../../../lib/pedidos/avisos';
import { enSegundoPlanoDe, leerFormulario, respuestaJson, verificarSolicitud } from '../../../../lib/pedidos/http';
import { crearRepositorioSupabase } from '../../../../lib/pedidos/repositorio-supabase';

export const prerender = false;

const ORIGEN = 'api/admin/pedidos/estado';
const MAX_BYTES = 8 * 1024;
const redirigir = (location: string) => new Response(null, { status: 303, headers: { location } });

export const POST: APIRoute = async ({ locals, request, url }) => {
  const admin = locals.admin;
  if (!admin) return respuestaJson(401, { ok: false, error: 'sin_sesion' });
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'formulario', maxBytes: MAX_BYTES });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, error: 'solicitud', mensaje: rechazo.motivo });
  const leido = await leerFormulario(request, MAX_BYTES);
  if (!leido.ok) return respuestaJson(leido.status, { ok: false, error: 'solicitud', mensaje: 'No pudimos leer los datos.' });
  const campos = camposDe(leido.formulario);
  const entrada = CambioEstadoEntradaSchema.safeParse(campos);
  if (!entrada.success) {
    const numero = parsearNumeroPedido(campos['numero'] ?? '');
    return redirigir(numero ? urlDetalle(numero, 'datos-invalidos') : '/admin/pedidos?aviso=datos-invalidos');
  }
  const { numero, accion, desde, nota, seguimiento } = entrada.data;
  const enviador = crearEnviadorResend(RESEND_API_KEY);

  const { data, error } = await admin.supabase.rpc('admin_cambiar_estado', {
    p_numero: numero,
    p_accion: accion,
    p_desde: desde,
    p_nota: nota || null,
    p_seguimiento: accion === 'enviado' ? seguimiento || null : null,
    p_reservar_email: enviador !== null,
  });
  if (error) {
    const r = avisoDeErrorRpc(error);
    if (r.status === 503) console.error(`${ORIGEN}: rpc falló (${String(error.code)})`);
    if (r.status === 403) return respuestaJson(403, { ok: false, error: 'prohibido' });
    return redirigir(urlDetalle(numero, r.aviso));
  }
  const salida = CambioEstadoSalidaSchema.safeParse(data);
  if (!salida.success) {
    console.error(`${ORIGEN}: respuesta inesperada de admin_cambiar_estado`);
    return redirigir(urlDetalle(numero, 'pedido-error'));
  }
  const r = salida.data;

  if (r.ok && r.email && 'para' in r.email && enviador) {
    const reserva = r.email;
    const tarea = enviarEmailEstado(
      {
        enviador,
        detalle: async () => {
          const d = await admin.supabase.rpc('admin_pedido', { p_numero: numero });
          const v = d.error ? null : DetalleSchema.safeParse(d.data);
          return v?.success ? v.data : null;
        },
        alertaCuota: async () => {
          const repo = crearRepositorioSupabase(ORIGEN, url);
          if (repo) await avisarCuotaEmails({ repo, email: enviador, origen: url.origin });
        },
      },
      reserva,
    );
    const enSegundoPlano = enSegundoPlanoDe(locals);
    if (enSegundoPlano) enSegundoPlano(tarea);
    else await tarea;
  } else if (r.ok && r.email && 'omitido' in r.email && r.email.omitido === 'cuota_dia') {
    console.error(`${ORIGEN}: no se manda el email de estado del pedido ${String(numero)} (se llegó a la cuota diaria de emails)`);
  }
  return redirigir(urlDetalle(numero, avisoDeCambio(accion, r, desde)));
};
