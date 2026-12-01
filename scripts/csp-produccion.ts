/**
 * CSP del BUILD DE PRODUCCIÓN (la que lleva los hashes que arma Astro): recorre páginas clave de la tienda y
 * del panel con Chromium y junta cualquier violación (`securitypolicyviolation` de cada documento y los
 * "Refused to…" de la consola), y revisa los headers de cada documento. Lo usa scripts/lighthouse.ts después de
 * medir (mismo build y mismo `astro preview` en workerd). Los e2e (tests/e2e/csp.spec.ts) corren contra
 * `astro dev`, donde Astro no arma la CSP: esto es lo que prueba que los hashes coinciden.
 *
 * Devuelve:
 *   - violaciones y errores (fallan `npm run lighthouse`): una violación de CSP o un header que falta.
 *   - avisos (no fallan): pasos que no se pudieron hacer (p. ej. entrar al panel si el preview no tiene los
 *     secrets del Worker) — se informan para saber qué quedó sin revisar.
 */
import { chromium, type Page } from '@playwright/test';
import { parsearCsp } from '../src/lib/seguridad/csp';
import { ADMIN_PRUEBA } from './supabase-local-auth';

export interface ResultadoCspProduccion {
  paginas: string[];
  violaciones: string[];
  errores: string[];
  avisos: string[];
}

const DIRECTIVAS_EXIGIDAS: readonly (readonly [string, string])[] = [
  ['default-src', "'self'"],
  ['frame-src', 'https://challenges.cloudflare.com'],
  ['form-action', "'self'"],
  ['frame-ancestors', "'none'"],
  ['base-uri', "'self'"],
  ['object-src', "'none'"],
  ['font-src', "'self'"],
  ['style-src-attr', "'unsafe-inline'"],
];

function revisarHeaders(url: string, headers: Record<string, string>, errores: string[]) {
  const texto = headers['content-security-policy'];
  if (!texto) {
    errores.push(`${url}: sin Content-Security-Policy`);
    return;
  }
  const csp = parsearCsp(texto);
  const script = csp.get('script-src') ?? [];
  if (!script.some((f) => f.startsWith("'sha256-"))) errores.push(`${url}: script-src sin los hashes de Astro (${script.join(' ')})`);
  if (script.includes("'unsafe-inline'") || script.includes("'unsafe-eval'")) errores.push(`${url}: script-src con 'unsafe-*' en producción`);
  if (!script.includes('https://challenges.cloudflare.com')) errores.push(`${url}: script-src sin Turnstile`);
  if ((csp.get('style-src') ?? []).includes("'unsafe-inline'")) errores.push(`${url}: style-src con 'unsafe-inline' (solo va en style-src-attr)`);
  for (const [nombre, fuente] of DIRECTIVAS_EXIGIDAS) {
    if (!(csp.get(nombre) ?? []).includes(fuente)) errores.push(`${url}: falta «${nombre} ${fuente}»`);
  }
  const nombres = texto.split(';').map((d) => d.trim().split(/\s+/)[0]?.toLowerCase()).filter(Boolean);
  if (new Set(nombres).size !== nombres.length) errores.push(`${url}: directivas repetidas en la CSP`);
  const esperados: Record<string, string> = {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'cross-origin-opener-policy': 'same-origin',
    'cross-origin-resource-policy': 'same-origin',
  };
  for (const [nombre, valor] of Object.entries(esperados)) {
    if (headers[nombre] !== valor) errores.push(`${url}: ${nombre}=${String(headers[nombre])} (se esperaba ${valor})`);
  }
  if (!headers['permissions-policy']) errores.push(`${url}: sin Permissions-Policy`);
  if (!headers['referrer-policy']) errores.push(`${url}: sin Referrer-Policy`);
}

