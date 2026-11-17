import { defineConfig, devices } from '@playwright/test';

const PUERTO = 4321;
const PUERTO_SUPABASE = 54321;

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
  },
  projects: [
    { name: 'mobile', use: { ...devices['Pixel 7'] } },
    { name: 'desktop', use: { ...devices['Desktop Chrome'], viewport: { width: 1366, height: 900 } } },
  ],
  // reuseExistingServer: false en los dos: un `npm run dev` o un Supabase local que ya estén corriendo
  // pueden apuntar a otra base (o no tener /__test/*), y los tests escribirían ahí. Si el puerto está
  // ocupado, Playwright falla en lugar de reusarlo.
  webServer: [
    {
      command: `npx tsx scripts/supabase-local.ts`,
      port: PUERTO_SUPABASE,
      env: { PUERTO: String(PUERTO_SUPABASE), PUERTO_ASTRO: String(PUERTO), SUPABASE_LOCAL_TEST: '1' },
      reuseExistingServer: false,
      timeout: 60_000,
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
