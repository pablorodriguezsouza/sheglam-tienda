/**
 * Llamada a una función SQL de `public` como lo hace PostgREST (`POST /rest/v1/rpc/:fn`):
 * argumentos con nombre a partir de un objeto JSON, cada uno convertido al tipo declarado de la
 * función, ejecutada con el rol que corresponde y dentro de una transacción (si falla, rollback).
 * La usan el repositorio PGlite de los tests y el servidor local de Supabase (scripts/supabase-local.ts).
 */
import type { PGlite } from '@electric-sql/pglite';

export type RolRpc = 'anon' | 'authenticated' | 'service_role';

/** Nombres de funciones y argumentos permitidos (se interpolan en el SQL, así que se validan). */
export const NOMBRE_SQL = /^[a-z_][a-z0-9_]*$/;

export class ErrorRpc extends Error {
  constructor(
    message: string,
    /** SQLSTATE de Postgres o código PGRST*. */
    readonly codigo: string,
  ) {
    super(message);
    this.name = 'ErrorRpc';
  }
}

interface Firma {
  nombres: string[];
  tipos: string[];
}

async function firmasDe(db: PGlite, fn: string): Promise<Firma[]> {
  const { rows } = await db.query<Firma>(
    `select coalesce(p.proargnames, '{}') as nombres,
            coalesce((select array_agg(format_type(t.oid, null) order by t.orden)
                      from unnest(p.proargtypes::oid[]) with ordinality as t (oid, orden)), '{}') as tipos
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public' and p.proname = $1`,
    [fn],
  );
  return rows;
}

/** Expresión SQL que convierte el parámetro $n (JSON como texto) al tipo del argumento. */
function conversion(tipo: string, n: number): string {
  const p = `$${String(n)}::jsonb`;
  if (tipo === 'jsonb') return `nullif(${p}, 'null'::jsonb)`;
  if (tipo === 'json') return `nullif(${p}, 'null'::jsonb)::json`;
  if (tipo.endsWith('[]')) {
    return `(case when jsonb_typeof(${p}) = 'array' then array(select jsonb_array_elements_text(${p})) end)::${tipo}`;
  }
  return `(${p} #>> '{}')::${tipo}`;
}

export interface OpcionesRpc {
  rol: RolRpc;
  /** Claims del JWT (para auth.uid()); por defecto ninguno. */
  claims?: Record<string, unknown>;
}

export async function llamarRpc(
  db: PGlite,
  fn: string,
  args: Record<string, unknown>,
  { rol, claims }: OpcionesRpc,
): Promise<unknown> {
  if (!NOMBRE_SQL.test(fn)) throw new ErrorRpc(`Nombre de función inválido: ${fn}`, 'PGRST202');
  const claves = Object.keys(args).filter((k) => args[k] !== undefined);
  for (const clave of claves) {
    if (!NOMBRE_SQL.test(clave)) throw new ErrorRpc(`Nombre de argumento inválido: ${clave}`, 'PGRST202');
  }
  const firma = (await firmasDe(db, fn)).find((f) => claves.every((k) => f.nombres.includes(k)));
  if (!firma) throw new ErrorRpc(`No existe la función public.${fn} con esos argumentos`, 'PGRST202');

  const partes = claves.map((clave, i) => {
    const tipo = firma.tipos[firma.nombres.indexOf(clave)] as string;
    return `"${clave}" => ${conversion(tipo, i + 1)}`;
  });
  const sql = `select public."${fn}"(${partes.join(', ')}) as resultado`;
  const parametros = claves.map((k) => JSON.stringify(args[k]));

  try {
    return await db.transaction(async (tx) => {
      await tx.exec(`set local role ${rol}`);
      await tx.query(`select set_config('request.jwt.claims', $1, true)`, [claims ? JSON.stringify(claims) : '']);
      const { rows } = await tx.query<{ resultado: unknown }>(sql, parametros);
      return rows[0]?.resultado ?? null;
    });
  } catch (error) {
    const e = error as { message?: string; code?: string };
    throw new ErrorRpc(e.message ?? String(error), e.code ?? 'XX000');
  }
}
