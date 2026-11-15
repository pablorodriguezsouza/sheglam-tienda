/**
 * Genera imágenes SVG de ejemplo (siluetas de prendas en el color de cada variante)
 * para el catálogo demo. Se reemplazan por fotos reales al cargar productos.
 *
 *   npx tsx scripts/generar-placeholders.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CatalogoSchema } from '../src/lib/catalogo/tipos.ts';
import demo from '../src/data/catalogo-demo.json' with { type: 'json' };

const catalogo = CatalogoSchema.parse(demo);
const destino = fileURLToPath(new URL('../public/placeholders/', import.meta.url));
mkdirSync(destino, { recursive: true });

const CHOCOLATE = '#4A2C20';
const CREAM = '#F3E9DC';

const siluetas: Record<string, string> = {
  calzas:
    '<path d="M148 95h104l22 330h-52l-22-245-22 245h-52z"/><rect x="146" y="88" width="108" height="18" rx="6" opacity=".85"/>',
  tops: '<path d="M150 115c10 25 90 25 100 0l12 45c-12 50-6 85 6 110H132c12-25 18-60 6-110z"/><path d="M150 115l12-45M250 115l-12-45" stroke-width="10" fill="none"/>',
  shorts: '<path d="M138 150h124l18 150h-64l-16-80-16 80h-64z"/><rect x="136" y="142" width="128" height="18" rx="6" opacity=".85"/>',
  chaquetas:
    '<path d="M138 105l62-18 62 18 34 40 34 200h-44l-22-140v175H136V205l-22 140H70l34-200z"/><path d="M200 92v288" stroke="#0003" stroke-width="3" fill="none"/>',
  enterizos:
    '<path d="M160 90c8 22 72 22 80 0l10 70c-6 25-4 45 2 60l18 205h-50l-20-180-20 180h-50l18-205c6-15 8-35 2-60z"/>',
  conjuntos:
    '<path d="M158 70c8 20 76 20 84 0l9 36c-9 40-5 66 5 88H144c10-22 14-48 5-88z"/><path d="M152 215h96l18 215h-44l-22-170-22 170h-44z"/>',
};

function categoriaRaizSlug(categoryId: string | null): string {
  let c = catalogo.categorias.find((x) => x.id === categoryId);
  while (c?.parent_id) c = catalogo.categorias.find((x) => x.id === c!.parent_id);
  return c?.slug ?? 'tops';
}

function esClaro(hex: string): boolean {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  return 0.299 * r! + 0.587 * g! + 0.114 * b! > 200;
}

function svg(contenido: string, fondo: string, ancho = 400, alto = 500): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${ancho} ${alto}" width="${ancho}" height="${alto}"><rect width="100%" height="100%" fill="${fondo}"/>${contenido}</svg>\n`;
}

let total = 0;
const escribir = (nombre: string, contenido: string) => {
  writeFileSync(`${destino}${nombre}`, contenido);
  total++;
};

for (const p of catalogo.productos) {
  const silueta = siluetas[categoriaRaizSlug(p.category_id)] ?? siluetas['tops']!;
  const colores = [...new Map(p.variantes.map((v) => [v.color, v.color_hex ?? '#888888'])).entries()];
  colores.forEach(([, hex], i) => {
    const trazo = esClaro(hex) ? ` stroke="${CHOCOLATE}" stroke-opacity=".35" stroke-width="2"` : '';
    for (const [lado, fondo, transform] of [
      ['a', '#F4F1ED', ''],
      ['b', '#ECE6DF', ' transform="translate(400 0) scale(-1 1)"'],
    ] as const) {
      escribir(
        `${p.slug}-${i + 1}-${lado}.svg`,
        svg(
          `<g fill="${hex}" stroke="${hex}"${transform}><g${trazo}>${silueta}</g></g>` +
            `<text x="200" y="478" text-anchor="middle" font-family="Georgia,serif" font-style="italic" font-size="15" fill="${CHOCOLATE}" opacity=".45">SHE GLAM</text>`,
          fondo,
        ),
      );
    }
  });
}

// Campaña, clientas, Instagram y look
const tonos = ['#D9C3A5', '#E8D9C4', '#CDB497', '#E3CFC0', '#D6BFA8', '#EADBC8'];
const prendas = ['#1C1C1C', '#6D1A36', '#5A3A2A', '#D63A7A', '#1F2A44', '#4F7A52'];
const figura = (color: string, escala = 1, x = 200, y = 0) =>
  `<g transform="translate(${x - 200 * escala} ${y}) scale(${escala})"><circle cx="200" cy="95" r="38" fill="${CHOCOLATE}" opacity=".85"/><g fill="${color}">${siluetas['conjuntos']!.replace('M158 70', 'M158 140').replace('M152 215', 'M152 285')}</g></g>`;

escribir(
  'hero-desktop.svg',
  svg(
    `${figura('#6D1A36', 1.15, 470, -20)}${figura('#1C1C1C', 1.05, 760, 20)}<circle cx="1050" cy="120" r="70" fill="${CREAM}" opacity=".6"/>`,
    '#D9C3A5',
    1200,
    600,
  ),
);
escribir('hero-mobile.svg', svg(`${figura('#6D1A36', 1.1, 200, -10)}`, '#D9C3A5', 400, 500));
tonos.forEach((tono, i) => {
  escribir(`clienta-${i + 1}.svg`, svg(figura(prendas[i]!, 0.95, 200, 10), tono));
  escribir(`instagram-${i + 1}.svg`, svg(figura(prendas[(i + 3) % 6]!, 0.9, 200, 20), tono, 400, 400));
});
escribir('look-1.svg', svg(figura('#6D1A36', 1.1, 200, -10), '#E8D9C4'));

console.log(`${total} placeholders generados en public/placeholders/`);
