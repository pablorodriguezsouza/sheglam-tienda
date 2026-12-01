/**
 * Envío de emails con Resend vía fetch (sin SDK: funciona en Workers sin dependencias).
 * Si no hay RESEND_API_KEY, `crearEnviadorResend` devuelve null y no se manda nada.
 * Quien lo usa NUNCA debe dejar que un error de email haga fallar una compra (try/catch o waitUntil).
 */

export interface MensajeEmail {
  para: string;
  asunto: string;
  html: string;
  texto: string;
  /** Resend no manda dos veces el mismo email si se repite esta clave (24 h). */
  idempotencia?: string;
  /**
   * Cabeceras del email (p. ej. List-Unsubscribe y List-Unsubscribe-Post para la baja "con un clic" del
   * cliente de correo, RFC 8058).
   */
  encabezados?: Readonly<Record<string, string>>;
}

export interface EnviadorEmail {
  enviar(mensaje: MensajeEmail): Promise<void>;
}

// TODO(marca): el dominio tiene que estar verificado en Resend (Domains) para poder enviar desde acá.
export const REMITENTE_POR_DEFECTO = 'SHE GLAM <pedidos@sheglam.uy>';
const API = 'https://api.resend.com/emails';

export class ErrorEmail extends Error {
  constructor(readonly status: number) {
    super(`Resend respondió ${String(status)}`);
    this.name = 'ErrorEmail';
  }
}

export function crearEnviadorResend(
  apiKey: string | undefined,
  opciones: {
    remitente?: string;
    fetch?: typeof fetch;
    /**
     * Otra base para la API (SOLO fuera de producción: el emulador de los e2e en scripts/supabase-local.ts).
     * Quien la pasa decide si corresponde (src/lib/clientas/servidor.ts la ignora en producción).
     */
    apiUrl?: string | undefined;
  } = {},
): EnviadorEmail | null {
  if (!apiKey) return null;
  const remitente = opciones.remitente ?? REMITENTE_POR_DEFECTO;
  const api = opciones.apiUrl ? `${opciones.apiUrl.replace(/\/+$/, '')}/emails` : API;
  // Envuelto: en Workers, llamar a una referencia suelta de `fetch` puede dar "Illegal invocation".
  const hacerFetch = opciones.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
  return {
    async enviar(mensaje) {
      const headers: Record<string, string> = {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      };
      if (mensaje.idempotencia) headers['idempotency-key'] = mensaje.idempotencia;
      const respuesta = await hacerFetch(api, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          from: remitente,
          to: [mensaje.para],
          subject: mensaje.asunto,
          html: mensaje.html,
          text: mensaje.texto,
          ...(mensaje.encabezados ? { headers: mensaje.encabezados } : {}),
        }),
      });
      if (!respuesta.ok) throw new ErrorEmail(respuesta.status);
    },
  };
}
