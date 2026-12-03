/**
 * Temas de temporada: lo que no cambia (nombre, colores, dibujos, adorno del logo y frases de fábrica). La base
 * solo guarda cuál va, cuándo y las frases que la dueña cambió (supabase/migrations/20261202000001_temas.sql:
 * la lista de claves y los topes de largo son los mismos; un test los compara). Referencia: las maquetas que
 * aprobó. Sin dependencias de Astro (tests/unit/temas.test.ts).
 */

export const CLAVES_TEMA = ['navidad-bordo', 'navidad-rojo', 'anio-nuevo', 'san-valentin', 'pascua'] as const;
export type ClaveTema = (typeof CLAVES_TEMA)[number];

export function esClaveTema(valor: unknown): valor is ClaveTema {
  return (CLAVES_TEMA as readonly unknown[]).includes(valor);
}

export type Decoracion = 'nieve' | 'luces' | 'ramas' | 'mono' | 'corazones' | 'huevos' | 'fuegos' | 'confeti';
export type Adorno = 'gorro' | 'corazon' | 'orejas' | 'gorro-fiesta';

export type Hex = `#${string}`;

export interface ParadaVelo {
  rgb: readonly [number, number, number];
  alfa: number;
}

/** Velo sobre la foto de la portada: dos colores semitransparentes (así se puede calcular el contraste). */
export interface Velo {
  forma: 'lineal' | 'radial';
  paradas: readonly [ParadaVelo, ParadaVelo];
}

export function cssVelo({ forma, paradas }: Velo): string {
  const [a, b] = paradas.map((p) => `rgb(${p.rgb.join(' ')} / ${String(p.alfa)})`) as [string, string];
  return forma === 'radial' ? `radial-gradient(circle at 50% 40%, ${a}, ${b})` : `linear-gradient(${a}, ${b})`;
}

export interface ColoresTema {
  barra: Hex;
  barraTexto: Hex;
  /** Debajo de la foto de la portada (y lo que se ve si todavía no hay foto). */
  fondo: Hex;
  velo: Velo;
  /** Título, texto y botón secundario de la portada. */
  texto: Hex;
  /** La frase en letra cursiva, el aro del logo y el contorno del foco. */
  acento: Hex;
  boton: Hex;
  botonTexto: Hex;
  franja: Hex;
  franjaTexto: Hex;
}

export const CAMPOS_TEXTO = ['anuncio', 'frase', 'titulo', 'bajada', 'boton'] as const;
export type CampoTexto = (typeof CAMPOS_TEXTO)[number];
export type TextosTema = Readonly<Record<CampoTexto, string>>;

export const MAX_TEXTO: Readonly<Record<CampoTexto, number>> = { anuncio: 90, frase: 30, titulo: 60, bajada: 110, boton: 24 };

export const ETIQUETA_TEXTO: Readonly<Record<CampoTexto, string>> = {
  anuncio: 'Anuncio (barra de arriba)',
  frase: 'Frase en letra cursiva',
  titulo: 'Título',
  bajada: 'Texto de abajo',
  boton: 'Texto del botón',
};

/** Lo que se suma solo al anuncio, calculado con la configuración (nunca escrito a mano). */
export type ExtraAnuncio = 'cuotas' | 'promos';

export interface DefinicionTema {
  clave: ClaveTema;
  nombre: string;
  colores: ColoresTema;
  decoraciones: readonly Decoracion[];
  adorno: Adorno;
  extra: ExtraAnuncio | null;
  textos: TextosTema;
}

