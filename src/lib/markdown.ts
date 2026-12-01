/**
 * Markdown MÍNIMO y seguro para textos que carga la admin (descripciones, guías, notas) y para las
 * páginas de contenido (src/content/paginas). Seguro por construcción: primero se escapa TODO el HTML
 * y recién después se aplican unas pocas marcas. Los links solo aceptan http(s), mailto, tel y rutas internas.
 *
 * Soporta: párrafos, saltos de línea, **negrita**, *itálica* / _itálica_,
 * listas con "- " o "* ", [texto](url) y títulos "## " / "### " (con `id` para anclas).
 */

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escaparHtml(texto: string): string {
  return texto.replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

function urlSegura(url: string): string | null {
  const limpia = url.trim();
  if (/^(https?:\/\/|mailto:|tel:)/i.test(limpia)) return limpia;
  if (/^\/(?!\/)/.test(limpia)) return limpia; // ruta interna, no "//dominio"
  return null;
}

/** Marcas en línea (negrita, itálica, links) sobre texto ya escapado. */
export function enLinea(texto: string): string {
  let html = escaparHtml(texto);
  // Links: el texto ya está escapado; la URL se valida y se re-escapa (sin comillas posibles).
  html = html.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, etiqueta: string, url: string) => {
    const desescapada = url.replace(/&(amp|lt|gt|quot|#39);/g, (_e, n: string) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[n] ?? '');
    const segura = urlSegura(desescapada);
    if (!segura) return etiqueta;
    const externa = /^https?:\/\//i.test(segura);
    return `<a href="${escaparHtml(segura)}"${externa ? ' rel="noopener nofollow" target="_blank"' : ''}>${etiqueta}</a>`;
  });
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, '$1<em>$2</em>');
  html = html.replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');
  return html;
}

/** Id para anclas: minúsculas, sin tildes, solo [a-z0-9-] (no puede contener HTML). */
export function idAncla(texto: string): string {
  const id = texto
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return id || 'seccion';
}

/** "## Título" o "### Título" (el h1 de la página no sale del Markdown). */
export const TITULO_MD = /^(#{2,3})\s+(.+?)\s*$/;

function bloqueTexto(lineas: readonly string[]): string {
  if (lineas.every((l) => /^\s*[-*]\s+/.test(l))) {
    return `<ul>${lineas.map((l) => `<li>${enLinea(l.replace(/^\s*[-*]\s+/, ''))}</li>`).join('')}</ul>`;
  }
  return `<p>${lineas.map(enLinea).join('<br>')}</p>`;
}

/** Genera ids únicos dentro de un mismo documento ("talles", "talles-2"…). */
export function generadorIds(): (texto: string) => string {
  const usados = new Map<string, number>();
  return (texto) => {
    const base = idAncla(texto);
    const n = (usados.get(base) ?? 0) + 1;
    usados.set(base, n);
    return n === 1 ? base : `${base}-${String(n)}`;
  };
}

export function markdownAHtml(md: string, idUnico: (texto: string) => string = generadorIds()): string {
  const bloques = md.replace(/\r\n?/g, '\n').trim().split(/\n{2,}/);
  const html: string[] = [];
  for (const bloque of bloques) {
    if (bloque.trim().length === 0) continue;
    // Un título puede ir pegado a su texto (sin línea en blanco): corta el bloque.
    let pendientes: string[] = [];
    const volcar = () => {
      if (pendientes.length > 0) html.push(bloqueTexto(pendientes));
      pendientes = [];
    };
    for (const linea of bloque.split('\n')) {
      const titulo = TITULO_MD.exec(linea);
      if (titulo) {
        volcar();
        const nivel = String(titulo[1]!.length);
        const texto = titulo[2]!;
        html.push(`<h${nivel} id="${idUnico(texto)}">${enLinea(texto)}</h${nivel}>`);
      } else pendientes.push(linea);
    }
    volcar();
  }
  return html.join('');
}

/** Texto plano (para meta descriptions y JSON-LD). */
export function markdownATexto(md: string): string {
  return md
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_]{1,2}([^*_]+)[*_]{1,2}/g, '$1')
    .replace(/^\s*[-*]\s+/gm, '')
    .replace(/^#{2,3}\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}
