/**
 * POST /pedido/SG-000123/cancelar  (formulario: confirmar=1; token en la cookie sg_pedido_<numero> o en "token")
 * "¿No hiciste este pedido? Cancelalo". Validaciones en src/lib/pedidos/cancelar.ts.
 * CSRF: Origin obligatorio del mismo sitio + cookie SameSite=Lax. Funciona sin JavaScript: responde 303 a
 * la página del pedido, que muestra el resultado (?cancelacion=ok | no-disponible | error). El 429 es una
 * página mínima con el link "Escribinos por WhatsApp".
 */
import type { APIRoute } from 'astro';
import { parsearNumeroPedido } from '../../../lib/formato/numeroPedido';
import { MAX_BYTES_CANCELAR, procesarCancelacion } from '../../../lib/pedidos/cancelar';
import { nombreCookiePedido, rutaPedido } from '../../../lib/pedidos/consulta';
import { mensajeMuchosIntentos } from '../../../lib/checkout/limites';
import { ipDe, leerFormulario, respuestaLimiteHtml, verificarSolicitud } from '../../../lib/pedidos/http';
import { crearServidorPedidos } from '../../../lib/pedidos/repositorio-supabase';

export const prerender = false;

const texto = (status: number, mensaje: string) =>
  new Response(mensaje, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  });

const volver = (numero: number, cancelacion: 'ok' | 'no-disponible' | 'error') =>
  new Response(null, {
    status: 303,
    headers: { location: `${rutaPedido(numero)}?cancelacion=${cancelacion}`, 'cache-control': 'no-store' },
  });

export const POST: APIRoute = async ({ request, url, params, cookies }) => {
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'formulario', maxBytes: MAX_BYTES_CANCELAR });
  if (rechazo) return texto(rechazo.status, rechazo.motivo);

  const servidor = await crearServidorPedidos('cancelar', url);
  if (!servidor) return texto(503, 'No pudimos cancelar el pedido. Probá de nuevo en un rato o escribinos por WhatsApp.');

  const numeroTexto = params['numero'] ?? '';
  const numero = parsearNumeroPedido(numeroTexto);
  const r = await procesarCancelacion(
    {
      numero: numeroTexto,
      tokenCookie: numero === null ? null : cookies.get(nombreCookiePedido(numero))?.value,
      leerFormulario: () => leerFormulario(request, MAX_BYTES_CANCELAR),
    },
    { repo: servidor.repo, secreto: servidor.secreto, ip: ipDe(request) },
  );
  switch (r.resultado) {
    case 'cancelado':
      return volver(r.numero, 'ok');
    case 'no_disponible':
      return volver(r.numero, 'no-disponible');
    case 'error':
      return volver(r.numero, 'error');
    case 'limite':
      // Página mínima (no texto plano) para que el link de WhatsApp se pueda tocar: nadie queda sin salida.
      return respuestaLimiteHtml(mensajeMuchosIntentos(r.reintentarEnSegundos), r.reintentarEnSegundos, servidor.whatsapp);
    case 'sin_confirmar':
      return texto(400, 'Confirmá que querés cancelar el pedido desde la página del pedido.');
    case 'no_encontrado':
      // Un POST no se puede reescribir a la página 404 (Astro responde 500): 404 en texto, sin revelar nada.
      return texto(404, 'No encontramos ese pedido.');
  }
};
