/**
 * Tokens de diseño de SHE GLAM. ÚNICA fuente de verdad.
 * `npm run brand` genera `src/styles/theme.css` (bloque @theme de Tailwind v4) a partir de acá.
 * Un test verifica que el CSS generado esté sincronizado.
 *
 * Hex provisorios: confirmar contra el logo real.
 */
export const brand = {
  nombre: 'SHE GLAM',
  bajada: 'Ropa Deportiva',
  emoji: '🤎',

  colores: {
    /** Texto principal, header, footer, botones primarios. */
    chocolate: '#4A2C20',
    'chocolate-claro': '#6B4636',
    /** Fondos de sección y cards. */
    cream: '#F3E9DC',
    'cream-claro': '#FAF5EE',
    /** Bordes, chips, hover. */
    sand: '#D9C3A5',
    /** Acento DECORATIVO (corazón, íconos grandes). No usar para texto chico: contraste 3,35:1. */
    blush: '#E85A8C',
    /** Acento con contraste AA: fondo de badges con texto blanco (4,87:1). */
    'blush-ink': '#C93A6E',
    blanco: '#FFFFFF',
    /** Texto secundario sobre blanco o crema. */
    gris: '#6E625B',
  },

  fuentes: {
    /** Solo logo y titulares MUY cortos. */
    script: "'Pacifico', cursive",
    /** Títulos de sección (en itálica). */
    serif: "'Playfair Display', Georgia, serif",
    /** UI y cuerpo. */
    sans: "'DM Sans Variable', 'DM Sans', system-ui, sans-serif",
  },

  radios: {
    sm: '8px',
    md: '12px',
    lg: '16px',
  },

  sombras: {
    suave: '0 1px 2px rgb(74 44 32 / 0.06), 0 2px 8px rgb(74 44 32 / 0.06)',
  },

  transiciones: {
    rapida: '150ms',
    normal: '200ms',
    lenta: '250ms',
  },
} as const;

export type ColorMarca = keyof typeof brand.colores;

/** Genera el bloque @theme de Tailwind v4 a partir de los tokens. */
export function generarThemeCss(): string {
  const lineas: string[] = [];
  for (const [nombre, valor] of Object.entries(brand.colores)) lineas.push(`  --color-${nombre}: ${valor};`);
  for (const [nombre, valor] of Object.entries(brand.fuentes)) lineas.push(`  --font-${nombre}: ${valor};`);
  for (const [nombre, valor] of Object.entries(brand.radios)) lineas.push(`  --radius-${nombre}: ${valor};`);
  for (const [nombre, valor] of Object.entries(brand.sombras)) lineas.push(`  --shadow-${nombre}: ${valor};`);
  for (const [nombre, valor] of Object.entries(brand.transiciones)) lineas.push(`  --duracion-${nombre}: ${valor};`);
  return [
    '/* ARCHIVO GENERADO por `npm run brand` desde src/config/brand.ts — no editar a mano. */',
    '@theme {',
    ...lineas,
    '}',
    '',
  ].join('\n');
}
