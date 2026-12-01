/**
 * Content Security Policy de la tienda y del panel (fase 7b). Un solo lugar para todas las fuentes:
 *
 *   - PRODUCCIÓN (`astro build`): Astro arma el header `Content-Security-Policy` de cada página (`security.csp`
 *     en astro.config.mjs, con `configCspAstro`): las directivas fijas de acá, `script-src`/`style-src` con
 *     los HASHES de lo que Astro mete en línea (islas, estilos chicos) y de nuestros dos en línea (el script
 *     del aviso de privacidad y su `<noscript><style>`). El middleware le suma lo que depende de variables
 *     leídas en RUNTIME (Supabase, analítica) y del pedido (`upgrade-insecure-requests` si llegó por https):
 *     `cspParaHtml`.
 *   - DESARROLLO (`astro dev`, también los e2e): Astro no arma la CSP (Vite inyecta scripts y estilos en línea
 *     sin hash). El middleware pone `cspCompleta`: las MISMAS directivas, con `'unsafe-inline'` SOLO en
 *     `script-src`/`style-src` y el websocket de HMR. Así los e2e igual detectan cualquier origen que falte
 *     (imágenes, conexiones, iframes, formularios, scripts de terceros).
 *   - Respuestas que no son HTML (JSON, CSV, XML, redirecciones): `CSP_NO_HTML` (nada se carga ni se embebe).
 *
 * `style-src`: los `<style>` y hojas de estilo van estrictos ('self' + hashes); los ATRIBUTOS `style=` se
 * permiten con `style-src-attr 'unsafe-inline'`: llevan valores de la base (color de cada swatch, posición de
 * los puntos del look) que no se pueden hashear de antemano. Un atributo `style` inyectado no puede leer la
 * página (no tiene selectores ni `@import`) y sus `url()` siguen limitadas por `img-src`.
 *
 * Sin dependencias de Astro (lo importa astro.config.mjs y lo prueban los tests unitarios).
 */
import type { ConfigAnalitica } from '../analitica';
import { ESTILO_AVISO_SIN_JS, scriptAvisoEnLinea } from '../consentimiento';

/** Cloudflare Turnstile (checkout, newsletter del footer, avisos de stock, seguimiento): todo el sitio. */
export const ORIGEN_TURNSTILE = 'https://challenges.cloudflare.com';

/** Orígenes de cada herramienta de analítica (solo se permiten si su variable está cargada). */
export const ORIGENES_ANALITICA = {
  /** Cloudflare Web Analytics (beacon sin cookies). */
  cf: { script: ['https://static.cloudflareinsights.com'], conexion: ['https://cloudflareinsights.com'], imagen: [] },
  /** Meta Pixel (solo con consentimiento). */
  meta: { script: ['https://connect.facebook.net'], conexion: ['https://www.facebook.com'], imagen: ['https://www.facebook.com'] },
  /** GA4 con gtag.js (solo con consentimiento). Sin Google Signals (que sumaría *.google.com y doubleclick). */
  ga4: {
    script: ['https://www.googletagmanager.com'],
    conexion: ['https://*.google-analytics.com', 'https://*.analytics.google.com', 'https://www.googletagmanager.com'],
    imagen: ['https://*.google-analytics.com', 'https://www.googletagmanager.com'],
  },
} as const satisfies Record<string, { script: readonly string[]; conexion: readonly string[]; imagen: readonly string[] }>;

/**
 * Directivas fijas (todas las páginas HTML, tienda y panel). `script-src` y `style-src` van aparte: en
 * producción los arma Astro con los hashes.
 */
export type DirectivaFija = 'default-src' | 'connect-src' | 'img-src' | 'font-src' | 'frame-src' | 'form-action' | 'frame-ancestors' | 'base-uri' | 'object-src';

export const DIRECTIVAS_FIJAS: readonly (readonly [DirectivaFija, readonly string[]])[] = [
  ['default-src', ["'self'"]],
  ['connect-src', ["'self'"]],
  // data: (íconos de Tailwind/SVG en CSS) y blob: (vista previa de las fotos en el panel antes de subirlas).
  ['img-src', ["'self'", 'data:', 'blob:']],
  ['font-src', ["'self'"]],
  ['frame-src', [ORIGEN_TURNSTILE]],
  // Todos los <form> van al mismo sitio. Mercado Pago NO es un formulario: el checkout hace
  // location.assign(checkoutUrl) y /pago/resultado tiene links (<a href>), navegaciones que form-action no mira.
  ['form-action', ["'self'"]],
  ['frame-ancestors', ["'none'"]],
  ['base-uri', ["'self'"]],
  ['object-src', ["'none'"]],
];

/** Fuentes de `script-src` (además de los hashes). */
export const FUENTES_SCRIPT: readonly string[] = ["'self'", ORIGEN_TURNSTILE];
/** Fuentes de `style-src` (`<style>` y hojas de estilo: además de los hashes). */
export const FUENTES_ESTILO: readonly string[] = ["'self'"];
/** `style-src-attr`: atributos `style=` (ver arriba por qué). */
export const FUENTES_ESTILO_ATRIBUTO: readonly string[] = ["'unsafe-inline'"];

/** CSP de las respuestas que no son HTML. */
export const CSP_NO_HTML = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/** Lo que escribimos en línea a mano (Astro hashea solo lo suyo): el script del aviso (2 variantes) y su CSS. */
export function contenidosEnLinea(): { scripts: string[]; estilos: string[] } {
  return { scripts: [scriptAvisoEnLinea(false), scriptAvisoEnLinea(true)], estilos: [ESTILO_AVISO_SIN_JS] };
}

export type HashCsp = `sha256-${string}`;

