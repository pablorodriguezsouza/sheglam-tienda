/**
 * Helpers HTTP de los endpoints de pedidos (sin dependencias de Astro, para poder testearlos).
 */
import { site } from '../../config/site';
import { urlWhatsApp } from '../whatsapp';

/**
 * TODO 429 para la clienta (checkout, cupón, comprobante, sesión, cancelar) trae el link de WhatsApp de la
 * tienda: nunca queda sin salida. Es el de settings.whatsapp: los endpoints lo resuelven con
 * crearServidorPedidos (src/lib/pedidos/repositorio-supabase.ts) y lo pasan en `deps.whatsapp`. Esto es
 * solo el RESPALDO de desarrollo y tests (site.whatsapp), para cuando no se pasa ninguno.
 */
export const WHATSAPP_RESPALDO = urlWhatsApp(site.whatsapp);

function escaparHtml(texto: string): string {
  return texto
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/**
 * 429 de un formulario común (sin JavaScript, p. ej. cancelar): una página mínima con el mensaje y el link
 * "escribinos por WhatsApp" (en texto plano no se puede tocar). Sin nada de la clienta.
 */
export function respuestaLimiteHtml(mensaje: string, reintentarEnSegundos: number, whatsapp = WHATSAPP_RESPALDO): Response {
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Probá de nuevo en un rato</title></head>
<body style="font-family:Arial,Helvetica,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem;line-height:1.5">
<p data-limite>${escaparHtml(mensaje)}</p>
<p><a href="${escaparHtml(whatsapp)}" rel="noopener" target="_blank" data-whatsapp>Escribinos por WhatsApp</a></p>
</body></html>`;
  return new Response(html, {
    status: 429,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'retry-after': String(Math.max(1, Math.ceil(reintentarEnSegundos))),
    },
  });
}

export const HEADERS_JSON: Readonly<Record<string, string>> = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

export function respuestaJson(status: number, cuerpo: unknown): Response {
  return new Response(JSON.stringify(cuerpo), { status, headers: { ...HEADERS_JSON } });
}

export interface RechazoSolicitud {
  status: 403 | 413 | 415;
  motivo: string;
}

/**
 * Solo se aceptan pedidos del mismo origen (protección CSRF: el header Origin lo pone el navegador
 * y una página ajena no lo puede falsificar), con el tipo de contenido esperado y un tamaño razonable.
 * El Content-Length es solo un corte temprano: el tope real lo aplica leerCuerpoAcotado al leer.
 */
const TIPOS_ADMITIDOS: Readonly<Record<TipoSolicitud, readonly string[]>> = {
  json: ['application/json'],
  multipart: ['multipart/form-data'],
  /** Un <form method="post"> común (urlencoded) o con archivos (multipart). */
  formulario: ['application/x-www-form-urlencoded', 'multipart/form-data'],
};

export type TipoSolicitud = 'json' | 'multipart' | 'formulario';

export function verificarSolicitud(
  request: Request,
  origenSitio: string,
  { tipo, maxBytes }: { tipo: TipoSolicitud; maxBytes: number },
): RechazoSolicitud | null {
  if (request.headers.get('origin') !== origenSitio) {
    return { status: 403, motivo: 'Origen no permitido' };
  }
  const contentType = (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  if (!TIPOS_ADMITIDOS[tipo].includes(contentType)) {
    return { status: 415, motivo: 'Tipo de contenido no admitido' };
  }
  const largo = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(largo) && largo > maxBytes) {
    return { status: 413, motivo: 'La solicitud es demasiado grande' };
  }
  return null;
}

/** ¿Es una IPv4 de 240.0.0.0/4 (Clase E, la que inventa la "Pseudo IPv4" de Cloudflare)? */
export function esPseudoIpv4(ip: string): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const octetos = m.slice(1).map(Number);
  return octetos.every((o) => o <= 255) && (octetos[0] ?? 0) >= 240;
}

/**
 * IP de la clienta según Cloudflare: cf-connecting-ip, que Cloudflare SIEMPRE pisa (la clienta no la puede
 * elegir). Con "Pseudo IPv4" activado, a las clientas IPv6 les pone ahí una IPv4 inventada de 240.0.0.0/4 y
 * la real en cf-connecting-ipv6: solo en ESE caso se usa cf-connecting-ipv6 (si no, todas las clientas IPv6
 * caerían en el mismo /24 falso). Con cualquier otra cf-connecting-ip, cf-connecting-ipv6 se ignora: sin
 * Pseudo IPv4, Cloudflare no la pone ni la borra, así que la mandaría la clienta (y rotándola esquivaría
 * todos los límites por conexión). En desarrollo no está ninguna: todas cuentan como '0.0.0.0'.
 */
export function ipDe(request: Request): string {
  const ip = request.headers.get('cf-connecting-ip')?.trim() ?? '';
  if (esPseudoIpv4(ip)) {
    const real = request.headers.get('cf-connecting-ipv6')?.trim();
    if (real) return real;
  }
  return ip || '0.0.0.0';
}

export type LecturaCuerpo = { ok: true; bytes: Uint8Array<ArrayBuffer> } | { ok: false; status: 400 | 413 };

/**
 * Lee el cuerpo en streaming contando bytes y corta (413) apenas pasa `maxBytes`, SIN confiar en el
 * Content-Length (puede faltar, con chunked, o mentir). Así nunca se carga en memoria más que el máximo.
 */
export async function leerCuerpoAcotado(request: Request, maxBytes: number): Promise<LecturaCuerpo> {
  const cuerpo = request.body;
  if (!cuerpo) return { ok: true, bytes: new Uint8Array(0) };
  const lector = cuerpo.getReader();
  const partes: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await lector.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await lector.cancel().catch(() => undefined);
        return { ok: false, status: 413 };
      }
      partes.push(value);
    }
  } catch {
    return { ok: false, status: 400 };
  }
  const bytes = new Uint8Array(total);
  let desde = 0;
  for (const parte of partes) {
    bytes.set(parte, desde);
    desde += parte.byteLength;
  }
  return { ok: true, bytes };
}

/** Lee el cuerpo como JSON (UTF-8 válido) con tope de tamaño. */
export async function leerJson(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; valor: unknown } | { ok: false; status: 400 | 413 }> {
  const lectura = await leerCuerpoAcotado(request, maxBytes);
  if (!lectura.ok) return lectura;
  try {
    const texto = new TextDecoder('utf-8', { fatal: true }).decode(lectura.bytes);
    return { ok: true, valor: JSON.parse(texto) as unknown };
  } catch {
    return { ok: false, status: 400 };
  }
}

/** Lee un formulario (multipart o urlencoded) con tope de tamaño (primero los bytes acotados, después el parseo). */
export async function leerFormulario(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; formulario: FormData } | { ok: false; status: 400 | 413 }> {
  const lectura = await leerCuerpoAcotado(request, maxBytes);
  if (!lectura.ok) return lectura;
  try {
    const contentType = request.headers.get('content-type') ?? '';
    const formulario = await new Response(lectura.bytes, { headers: { 'content-type': contentType } }).formData();
    return { ok: true, formulario };
  } catch {
    return { ok: false, status: 400 };
  }
}

/**
 * `ctx.waitUntil` del Worker (Astro 7 + @astrojs/cloudflare lo expone en `locals.cfContext`).
 * Si no está (tests, otro runtime), devuelve undefined y quien llama espera la tarea.
 */
export function enSegundoPlanoDe(locals: unknown): ((tarea: Promise<unknown>) => void) | undefined {
  const contexto = (locals as { cfContext?: { waitUntil?: unknown } } | null | undefined)?.cfContext;
  const waitUntil = contexto?.waitUntil;
  if (typeof waitUntil !== 'function') return undefined;
  return (tarea) => {
    (waitUntil as (p: Promise<unknown>) => void).call(contexto, tarea);
  };
}
