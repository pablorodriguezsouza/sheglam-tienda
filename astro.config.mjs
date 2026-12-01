// @ts-check
import { createHash } from 'node:crypto';
import { defineConfig, envField } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import react from '@astrojs/react';
import tailwindcss from '@tailwindcss/vite';
import { configCspAstro } from './src/lib/seguridad/csp';

/** @param {string} texto @returns {`sha256-${string}`} */
const sha256 = (texto) => `sha256-${createHash('sha256').update(texto, 'utf8').digest('base64')}`;

/**
 * Zod 4 compila los esquemas de objetos con `new Function` y, para saber si puede, PRUEBA `new Function("")`
 * en un try/catch: sin 'unsafe-eval' en la CSP esa prueba igual cuenta como violación (evento
 * `securitypolicyviolation` y error en la consola). Con `jitless` no prueba ni compila. Va antes de hidratar
 * cualquier isla (checkout y panel, las que usan Zod en el navegador); en el Worker Zod ya lo detecta solo.
 * @type {import('astro').AstroIntegration}
 */
const zodSinEval = {
  name: 'sheglam:zod-sin-eval',
  hooks: {
    'astro:config:setup': ({ injectScript }) => {
      injectScript('before-hydration', "import { z } from 'zod';\nz.config({ jitless: true });");
    },
  },
};

export default defineConfig({
  site: process.env.PUBLIC_SITE_URL ?? 'http://localhost:4321',
  output: 'server',
  devToolbar: { enabled: false },
  // CSP (README → Seguridad): en el build Astro manda el header de cada página con los hashes de lo que
  // mete en línea; el middleware le suma lo que depende de variables (Supabase, analítica) y de https.
  // En `astro dev` Astro no la arma: el middleware pone una equivalente con 'unsafe-inline' en scripts/estilos.
  security: { csp: configCspAstro(sha256) },
  // Las imágenes ya se suben redimensionadas (480/960/1600 WebP): no hace falta transformarlas.
  adapter: cloudflare({ imageService: 'passthrough' }),
  integrations: [react(), zodSinEval],
  vite: {
    plugins: [tailwindcss()],
    // Pre-optimizar evita que Vite recargue React a mitad de sesión ("Invalid hook call").
    optimizeDeps: { include: ['react', 'react-dom', 'react-dom/client', 'react/jsx-runtime', 'nanostores', '@nanostores/react'] },
  },
  env: {
    schema: {
      PUBLIC_SUPABASE_URL: envField.string({ context: 'client', access: 'public', optional: true }),
      PUBLIC_SUPABASE_ANON_KEY: envField.string({ context: 'client', access: 'public', optional: true }),
      SUPABASE_SERVICE_ROLE_KEY: envField.string({ context: 'server', access: 'secret', optional: true }),
      MP_ACCESS_TOKEN: envField.string({ context: 'server', access: 'secret', optional: true }),
      MP_WEBHOOK_SECRET: envField.string({ context: 'server', access: 'secret', optional: true }),
      // SOLO fuera de producción (el MP falso de los tests e2e); en producción se ignora.
      MP_API_URL: envField.string({ context: 'server', access: 'secret', optional: true }),
      // Bearer de POST /api/mercadopago/reconciliar (el cron que concilia los pagos vencidos: README → Mercado Pago).
      CRON_SECRET: envField.string({ context: 'server', access: 'secret', optional: true }),
      RESEND_API_KEY: envField.string({ context: 'server', access: 'secret', optional: true }),
      // SOLO fuera de producción: otra base para la API de Resend (el emulador de emails de los e2e, en el
      // Supabase local). En producción se ignora.
      RESEND_API_URL: envField.string({ context: 'server', access: 'secret', optional: true }),
      // Secreto propio de las claves HMAC de pedidos (token, idempotencia, rate limit). OBLIGATORIO en
      // producción (sin él el checkout responde 503); en desarrollo, si falta, se deriva de la service role.
      PEDIDOS_HMAC_SECRET: envField.string({ context: 'server', access: 'secret', optional: true }),
      // Cloudflare Turnstile en el checkout: OBLIGATORIO en producción (ver README → Pedidos).
      // La site key es pública (va en el HTML del widget), pero se declara 'secret' a propósito: en
      // Astro 7 las variables `server`+`public` se incrustan en el bundle al hacer el build, y las
      // `secret` se leen en RUNTIME (variables del Worker). La página la lee del servidor y la pasa
      // por prop al componente.
      PUBLIC_TURNSTILE_SITE_KEY: envField.string({ context: 'server', access: 'secret', optional: true }),
      TURNSTILE_SECRET_KEY: envField.string({ context: 'server', access: 'secret', optional: true }),
      // Analítica (README → Calidad → Analítica). Públicas (van al HTML) pero leídas en RUNTIME, como la site key
      // de Turnstile. Cloudflare Web Analytics: sin cookies. Meta Pixel y GA4: SOLO con consentimiento.
      PUBLIC_CF_ANALYTICS_TOKEN: envField.string({ context: 'server', access: 'secret', optional: true }),
      PUBLIC_META_PIXEL_ID: envField.string({ context: 'server', access: 'secret', optional: true }),
      PUBLIC_GA4_ID: envField.string({ context: 'server', access: 'secret', optional: true }),
    },
  },
});
