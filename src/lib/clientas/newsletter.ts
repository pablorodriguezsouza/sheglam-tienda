/**
 * Newsletter con doble opt-in (Ley 18.331): POST /api/newsletter, confirmación y baja por link firmado.
 *
 * Alta (procesarSuscripcion), en este orden:
 *   1. Zod (email normalizado, consentimiento explícito marcado, origen) → 400 (no consume cupo).
 *   2. Con Turnstile configurado y SIN token → 400 'turnstile' sin tocar la base.
 *   3. Rate limit de la conexión individual (LIMITES_IP.newsletter) → 429 con WhatsApp.
 *   4. Turnstile (contadores del checkout + siteverify con action 'newsletter') → 400 'turnstile'.
 *   5. suscribir_newsletter (consentimiento con fecha, origen y versión del texto; presupuestos por buzón,
 *      subtope de suscripciones y cuota diaria). Si corresponde, el email de confirmación sale en segundo
 *      plano. La respuesta es SIEMPRE la misma ("si el email es correcto, te mandamos un link") y tarda al
 *      menos TIEMPO_MINIMO_ALTA_MS: no revela si ya estaba suscripta, pendiente o dada de baja.
 *
 * Confirmar y dar de baja: el link trae id + firma (src/lib/clientas/firmas.ts); el de confirmación, además,
 * el vencimiento y el consentimiento que confirma. Una re-alta de un email dado de baja (la puede pedir
 * cualquiera que lo sepa) no toca la baja: la levanta recién el link de ESA re-alta; uno de antes de la baja
 * muestra 'baja_previa'. Las páginas muestran un botón (POST): un antivirus del correo que "abre" los links
 * no confirma ni da de baja a nadie. La baja acepta además el POST "un clic" del cliente de correo
 * (List-Unsubscribe-Post, RFC 8058), sin Origin.
 */
import { z } from 'zod';
import {
  INTERVALO_CONFIRMACION_NEWSLETTER_SEGUNDOS,
  LIMITES_IP,
  MAX_CONFIRMACIONES_NEWSLETTER_DIA,
  TIEMPO_MINIMO_ALTA_MS,
  VIGENCIA_CONFIRMACION_NEWSLETTER_SEGUNDOS,
} from '../checkout/limites';
import { emailConfirmarNewsletter } from '../email/plantillas-clientas';
import { avisarCuotaEmails } from '../pedidos/avisos';
import { describirError } from '../pedidos/seguridad';
import {
  EmailClientaSchema,
  TokenTurnstileSchema,
  VERSION_CONSENTIMIENTO,
  clavesDe,
  conTiempoMinimo,
  enFondo,
  limitarConexion,
  marcado,
  respuestaInterna,
  respuestaLimite,
  respuestaTurnstile,
  verificarCaptcha,
  type DepsClientas,
  type RespuestaClientas,
} from './comun';
import { claveLinks, urlFirmada, verificarConfirmacion, verificarLink, type LinkRecibido } from './firmas';
import { ORIGENES_NEWSLETTER } from './repositorio';

/** Cuerpo JSON (el formulario común se convierte con solicitudNewsletterDesdeFormulario). */
export const MAX_BYTES_NEWSLETTER = 4 * 1024;

export const MENSAJE_NEWSLETTER_OK =
  '¡Gracias! Si el email es correcto, te mandamos un link para confirmar tu suscripción. Revisá tu casilla (y la carpeta de spam) 🤎';
export const MENSAJE_FALTA_CONSENTIMIENTO = 'Para suscribirte, marcá que aceptás recibir nuestros emails.';

export const SolicitudNewsletterSchema = z.object({
  email: EmailClientaSchema,
  consentimiento: z.literal(true, MENSAJE_FALTA_CONSENTIMIENTO),
  origen: z.enum(ORIGENES_NEWSLETTER).catch('pagina'),
  turnstile: TokenTurnstileSchema.optional(),
});
export type SolicitudNewsletter = z.infer<typeof SolicitudNewsletterSchema>;

