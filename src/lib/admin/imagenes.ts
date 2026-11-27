/**
 * Fotos de productos: se comprimen EN EL NAVEGADOR (canvas / OffscreenCanvas, sin librerías) a 3 anchos
 * (480, 960 y 1600 px) recortadas a 4:5 centradas, apuntando a ~200 KB la grande, y se suben con la sesión
 * de la admin (POST /api/admin/productos/fotos). El servidor vuelve a validar los bytes (tipo real por la
 * firma, medidas exactas y tamaño) antes de guardarlos en Storage.
 *
 * Formato: WebP. Safari (iPhone) no sabe CODIFICAR WebP con canvas: ahí se usa JPEG con la misma calidad
 * buscada. Se guarda igual en '<path>-<ancho>.webp' (convención de src/lib/catalogo/imagenes.ts) con su
 * content-type real (image/jpeg): el navegador decide por el contenido y el header, no por la extensión.
 *
 * Lo puro (validaciones, recorte, búsqueda de calidad, lectura de medidas) se testea en node
 * (tests/unit/admin-productos.test.ts); comprimirFoto necesita un navegador.
 */
import { ANCHOS } from '../catalogo/imagenes';

export const ANCHOS_FOTO = ANCHOS;
export type AnchoFoto = (typeof ANCHOS_FOTO)[number];

/** Proporción de una imagen (ancho : alto). Productos: 4:5; el contenido (fase 5d) también usa 16:9 y 1:1. */
export interface Proporcion {
  ancho: number;
  alto: number;
}
export const PROPORCION_PRODUCTO: Proporcion = { ancho: 4, alto: 5 };

/** Alto para un ancho en esa proporción (4:5: 480 → 600; 16:9: 960 → 540). */
export function altoPara(ancho: number, proporcion: Proporcion): number {
  return Math.round((ancho * proporcion.alto) / proporcion.ancho);
}

/** Alto para un ancho, en 4:5 (480 → 600, 960 → 1200, 1600 → 2000). */
export function altoDe(ancho: number): number {
  return altoPara(ancho, PROPORCION_PRODUCTO);
}

/** Peso al que apunta cada tamaño (la grande ~200 KB). */
export const OBJETIVO_BYTES: Readonly<Record<AnchoFoto, number>> = { 480: 45_000, 960: 110_000, 1600: 200_000 };
/** Máximo que acepta el servidor por archivo (el límite del bucket "productos"). */
export const MAX_BYTES_ARCHIVO = 2 * 1024 * 1024;
/** Foto original: hasta 25 MB (las de un celular andan por 3–8 MB). */
export const MAX_BYTES_ORIGINAL = 25 * 1024 * 1024;
/** Debajo de esto (en el lado chico del recorte) avisamos que se puede ver borrosa. */
export const ANCHO_MINIMO_RECOMENDADO = 1000;

const TIPOS_FOTO = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/heic', 'image/heif', 'image/gif']);
const EXTENSIONES_FOTO = /\.(jpe?g|png|webp|avif|heic|heif|gif)$/i;

/** ¿Se puede procesar este archivo? Devuelve el motivo si no (antes de leerlo). */
export function validarArchivoFoto(archivo: { type: string; size: number; name: string }): string | null {
  const esFoto = archivo.type ? TIPOS_FOTO.has(archivo.type.toLowerCase()) : EXTENSIONES_FOTO.test(archivo.name);
  if (!esFoto) return `«${archivo.name}» no es una foto (JPG, PNG, WebP o HEIC).`;
  if (archivo.size <= 0) return `«${archivo.name}» está vacío.`;
  if (archivo.size > MAX_BYTES_ORIGINAL) return `«${archivo.name}» pesa más de 25 MB. Probá con una más liviana.`;
  return null;
}

export interface Recorte {
  x: number;
  y: number;
  ancho: number;
  alto: number;
}

/** El rectángulo más grande en esa proporción, centrado, dentro de una imagen de ancho × alto. */
export function recorteProporcion(ancho: number, alto: number, p: Proporcion): Recorte {
  if (ancho * p.alto > alto * p.ancho) {
    // Más ancha que la proporción: se recortan los costados.
    const w = Math.max(1, Math.round((alto * p.ancho) / p.alto));
    return { x: Math.floor((ancho - w) / 2), y: 0, ancho: w, alto };
  }
  const h = Math.max(1, Math.round((ancho * p.alto) / p.ancho));
  return { x: 0, y: Math.floor((alto - h) / 2), ancho, alto: h };
}

