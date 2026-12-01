import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/unit/**/*.test.ts', 'tests/db/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      // Código de dinero: cobertura total obligatoria (falla el CI si baja).
      include: ['src/lib/precios/**', 'src/lib/catalogo/consultas.ts', 'src/lib/markdown.ts', 'src/lib/paginas.ts', 'src/lib/consentimiento.ts', 'src/lib/formato/**', 'src/lib/seo/**', 'src/lib/analitica.ts', 'src/lib/seguridad/**'],
      thresholds: {
        'src/lib/precios/**': { statements: 100, branches: 100, functions: 100, lines: 100 },
      },
    },
  },
});
