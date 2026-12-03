/**
 * Lectura de tema_publico() que nunca falla: la tienda no se puede romper por un tema.
 *   - La base todavía no tiene la migración (PostgREST: la función no existe) → diseño normal.
 *   - Cualquier otro error (red, timeout) → se queda con lo último que se leyó (sin eso, diseño normal): un
 *     corte no hace parpadear el diseño.
 * Sin dependencias de Astro (tests/unit/temas.test.ts); la usa src/lib/catalogo/fuente.ts.
 */
import { leerTemaPublico, type TemaPublico } from './resolver';

/** PostgREST: no encontró la función (todavía no se aplicó 20261202000001_temas.sql). */
const FUNCION_INEXISTENTE = 'PGRST202';

export async function cargarTemaPublico(
  pedir: () => PromiseLike<{ data: unknown; error: { code?: string } | null }>,
  anterior: TemaPublico | null,
): Promise<TemaPublico | null> {
  try {
    const { data, error } = await pedir();
    if (!error) return leerTemaPublico(data);
    if (error.code === FUNCION_INEXISTENTE) return null;
    console.error(`tema de la tienda: tema_publico falló (${String(error.code)})`);
  } catch (error) {
    console.error(`tema de la tienda: ${error instanceof Error ? error.name : 'error'}`);
  }
  return anterior;
}
