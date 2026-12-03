/**
 * De dónde sale el catálogo (y el tema de temporada que se ve ahora):
 *   - Supabase (`rpc('catalogo_publico')` y `rpc('tema_publico')`, en paralelo) si están las variables
 *     PUBLIC_SUPABASE_*.
 *   - Si no, en desarrollo/e2e: src/data/catalogo-demo.json (generado desde el seed), sin tema.
 * Se cachea en memoria del Worker unos segundos: el stock que se muestra (y un cambio de tema, o el que se
 * prende o apaga solo a la medianoche de Uruguay) puede tener ese retraso, pero el checkout siempre revalida
 * stock y precios en el servidor.
 */
import { createClient } from '@supabase/supabase-js';
import { PUBLIC_SUPABASE_ANON_KEY, PUBLIC_SUPABASE_URL } from 'astro:env/client';
import { cargarTemaPublico } from '../temas/cargar';
import type { TemaPublico } from '../temas/resolver';
import { CatalogoSchema, type Catalogo } from './tipos';

// En desarrollo/e2e sin cache: la base local se resetea entre corridas.
const TTL_MS = import.meta.env.DEV ? 0 : 30_000;
/** El tema nunca frena a la tienda: si tarda más, se usa lo último leído. */
const TIEMPO_MAXIMO_TEMA_MS = 3_000;

export interface DatosTienda {
  catalogo: Catalogo;
  /** null = diseño normal. */
  tema: TemaPublico | null;
}

let cache: { datos: DatosTienda; vence: number } | null = null;
let enCurso: Promise<DatosTienda> | null = null;

async function cargarDesdeSupabase(url: string, anonKey: string): Promise<DatosTienda> {
  const supabase = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const [{ data, error }, tema] = await Promise.all([
    supabase.rpc('catalogo_publico'),
    cargarTemaPublico(() => supabase.rpc('tema_publico').abortSignal(AbortSignal.timeout(TIEMPO_MAXIMO_TEMA_MS)), cache?.datos.tema ?? null),
  ]);
  if (error) throw new Error(`No se pudo cargar el catálogo: ${error.message}`);
  return { catalogo: CatalogoSchema.parse(data), tema };
}

async function cargarDemo(): Promise<DatosTienda> {
  if (import.meta.env.PROD) {
    throw new Error('Faltan PUBLIC_SUPABASE_URL / PUBLIC_SUPABASE_ANON_KEY en producción.');
  }
  const { default: demo } = await import('../../data/catalogo-demo.json');
  return { catalogo: CatalogoSchema.parse(demo), tema: null };
}

export async function obtenerDatosTienda(): Promise<DatosTienda> {
  const ahora = Date.now();
  if (cache && cache.vence > ahora) return cache.datos;
  // Evita que varias requests simultáneas disparen varias cargas.
  enCurso ??= (PUBLIC_SUPABASE_URL && PUBLIC_SUPABASE_ANON_KEY
    ? cargarDesdeSupabase(PUBLIC_SUPABASE_URL, PUBLIC_SUPABASE_ANON_KEY)
    : cargarDemo()
  )
    .then((datos) => {
      cache = { datos, vence: Date.now() + TTL_MS };
      return datos;
    })
    .finally(() => {
      enCurso = null;
    });
  // Si falla la recarga pero hay una versión vieja, se sirve la vieja.
  try {
    return await enCurso;
  } catch (error) {
    if (cache) return cache.datos;
    throw error;
  }
}

export async function obtenerCatalogo(): Promise<Catalogo> {
  return (await obtenerDatosTienda()).catalogo;
}
