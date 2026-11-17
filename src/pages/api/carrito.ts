/**
 * POST /api/carrito  { ids: string[] } → datos para mostrar el carrito (vista previa).
 * Solo lectura del catálogo público cacheado: no expone nada que no esté en la tienda.
 * Igual se exige mismo origen, JSON y un cuerpo chico (se lee con tope, sin confiar en Content-Length).
 */
import type { APIRoute } from 'astro';
import { z } from 'zod';
import { PUBLIC_SUPABASE_URL } from 'astro:env/client';
import { obtenerCatalogo } from '../../lib/catalogo/fuente';
import { datosCarrito } from '../../lib/carrito/datos';
import { leerJson, respuestaJson, verificarSolicitud } from '../../lib/pedidos/http';

export const prerender = false;

const MAX_BYTES = 8 * 1024;

const Solicitud = z.object({ ids: z.array(z.uuid()).max(30) });

export const POST: APIRoute = async ({ request, url }) => {
  const rechazo = verificarSolicitud(request, url.origin, { tipo: 'json', maxBytes: MAX_BYTES });
  if (rechazo) return respuestaJson(rechazo.status, { error: rechazo.motivo });

  const cuerpo = await leerJson(request, MAX_BYTES);
  if (!cuerpo.ok) {
    return respuestaJson(cuerpo.status, {
      error: cuerpo.status === 413 ? 'La solicitud es demasiado grande' : 'JSON inválido',
    });
  }
  const datos = Solicitud.safeParse(cuerpo.valor);
  if (!datos.success) return respuestaJson(400, { error: 'Solicitud inválida' });
  const catalogo = await obtenerCatalogo();
  return respuestaJson(200, datosCarrito(catalogo, datos.data.ids, PUBLIC_SUPABASE_URL));
};
