/**
 * RepositorioPedidos sobre PGlite (para tests): llama a las funciones SQL reales como service_role,
 * igual que el servidor con Supabase. El Storage es un Map en memoria.
 */
import { repositorioDesdeRpc, type RepositorioPedidos } from '../../src/lib/pedidos/repositorio';
import type { Base } from './base';
import { llamarRpc } from './rpc';

export interface ArchivoGuardado {
  bytes: Uint8Array;
  contentType: string;
}

export type RepositorioPglite = RepositorioPedidos & {
  /** Comprobantes subidos (bucket `comprobantes`), por path. */
  archivos: Map<string, ArchivoGuardado>;
};

/** Secreto del servidor en los tests (de acá salen las claves HMAC, como de SUPABASE_SERVICE_ROLE_KEY). */
export const SECRETO_TEST = 'secreto-de-prueba-del-servidor';

export function crearRepositorioPglite(base: Base): RepositorioPglite {
  const archivos = new Map<string, ArchivoGuardado>();
  const repo = repositorioDesdeRpc((fn, args) => llamarRpc(base.db, fn, args, { rol: 'service_role' }), {
    async subir(path, bytes, contentType) {
      if (archivos.has(path)) throw new Error(`Ya existe ${path}`);
      archivos.set(path, { bytes, contentType });
    },
    async borrar(path) {
      archivos.delete(path);
    },
  });
  return Object.assign(repo, { archivos });
}
