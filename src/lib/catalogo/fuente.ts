/**
 * De dónde sale el catálogo:
 *   - Supabase (`rpc('catalogo_publico')`) si están las variables PUBLIC_SUPABASE_*.
 *   - Si no, en desarrollo/e2e: src/data/catalogo-demo.json (generado desde el seed).
 * Se cachea en memoria del Worker unos segundos: el stock que se muestra puede tener
 * ese retraso, pero el checkout siempre revalida stock y precios en el servidor.
 */
import { createClient } from '@supabase/supabase-js';
import { PUBLIC_SUPABASE_ANON_KEY, PUBLIC_SUPABASE_URL } from 'astro:env/client';
import { CatalogoSchema, type Catalogo } from './tipos';

// En desarrollo/e2e sin cache: la base local se resetea entre corridas.
const TTL_MS = import.meta.env.DEV ? 0 : 30_000;
let cache: { catalogo: Catalogo; vence: number } | null = null;
let enCurso: Promise<Catalogo> | null = null;

async function cargarDesdeSupabase(url: string, anonKey: string): Promise<Catalogo> {
  const supabase = createClient(url, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data, error } = await supabase.rpc('catalogo_publico');
  if (error) throw new Error(`No se pudo cargar el catálogo: ${error.message}`);
  return CatalogoSchema.parse(data);
}

async function cargarDemo(): Promise<Catalogo> {
  if (import.meta.env.PROD) {
    throw new Error('Faltan PUBLIC_SUPABASE_URL / PUBLIC_SUPABASE_ANON_KEY en producción.');
  }
  const { default: demo } = await import('../../data/catalogo-demo.json');
  return CatalogoSchema.parse(demo);
}

export async function obtenerCatalogo(): Promise<Catalogo> {
  const ahora = Date.now();
  if (cache && cache.vence > ahora) return cache.catalogo;
  // Evita que varias requests simultáneas disparen varias cargas.
  enCurso ??= (PUBLIC_SUPABASE_URL && PUBLIC_SUPABASE_ANON_KEY
    ? cargarDesdeSupabase(PUBLIC_SUPABASE_URL, PUBLIC_SUPABASE_ANON_KEY)
    : cargarDemo()
  )
    .then((catalogo) => {
      cache = { catalogo, vence: Date.now() + TTL_MS };
      return catalogo;
    })
    .finally(() => {
      enCurso = null;
    });
  // Si falla la recarga pero hay una versión vieja, se sirve la vieja.
  try {
    return await enCurso;
  } catch (error) {
    if (cache) return cache.catalogo;
    throw error;
  }
}
