/**
 * "Avisame cuando vuelva" (avisos de stock).
 *
 * Alta (procesarAvisoStock, POST /api/avisos-stock): mismas protecciones que la newsletter (Zod con email
 * normalizado y consentimiento, Turnstile si está configurado, rate limit de la conexión individual). La
 * respuesta es la MISMA si se creó, si ya existía o si el buzón llegó a settings.max_avisos_stock_por_email
 * (no revela nada de ese email). Solo dice algo distinto si la variante YA tiene stock (dato público: la ficha
 * lo muestra) o si ya no existe.
 *
 * Envío (enviarAvisosStock, POST /api/avisos-stock/enviar con CRON_SECRET): reclama en la base los avisos
 * ENCOLADOS (el trigger los encola cuando la variante vuelve a tener stock) cuya variante tiene stock ahora,
 * con el email ya reservado en la cuota y marcado notificado (una sola notificación por alta). Si Resend
 * falla, el aviso vuelve a la cola (hasta 3 intentos).
 */
import { z } from 'zod';
import { slugTexto } from '../catalogo/consultas';
import { LIMITES_IP, MAX_AVISOS_STOCK_POR_CORRIDA, TIEMPO_MINIMO_ALTA_MS } from '../checkout/limites';
import { emailAvisoStock } from '../email/plantillas-clientas';
import { avisarCuotaEmails } from '../pedidos/avisos';
import { describirError } from '../pedidos/seguridad';
import {
  EmailClientaSchema,
  TokenTurnstileSchema,
  clavesDe,
  conTiempoMinimo,
  limitarConexion,
  respuestaInterna,
  respuestaLimite,
  respuestaTurnstile,
  verificarCaptcha,
  type DepsClientas,
  type RespuestaClientas,
} from './comun';
import { claveLinks, urlFirmada } from './firmas';

export const MAX_BYTES_AVISO_STOCK = 4 * 1024;

export const MENSAJE_AVISO_OK = '¡Listo! Si el email es correcto, te avisamos ahí cuando vuelva este talle 🤎';
export const MENSAJE_HAY_STOCK = '¡Buenas noticias! Este talle ya tiene stock: recargá la página para agregarlo al carrito.';
export const MENSAJE_VARIANTE = 'Este producto ya no está disponible.';
export const MENSAJE_FALTA_CONSENTIMIENTO_AVISO = 'Marcá que aceptás que te escribamos para avisarte.';

export const SolicitudAvisoSchema = z.object({
  varianteId: z.uuid('Elegí un talle.'),
  email: EmailClientaSchema,
  consentimiento: z.literal(true, MENSAJE_FALTA_CONSENTIMIENTO_AVISO),
  turnstile: TokenTurnstileSchema.optional(),
});

export async function procesarAvisoStock(cuerpo: unknown, deps: DepsClientas): Promise<RespuestaClientas> {
  const parseo = SolicitudAvisoSchema.safeParse(cuerpo);
  if (!parseo.success) {
    const issue = parseo.error.issues[0];
    const campo = issue?.path[0] === 'consentimiento' ? 'consentimiento' : issue?.path[0] === 'varianteId' ? 'varianteId' : 'email';
    return { status: 400, cuerpo: { ok: false, error: 'validacion', campo, mensaje: issue?.message ?? 'Revisá los datos.' } };
  }
  const s = parseo.data;
  if (deps.turnstile && !s.turnstile) return respuestaTurnstile();
  try {
    const claves = await clavesDe(deps);
    const espera = await limitarConexion(deps, claves, 'avisos-stock', LIMITES_IP.avisosStock);
    if (espera > 0) return respuestaLimite(espera, deps.whatsapp);
    const captcha = await verificarCaptcha(deps, claves, s.turnstile, 'aviso_stock');
    if (captcha === 'turnstile') return respuestaTurnstile();
    if (captcha !== 'ok') return respuestaLimite(captcha, deps.whatsapp);

    const r = await conTiempoMinimo(deps, TIEMPO_MINIMO_ALTA_MS, () => deps.clientas.crearAvisoStock(s.varianteId, s.email.toLowerCase()));
    if (r.motivo === 'hay_stock') return { status: 409, cuerpo: { ok: false, error: 'hay_stock', mensaje: MENSAJE_HAY_STOCK } };
    if (r.motivo === 'variante') return { status: 404, cuerpo: { ok: false, error: 'variante', mensaje: MENSAJE_VARIANTE } };
    return { status: 200, cuerpo: { ok: true, mensaje: MENSAJE_AVISO_OK } };
  } catch (error) {
    console.error(`avisos de stock: error interno (${describirError(error)})`);
    return respuestaInterna();
  }
}

/** Link a la ficha con el color (slugTexto, como la ficha) y el talle elegidos ('/producto/top-x?color=negro&talle=S'). */
export function urlFicha(origen: string, aviso: { slug: string; color: string; talle: string }): string {
  return `${origen}/producto/${encodeURIComponent(aviso.slug)}?${new URLSearchParams({ color: slugTexto(aviso.color), talle: aviso.talle }).toString()}`;
}

export interface ResultadoEnvioAvisos {
  enviados: number;
  fallidos: number;
  cuotaAgotada: boolean;
  quedan: number;
}

type DepsEnvio = Pick<DepsClientas, 'repo' | 'clientas' | 'secreto' | 'origen' | 'email' | 'linkDesarrollo'>;

/** Una corrida del envío (hasta MAX_AVISOS_STOCK_POR_CORRIDA). Los errores de cada email no cortan la corrida. */
export async function enviarAvisosStock(deps: DepsEnvio, limite = MAX_AVISOS_STOCK_POR_CORRIDA): Promise<ResultadoEnvioAvisos> {
  if (!deps.email && !deps.linkDesarrollo) {
    // Sin enviador no se reclama nada: los avisos esperan encolados (no se marcan notificados sin mandarlos).
    console.error('avisos de stock: falta RESEND_API_KEY: no se manda ningún aviso');
    return { enviados: 0, fallidos: 0, cuotaAgotada: false, quedan: 0 };
  }
  const r = await deps.clientas.reclamarAvisosStock(limite);
  const clave = await claveLinks(deps.secreto);
  let enviados = 0;
  let fallidos = 0;
  for (const aviso of r.avisos) {
    try {
      const urlProducto = urlFicha(deps.origen, aviso);
      const urlBaja = await urlFirmada(clave, deps.origen, 'baja-aviso', aviso.id);
      if (deps.email) {
        const email = emailAvisoStock({ producto: aviso.producto, talle: aviso.talle, color: aviso.color, urlProducto, urlBaja });
        await deps.email.enviar({ para: aviso.email, ...email, idempotencia: `aviso-stock/${aviso.id}/${String(Date.parse(aviso.alta))}` });
      } else {
        deps.linkDesarrollo?.('aviso de stock', urlProducto);
      }
      enviados += 1;
    } catch (error) {
      fallidos += 1;
      console.error(`avisos de stock: no se pudo mandar un aviso (${describirError(error)}); vuelve a la cola`);
      await deps.clientas.devolverAvisoStock(aviso.id).catch((e: unknown) => {
        console.error(`avisos de stock: no se pudo devolver el aviso a la cola (${describirError(e)})`);
      });
    }
  }
  if (r.cuota_agotada) console.error('avisos de stock: se llegó al tope diario de emails; el resto sale en la próxima corrida (o mañana)');
  if (r.alerta_cuota) await avisarCuotaEmails({ repo: deps.repo, email: deps.email, origen: deps.origen });
  return { enviados, fallidos, cuotaAgotada: r.cuota_agotada, quedan: r.quedan };
}
