/**
 * El WhatsApp de la tienda en el SERVIDOR: settings.whatsapp (obtener_config_publica, con la anon key) con
 * el mismo cache que el catálogo (0 en desarrollo, 30 s en producción; si la base no responde, el último
 * leído). Reglas en src/lib/whatsapp.ts: en producción sin un número válido devuelve null.
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { PUBLIC_SUPABASE_ANON_KEY, PUBLIC_SUPABASE_URL } from 'astro:env/client';
import { site } from '../../config/site';
import { numeroWhatsappTienda, urlWhatsApp } from '../whatsapp';
import { obtenerCatalogo } from './fuente';

const TTL_MS = import.meta.env.DEV ? 0 : 30_000;
let cache: { valor: string | null; vence: number } | null = null;
let cliente: SupabaseClient | null = null;
let enCurso: Promise<string | null> | null = null;

async function leerSettings(): Promise<string | null> {
  if (!PUBLIC_SUPABASE_URL || !PUBLIC_SUPABASE_ANON_KEY) return (await obtenerCatalogo()).config.whatsapp; // modo demo
  cliente ??= createClient(PUBLIC_SUPABASE_URL, PUBLIC_SUPABASE_ANON_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await cliente.rpc('obtener_config_publica');
  if (error) throw new Error(`obtener_config_publica falló (${String(error.code)})`);
  const whatsapp = (data as { whatsapp?: unknown } | null)?.whatsapp;
  return typeof whatsapp === 'string' ? whatsapp : null;
}

/** Número E.164 sin "+" (p. ej. 59899123456) o null (producción sin WhatsApp cargado). */
export async function whatsappTienda(): Promise<string | null> {
  let settings: string | null;
  if (cache && cache.vence > Date.now()) settings = cache.valor;
  else {
    try {
      // Varias partes de la misma página lo piden a la vez: una sola lectura.
      enCurso ??= leerSettings().finally(() => {
        enCurso = null;
      });
      settings = await enCurso;
      cache = { valor: settings, vence: Date.now() + TTL_MS };
    } catch (error) {
      console.error(`whatsapp de la tienda: ${error instanceof Error ? error.message : 'error'}`);
      settings = cache?.valor ?? null;
    }
  }
  return numeroWhatsappTienda({ settings, produccion: import.meta.env.PROD, respaldo: site.whatsapp });
}

/** Link de WhatsApp de la tienda (o null si no hay número). */
export async function urlWhatsAppTienda(mensaje?: string): Promise<string | null> {
  const numero = await whatsappTienda();
  return numero ? urlWhatsApp(numero, mensaje) : null;
}
