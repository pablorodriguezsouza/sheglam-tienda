/**
 * RepositorioPedidos sobre un cliente de supabase-js (sin leer variables de entorno, para poder
 * probarlo contra el Supabase local de scripts/supabase-local.ts). El cliente tiene que ser de
 * SERVICE ROLE: las funciones de pedidos no las puede ejecutar anon.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { ErrorRepositorio, repositorioDesdeRpc, type LlamarRpc, type RepositorioPedidos } from './repositorio';

export const BUCKET_COMPROBANTES = 'comprobantes';

/** Llamar funciones SQL con este cliente; un error solo lleva código y mensaje. */
export function rpcDesdeSupabase(supabase: SupabaseClient): LlamarRpc {
  return async (fn, args) => {
    const { data, error } = await supabase.rpc(fn, args);
    // Solo código y mensaje: `details` puede traer la fila con datos de la clienta.
    if (error) throw new ErrorRepositorio(`rpc ${fn}`, error.code || 'sin-codigo', error.message);
    return data as unknown;
  };
}

export function repositorioDesdeSupabase(supabase: SupabaseClient): RepositorioPedidos {
  return repositorioDesdeRpc(
    rpcDesdeSupabase(supabase),
    {
      async subir(path, bytes, contentType) {
        const { error } = await supabase.storage
          .from(BUCKET_COMPROBANTES)
          .upload(path, bytes, { contentType, upsert: false, cacheControl: '3600' });
        if (error) throw new ErrorRepositorio('storage', error.name, error.message);
      },
      async borrar(path) {
        // DELETE /storage/v1/object/comprobantes { prefixes: [path] }: si no existe, devuelve [] (sin error).
        const { error } = await supabase.storage.from(BUCKET_COMPROBANTES).remove([path]);
        if (error) throw new ErrorRepositorio('storage', error.name, error.message);
      },
    },
  );
}
