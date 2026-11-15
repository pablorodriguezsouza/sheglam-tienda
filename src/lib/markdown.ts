/**
 * Markdown MÍNIMO y seguro para textos que carga la admin (descripciones, guías, notas).
 * Seguro por construcción: primero se escapa TODO el HTML y recién después se aplican
 * unas pocas marcas. Los links solo aceptan http(s), mailto, tel y rutas internas.
 *
 * Soporta: párrafos, saltos de línea, **negrita**, *itálica* / _itálica_,
 * listas con "- " o "* ", y [texto](url).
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

function enLinea(texto: string): string {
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

export function markdownAHtml(md: string): string {
  const bloques = md.replace(/\r\n?/g, '\n').trim().split(/\n{2,}/);
  return bloques
    .filter((b) => b.trim().length > 0)
    .map((bloque) => {
      const lineas = bloque.split('\n');
      if (lineas.every((l) => /^\s*[-*]\s+/.test(l))) {
        return `<ul>${lineas.map((l) => `<li>${enLinea(l.replace(/^\s*[-*]\s+/, ''))}</li>`).join('')}</ul>`;
      }
      return `<p>${lineas.map(enLinea).join('<br>')}</p>`;
    })
    .join('');
}

/** Texto plano (para meta descriptions y JSON-LD). */
export function markdownATexto(md: string): string {
  return md
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_]{1,2}([^*_]+)[*_]{1,2}/g, '$1')
    .replace(/^\s*[-*]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}
