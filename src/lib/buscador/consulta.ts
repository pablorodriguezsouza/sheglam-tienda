/**
 * Panel de búsqueda del header: lo que comparten el navegador y el servidor. Sin dependencias (no suma peso).
 */

/** Con menos letras se muestran los accesos rápidos y no se pide nada. */
export const MIN_CONSULTA = 2;
/** Igual que el tope de ?q= en /buscar (filtrosDesdeUrl): un test los compara. */
export const MAX_CONSULTA = 80;

export function limpiarConsulta(texto: string): string {
  return texto.trim().slice(0, MAX_CONSULTA);
}

export function urlResultados(consulta: string): string {
  return `/buscar?${new URLSearchParams({ q: limpiarConsulta(consulta) }).toString()}`;
}

export function urlSugerencias(consulta: string): string {
  return `/buscar/sugerencias?${new URLSearchParams({ q: limpiarConsulta(consulta) }).toString()}`;
}