/**
 * `security.csp` de astro.config.mjs. `hashear` calcula `sha256-<base64>` del texto en UTF-8 (en el config,
 * con node:crypto: este módulo también corre en el Worker y no lo necesita).
 */
export function configCspAstro(hashear: (texto: string) => HashCsp) {
  const { scripts, estilos } = contenidosEnLinea();
  return {
    algorithm: 'SHA-256' as const,
    directives: DIRECTIVAS_FIJAS.map(([nombre, fuentes]) => `${nombre} ${fuentes.join(' ')}` as const),
    scriptDirective: { resources: [...FUENTES_SCRIPT], hashes: scripts.map(hashear) },
    styleDirective: {
      resources: [...FUENTES_ESTILO, ...FUENTES_ESTILO_ATRIBUTO.map((resource) => ({ resource, kind: 'attribute' as const }))],
      hashes: estilos.map(hashear),
    },
  };
}

export interface OpcionesCsp {
  /** PUBLIC_SUPABASE_URL: fotos de Storage (img-src) y la API (connect-src). */
  supabaseUrl: string | null | undefined;
  /** Variables de analítica ya validadas (configAnalitica). */
  analitica: ConfigAnalitica;
  /** La request llegó por https (producción): `upgrade-insecure-requests`. */
  https: boolean;
  /** `astro dev`: Vite mete scripts y estilos en línea sin hash, y el HMR usa un websocket. */
  desarrollo: boolean;
}

/** Directiva → fuentes, en orden. */
export type Directivas = Map<string, string[]>;

/** Solo el origen (`https://x.supabase.co`), o null si no es una URL http(s) válida. */
export function origenDe(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null;
  } catch {
    return null;
  }
}

/** Lo que depende de las variables (runtime) y del entorno: se suma a lo que arma Astro. */
export function fuentesVariables(op: OpcionesCsp): Directivas {
  const extra: Directivas = new Map();
  const sumar = (directiva: string, fuentes: readonly string[]) => {
    const actuales = extra.get(directiva) ?? [];
    for (const f of fuentes) if (!actuales.includes(f)) actuales.push(f);
    extra.set(directiva, actuales);
  };
  const supabase = origenDe(op.supabaseUrl);
  if (supabase) {
    sumar('connect-src', [supabase]);
    sumar('img-src', [supabase]);
  }
  const herramientas = [
    op.analitica.cfToken ? ORIGENES_ANALITICA.cf : null,
    op.analitica.metaPixelId ? ORIGENES_ANALITICA.meta : null,
    op.analitica.ga4Id ? ORIGENES_ANALITICA.ga4 : null,
  ];
  for (const h of herramientas) {
    if (!h) continue;
    sumar('script-src', h.script);
    sumar('connect-src', h.conexion);
    if (h.imagen.length > 0) sumar('img-src', h.imagen);
  }
  if (op.desarrollo) {
    sumar('script-src', ["'unsafe-inline'"]);
    sumar('style-src', ["'unsafe-inline'"]);
    sumar('connect-src', ['ws://localhost:*', 'ws://127.0.0.1:*']);
  }
  if (op.https) extra.set('upgrade-insecure-requests', []);
  return extra;
}

/** "a 'self'; b x y" → Map. Nombres en minúscula; una directiva repetida vale la primera (como el navegador). */
export function parsearCsp(texto: string): Directivas {
  const directivas: Directivas = new Map();
  for (const parte of texto.split(';')) {
    const [nombre, ...fuentes] = parte.trim().split(/\s+/).filter(Boolean);
    if (!nombre) continue;
    const clave = nombre.toLowerCase();
    if (!directivas.has(clave)) directivas.set(clave, fuentes);
  }
  return directivas;
}

export function serializarCsp(directivas: Directivas): string {
  return [...directivas].map(([nombre, fuentes]) => [nombre, ...fuentes].join(' ')).join('; ');
}

/**
 * Suma `extra` a `base` sin repetir. Lo de `script-src`/`style-src` también va a su `-elem` si existe (el
 * navegador no vuelve a `script-src` cuando hay `script-src-elem`).
 */
export function combinarCsp(base: Directivas, extra: Directivas): Directivas {
  const resultado: Directivas = new Map([...base].map(([n, f]) => [n, [...f]]));
  const sumar = (nombre: string, fuentes: readonly string[]) => {
    const actuales = resultado.get(nombre);
    if (!actuales) {
      resultado.set(nombre, [...fuentes]);
      return;
    }
    for (const f of fuentes) if (!actuales.includes(f)) actuales.push(f);
  };
  for (const [nombre, fuentes] of extra) {
    sumar(nombre, fuentes);
    if ((nombre === 'script-src' || nombre === 'style-src') && resultado.has(`${nombre}-elem`)) sumar(`${nombre}-elem`, fuentes);
  }
  return resultado;
}

/** La CSP entera sin Astro: en desarrollo y en las respuestas HTML que no arma Astro (p. ej. un 429 propio). */
export function cspCompleta(op: OpcionesCsp): string {
  const base: Directivas = new Map(DIRECTIVAS_FIJAS.map(([n, f]) => [n, [...f]]));
  base.set('script-src', [...FUENTES_SCRIPT]);
  base.set('style-src', [...FUENTES_ESTILO]);
  base.set('style-src-attr', [...FUENTES_ESTILO_ATRIBUTO]);
  return serializarCsp(combinarCsp(base, fuentesVariables(op)));
}

/** CSP final de una respuesta HTML: la de Astro (con los hashes) más lo variable; sin la de Astro, la completa. */
export function cspParaHtml(cspAstro: string | null, op: OpcionesCsp): string {
  if (!cspAstro?.trim()) return cspCompleta(op);
  return serializarCsp(combinarCsp(parsearCsp(cspAstro), fuentesVariables(op)));
}
