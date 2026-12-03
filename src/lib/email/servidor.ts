/**
 * El enviador de emails del servidor (RESEND_API_KEY leído en runtime). Fuera de producción, RESEND_API_URL
 * apunta a otra API compatible (el emulador de los e2e en scripts/supabase-local.ts, que guarda los emails
 * para que los tests lean los links); en producción se ignora siempre. Solo servidor (importa astro:env).
 */
import { RESEND_API_KEY, RESEND_API_URL } from 'astro:env/server';
import { crearEnviadorResend, type EnviadorEmail } from './resend';

export function enviadorEmailServidor(): EnviadorEmail | null {
  return crearEnviadorResend(RESEND_API_KEY, { apiUrl: import.meta.env.PROD ? undefined : RESEND_API_URL });
}

/**
 * Sin RESEND_API_KEY no sale ningún email: la tienda esconde la newsletter y "Avisame cuando vuelva", sus
 * endpoints no dan altas y ningún texto promete un email. Todo vuelve solo al cargar la variable.
 */
export function emailsConfigurados(): boolean {
  return enviadorEmailServidor() !== null;
}