/** Campos de un <form method="post"> común (sin JavaScript) → la forma del JSON. */
export function solicitudNewsletterDesdeFormulario(campos: Readonly<Record<string, string>>): Record<string, unknown> {
  const token = campos['cf-turnstile-response'] || campos['turnstile'];
  return {
    email: campos['email'] ?? '',
    consentimiento: marcado(campos['consentimiento']),
    origen: campos['origen'],
    ...(token ? { turnstile: token } : {}),
  };
}

function errorValidacion(error: z.ZodError): RespuestaClientas {
  const issue = error.issues[0];
  const campo = issue?.path[0] === 'consentimiento' ? 'consentimiento' : 'email';
  return { status: 400, cuerpo: { ok: false, error: 'validacion', campo, mensaje: issue?.message ?? 'Revisá los datos.' } };
}

export async function procesarSuscripcion(cuerpo: unknown, deps: DepsClientas): Promise<RespuestaClientas> {
  const parseo = SolicitudNewsletterSchema.safeParse(cuerpo);
  if (!parseo.success) return errorValidacion(parseo.error);
  const s = parseo.data;
  if (deps.turnstile && !s.turnstile) return respuestaTurnstile();
  try {
    const claves = await clavesDe(deps);
    const espera = await limitarConexion(deps, claves, 'newsletter', LIMITES_IP.newsletter);
    if (espera > 0) return respuestaLimite(espera, deps.whatsapp);
    const captcha = await verificarCaptcha(deps, claves, s.turnstile, 'newsletter');
    if (captcha === 'turnstile') return respuestaTurnstile();
    if (captcha !== 'ok') return respuestaLimite(captcha, deps.whatsapp);

    await conTiempoMinimo(deps, TIEMPO_MINIMO_ALTA_MS, async () => {
      const r = await deps.clientas.suscribirNewsletter({
        email: s.email,
        origen: s.origen,
        version: VERSION_CONSENTIMIENTO,
        intervaloSegundos: INTERVALO_CONFIRMACION_NEWSLETTER_SEGUNDOS,
        maxPorDestinatarioDia: MAX_CONFIRMACIONES_NEWSLETTER_DIA,
      });
      if (r.motivo === 'subtope' || r.motivo === 'cuota') {
        console.error(`newsletter: se omite una confirmación (${r.motivo === 'subtope' ? 'subtope diario de emails de suscripciones' : 'cuota diaria de emails'})`);
      }
      if (!r.enviar) return;
      await enFondo(deps, 'newsletter: no se pudo mandar la confirmación', async () => {
        const clave = await claveLinks(deps.secreto);
        const vence = Math.floor((deps.ahora ?? Date.now)() / 1000) + VIGENCIA_CONFIRMACION_NEWSLETTER_SEGUNDOS;
        const urls = {
          confirmar: await urlFirmada(clave, deps.origen, 'confirmar', r.id, { vence, consentimiento: r.consentimiento }),
          baja: await urlFirmada(clave, deps.origen, 'baja-newsletter', r.id),
        };
        if (deps.email) {
          const email = emailConfirmarNewsletter(urls);
          await deps.email.enviar({ para: s.email, ...email, idempotencia: `newsletter-confirmar/${r.id}/${String(vence)}` });
        } else if (deps.linkDesarrollo) {
          deps.linkDesarrollo('confirmación de la newsletter', urls.confirmar);
        } else {
          console.error('newsletter: falta RESEND_API_KEY: no sale el email de confirmación');
        }
        if (r.alerta_cuota) await avisarCuotaEmails({ repo: deps.repo, email: deps.email, origen: deps.origen });
      });
    });
    return { status: 200, cuerpo: { ok: true, mensaje: MENSAJE_NEWSLETTER_OK } };
  } catch (error) {
    console.error(`newsletter: error interno (${describirError(error)})`);
    return respuestaInterna();
  }
}

