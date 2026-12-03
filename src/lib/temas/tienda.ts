/**
 * El tema que se ve ahora en la tienda, ya resuelto (frases, cuotas, promos). Solo servidor: usa el mismo
 * cache que el catálogo.
 */
import { obtenerDatosTienda } from '../catalogo/fuente';
import { contextoTema, resolverTema, type TemaResuelto } from './resolver';

/** null = diseño normal (también si la base no responde: la tienda nunca se rompe por el tema). */
export async function temaVigente(): Promise<TemaResuelto | null> {
  try {
    const { catalogo, tema } = await obtenerDatosTienda();
    return resolverTema(tema, contextoTema(catalogo));
  } catch (error) {
    console.error(`tema de la tienda: ${error instanceof Error ? error.name : 'error'}`);
    return null;
  }
}
