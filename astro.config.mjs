// @ts-check
import { defineConfig, envField } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import react from '@astrojs/react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  site: process.env.PUBLIC_SITE_URL ?? 'http://localhost:4321',
  output: 'server',
  devToolbar: { enabled: false },
  // Las imágenes ya se suben redimensionadas (480/960/1600 WebP): no hace falta transformarlas.
  adapter: cloudflare({ imageService: 'passthrough' }),
  integrations: [react()],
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
