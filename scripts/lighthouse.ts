/**
 * Lighthouse (mobile, la emulación por defecto: Moto G Power + 4G lenta simulada) contra un build de
 * PRODUCCIÓN local:
 *   1. "Supabase local" (PGlite con migraciones + seed) en http://127.0.0.1:54331
 *   2. `astro build` apuntando a esa base (las PUBLIC_* se incrustan en el build)
 *   3. `astro preview` (workerd, el mismo runtime de Cloudflare Workers) en http://localhost:4331
 *   4. Lighthouse con el Chromium de Playwright en la home, un listado y una ficha.
 *   5. CSP del build de producción (scripts/csp-produccion.ts): recorre páginas de la tienda y del panel y falla
 *      ante cualquier violación (los hashes que arma Astro) o un header de seguridad que falte.
 *
 *   npm run lighthouse                      # build + medición (1 corrida por página)
 *   npm run lighthouse -- --corridas=3      # 3 corridas por página, se queda con la mediana de Performance
 *   npm run lighthouse -- --sin-build       # reusa el dist/ anterior (tiene que ser de este script)
 *
 * Reportes (HTML + JSON por página y resumen.json) en .lighthouse/ (ignorado por git).
 * Puertos propios (4331 y 54331): no choca con `npm run dev:local` ni con los e2e (4321, 54321, 54329).
 *
 * Los números son ORIENTATIVOS: en local no hay CDN, ni HTTP/2-3 con Brotli de Cloudflare, ni las fotos
 * reales (el seed usa placeholders SVG livianos), y la base es PGlite en la misma máquina. En producción
 * medir con PageSpeed Insights (que suma datos reales de Chrome, CrUX) sobre el dominio.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from '@playwright/test';
import * as chromeLauncher from 'chrome-launcher';
import lighthouse from 'lighthouse';
import { verificarCspProduccion } from './csp-produccion';

const PUERTO_SUPABASE = 54331;
const PUERTO_TIENDA = 4331;
const SUPABASE = `http://127.0.0.1:${PUERTO_SUPABASE}`;
const TIENDA = `http://localhost:${PUERTO_TIENDA}`;
const DIRECTORIO = path.resolve('.lighthouse');

const PAGINAS = [
  { nombre: 'home', ruta: '/' },
  { nombre: 'listado', ruta: '/categoria/calzas' },
  { nombre: 'ficha', ruta: '/producto/calza-scrunch' },
] as const;

const CATEGORIAS = ['performance', 'accessibility', 'best-practices', 'seo'] as const;

const args = process.argv.slice(2);
const sinBuild = args.includes('--sin-build');
const corridas = Math.max(1, Number(args.find((a) => a.startsWith('--corridas='))?.split('=')[1] ?? 1) || 1);

const ENTORNO_BUILD: Record<string, string> = {
  PUBLIC_SUPABASE_URL: SUPABASE,
  PUBLIC_SUPABASE_ANON_KEY: 'local-anon-key',
  PUBLIC_SITE_URL: TIENDA,
  // Nada del .env (las credenciales de Mercado Pago de prueba no hacen falta para medir).
  CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
  SUPABASE_SERVICE_ROLE_KEY: 'local-service-key',
  PEDIDOS_HMAC_SECRET: 'lighthouse-secreto-hmac-solo-local-0123456789',
};

const procesos: ChildProcess[] = [];

/** En Windows `kill()` corta solo la shell: hay que bajar todo el árbol. */
function matar(p: ChildProcess) {
  if (p.exitCode !== null || p.pid === undefined) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(p.pid), '/T', '/F'], { stdio: 'ignore' });
  else {
    try {
      process.kill(-p.pid, 'SIGTERM');
    } catch {
      p.kill('SIGTERM');
    }
  }
}

function cortarTodo() {
  // Fuera de la lista antes de cortarlos: su salida con código != 0 ya no es un error.
  for (const p of procesos.splice(0)) matar(p);
}
process.on('SIGINT', () => {
  cortarTodo();
  process.exit(130);
});