/** El rectángulo 4:5 más grande, centrado, dentro de una imagen de ancho × alto. */
export function recorte45(ancho: number, alto: number): Recorte {
  return recorteProporcion(ancho, alto, PROPORCION_PRODUCTO);
}

export interface ConPeso {
  size: number;
}

/**
 * La calidad más alta (entre min y max) cuyo resultado entra en `objetivo` bytes, por bisección. Si ni con
 * la mínima entra, devuelve la de calidad mínima (el servidor igual corta en MAX_BYTES_ARCHIVO).
 */
export async function buscarCalidad<T extends ConPeso>(
  codificar: (calidad: number) => Promise<T>,
  objetivo: number,
  { min = 0.5, max = 0.88, pasos = 5 }: { min?: number; max?: number; pasos?: number } = {},
): Promise<{ resultado: T; calidad: number }> {
  const alta = await codificar(max);
  if (alta.size <= objetivo) return { resultado: alta, calidad: max };
  let bajo = min;
  let alto = max;
  let mejor: { resultado: T; calidad: number } | null = null;
  for (let i = 0; i < pasos; i++) {
    const medio = Math.round(((bajo + alto) / 2) * 1000) / 1000;
    const r = await codificar(medio);
    if (r.size <= objetivo) {
      mejor = { resultado: r, calidad: medio };
      bajo = medio;
    } else {
      alto = medio;
    }
  }
  if (mejor) return mejor;
  return { resultado: await codificar(min), calidad: min };
}

export type TipoFoto = 'image/webp' | 'image/jpeg';

/**
 * Tipo y medidas reales de un WebP (VP8, VP8L o VP8X) o un JPEG, leyendo su cabecera. null si no es
 * ninguno de los dos o está cortado. (Para no confiar en el content-type ni en lo que dice el navegador.)
 */
export function medidasImagen(bytes: Uint8Array): { tipo: TipoFoto; ancho: number; alto: number } | null {
  const b = (i: number) => bytes[i] ?? 0;
  const texto = (desde: number, largo: number) => String.fromCharCode(...bytes.subarray(desde, desde + largo));
  if (bytes.length >= 30 && texto(0, 4) === 'RIFF' && texto(8, 4) === 'WEBP') {
    const chunk = texto(12, 4);
    if (chunk === 'VP8 ' && b(23) === 0x9d && b(24) === 0x01 && b(25) === 0x2a) {
      return { tipo: 'image/webp', ancho: (b(26) | (b(27) << 8)) & 0x3fff, alto: (b(28) | (b(29) << 8)) & 0x3fff };
    }
    if (chunk === 'VP8L' && b(20) === 0x2f) {
      const ancho = 1 + (((b(22) & 0x3f) << 8) | b(21));
      const alto = 1 + (((b(24) & 0x0f) << 10) | (b(23) << 2) | ((b(22) & 0xc0) >> 6));
      return { tipo: 'image/webp', ancho, alto };
    }
    if (chunk === 'VP8X') {
      return { tipo: 'image/webp', ancho: 1 + (b(24) | (b(25) << 8) | (b(26) << 16)), alto: 1 + (b(27) | (b(28) << 8) | (b(29) << 16)) };
    }
    return null;
  }
  if (bytes.length >= 4 && b(0) === 0xff && b(1) === 0xd8) {
    let i = 2;
    while (i + 3 < bytes.length) {
      if (b(i) !== 0xff) return null;
      const marcador = b(i + 1);
      if (marcador === 0xff) {
        i += 1; // relleno
        continue;
      }
      // Sin longitud: SOI, EOI, RSTn, TEM.
      if (marcador === 0xd8 || marcador === 0x01 || (marcador >= 0xd0 && marcador <= 0xd9)) {
        i += 2;
        continue;
      }
      const largo = (b(i + 2) << 8) | b(i + 3);
      const esSof = marcador >= 0xc0 && marcador <= 0xcf && marcador !== 0xc4 && marcador !== 0xc8 && marcador !== 0xcc;
      if (esSof) {
        if (i + 8 >= bytes.length) return null;
        return { tipo: 'image/jpeg', alto: (b(i + 5) << 8) | b(i + 6), ancho: (b(i + 7) << 8) | b(i + 8) };
      }
      if (largo < 2) return null;
      i += 2 + largo;
    }
  }
  return null;
}

/**
 * Validación del servidor de UN archivo subido: WebP o JPEG de verdad, exactamente ancho × altoDe(ancho), no
 * vacío y dentro del límite. Devuelve el content-type real o el motivo del rechazo.
 */
