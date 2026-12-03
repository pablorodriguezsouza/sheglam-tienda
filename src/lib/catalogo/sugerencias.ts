/**
 * Resultados cortos del panel de búsqueda: la MISMA búsqueda y el mismo orden que /buscar, y el mismo precio
 * que las tarjetas (calcularPrecios). Puro (tests/unit/buscador.test.ts).
 */
import { MIN_CONSULTA, limpiarConsulta, urlResultados } from '../buscador/consulta';
import { formatearPrecio } from '../formato/moneda';
import { calcularPrecios } from '../precios/calcularPrecios';
import { buscar, coloresDe, estaAgotado, imagenesDeColor } from './consultas';
import type { Catalogo, Imagen } from './tipos';

export const MAX_SUGERENCIAS = 5;

export interface Sugerencia {
  nombre: string;
  href: string;
  imagen: Imagen | null;
  precio: string;
  precioAnterior: string | null;
  agotado: boolean;
}

export interface Sugerencias {
  consulta: string;
  total: number;
  items: Sugerencia[];
  hrefTodos: string;
  /** Lo que se anuncia a los lectores de pantalla. */
  anuncio: string;
}

export function sugerencias(catalogo: Catalogo, consulta: string): Sugerencias {
  const q = limpiarConsulta(consulta);
  const encontrados = buscar(catalogo, q);
  const items = encontrados.slice(0, MAX_SUGERENCIAS).map((p): Sugerencia => {
    const { lista } = calcularPrecios(p.precio_lista, catalogo.config);
    return {
      nombre: p.nombre,
      href: `/producto/${p.slug}`,
      imagen: imagenesDeColor(p, coloresDe(p)[0]?.nombre ?? null)[0] ?? null,
      precio: formatearPrecio(lista),
      precioAnterior: p.precio_anterior && p.precio_anterior > lista ? formatearPrecio(p.precio_anterior) : null,
      agotado: estaAgotado(p),
    };
  });
  const total = encontrados.length;
  const anuncio =
    total === 0
      ? `No encontramos productos para “${q}”.`
      : total > items.length
        ? `${total} resultados. Se muestran los primeros ${items.length}.`
        : total === 1
          ? '1 resultado.'
          : `${total} resultados.`;
  return { consulta: q, total, items, hrefTodos: urlResultados(q), anuncio };
}

/** null = consulta demasiado corta: ni se mira el catálogo. */
export function consultaParaSugerir(q: string): string | null {
  const limpia = limpiarConsulta(q);
  return limpia.length < MIN_CONSULTA ? null : limpia;
}