function lanzar(nombre: string, comando: string, env: Record<string, string>, mostrar = false): ChildProcess {
  const p = spawn(comando, { shell: true, detached: process.platform !== 'win32', env: { ...process.env, ...env }, stdio: mostrar ? 'inherit' : 'pipe' });
  let salida = '';
  p.stdout?.on('data', (d: Buffer) => (salida = (salida + d.toString()).slice(-4000)));
  p.stderr?.on('data', (d: Buffer) => (salida = (salida + d.toString()).slice(-4000)));
  p.on('exit', (codigo) => {
    if (codigo !== 0 && codigo !== null && procesos.includes(p)) console.error(`[lighthouse] ${nombre} terminó con código ${codigo}\n${salida}`);
  });
  procesos.push(p);
  return p;
}

function ejecutar(comando: string, env: Record<string, string>): Promise<void> {
  return new Promise((ok, mal) => {
    const p = spawn(comando, { shell: true, stdio: 'inherit', env: { ...process.env, ...env } });
    p.on('exit', (codigo) => (codigo === 0 ? ok() : mal(new Error(`"${comando}" terminó con código ${String(codigo)}`))));
  });
}

async function esperar(url: string, segundos: number) {
  const hasta = Date.now() + segundos * 1000;
  while (Date.now() < hasta) {
    try {
      const r = await fetch(url, { redirect: 'manual' });
      if (r.status < 500) return;
    } catch {
      /* todavía arrancando */
    }
    await new Promise((ok) => setTimeout(ok, 500));
  }
  throw new Error(`${url} no respondió en ${segundos} s`);
}

async function puertoLibre(puerto: number) {
  try {
    await fetch(`http://127.0.0.1:${puerto}/`, { signal: AbortSignal.timeout(1000) });
    return false;
  } catch {
    return true;
  }
}

interface Resultado {
  nombre: string;
  ruta: string;
  puntajes: Record<(typeof CATEGORIAS)[number], number>;
  lcpMs: number;
  cls: number;
  tbtMs: number;
  reporte: string;
}

const numero = (lhr: { audits: Record<string, { numericValue?: number | undefined } | undefined> }, id: string) =>
  lhr.audits[id]?.numericValue ?? Number.NaN;

async function medir(puertoChrome: number, pagina: (typeof PAGINAS)[number]): Promise<Resultado> {
  const intentos: Resultado[] = [];
  for (let i = 0; i < corridas; i++) {
    const r = await lighthouse(`${TIENDA}${pagina.ruta}`, {
      port: puertoChrome,
      output: ['html', 'json'],
      logLevel: 'error',
      onlyCategories: [...CATEGORIAS],
    });
    if (!r) throw new Error(`Lighthouse no devolvió resultado para ${pagina.ruta}`);
    const { lhr } = r;
    if (lhr.runtimeError) throw new Error(`${pagina.ruta}: ${lhr.runtimeError.code} ${lhr.runtimeError.message}`);
    const [html, json] = Array.isArray(r.report) ? r.report : [r.report, ''];
    const sufijo = corridas > 1 ? `-${i + 1}` : '';
    const reporte = path.join(DIRECTORIO, `${pagina.nombre}${sufijo}.html`);
    await writeFile(reporte, html ?? '');
    await writeFile(path.join(DIRECTORIO, `${pagina.nombre}${sufijo}.json`), json ?? '');
    const puntajes = Object.fromEntries(CATEGORIAS.map((c) => [c, Math.round((lhr.categories[c]?.score ?? 0) * 100)])) as Resultado['puntajes'];
    intentos.push({
      nombre: pagina.nombre,
      ruta: pagina.ruta,
      puntajes,
      lcpMs: numero(lhr, 'largest-contentful-paint'),
      cls: numero(lhr, 'cumulative-layout-shift'),
      tbtMs: numero(lhr, 'total-blocking-time'),
      reporte,
    });
  }
  intentos.sort((a, b) => a.puntajes.performance - b.puntajes.performance);
  return intentos[Math.floor(intentos.length / 2)]!;
}