export const TEMAS: Readonly<Record<ClaveTema, DefinicionTema>> = {
  'navidad-bordo': {
    clave: 'navidad-bordo',
    nombre: 'Navidad bordó y dorado',
    colores: {
      barra: '#6d1a24',
      barraTexto: '#ffffff',
      fondo: '#300910',
      velo: { forma: 'lineal', paradas: [{ rgb: [82, 14, 24], alfa: 0.8 }, { rgb: [48, 9, 16], alfa: 0.86 }] },
      texto: '#ffffff',
      acento: '#e9c27a',
      boton: '#e9c27a',
      botonTexto: '#3d0b12',
      franja: '#f8f1e7',
      franjaTexto: '#6d1a24',
    },
    decoraciones: ['nieve', 'luces'],
    adorno: 'gorro',
    extra: 'cuotas',
    textos: {
      anuncio: '🎄 Regalos de Navidad',
      frase: 'Felices fiestas',
      titulo: 'Regalá SHEGLAM esta Navidad',
      bajada: 'Para vos o para esa amiga que entrena con vos ✨',
      boton: 'Ver regalos 🎁',
    },
  },
  'navidad-rojo': {
    clave: 'navidad-rojo',
    nombre: 'Navidad rojo con moño',
    colores: {
      barra: '#a3121f',
      barraTexto: '#ffffff',
      fondo: '#690612',
      velo: { forma: 'radial', paradas: [{ rgb: [178, 22, 38], alfa: 0.78 }, { rgb: [105, 6, 18], alfa: 0.92 }] },
      texto: '#ffffff',
      acento: '#fff1d6',
      boton: '#ffffff',
      botonTexto: '#a3121f',
      franja: '#a3121f',
      franjaTexto: '#ffffff',
    },
    decoraciones: ['nieve', 'ramas', 'mono'],
    adorno: 'gorro',
    extra: null,
    textos: {
      anuncio: '🎁 La Navidad llegó a SHEGLAM',
      frase: 'Ho, ho, ¡hola!',
      titulo: 'El regalo que se usa todo el año',
      bajada: 'Conjuntos, tops y calzas para sorprender',
      boton: 'Ver regalos 🎁',
    },
  },
  'anio-nuevo': {
    clave: 'anio-nuevo',
    nombre: 'Año Nuevo',
    colores: {
      barra: '#14100d',
      barraTexto: '#f0cf85',
      fondo: '#14100d',
      velo: { forma: 'lineal', paradas: [{ rgb: [20, 16, 13], alfa: 0.86 }, { rgb: [45, 30, 18], alfa: 0.9 }] },
      texto: '#ffffff',
      acento: '#f0cf85',
      boton: '#f0cf85',
      botonTexto: '#241709',
      franja: '#14100d',
      franjaTexto: '#f0cf85',
    },
    decoraciones: ['fuegos', 'confeti'],
    adorno: 'gorro-fiesta',
    extra: null,
    textos: {
      anuncio: '🥂 Nuevo año, nueva energía',
      frase: '¡Feliz año!',
      titulo: 'Arrancá el año a tu ritmo',
      bajada: 'Volvé a moverte con ropa que te encanta ✨',
      boton: 'Ver productos',
    },
  },
  'san-valentin': {
    clave: 'san-valentin',
    nombre: 'San Valentín',
    colores: {
      barra: '#c2185b',
      barraTexto: '#ffffff',
      fondo: '#690930',
      // 0,82 arriba (la maqueta tenía 0,78): con una foto muy clara, el texto blanco igual se lee (AA).
      velo: { forma: 'lineal', paradas: [{ rgb: [190, 28, 86], alfa: 0.82 }, { rgb: [105, 9, 48], alfa: 0.88 }] },
      texto: '#ffffff',
      acento: '#ffd1e0',
      boton: '#ffffff',
      botonTexto: '#b0154f',
      franja: '#ffe8ef',
      franjaTexto: '#a1164b',
    },
    decoraciones: ['corazones'],
    adorno: 'corazon',
    extra: 'promos',
    textos: {
      anuncio: '💘 Mes del amor',
      frase: 'Con amor',
      titulo: 'Regalate algo lindo',
      bajada: 'Para vos, para tu amiga o para quien amás 💕',
      boton: 'Ver regalos 💝',
    },
  },
  pascua: {
    clave: 'pascua',
    nombre: 'Pascua',
    colores: {
      barra: '#5b3423',
      barraTexto: '#fff3d9',
      fondo: '#fdf0d6',
      velo: { forma: 'lineal', paradas: [{ rgb: [253, 240, 214], alfa: 0.9 }, { rgb: [248, 222, 213], alfa: 0.92 }] },
      texto: '#5b3423',
      acento: '#b0527a',
      boton: '#5b3423',
      botonTexto: '#fff3d9',
      franja: '#5b3423',
      franjaTexto: '#fff3d9',
    },
    decoraciones: ['huevos'],
    adorno: 'orejas',
    extra: null,
    textos: {
      anuncio: '🐰 Felices Pascuas · Más dulce que el chocolate',
      frase: 'Felices Pascuas',
      titulo: 'Un antojo que sí podés darte',
      bajada: 'Encontrá tu próximo conjunto favorito 🐣',
      boton: 'Ver productos',
    },
  },
};
