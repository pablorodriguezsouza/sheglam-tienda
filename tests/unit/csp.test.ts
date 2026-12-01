/**
 * CSP y headers de seguridad (fase 7b): src/lib/seguridad/csp.ts y headers.ts.
 *   - Qué orígenes entran según las variables activas (sin analítica, Web Analytics, Meta Pixel, GA4) y que
 *     Turnstile está siempre (todo el sitio).
 *   - Producción nunca lleva 'unsafe-inline' en script-src; desarrollo sí (Vite) y el websocket de HMR.
 *   - Lo que arma Astro: se usa su MISMO serializador (renderCspContent) con nuestra config, para probar que
 *     el header final tiene los hashes, style-src-attr y lo variable sin directivas repetidas.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
// El serializador real de Astro (el que arma el header de cada página en el build).
import { renderCspContent } from '@astrojs/runtime/_internal/server/render/csp.js';
import { ESTILO_AVISO_SIN_JS, scriptAvisoEnLinea } from '../../src/lib/consentimiento';
import type { ConfigAnalitica } from '../../src/lib/analitica';
import {
  CSP_NO_HTML,
  ORIGEN_TURNSTILE,
  combinarCsp,
  configCspAstro,
  cspCompleta,
  cspParaHtml,
  fuentesVariables,
  origenDe,
  parsearCsp,
  serializarCsp,
  type OpcionesCsp,
} from '../../src/lib/seguridad/csp';
import { HEADERS_SEGURIDAD, HSTS, aplicarHeadersSeguridad, esHtml } from '../../src/lib/seguridad/headers';

const sha256 = (texto: string): `sha256-${string}` => `sha256-${createHash('sha256').update(texto, 'utf8').digest('base64')}`;

const SIN_ANALITICA: ConfigAnalitica = { cfToken: null, metaPixelId: null, ga4Id: null };
const CF: ConfigAnalitica = { cfToken: '0123456789abcdef0123456789abcdef', metaPixelId: null, ga4Id: null };
const META: ConfigAnalitica = { cfToken: null, metaPixelId: '1234567890', ga4Id: null };
const GA4: ConfigAnalitica = { cfToken: null, metaPixelId: null, ga4Id: 'G-ABC123XYZ' };
const TODAS: ConfigAnalitica = { cfToken: CF.cfToken, metaPixelId: META.metaPixelId, ga4Id: GA4.ga4Id };

const SUPABASE = 'https://abcdefgh.supabase.co';

function opciones(parcial: Partial<OpcionesCsp> = {}): OpcionesCsp {
  return { supabaseUrl: SUPABASE, analitica: SIN_ANALITICA, https: false, desarrollo: false, ...parcial };
}

/** Header de Astro para una página: su serializador con nuestra config y algunos hashes propios de Astro. */
function headerAstro(propios: { scripts?: string[]; estilos?: string[] } = {}): string {
  const config = configCspAstro(sha256);
  const resultado = {
    directives: [...config.directives],
    scriptDirective: { resources: [...config.scriptDirective.resources], hashes: [...config.scriptDirective.hashes], strictDynamic: false },
    styleDirective: { resources: [...config.styleDirective.resources], hashes: [...config.styleDirective.hashes] },
    _metadata: { extraScriptHashes: propios.scripts ?? [], extraStyleHashes: propios.estilos ?? [] },
  };
  return renderCspContent(resultado as unknown as Parameters<typeof renderCspContent>[0]);
}

const directiva = (csp: string, nombre: string) => parsearCsp(csp).get(nombre);

