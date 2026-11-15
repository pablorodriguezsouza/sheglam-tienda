import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { brand, generarThemeCss } from '../../src/config/brand';

/** Contraste WCAG 2.1 entre dos colores hex. */
function contraste(a: string, b: string): number {
  const luminancia = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [claro, oscuro] = [luminancia(a), luminancia(b)].sort((x, y) => y - x) as [number, number];
  return (claro + 0.05) / (oscuro + 0.05);
}

describe('tokens de marca', () => {
  it('theme.css está sincronizado con brand.ts (correr `npm run brand`)', () => {
    const css = readFileSync(join(import.meta.dirname, '../../src/styles/theme.css'), 'utf8');
    expect(css).toBe(generarThemeCss());
  });

  const c = brand.colores;
  // Pares texto/fondo que usa el sitio: deben cumplir WCAG AA (4,5:1 texto normal).
  it.each([
    ['cream sobre chocolate (botones, footer)', c.cream, c.chocolate],
    ['chocolate sobre blanco (texto)', c.chocolate, c.blanco],
    ['chocolate sobre cream (secciones)', c.chocolate, c.cream],
    ['chocolate sobre sand (chips)', c.chocolate, c.sand],
    ['gris sobre blanco (texto secundario)', c.gris, c.blanco],
    ['gris sobre cream-claro', c.gris, c['cream-claro']],
    ['blanco sobre blush-ink (badges)', c.blanco, c['blush-ink']],
    ['cream sobre chocolate-claro (hover)', c.cream, c['chocolate-claro']],
  ])('%s cumple AA', (_nombre, texto, fondo) => {
    expect(contraste(texto, fondo)).toBeGreaterThanOrEqual(4.5);
  });

  it('blush NO sirve para texto chico (por eso existe blush-ink)', () => {
    expect(contraste(c.blanco, c.blush)).toBeLessThan(4.5);
  });
});
