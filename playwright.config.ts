import { defineConfig, devices } from '@playwright/test';

/** Igual que CLAVE_AVISO en src/lib/consentimiento.ts. */
const AVISO_PRIVACIDAD = 'sg-aviso-privacidad';

const PUERTO = 4321;
const PUERTO_SUPABASE = 54321;
/** "Mercado Pago falso" (tests/mp/mp-falso.ts): ningún test usa el Mercado Pago real ni el MP_ACCESS_TOKEN del .env. */
const PUERTO_MP = 54329;
const MP_FALSO = {
  url: `http://127.0.0.1:${PUERTO_MP}`,
  token: 'TEST-e2e-token-del-mp-falso',
  secretoWebhook: 'e2e-secreto-del-webhook-de-mercado-pago',
};

/** Igual que en tests/e2e/clientas.spec.ts. */
const CRON_SECRET_E2E = 'e2e-cron-secret-solo-para-pruebas-0123456789';

/** Tests que cambian la configuración global (proyectos config-*). */
const CONFIG_GLOBAL = /admin-configuracion\.spec\.ts/;
/** Tests que cambian el tema de toda la tienda (proyectos temas-*). */
const TEMAS_GLOBAL = /[\\/]temas\.spec\.ts/;

/** El sitio corre contra un "Supabase" local (PGlite + RPC + storage) sin Docker. */
const ENTORNO_LOCAL = {
  PUBLIC_SUPABASE_URL: `http://localhost:${PUERTO_SUPABASE}`,
  PUBLIC_SUPABASE_ANON_KEY: 'local-anon-key',
  SUPABASE_SERVICE_ROLE_KEY: 'local-service-key',
  // Secreto propio de las claves HMAC (en desarrollo podría faltar: se derivaría de la service role).
  PEDIDOS_HMAC_SECRET: 'e2e-secreto-hmac-de-pedidos-solo-para-pruebas',
  // Sin Turnstile en e2e (aunque el .env de desarrollo lo tenga): astro dev no es producción.
  PUBLIC_TURNSTILE_SITE_KEY: '',
  TURNSTILE_SECRET_KEY: '',
  // Mercado Pago → el MP falso. En dev, el adaptador de Cloudflare (wrangler) PISA process.env con lo del .env:
  // sin esto, el MP_ACCESS_TOKEN real del .env le ganaría al de mentira. Así el .env no se carga en los e2e.
  CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
  MP_ACCESS_TOKEN: MP_FALSO.token,
  MP_WEBHOOK_SECRET: MP_FALSO.secretoWebhook,
  MP_API_URL: MP_FALSO.url,
  // Emails → el emulador de Resend del Supabase local (POST /resend/emails; los tests los leen en
  // /__test/emails). Ningún e2e usa Resend de verdad.
  RESEND_API_KEY: 're_e2e_emulador',
  RESEND_API_URL: `http://localhost:${PUERTO_SUPABASE}/resend`,
  // Bearer de los crons (reconciliar Mercado Pago, avisos de stock): 32+ caracteres, solo de prueba.
  CRON_SECRET: CRON_SECRET_E2E,
};

export default defineConfig({
  testDir: 'tests/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env['CI'],
  retries: process.env['CI'] ? 1 : 0,
  reporter: process.env['CI'] ? 'github' : 'list',
  globalSetup: './tests/e2e/preparar.ts',
  use: {
    baseURL: `http://localhost:${PUERTO}`,
    trace: 'retain-on-failure',
    locale: 'es-UY',
    // El aviso de privacidad (fijo abajo) ya cerrado: no tapa barras ni botones en los demás tests.
    // tests/e2e/paginas.spec.ts lo prueba con un navegador limpio.
    storageState: { cookies: [], origins: [{ origin: `http://localhost:${PUERTO}`, localStorage: [{ name: AVISO_PRIVACIDAD, value: 'visto' }] }] },
  },
  projects: [
    { name: 'mobile', use: { ...devices['Pixel 7'] }, testIgnore: [CONFIG_GLOBAL, TEMAS_GLOBAL] },
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1366, height: 900 } }, testIgnore: [CONFIG_GLOBAL, TEMAS_GLOBAL] },
    // Cambian la configuración GLOBAL de la tienda (WhatsApp, comisiones, precios de lista): corren al final,
    // solas y una detrás de la otra, para no cambiarle los precios ni el WhatsApp a los demás tests.
    { name: 'config-mobile', use: { ...devices['Pixel 7'] }, testMatch: CONFIG_GLOBAL, dependencies: ['mobile', 'desktop'] },
    { name: 'config-desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1366, height: 900 } }, testMatch: CONFIG_GLOBAL, dependencies: ['config-mobile'] },
    // Cambian el TEMA de toda la tienda (portada, barra, logo): igual, al final y de a uno.
    { name: 'temas-mobile', use: { ...devices['Pixel 7'] }, testMatch: TEMAS_GLOBAL, dependencies: ['config-desktop'] },
    { name: 'temas-desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1366, height: 900 } }, testMatch: TEMAS_GLOBAL, dependencies: ['temas-mobile'] },
  ],
  // reuseExistingServer: false en los dos: un `npm run dev` o un Supabase local que ya estén corriendo
  // pueden apuntar a otra base (o no tener /__test/*), y los tests escribirían ahí. Si el puerto está
  // ocupado, Playwright falla en lugar de reusarlo.
  webServer: [
    {
      command: `npx tsx scripts/supabase-local.ts`,
      port: PUERTO_SUPABASE,
      // SUPABASE_LOCAL_ADMIN_PRUEBA: crea la admin de PRUEBA (solo local) antes de la foto del reset.
      env: {
        PUERTO: String(PUERTO_SUPABASE),
        PUERTO_ASTRO: String(PUERTO),
        SUPABASE_LOCAL_TEST: '1',
        SUPABASE_LOCAL_ADMIN_PRUEBA: '1',
      },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: `npx tsx scripts/mp-falso.ts`,
      port: PUERTO_MP,
      env: {
        PUERTO: String(PUERTO_MP),
        MP_FALSO_TOKEN: MP_FALSO.token,
        MP_FALSO_SECRETO: MP_FALSO.secretoWebhook,
        MP_FALSO_WEBHOOK_URL: `http://localhost:${PUERTO}/api/webhooks/mercadopago`,
      },
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      command: `npx astro dev --port ${PUERTO}`,
      url: `http://localhost:${PUERTO}`,
      env: ENTORNO_LOCAL,
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
