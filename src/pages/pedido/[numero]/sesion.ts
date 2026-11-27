/**
 * POST /pedido/SG-000123/sesion  { token } (JSON, mismo Origin)
 * Canjea el token del link del email (#t=…, solo lo ve el script de la página) por la cookie HttpOnly
 * del pedido. Validaciones en src/lib/pedidos/sesion.ts. Bajo /pedido/<numero> para que la cookie
 * (Path=/pedido/<numero>) quede para esa ruta y sus endpoints (comprobante, cancelar).
 */
import type { APIRoute } from 'astro';
import type { SesionPedidoRespuesta } from '../../../lib/checkout/contrato';
import { nombreCookiePedido, opcionesCookiePedido } from '../../../lib/pedidos/consulta';
import { ipDe, leerJson, respuestaJson, verificarSolicitud } from '../../../lib/pedidos/http';
import { crearServidorPedidos } from '../../../lib/pedidos/repositorio-supabase';
import { MAX_BYTES_SESION, MENSAJE_SESION_NO_ENCONTRADO, procesarSesion } from '../../../lib/pedidos/sesion';

export const prerender = false;

export const POST: APIRoute = async ({ request, url, params, cookies }) => {
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'json', maxBytes: MAX_BYTES_SESION });
  if (rechazo) return respuestaJson(rechazo.status, { ok: false, motivo: rechazo.motivo } satisfies SesionPedidoRespuesta);

  const servidor = await crearServidorPedidos('sesion', url);
  if (!servidor) {
    return respuestaJson(503, {
      ok: false,
      motivo: 'No pudimos abrir tu pedido. Probá de nuevo en un rato.',
    } satisfies SesionPedidoRespuesta);
  }

  const cuerpo = await leerJson(request, MAX_BYTES_SESION);
  if (!cuerpo.ok) {
    return respuestaJson(cuerpo.status === 413 ? 413 : 404, {
      ok: false,
      motivo: MENSAJE_SESION_NO_ENCONTRADO,
    } satisfies SesionPedidoRespuesta);
  }

  const { status, cuerpo: respuesta, cookie } = await procesarSesion(
    { numero: params['numero'] ?? '', cuerpo: cuerpo.valor },
    { repo: servidor.repo, secreto: servidor.secreto, ip: ipDe(request), whatsapp: servidor.whatsapp },
  );
  if (cookie) cookies.set(nombreCookiePedido(cookie.numero), cookie.token, opcionesCookiePedido(url, cookie.numero));
  return respuestaJson(status, respuesta);
};
