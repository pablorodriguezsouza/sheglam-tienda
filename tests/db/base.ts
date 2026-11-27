/**
 * Base Postgres en memoria (PGlite) para probar migraciones, seed y RLS sin Docker.
 * Emula lo mínimo de Supabase: roles anon/authenticated/service_role, auth.users,
 * auth.uid() leyendo el JWT de `request.jwt.claims`, y el esquema storage.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';

const RAIZ = join(import.meta.dirname, '..', '..', 'supabase');

const EMULACION_SUPABASE = /* sql */ `
  create schema if not exists extensions;
  create schema if not exists auth;
  create schema if not exists storage;

  create role anon nologin noinherit;
  create role authenticated nologin noinherit;
  create role service_role nologin noinherit bypassrls;

  -- Permisos por defecto como en Supabase (las migraciones los restringen).
  grant usage on schema public, extensions, auth, storage to anon, authenticated, service_role;
  alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
  alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
  alter default privileges in schema public grant all on functions to anon, authenticated, service_role;

  -- Las columnas de más (contraseña, recuperación, sesiones y refresh tokens) las usa el emulador de
  -- Auth del Supabase local (scripts/supabase-local-auth.ts). anon y authenticated no las pueden leer.
  create table auth.users (
    id uuid primary key default gen_random_uuid(),
    email text unique,
    encrypted_password text,
    email_confirmed_at timestamptz,
    last_sign_in_at timestamptz,
    recovery_token text,
    recovery_sent_at timestamptz,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  );
  create table auth.sessions (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users (id) on delete cascade,
    created_at timestamptz not null default now()
  );
  create table auth.refresh_tokens (
    token_hash text primary key,
    session_id uuid not null references auth.sessions (id) on delete cascade,
    revocado_at timestamptz,
    created_at timestamptz not null default now()
  );

  create function auth.uid() returns uuid language sql stable as $$
    select (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid
  $$;
  grant execute on function auth.uid() to anon, authenticated, service_role;

  create table storage.buckets (
    id text primary key, name text not null, public boolean default false,
    file_size_limit bigint, allowed_mime_types text[]
  );
  create table storage.objects (
    id uuid primary key default gen_random_uuid(),
    bucket_id text references storage.buckets (id), name text, owner uuid
  );
  alter table storage.objects enable row level security;
  grant select, insert, update, delete on storage.objects to anon, authenticated, service_role;
`;

export interface Base {
  db: PGlite;
  /** Ejecuta `fn` como un rol de Supabase y vuelve a superusuario al terminar. */
  como<T>(rol: Rol, fn: () => Promise<T>): Promise<T>;
  crearUsuario(opciones?: { admin?: boolean }): Promise<string>;
}

export type Rol = { tipo: 'anon' } | { tipo: 'authenticated'; userId: string } | { tipo: 'service_role' };

export interface OpcionesBase {
  conSeed?: boolean;
  /**
   * Volcado de `db.dumpDataDir()`: arranca desde esa foto (mismos uuids) en lugar de correr las
   * migraciones y el seed. Lo usa el Supabase local para que /__test/reset no cambie los ids.
   */
  desdeVolcado?: Blob | File;
}

export async function crearBase({ conSeed = true, desdeVolcado }: OpcionesBase = {}): Promise<Base> {
  if (desdeVolcado) return envolverBase(await PGlite.create({ loadDataDir: desdeVolcado, extensions: { citext } }));

  const db = await PGlite.create({ extensions: { citext } });
  await db.exec(EMULACION_SUPABASE);

  const migraciones = readdirSync(join(RAIZ, 'migrations'))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const archivo of migraciones) {
    try {
      await db.exec(readFileSync(join(RAIZ, 'migrations', archivo), 'utf8'));
    } catch (error) {
      throw new Error(`Falló la migración ${archivo}: ${(error as Error).message}`);
    }
  }
  if (conSeed) {
    try {
      await db.exec(readFileSync(join(RAIZ, 'seed.sql'), 'utf8'));
    } catch (error) {
      throw new Error(`Falló el seed: ${(error as Error).message}`);
    }
  }
  return envolverBase(db);
}

function envolverBase(db: PGlite): Base {
  const como: Base['como'] = async (rol, fn) => {
    const claims = rol.tipo === 'authenticated' ? JSON.stringify({ sub: rol.userId, role: 'authenticated' }) : '';
    await db.query(`select set_config('request.jwt.claims', $1, false)`, [claims]);
    await db.exec(`set role ${rol.tipo}`);
    try {
      return await fn();
    } finally {
      await db.exec('reset role');
      await db.query(`select set_config('request.jwt.claims', '', false)`);
    }
  };

  const crearUsuario: Base['crearUsuario'] = async ({ admin = false } = {}) => {
    const { rows } = await db.query<{ id: string }>(
      `insert into auth.users (email) values (gen_random_uuid()::text || '@test.uy') returning id`,
    );
    const id = rows[0]!.id;
    await db.query(`insert into public.profiles (id, rol) values ($1, $2)`, [id, admin ? 'admin' : null]);
    return id;
  };

  return { db, como, crearUsuario };
}