describe('CSP: lo fijo (tienda y panel, en todos los entornos)', () => {
  it('directivas mínimas', () => {
    const csp = parsearCsp(cspCompleta(opciones()));
    expect(csp.get('default-src')).toEqual(["'self'"]);
    expect(csp.get('font-src')).toEqual(["'self'"]);
    expect(csp.get('form-action')).toEqual(["'self'"]);
    expect(csp.get('frame-ancestors')).toEqual(["'none'"]);
    expect(csp.get('base-uri')).toEqual(["'self'"]);
    expect(csp.get('object-src')).toEqual(["'none'"]);
    expect(csp.get('style-src')).toEqual(["'self'"]);
    expect(csp.get('style-src-attr')).toEqual(["'unsafe-inline'"]);
  });

  it('Turnstile en script-src y frame-src siempre (con y sin analítica, en producción y en desarrollo)', () => {
    for (const analitica of [SIN_ANALITICA, CF, META, GA4, TODAS]) {
      for (const desarrollo of [false, true]) {
        const csp = cspCompleta(opciones({ analitica, desarrollo }));
        expect(directiva(csp, 'script-src')).toContain(ORIGEN_TURNSTILE);
        expect(directiva(csp, 'frame-src')).toEqual([ORIGEN_TURNSTILE]);
      }
    }
  });

  it('Supabase (solo el origen) en connect-src e img-src; sin URL válida, nada', () => {
    const csp = cspCompleta(opciones({ supabaseUrl: `${SUPABASE}/storage/v1/object/public/productos/x.webp` }));
    expect(directiva(csp, 'connect-src')).toEqual(["'self'", SUPABASE]);
    expect(directiva(csp, 'img-src')).toEqual(["'self'", 'data:', 'blob:', SUPABASE]);
    for (const url of [undefined, null, '', 'no es una url', 'javascript:alert(1)', 'ftp://x.test']) {
      const sin = cspCompleta(opciones({ supabaseUrl: url }));
      expect(directiva(sin, 'connect-src')).toEqual(["'self'"]);
      expect(directiva(sin, 'img-src')).toEqual(["'self'", 'data:', 'blob:']);
    }
    expect(origenDe('http://localhost:54321/')).toBe('http://localhost:54321');
  });
});

describe('CSP según la analítica activa', () => {
  const terceros = /cloudflareinsights|facebook|google/;

  it('sin analítica: ningún tercero salvo Turnstile', () => {
    const csp = cspCompleta(opciones());
    expect(csp).not.toMatch(terceros);
    expect(directiva(csp, 'script-src')).toEqual(["'self'", ORIGEN_TURNSTILE]);
  });

  it('con Cloudflare Web Analytics: el beacon y su conexión, nada de Meta ni Google', () => {
    const csp = cspCompleta(opciones({ analitica: CF }));
    expect(directiva(csp, 'script-src')).toEqual(["'self'", ORIGEN_TURNSTILE, 'https://static.cloudflareinsights.com']);
    expect(directiva(csp, 'connect-src')).toEqual(["'self'", SUPABASE, 'https://cloudflareinsights.com']);
    expect(csp).not.toMatch(/facebook|google/);
  });

  it('con Meta Pixel: su script, sus conexiones y su píxel', () => {
    const csp = cspCompleta(opciones({ analitica: META }));
    expect(directiva(csp, 'script-src')).toContain('https://connect.facebook.net');
    expect(directiva(csp, 'connect-src')).toContain('https://www.facebook.com');
    expect(directiva(csp, 'img-src')).toContain('https://www.facebook.com');
    expect(csp).not.toMatch(/google|cloudflareinsights/);
  });

  it('con GA4: gtag.js y los dominios de medición', () => {
    const csp = cspCompleta(opciones({ analitica: GA4 }));
    expect(directiva(csp, 'script-src')).toContain('https://www.googletagmanager.com');
    expect(directiva(csp, 'connect-src')).toEqual(
      expect.arrayContaining(['https://*.google-analytics.com', 'https://*.analytics.google.com', 'https://www.googletagmanager.com']),
    );
    expect(directiva(csp, 'img-src')).toEqual(expect.arrayContaining(['https://*.google-analytics.com', 'https://www.googletagmanager.com']));
    expect(csp).not.toMatch(/facebook|cloudflareinsights/);
  });

  it('con todas: sin fuentes repetidas', () => {
    for (const [, fuentes] of parsearCsp(cspCompleta(opciones({ analitica: TODAS })))) {
      expect(new Set(fuentes).size).toBe(fuentes.length);
    }
  });
});