export async function verificarCspProduccion(base: string): Promise<ResultadoCspProduccion> {
  const resultado: ResultadoCspProduccion = { paginas: [], violaciones: [], errores: [], avisos: [] };
  const navegador = await chromium.launch();
  try {
    // Sin storageState: el aviso de privacidad aparece (prueba el hash de su script en línea).
    const contexto = await navegador.newContext({ viewport: { width: 412, height: 915 }, locale: 'es-UY' });
    const page = await contexto.newPage();
    await page.exposeBinding('__violacionCsp', (_origen, v: { directiva: string; bloqueado: string; pagina: string; muestra: string }) => {
      resultado.violaciones.push(`${v.pagina}: ${v.directiva} bloqueó ${v.bloqueado || '(en línea)'}${v.muestra ? ` «${v.muestra}»` : ''}`);
    });
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (e) => {
        const reportar = (window as unknown as { __violacionCsp?: (v: unknown) => void }).__violacionCsp;
        reportar?.({ directiva: e.effectiveDirective, bloqueado: e.blockedURI, pagina: e.documentURI, muestra: e.sample });
      });
    });
    page.on('console', (m) => {
      if (/Content.Security.Policy|Refused to/i.test(m.text())) resultado.violaciones.push(`${page.url()}: consola: ${m.text()}`);
    });

    const visitar = async (ruta: string) => {
      const r = await page.goto(`${base}${ruta}`);
      resultado.paginas.push(ruta);
      if (!r) resultado.errores.push(`${ruta}: sin respuesta`);
      else revisarHeaders(ruta, r.headers(), resultado.errores);
      await page.waitForLoadState('load');
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(400);
    };
    const intentar = async (paso: string, accion: () => Promise<void>) => {
      try {
        await accion();
      } catch (error) {
        resultado.avisos.push(`${paso}: no se pudo (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`);
      }
    };
    const intentarOFallar = async (paso: string, accion: () => Promise<void>) => {
      try {
        await accion();
      } catch (error) {
        resultado.errores.push(`${paso}: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`);
      }
    };

    await visitar('/');
    // El script en línea del aviso (su hash en script-src) es el que atiende el botón.
    await intentarOFallar('aviso de privacidad (script en línea con hash)', async () => {
      await page.getByRole('button', { name: /Entendido/ }).click({ timeout: 5000 });
      await page.locator('[data-aviso-privacidad]').waitFor({ state: 'hidden', timeout: 5000 });
    });
    await visitar('/categoria/calzas');
    await visitar('/buscar?q=calza');
    await visitar('/producto/calza-scrunch');
    await intentar('favorito y carrito en la ficha', async () => {
      await page.locator('main button[data-favorito]').first().click({ timeout: 5000 });
      await page.locator('[data-selector-variante] [data-opcion-talle]:not([disabled])').first().click({ timeout: 5000 });
      await page.locator('[data-selector-variante] [data-agregar]').click({ timeout: 5000 });
      await page.getByRole('dialog', { name: /Tu carrito/ }).waitFor({ timeout: 15_000 });
    });
    await visitar('/favoritos');
    await visitar('/checkout');
    await visitar('/seguimiento');
    await visitar('/pago/resultado?pedido=SG-000001');
    for (const ruta of ['/preguntas-frecuentes', '/privacidad', '/newsletter', '/no-existe-esta-pagina']) await visitar(ruta);

    await visitar('/admin/login');
    await intentar('entrar al panel con la admin de PRUEBA', async () => {
      await page.getByLabel('Email').fill(ADMIN_PRUEBA.email);
      await page.getByLabel('Contraseña', { exact: true }).fill(ADMIN_PRUEBA.password);
      await page.getByRole('button', { name: 'Entrar' }).click();
      await page.waitForURL(/\/admin$/, { timeout: 15_000 });
      for (const ruta of ['/admin', '/admin/productos/nuevo', '/admin/pedidos', '/admin/configuracion']) await visitar(ruta);
    });

    await revisarEstaticos(page, base, resultado);
    await contexto.close();
  } finally {
    await navegador.close();
  }
  return resultado;
}

/** public/_headers en los estáticos (si el preview lo aplica; en Cloudflare se aplica siempre). */
async function revisarEstaticos(page: Page, base: string, resultado: ResultadoCspProduccion) {
  const css = await page.evaluate(() => document.querySelector<HTMLLinkElement>('link[rel="stylesheet"][href^="/_astro/"]')?.href ?? null);
  if (!css) return;
  const r = await fetch(css.startsWith('http') ? css : `${base}${css}`);
  if (r.headers.get('x-content-type-options') !== 'nosniff' || r.headers.get('cross-origin-resource-policy') !== 'same-origin') {
    resultado.avisos.push(`/_astro/*: el preview local no aplicó public/_headers (nosniff=${String(r.headers.get('x-content-type-options'))}, CORP=${String(r.headers.get('cross-origin-resource-policy'))}); verificarlo en Cloudflare`);
  }
}