async function main() {
  for (const puerto of [PUERTO_SUPABASE, PUERTO_TIENDA]) {
    if (!(await puertoLibre(puerto))) throw new Error(`El puerto ${puerto} está ocupado: cerrá lo que lo use y probá de nuevo.`);
  }
  await mkdir(DIRECTORIO, { recursive: true });

  console.log(`[lighthouse] Supabase local en ${SUPABASE}…`);
  // Con la admin de PRUEBA (solo local): el paso 5 entra al panel.
  lanzar('supabase-local', 'npx tsx scripts/supabase-local.ts', {
    PUERTO: String(PUERTO_SUPABASE),
    PUERTO_ASTRO: String(PUERTO_TIENDA),
    SUPABASE_LOCAL_ADMIN_PRUEBA: '1',
  });
  await esperar(`${SUPABASE}/`, 90);

  if (!sinBuild) {
    console.log('[lighthouse] astro build (producción)…');
    await ejecutar('npx astro build', ENTORNO_BUILD);
  }

  console.log(`[lighthouse] astro preview en ${TIENDA}…`);
  lanzar('astro-preview', `npx astro preview --port ${PUERTO_TIENDA}`, ENTORNO_BUILD);
  await esperar(`${TIENDA}/`, 90);
  // Calentar: la primera request de cada página arma el cache del catálogo (en Cloudflare, el isolate ya
  // está caliente casi siempre). Lighthouse mide el TTFB igual.
  for (const p of PAGINAS) await fetch(`${TIENDA}${p.ruta}`);

  const chrome = await chromeLauncher.launch({
    chromePath: chromium.executablePath(),
    chromeFlags: ['--headless=new', '--no-first-run', '--disable-extensions'],
  });
  const resultados: Resultado[] = [];
  try {
    for (const pagina of PAGINAS) {
      console.log(`[lighthouse] midiendo ${pagina.ruta}…`);
      resultados.push(await medir(chrome.port, pagina));
    }
  } finally {
    chrome.kill();
  }

  console.log('[lighthouse] CSP del build de producción…');
  const csp = await verificarCspProduccion(TIENDA);

  await writeFile(
    path.join(DIRECTORIO, 'resumen.json'),
    JSON.stringify({ fecha: new Date().toISOString(), corridas, resultados, csp }, null, 2),
  );

  console.log('\nLighthouse mobile (local, orientativo)\n');
  console.table(
    Object.fromEntries(
      resultados.map((r) => [
        r.ruta,
        {
          Performance: r.puntajes.performance,
          Accesibilidad: r.puntajes.accessibility,
          'Buenas prácticas': r.puntajes['best-practices'],
          SEO: r.puntajes.seo,
          'LCP (s)': Number((r.lcpMs / 1000).toFixed(2)),
          CLS: Number(r.cls.toFixed(3)),
          'TBT (ms)': Math.round(r.tbtMs),
        },
      ]),
    ),
  );
  console.log(`Reportes en ${DIRECTORIO}`);

  console.log(`\nCSP (producción): ${String(csp.paginas.length)} páginas, ${String(csp.violaciones.length)} violaciones, ${String(csp.errores.length)} errores de headers`);
  for (const a of csp.avisos) console.warn(`  aviso: ${a}`);
  for (const v of csp.violaciones) console.error(`  violación: ${v}`);
  for (const e of csp.errores) console.error(`  error: ${e}`);
  if (csp.violaciones.length > 0 || csp.errores.length > 0) process.exitCode = 1;
  const bajos = resultados.flatMap((r) => CATEGORIAS.filter((c) => r.puntajes[c] < 90).map((c) => `${r.ruta} ${c}=${r.puntajes[c]}`));
  if (bajos.length > 0) {
    console.error(`\nDebajo de 90: ${bajos.join(', ')}`);
    process.exitCode = 1;
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  cortarTodo();
}