describe('CSP por entorno', () => {
  it("producción: nunca 'unsafe-inline' ni 'unsafe-eval' en script-src, ni websockets", () => {
    for (const analitica of [SIN_ANALITICA, TODAS]) {
      const csp = cspCompleta(opciones({ analitica, https: true }));
      expect(directiva(csp, 'script-src')).not.toContain("'unsafe-inline'");
      expect(csp).not.toContain('unsafe-eval');
      expect(csp).not.toContain('ws:');
    }
  });

  it("desarrollo: 'unsafe-inline' SOLO en script-src y style-src (Vite) y el websocket de HMR", () => {
    const csp = parsearCsp(cspCompleta(opciones({ desarrollo: true })));
    expect(csp.get('script-src')).toEqual(["'self'", ORIGEN_TURNSTILE, "'unsafe-inline'"]);
    expect(csp.get('style-src')).toEqual(["'self'", "'unsafe-inline'"]);
    expect(csp.get('connect-src')).toEqual(["'self'", SUPABASE, 'ws://localhost:*', 'ws://127.0.0.1:*']);
    expect(csp.get('default-src')).toEqual(["'self'"]);
  });

  it('upgrade-insecure-requests solo por https', () => {
    expect(parsearCsp(cspCompleta(opciones({ https: true }))).get('upgrade-insecure-requests')).toEqual([]);
    expect(parsearCsp(cspCompleta(opciones())).has('upgrade-insecure-requests')).toBe(false);
    expect(fuentesVariables(opciones()).has('upgrade-insecure-requests')).toBe(false);
  });
});

describe('CSP de Astro (build) + lo variable', () => {
  it('config de Astro: los hashes de nuestros dos en línea (las 2 variantes del aviso y su <noscript><style>)', () => {
    const config = configCspAstro(sha256);
    expect(config.scriptDirective.hashes).toEqual([sha256(scriptAvisoEnLinea(false)), sha256(scriptAvisoEnLinea(true))]);
    expect(config.styleDirective.hashes).toEqual([sha256(ESTILO_AVISO_SIN_JS)]);
    expect(config.scriptDirective.resources).toEqual(["'self'", ORIGEN_TURNSTILE]);
    // Sin estas, Astro no emite hashes (los ignora con 'unsafe-inline') y la CSP no sirve.
    expect(config.scriptDirective.resources).not.toContain("'unsafe-inline'");
  });

  it('el header que arma Astro: hashes en script-src y style-src, atributos style aparte', () => {
    const isla = sha256('/* script de las islas */');
    const fuentes = sha256('@font-face{}');
    const csp = parsearCsp(headerAstro({ scripts: [isla], estilos: [fuentes] }));
    expect(csp.get('script-src')).toEqual(["'self'", ORIGEN_TURNSTILE, `'${sha256(scriptAvisoEnLinea(false))}'`, `'${sha256(scriptAvisoEnLinea(true))}'`, `'${isla}'`]);
    expect(csp.get('style-src')).toEqual(["'self'", `'${sha256(ESTILO_AVISO_SIN_JS)}'`, `'${fuentes}'`]);
    expect(csp.get('style-src-attr')).toEqual(["'unsafe-inline'"]);
    // Sin -elem: los <script>/<style> caen en script-src/style-src (con 'self' y los hashes).
    expect(csp.has('script-src-elem')).toBe(false);
    expect(csp.has('style-src-elem')).toBe(false);
    expect(csp.get('frame-ancestors')).toEqual(["'none'"]);
  });

  it('cspParaHtml suma Supabase, analítica y https al header de Astro sin repetir directivas ni perder hashes', () => {
    const astro = headerAstro({ scripts: [sha256('isla')] });
    const final = cspParaHtml(astro, opciones({ analitica: TODAS, https: true }));
    const csp = parsearCsp(final);
    // Ninguna directiva dos veces (el navegador ignoraría la segunda).
    const nombres = final.split(';').map((d) => d.trim().split(/\s+/)[0]);
    expect(new Set(nombres).size).toBe(nombres.length);
    expect(csp.get('script-src')).toEqual(expect.arrayContaining([`'${sha256('isla')}'`, ORIGEN_TURNSTILE, 'https://static.cloudflareinsights.com', 'https://connect.facebook.net', 'https://www.googletagmanager.com']));
    expect(csp.get('script-src')).not.toContain("'unsafe-inline'");
    expect(csp.get('connect-src')).toEqual(expect.arrayContaining(["'self'", SUPABASE, 'https://cloudflareinsights.com']));
    expect(csp.get('img-src')).toEqual(expect.arrayContaining(["'self'", 'data:', 'blob:', SUPABASE, 'https://www.facebook.com']));
    expect(csp.get('upgrade-insecure-requests')).toEqual([]);
    expect(csp.get('style-src-attr')).toEqual(["'unsafe-inline'"]);
  });

  it('sin header de Astro (desarrollo, HTML propio): la completa', () => {
    expect(cspParaHtml(null, opciones())).toBe(cspCompleta(opciones()));
    expect(cspParaHtml('  ', opciones())).toBe(cspCompleta(opciones()));
  });

  it('combinarCsp suma también a script-src-elem / style-src-elem si existen', () => {
    const base = parsearCsp("script-src 'self'; script-src-elem 'self' 'sha256-x'; style-src 'self'; style-src-elem 'self'");
    const r = combinarCsp(base, new Map([['script-src', ['https://a.test']], ['style-src', ["'unsafe-inline'"]]]));
    expect(r.get('script-src-elem')).toEqual(["'self'", "'sha256-x'", 'https://a.test']);
    expect(r.get('style-src-elem')).toEqual(["'self'", "'unsafe-inline'"]);
    // No toca la base.
    expect(base.get('script-src')).toEqual(["'self'"]);
  });

  it('parsear / serializar: nombres en minúscula, la primera de una repetida, espacios de más', () => {
    const csp = parsearCsp("  Default-Src 'self' ;; img-src  data: ; default-src *; upgrade-insecure-requests ");
    expect([...csp]).toEqual([
      ['default-src', ["'self'"]],
      ['img-src', ['data:']],
      ['upgrade-insecure-requests', []],
    ]);
    expect(serializarCsp(csp)).toBe("default-src 'self'; img-src data:; upgrade-insecure-requests");
  });
});

