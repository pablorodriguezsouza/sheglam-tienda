/**
 * Genera las imágenes estáticas de la marca para compartir y para los buscadores:
 *   - public/og-default.jpg  (1200×630) Open Graph por defecto (home y páginas sin foto propia): WhatsApp,
 *     Instagram, Facebook y X la muestran al compartir un link.
 *   - public/logo-512.png    (512×512) logo de Organization en el JSON-LD de la home.
 *
 *   npx tsx scripts/generar-og.ts
 *
 * Las dibuja el Chromium de Playwright con los colores (src/config/brand.ts) y las fuentes reales.
 * Se vuelven a generar si cambia la marca (o se reemplazan por las definitivas, con el mismo tamaño).
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { brand } from '../src/config/brand.ts';
import { site } from '../src/config/site.ts';

const require = createRequire(import.meta.url);
const fuente = (archivo: string) => `data:font/woff2;base64,${readFileSync(require.resolve(archivo)).toString('base64')}`;
const pacifico = fuente('@fontsource/pacifico/files/pacifico-latin-400-normal.woff2');
const playfair = fuente('@fontsource/playfair-display/files/playfair-display-latin-700-italic.woff2');
const dmSans = fuente('@fontsource-variable/dm-sans/files/dm-sans-latin-wght-normal.woff2');
const c = brand.colores;

const estilos = `
  @font-face { font-family: Pacifico; src: url(${pacifico}) format('woff2'); }
  @font-face { font-family: Playfair; font-style: italic; font-weight: 700; src: url(${playfair}) format('woff2'); }
  @font-face { font-family: DMSans; font-weight: 100 1000; src: url(${dmSans}) format('woff2'); }
  * { margin: 0; box-sizing: border-box; }
  body { width: 100vw; height: 100vh; overflow: hidden; }
  .logo { display: grid; place-items: center; border-radius: 50%; background: ${c.chocolate}; color: ${c.cream};
    font-family: Pacifico; position: relative; }
  .logo::after { content: ''; position: absolute; inset: 5%; border-radius: 50%; border: 2px solid ${c.cream}; opacity: .5; }
`;

const og = `<!doctype html><html><head><style>${estilos}
  body { background: ${c.cream}; display: flex; align-items: center; gap: 64px; padding: 0 96px; font-family: DMSans; color: ${c.chocolate}; }
  .logo { width: 360px; height: 360px; flex: none; font-size: 70px; padding-bottom: 14px; }
  h1 { font-family: Playfair; font-style: italic; font-weight: 700; font-size: 76px; line-height: 1.05; }
  p { margin-top: 24px; font-size: 34px; line-height: 1.3; color: ${c['chocolate-claro']}; }
  .web { margin-top: 36px; display: inline-block; background: ${c.chocolate}; color: ${c.cream}; font-weight: 600;
    font-size: 28px; padding: 14px 28px; border-radius: 12px; }
  .franja { position: absolute; left: 0; right: 0; bottom: 0; height: 18px; background: ${c['blush-ink']}; }
</style></head><body>
  <div class="logo">She glam</div>
  <div>
    <h1>Tu ropa deportiva favorita</h1>
    <p>Conjuntos, tops, calzas, shorts y chaquetas.<br>Envíos a todo Uruguay.</p>
    <span class="web">${new URL(site.instagram).pathname.replaceAll('/', '') ? `@${new URL(site.instagram).pathname.replaceAll('/', '')}` : site.nombre}</span>
  </div>
  <div class="franja"></div>
</body></html>`;

const logo = `<!doctype html><html><head><style>${estilos}
  body { background: transparent; display: grid; place-items: center; }
  .logo { width: 512px; height: 512px; font-size: 100px; padding-bottom: 20px; }
</style></head><body><div class="logo">She glam</div></body></html>`;

const navegador = await chromium.launch();
try {
  const pagina = await navegador.newPage({ viewport: { width: 1200, height: 630 } });
  await pagina.setContent(og);
  await pagina.evaluate(() => document.fonts.ready);
  await pagina.screenshot({ path: fileURLToPath(new URL('../public/og-default.jpg', import.meta.url)), type: 'jpeg', quality: 85 });

  await pagina.setViewportSize({ width: 512, height: 512 });
  await pagina.setContent(logo);
  await pagina.evaluate(() => document.fonts.ready);
  await pagina.screenshot({ path: fileURLToPath(new URL('../public/logo-512.png', import.meta.url)), type: 'png', omitBackground: true });
  console.log('Listo: public/og-default.jpg (1200×630) y public/logo-512.png (512×512)');
} finally {
  await navegador.close();
}