export function validarArchivoSubido(
  bytes: Uint8Array,
  ancho: AnchoFoto,
  proporcion: Proporcion = PROPORCION_PRODUCTO,
): { ok: true; tipo: TipoFoto } | { ok: false; motivo: string } {
  if (bytes.length === 0) return { ok: false, motivo: 'vacio' };
  if (bytes.length > MAX_BYTES_ARCHIVO) return { ok: false, motivo: 'muy_grande' };
  const medidas = medidasImagen(bytes);
  if (!medidas) return { ok: false, motivo: 'tipo' };
  if (medidas.ancho !== ancho || medidas.alto !== altoPara(ancho, proporcion)) return { ok: false, motivo: 'medidas' };
  return { ok: true, tipo: medidas.tipo };
}

// ---------------------------------------------------------------------------
// Navegador
// ---------------------------------------------------------------------------
export interface FotoComprimida {
  tipo: TipoFoto;
  /** Medidas del original (antes de recortar). */
  original: { ancho: number; alto: number };
  /** Lado chico del recorte 4:5 por debajo del recomendado: se puede ver borrosa. */
  chica: boolean;
  archivos: { ancho: AnchoFoto; blob: Blob; calidad: number }[];
}

type Lienzo = OffscreenCanvas | HTMLCanvasElement;

function crearLienzo(ancho: number, alto: number): Lienzo {
  if (typeof OffscreenCanvas !== 'undefined') return new OffscreenCanvas(ancho, alto);
  const canvas = document.createElement('canvas');
  canvas.width = ancho;
  canvas.height = alto;
  return canvas;
}

function aBlob(lienzo: Lienzo, tipo: TipoFoto, calidad: number): Promise<Blob> {
  if ('convertToBlob' in lienzo) return lienzo.convertToBlob({ type: tipo, quality: calidad });
  return new Promise((resolver, rechazar) => {
    lienzo.toBlob((blob) => (blob ? resolver(blob) : rechazar(new Error('No se pudo codificar la foto'))), tipo, calidad);
  });
}

function contexto(lienzo: Lienzo): CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D {
  const ctx = lienzo.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) throw new Error('Tu navegador no deja procesar fotos (canvas).');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  return ctx;
}

export const MENSAJE_FOTO_ILEGIBLE = 'No pudimos leer esa foto. Probá con un JPG o PNG (en el iPhone: Ajustes › Cámara › Formatos › Más compatible).';

/**
 * Recorta a 4:5 centrado y genera los 3 anchos (primero 1600 y de ahí los chicos, para que la reducción sea
 * suave), buscando la calidad para el peso objetivo. WebP si el navegador lo codifica; si no, JPEG.
 */
export async function comprimirFoto(archivo: Blob, proporcion: Proporcion = PROPORCION_PRODUCTO): Promise<FotoComprimida> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(archivo, { imageOrientation: 'from-image' });
  } catch {
    throw new Error(MENSAJE_FOTO_ILEGIBLE);
  }
  try {
    const original = { ancho: bitmap.width, alto: bitmap.height };
    const r = recorteProporcion(bitmap.width, bitmap.height, proporcion);
    const anchos = [...ANCHOS_FOTO].sort((a, b) => b - a);
    let fuente: Lienzo | ImageBitmap = bitmap;
    let rect: Recorte = r;
    let tipo: TipoFoto | null = null;
    const archivos: FotoComprimida['archivos'] = [];
    for (const ancho of anchos) {
      const alto = altoPara(ancho, proporcion);
      const lienzo = crearLienzo(ancho, alto);
      contexto(lienzo).drawImage(fuente as CanvasImageSource, rect.x, rect.y, rect.ancho, rect.alto, 0, 0, ancho, alto);
      if (!tipo) {
        const prueba = await aBlob(lienzo, 'image/webp', 0.8);
        tipo = prueba.type === 'image/webp' ? 'image/webp' : 'image/jpeg';
      }
      const tipoFinal: TipoFoto = tipo;
      const { resultado, calidad } = await buscarCalidad((q) => aBlob(lienzo, tipoFinal, q), OBJETIVO_BYTES[ancho]);
      archivos.push({ ancho, blob: resultado, calidad });
      fuente = lienzo;
      rect = { x: 0, y: 0, ancho, alto };
    }
    archivos.sort((a, b) => a.ancho - b.ancho);
    return { tipo: tipo ?? 'image/jpeg', original, chica: Math.min(r.ancho, r.alto) < ANCHO_MINIMO_RECOMENDADO, archivos };
  } finally {
    bitmap.close();
  }
}
