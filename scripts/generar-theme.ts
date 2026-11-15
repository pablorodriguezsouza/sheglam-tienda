import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { generarThemeCss } from '../src/config/brand.ts';

const destino = fileURLToPath(new URL('../src/styles/theme.css', import.meta.url));
writeFileSync(destino, generarThemeCss());
console.log('theme.css generado');
