/**
 * Publica la tienda en Cloudflare: build de producción con los valores PÚBLICOS de abajo + `wrangler deploy`.
 *
 *   npm run publicar
 *
 * Las claves secretas NO van acá: viven en el Worker (`npx wrangler secret put NOMBRE`, ver README → Publicar).
 * Requiere haber hecho `npx wrangler login` una vez en esta computadora.
 * Cuando haya dominio propio, cambiar SITIO (y ver docs/pendientes.md → workers.dev).
 */
import { spawnSync } from 'node:child_process';

const PRODUCCION = {
  // Dirección pública de la tienda (canonical, sitemap, robots, Open Graph).
  PUBLIC_SITE_URL: 'https://tienda.sheglam-uy.workers.dev',
  // Supabase de producción (proyecto sheglam-tienda, São Paulo). La clave publishable es pública por diseño.
  PUBLIC_SUPABASE_URL: 'https://yrzxfchwqenyicneomqi.supabase.co',
  PUBLIC_SUPABASE_ANON_KEY: 'sb_publishable_s5NYBrGA7tYo0mg44xx8kQ_yBO6h8x5',
} as const;

const correr = (comando: string, args: string[], env: NodeJS.ProcessEnv = process.env) => {
  const r = spawnSync(comando, args, { stdio: 'inherit', shell: process.platform === 'win32', env });
  if (r.status !== 0) {
    console.error(`\nFalló: ${comando} ${args.join(' ')}`);
    process.exit(r.status ?? 1);
  }
};

const env = { ...process.env, ...PRODUCCION };
console.log(`Publicando en ${PRODUCCION.PUBLIC_SITE_URL}…\n`);
correr('npm', ['run', 'build'], env);
correr('npx', ['wrangler', 'deploy'], env);
console.log(`\nListo: ${PRODUCCION.PUBLIC_SITE_URL}`);