// ---------------------------------------------------------------------------
// Confirmar y dar de baja (links firmados)
// ---------------------------------------------------------------------------
export type ResultadoEnlace =
  | { resultado: 'confirmada' | 'ya_confirmada' | 'baja' | 'ya_baja' }
  | { resultado: 'invalido' }
  | { resultado: 'baja_previa' }
  | { resultado: 'limite'; reintentarEnSegundos: number }
  | { resultado: 'error' };

type DepsEnlace = Pick<DepsClientas, 'repo' | 'clientas' | 'secreto' | 'ip' | 'ahora'>;

async function conLimite(deps: DepsEnlace, accion: () => Promise<ResultadoEnlace>, origen: string): Promise<ResultadoEnlace> {
  try {
    const claves = await clavesDe(deps);
    const espera = await limitarConexion(deps, claves, 'enlaces-clientas', LIMITES_IP.enlacesClientas);
    if (espera > 0) return { resultado: 'limite', reintentarEnSegundos: espera };
    return await accion();
  } catch (error) {
    console.error(`${origen}: error interno (${describirError(error)})`);
    return { resultado: 'error' };
  }
}

/** ¿El link de confirmación es válido? (para mostrar el botón; no escribe nada). */
export async function linkConfirmacionValido(link: LinkRecibido, deps: Pick<DepsClientas, 'secreto' | 'ahora'>): Promise<boolean> {
  return (await verificarLink(await claveLinks(deps.secreto), 'confirmar', link, (deps.ahora ?? Date.now)())) !== null;
}

/** ¿El link de baja es válido? (para mostrar el botón; no escribe nada). */
export async function linkBajaValido(link: LinkRecibido, proposito: 'baja-newsletter' | 'baja-aviso', deps: Pick<DepsClientas, 'secreto'>): Promise<boolean> {
  return (await verificarLink(await claveLinks(deps.secreto), proposito, link)) !== null;
}

export function procesarConfirmacion(link: LinkRecibido, deps: DepsEnlace): Promise<ResultadoEnlace> {
  return conLimite(
    deps,
    async () => {
      const valido = await verificarConfirmacion(await claveLinks(deps.secreto), link, (deps.ahora ?? Date.now)());
      if (!valido) return { resultado: 'invalido' };
      const r = await deps.clientas.confirmarNewsletter(valido.id, valido.consentimiento);
      if (r.estado === 'confirmada' || r.estado === 'ya_confirmada') return { resultado: r.estado };
      if (r.estado === 'baja') return { resultado: 'baja_previa' };
      return { resultado: 'invalido' };
    },
    'newsletter (confirmar)',
  );
}

export function procesarBajaNewsletter(link: LinkRecibido, origenBaja: 'link' | 'un_clic', deps: DepsEnlace): Promise<ResultadoEnlace> {
  return conLimite(
    deps,
    async () => {
      const id = await verificarLink(await claveLinks(deps.secreto), 'baja-newsletter', link);
      if (!id) return { resultado: 'invalido' };
      const r = await deps.clientas.bajaNewsletter(id, origenBaja);
      if (r.estado === 'baja' || r.estado === 'ya_baja') return { resultado: r.estado };
      return { resultado: 'invalido' };
    },
    'newsletter (baja)',
  );
}

/** Baja de los avisos de stock (link del email "Volvió tu talle"). */
export function procesarBajaAvisos(link: LinkRecibido, deps: DepsEnlace): Promise<ResultadoEnlace> {
  return conLimite(
    deps,
    async () => {
      const id = await verificarLink(await claveLinks(deps.secreto), 'baja-aviso', link);
      if (!id) return { resultado: 'invalido' };
      const r = await deps.clientas.bajaAvisosStock(id);
      return r.ok ? { resultado: 'baja' } : { resultado: 'invalido' };
    },
    'avisos de stock (baja)',
  );
}

/**
 * ¿Es el POST "un clic" de un cliente de correo (RFC 8058)? Cuerpo urlencoded con exactamente
 * List-Unsubscribe=One-Click.
 */
export function esBajaUnClic(campos: Readonly<Record<string, string>>): boolean {
  return campos['List-Unsubscribe'] === 'One-Click';
}
