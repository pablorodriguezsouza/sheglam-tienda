/**
 * Comprobantes de pago en el panel (bucket PRIVADO `comprobantes`), siempre con la sesión de la admin (la
 * política de Storage exige es_admin() para leer y, para borrar, que el path esté en la cola
 * comprobantes_por_borrar):
 *   - ver: URL firmada corta (5 min), generada en el servidor al tocar "Ver" (no queda en el HTML);
 *   - limpiar los de pedidos cancelados hace más de 30 días: la base los desvincula y los encola
 *     (admin_limpiar_comprobantes), se borran de Storage y recién entonces se confirman
 *     (admin_confirmar_comprobantes_borrados). Lo que no se pudo borrar queda en la cola para la próxima.
 * Sin dependencias de Astro (tests/unit/admin-pedidos.test.ts con un Storage falso).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

export const BUCKET_COMPROBANTES = 'comprobantes';
export const SEGUNDOS_URL_FIRMADA = 300;
export const DIAS_COMPROBANTES_VIEJOS = 30;

/** Lo que se usa de Storage (para poder probarlo sin Supabase). */
export interface AlmacenComprobantes {
  firmar(path: string, segundos: number): Promise<string | null>;
  /** Borra y devuelve los que borró (null si falló la llamada). */
  borrar(paths: string[]): Promise<string[] | null>;
  /** De estos, cuáles siguen existiendo (null si falló la llamada). */
  existentes(paths: string[]): Promise<Set<string> | null>;
}

export interface RpcComprobantes {
  limpiar(dias: number): Promise<{ paths: string[]; pendientes: number }>;
  confirmar(paths: string[]): Promise<{ confirmados: number; pendientes: number }>;
}

const LimpiarSchema = z.object({ paths: z.array(z.string()), pendientes: z.number().int() });
const ConfirmarSchema = z.object({ confirmados: z.number().int(), pendientes: z.number().int() });

export function almacenDesdeSupabase(supabase: SupabaseClient): AlmacenComprobantes {
  const bucket = () => supabase.storage.from(BUCKET_COMPROBANTES);
  return {
    async firmar(path, segundos) {
      const { data, error } = await bucket().createSignedUrl(path, segundos);
      return error || !data?.signedUrl ? null : data.signedUrl;
    },
    async borrar(paths) {
      const { data, error } = await bucket().remove(paths);
      return error || !data ? null : data.map((o) => o.name);
    },
    async existentes(paths) {
      // createSignedUrls responde por path: con signedURL si existe (y se puede leer), con error si no.
      const { data, error } = await bucket().createSignedUrls(paths, 60);
      if (error || !data) return null;
      return new Set(data.filter((d) => d.signedUrl && !d.error && d.path).map((d) => d.path as string));
    },
  };
}

export function rpcComprobantesDesdeSupabase(supabase: SupabaseClient): RpcComprobantes {
  return {
    async limpiar(dias) {
      const { data, error } = await supabase.rpc('admin_limpiar_comprobantes', { p_dias: dias });
      if (error) throw new Error(`admin_limpiar_comprobantes: ${String(error.code)}`);
      return LimpiarSchema.parse(data);
    },
    async confirmar(paths) {
      const { data, error } = await supabase.rpc('admin_confirmar_comprobantes_borrados', { p_paths: paths });
      if (error) throw new Error(`admin_confirmar_comprobantes_borrados: ${String(error.code)}`);
      return ConfirmarSchema.parse(data);
    },
  };
}

export interface ResultadoLimpieza {
  /** Borrados ahora (o que ya no estaban). */
  borrados: number;
  /** Quedan en la cola (no se pudieron borrar: se reintenta la próxima vez). */
  pendientes: number;
}

/**
 * Encola y borra. Un path se confirma solo si Storage dice que lo borró o si ya no existe; si la llamada a
 * Storage falla, no se confirma nada (quedan en la cola).
 */
export async function limpiarComprobantesViejos(rpc: RpcComprobantes, almacen: AlmacenComprobantes): Promise<ResultadoLimpieza> {
  const { paths, pendientes } = await rpc.limpiar(DIAS_COMPROBANTES_VIEJOS);
  if (paths.length === 0) return { borrados: 0, pendientes };
  const borrados = await almacen.borrar(paths);
  if (borrados === null) return { borrados: 0, pendientes };
  const confirmados = new Set(paths.filter((p) => borrados.includes(p)));
  const resto = paths.filter((p) => !confirmados.has(p));
  if (resto.length > 0) {
    // No los devolvió como borrados: ¿no existían (se confirman) o no se pudieron borrar (quedan)?
    const siguen = await almacen.existentes(resto);
    if (siguen !== null) for (const p of resto) if (!siguen.has(p)) confirmados.add(p);
  }
  if (confirmados.size === 0) return { borrados: 0, pendientes };
  const r = await rpc.confirmar([...confirmados]);
  return { borrados: r.confirmados, pendientes: r.pendientes };
}
