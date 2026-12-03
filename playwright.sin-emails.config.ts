/**
 * La tienda SIN emails configurados (como producción hoy, sin RESEND_API_KEY): la misma configuración de
 * playwright.config.ts con esa variable vacía. Va aparte porque el servidor la lee al arrancar.
 * `npm run test:e2e` corre las dos.
 */
import { defineConfig } from '@playwright/test';
import base from './playwright.config';

const servidores = Array.isArray(base.webServer) ? base.webServer : [];

export default defineConfig({
  ...base,
  testDir: 'tests/e2e-sin-emails',
  projects: (base.projects ?? [])
    .filter((p) => p.name === 'mobile' || p.name === 'desktop')
    .map((p) => ({ name: p.name!, use: p.use! })),
  webServer: servidores.map((s) => (s.env && 'RESEND_API_KEY' in s.env ? { ...s, env: { ...s.env, RESEND_API_KEY: '' } } : s)),
});
