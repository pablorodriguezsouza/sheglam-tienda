/**
 * Levanta la tienda completa en tu computadora, sin cuentas ni Docker:
 *   - "Supabase local" (PGlite con migraciones + seed) en http://127.0.0.1:54321
 *   - la tienda (astro dev) en http://localhost:4321, apuntando a esa base
 *
 *   npm run dev:local
 *
 * Los datos son los de ejemplo y se pierden al cortar (Ctrl+C). Solo para desarrollo.
 * Crea además la admin de PRUEBA del panel (/admin): las credenciales, solo locales, están en el README
 * (sección Panel de administración) y en scripts/supabase-local-auth.ts (ADMIN_PRUEBA). Los links de
 * "Olvidé mi contraseña" no se mandan: se muestran en esta consola.
 */
import { spawn, type ChildProcess } from 'node:child_process';

const PUERTO_SUPABASE = '54321';
const PUERTO_TIENDA = '4321';

const procesos: ChildProcess[] = [];
const cortar = (codigo = 0) => {
  for (const p of procesos) if (!p.killed) p.kill();
  process.exit(codigo);
};
process.on('SIGINT', () => cortar(0));
process.on('SIGTERM', () => cortar(0));

function lanzar(nombre: string, args: string[], env: Record<string, string>) {
  const p = spawn('npx', args, { stdio: 'inherit', shell: true, env: { ...process.env, ...env } });
  p.on('exit', (codigo) => {
    console.error(`[dev-local] ${nombre} terminó (código ${String(codigo)})`);
    cortar(codigo ?? 1);
  });
  procesos.push(p);
}

async function esperarSupabase(intentos = 60) {
  for (let i = 0; i < intentos; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PUERTO_SUPABASE}/`);
      if (r.ok) return;
    } catch {
      /* todavía arrancando */
    }
    await new Promise((ok) => setTimeout(ok, 500));
  }
  throw new Error('El Supabase local no arrancó a tiempo');
}

lanzar('supabase-local', ['tsx', 'scripts/supabase-local.ts'], {
  PUERTO: PUERTO_SUPABASE,
  SUPABASE_LOCAL_ADMIN_PRUEBA: '1',
});
await esperarSupabase();
lanzar('astro', ['astro', 'dev', '--port', PUERTO_TIENDA], {
  PUBLIC_SUPABASE_URL: `http://127.0.0.1:${PUERTO_SUPABASE}`,
  PUBLIC_SUPABASE_ANON_KEY: 'local-anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'local-service-key',
});
console.log(`[dev-local] Tienda en http://localhost:${PUERTO_TIENDA}`);