describe('headers de seguridad', () => {
  const html = () => new Headers({ 'content-type': 'text/html' });

  it('HTML: CSP, HSTS solo por https, y el resto', () => {
    const h = html();
    aplicarHeadersSeguridad(h, opciones());
    expect(h.get('content-security-policy')).toBe(cspCompleta(opciones()));
    expect(h.has('strict-transport-security')).toBe(false);
    for (const [nombre, valor] of Object.entries(HEADERS_SEGURIDAD)) expect(h.get(nombre)).toBe(valor);
    expect(h.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(h.get('cross-origin-opener-policy')).toBe('same-origin');
    expect(h.get('permissions-policy')).toContain('payment=()');

    const https = html();
    aplicarHeadersSeguridad(https, opciones({ https: true }));
    expect(https.get('strict-transport-security')).toBe(HSTS);
    expect(HSTS).toBe('max-age=63072000; includeSubDomains');
    expect(HSTS).not.toContain('preload');
  });

  it('respeta el Referrer-Policy propio de una página (pedido, /pago/resultado: same-origin)', () => {
    const h = html();
    h.set('referrer-policy', 'same-origin');
    aplicarHeadersSeguridad(h, opciones());
    expect(h.get('referrer-policy')).toBe('same-origin');
  });

  it('completa la CSP que viene de Astro', () => {
    const h = html();
    h.set('content-security-policy', headerAstro());
    aplicarHeadersSeguridad(h, opciones({ analitica: CF }));
    const csp = parsearCsp(h.get('content-security-policy')!);
    expect(csp.get('script-src')).toContain(`'${sha256(scriptAvisoEnLinea(false))}'`);
    expect(csp.get('script-src')).toContain('https://static.cloudflareinsights.com');
    expect(csp.get('img-src')).toContain(SUPABASE);
  });

  it('no HTML (JSON, CSV, redirecciones): la CSP que no deja cargar nada', () => {
    for (const tipo of ['application/json; charset=utf-8', 'text/csv', 'application/xml', '']) {
      const h = new Headers(tipo ? { 'content-type': tipo } : {});
      aplicarHeadersSeguridad(h, opciones());
      expect(h.get('content-security-policy')).toBe(CSP_NO_HTML);
      expect(h.get('x-content-type-options')).toBe('nosniff');
    }
    expect(esHtml(new Headers({ 'content-type': 'text/html; charset=utf-8' }))).toBe(true);
    expect(esHtml(new Headers({ 'content-type': 'text/htmlx' }))).toBe(false);
  });
});
