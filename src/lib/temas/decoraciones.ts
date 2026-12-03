/**
 * Dibujos de los temas, como SVG armado en el servidor (estático: sin animaciones, scripts ni <style>, así no
 * toca la CSP). Todo se ubica en % del alto y el ancho de la portada y se dibuja en px alrededor de ese punto
 * (cada pieza va en su propio <svg x y overflow="visible">), y lo que se repite (guirnalda, fila de huevos) es
 * un patrón: se adapta a cualquier ancho. El <svg> de afuera recorta: nunca genera scroll horizontal.
 *
 * Solo salen constantes de este archivo (nada de la base ni de la clienta), así que se insertan con set:html.
 * Los ids de patrones y piezas llevan un prefijo: en la vista previa del panel hay varios temas en la página.
 */
import type { Adorno, Decoracion } from './definiciones';

export interface OpcionesDecoracion {
  /** Prefijo único de los ids (en la misma página no puede repetirse). */
  id: string;
  /** Tamaño de las piezas (1 = portada; la vista previa del panel usa menos). */
  escala?: number;
  /** Cuántas piezas sueltas (1 = todas). */
  densidad?: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const pct = (v: number) => `${String(r2(v * 100))}%`;

/** "Al azar" pero siempre igual (el mismo HTML en cada visita). */
const az = (i: number, k: number) => ((i * k) % 1000) / 1000;
const serie = (n: number, f: (i: number, x: number, y: number) => string) =>
  Array.from({ length: Math.max(0, Math.round(n)) }, (_, i) => f(i, az(i, 618.03), az(i, 373.7))).join('');

/** Lo que caería en el centro (donde va el texto) se corre arriba o abajo. */
export function alBorde(x: number, y: number): [number, number] {
  return x > 0.14 && x < 0.86 && y > 0.2 && y < 0.82 ? [x, y < 0.5 ? y * 0.35 : 0.84 + y * 0.14] : [x, y];
}

/** Un punto en % del dibujo; lo de adentro se dibuja en px alrededor. */
const en = (x: string | number, y: string | number, contenido: string) => `<svg x="${String(x)}" y="${String(y)}" overflow="visible">${contenido}</svg>`;

type Dibujo = (op: Required<OpcionesDecoracion>) => string;

const LUCES = ['#ffd36b', '#ff8f8f', '#f8f1e7', '#9fd8b0'] as const;
const HUEVOS = ['#f3a8bd', '#a9d3c4', '#f6d27a', '#b9a7e0', '#8a5236'] as const;
const CORAZONES = ['#ff8fb1', '#ffffff', '#ff4f81'] as const;
const CONFETI = ['#f0cf85', '#ffffff', '#ff9fc6', '#c99a45'] as const;

function huevo(i: number): string {
  return (
    `<path d="M0-22C11-22 17-4 17 6A17 16 0 0 1-17 6C-17-4-11-22 0-22Z" fill="${HUEVOS[i % 5] as string}"/>` +
    '<path d="M-15 1L-10-4-5 1 0-4 5 1 10-4 15 1" fill="none" stroke="#fff" stroke-width="2.4"/>' +
    '<circle cx="-6" cy="11" r="2.2" fill="#fff"/><circle cx="6" cy="11" r="2.2" fill="#fff"/>'
  );
}

const DIBUJOS: Readonly<Record<Decoracion, Dibujo>> = {
  // Los copos 70 en adelante solo en pantallas anchas (en el celular alcanzan 70).
  nieve: ({ escala: e, densidad }) =>
    serie(110 * densidad, (i, x, y) => {
      const ancha = i >= 70 ? ' class="max-md:hidden"' : '';
      return `<circle cx="${pct(x)}" cy="${pct(y)}" r="${String(r2((1 + (i % 4) * 0.8) * e))}" fill="#fff" opacity="${String(r2(0.25 + (i % 5) * 0.11))}"${ancha}/>`;
    }),

  luces: ({ id, escala: e }) => {
    // Un tramo de 4 guirnaldas de 130 px (los colores se corren en cada una) que se repite a todo el ancho.
    let tramo = '';
    for (let k = 0; k < 4; k++) {
      const x = k * 130;
      tramo += `<path d="M${String(x)} 4Q${String(x + 65)} 44 ${String(x + 130)} 4" fill="none" stroke="#fff" stroke-opacity=".45" stroke-width="1.5"/>`;
      [0.18, 0.39, 0.61, 0.82].forEach((p, i) => {
        const color = LUCES[(i + k) % 4] as string;
        const px = r2(x + 130 * p);
        const py = r2(10 + 80 * p * (1 - p));
        tramo += `<circle cx="${String(px)}" cy="${String(py)}" r="10" fill="${color}" opacity=".22"/><ellipse cx="${String(px)}" cy="${String(py)}" rx="4" ry="6" fill="${color}"/>`;
      });
    }
    return (
      `<defs><pattern id="${id}-luces" width="520" height="60" patternUnits="userSpaceOnUse" patternTransform="scale(${String(e)})">${tramo}</pattern></defs>` +
      `<rect width="100%" height="${String(r2(60 * e))}" fill="url(#${id}-luces)"/>`
    );
  },

  ramas: ({ escala: e }) => {
    const rama =
      Array.from({ length: 14 }, (_, i) => {
        const cx = 8 + i * 8;
        const cy = i % 2 ? 10 + i * 2 : 34 - i;
        return `<ellipse cx="${String(cx)}" cy="${String(cy)}" rx="20" ry="5" fill="${i % 2 ? '#2f6b45' : '#23533a'}" transform="rotate(${i % 2 ? '40' : '-12'} ${String(cx)} ${String(cy)})"/>`;
      }).join('') + '<circle cx="34" cy="30" r="7" fill="#d9b25f"/><circle cx="72" cy="18" r="5" fill="#c4202f"/>';
    const esquinas: [string, string, number, number][] = [
      ['0', '0', 1, 1],
      ['100%', '0', -1, 1],
      ['0', '100%', 1, -1],
      ['100%', '100%', -1, -1],
    ];
    return esquinas.map(([x, y, sx, sy]) => en(x, y, `<g transform="scale(${String(sx * e)} ${String(sy * e)})">${rama}</g>`)).join('');
  },

  mono: ({ escala: e }) =>
    en(
      '50%',
      r2(54 * e),
      `<g transform="scale(${String(e)})" fill="#fff1d6"><path d="M0 0C-20-26-58-22-52 0-58 22-20 24 0 0Z"/><path d="M0 0C20-26 58-22 52 0 58 22 20 24 0 0Z"/>` +
        '<path d="M-4 4L-30 44-16 42-12 54 4 8ZM4 4L30 44 16 42 12 54-4 8Z"/><circle r="10" fill="#e9c27a"/></g>',
    ),

  corazones: ({ id, escala: e, densidad }) =>
    `<defs><path id="${id}-corazon" d="M0 8S-11 1-11-5a5.5 5.5 0 0 1 11-2 5.5 5.5 0 0 1 11 2C11 1 0 8 0 8Z"/></defs>` +
    serie(40 * densidad, (i, x, y) => {
      const [bx, by] = alBorde(x, y);
      return en(
        pct(bx),
        pct(by),
        `<use href="#${id}-corazon" transform="scale(${String(r2((0.55 + (i % 5) * 0.35) * e))})" fill="${CORAZONES[i % 3] as string}" opacity="${String(r2(0.3 + (i % 4) * 0.16))}"/>`,
      );
    }),

  huevos: ({ id, escala: e, densidad }) => {
    // Fila de abajo: 15 huevos (combina 3 alturas y 5 colores) que se repiten a todo el ancho. La baldosa es más
    // alta (80) que la franja visible (70): los huevos cortados abajo no dejan una rayita en el borde de arriba.
    const fila = Array.from(
      { length: 15 },
      (_, i) => `<g transform="translate(${String(23 + i * 46)} ${String(52 - (i % 3) * 8)}) rotate(${String((i % 5) * 9 - 18)}) scale(${String(r2(0.95 + (i % 3) * 0.18))})">${huevo(i)}</g>`,
    ).join('');
    const alto = r2(70 * e);
    return (
      `<defs><pattern id="${id}-huevos" y="-70" width="690" height="80" patternUnits="userSpaceOnUse" patternTransform="scale(${String(e)})">${fila}</pattern></defs>` +
      en('0', '100%', `<rect y="-${String(alto)}" width="100%" height="${String(alto)}" fill="url(#${id}-huevos)"/>`) +
      serie(12 * densidad, (i, x, y) =>
        en(pct(x), r2((20 + y * 70) * e), `<g transform="rotate(${String(((i + 2) % 5) * 9 - 18)}) scale(${String(r2((0.4 + (i % 3) * 0.12) * e))})">${huevo(i + 2)}</g>`),
      )
    );
  },

  fuegos: ({ id, escala: e }) => {
    // Un estallido de radio 50 que se reusa en cuatro tamaños y colores.
    const rayos = Array.from({ length: 18 }, (_, i) => {
      const a = (i / 18) * Math.PI * 2;
      const [c, s] = [Math.cos(a), Math.sin(a)];
      return (
        `<line x1="${String(r2(c * 17.5))}" y1="${String(r2(s * 17.5))}" x2="${String(r2(c * 50))}" y2="${String(r2(s * 50))}" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>` +
        `<circle cx="${String(r2(c * 57))}" cy="${String(r2(s * 57))}" r="2" fill="currentColor"/>`
      );
    }).join('');
    const estallidos: [number, number, number, string][] = [
      [0.18, 0.15, 52, '#f0cf85'],
      [0.83, 0.12, 44, '#ffffff'],
      [0.88, 0.8, 38, '#f0cf85'],
      [0.1, 0.85, 30, '#ff9fc6'],
    ];
    return (
      `<defs><g id="${id}-fuego">${rayos}</g></defs>` +
      estallidos.map(([x, y, radio, color]) => en(pct(x), pct(y), `<use href="#${id}-fuego" transform="scale(${String(r2((radio / 50) * e))})" color="${color}" opacity=".85"/>`)).join('')
    );
  },

  confeti: ({ escala: e, densidad }) =>
    serie(60 * densidad, (i, x, y) => {
      const [bx, by] = alBorde(x, y);
      const alto = 8 + (i % 3) * 3;
      return en(
        pct(bx),
        pct(by),
        `<rect x="${String(r2(-2 * e))}" y="${String(r2((-alto / 2) * e))}" width="${String(r2(4 * e))}" height="${String(r2(alto * e))}" rx="1" fill="${CONFETI[i % 4] as string}" opacity=".8" transform="rotate(${String((i * 47) % 360)})"/>`,
      );
    }),
};

/** Lo de adentro del <svg> que cubre la portada (src/components/temas/Decoracion.astro). */
export function marcasDecoracion(decoraciones: readonly Decoracion[], { id, escala = 1, densidad = 1 }: OpcionesDecoracion): string {
  return decoraciones.map((d) => DIBUJOS[d]({ id, escala, densidad })).join('');
}

export interface DibujoAdorno {
  viewBox: string;
  /** Posición y tamaño relativos al logo (así acompaña al header compacto). */
  clase: string;
  contenido: string;
}

export const ADORNOS: Readonly<Record<Adorno, DibujoAdorno>> = {
  gorro: {
    viewBox: '0 0 48 40',
    clase: '-left-[16%] -top-[21%] w-[61%] -rotate-18',
    contenido:
      '<path d="M6 28C10 8 28 2 40 14L34 17C30 14 28 20 32 28Z" fill="#b3202e"/><rect x="3" y="26" width="33" height="8" rx="4" fill="#fff" stroke="#e5d9c8" stroke-width=".8"/><circle cx="41" cy="16" r="5.5" fill="#fff" stroke="#e5d9c8" stroke-width=".8"/>',
  },
  corazon: {
    viewBox: '0 0 24 22',
    clase: '-right-[16%] -top-[13%] w-[45%] rotate-16',
    contenido: '<path d="M12 21S1 14 1 7a5.5 5.5 0 0 1 11-2 5.5 5.5 0 0 1 11 2c0 7-11 14-11 14Z" fill="#e0245e" stroke="#fff" stroke-width="1.5"/>',
  },
  orejas: {
    viewBox: '0 0 60 40',
    clase: '-top-[42%] left-[8%] w-[84%]',
    contenido:
      '<g fill="#fff" stroke="#5b3423" stroke-width="1.5"><ellipse cx="18" cy="22" rx="8" ry="19" transform="rotate(-16 18 22)"/><ellipse cx="42" cy="22" rx="8" ry="19" transform="rotate(16 42 22)"/></g>' +
      '<g fill="#f3a8bd"><ellipse cx="18" cy="22" rx="3.5" ry="13" transform="rotate(-16 18 22)"/><ellipse cx="42" cy="22" rx="3.5" ry="13" transform="rotate(16 42 22)"/></g>',
  },
  'gorro-fiesta': {
    viewBox: '0 0 40 44',
    clase: '-left-[10%] -top-[31%] w-[52%] -rotate-22',
    contenido: '<path d="M20 4L36 40 4 40Z" fill="#f0cf85" stroke="#14100d" stroke-width=".8"/><path d="M14 18L28 22M9 30L33 36" stroke="#14100d" stroke-width="3"/><circle cx="20" cy="5" r="5" fill="#fff" stroke="#14100d" stroke-width=".8"/>',
  },
};
