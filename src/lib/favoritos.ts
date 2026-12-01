/**
 * Favoritos: SOLO ids de producto (uuid) en el localStorage de este navegador, sin datos personales y sin
 * cuenta. Es almacenamiento necesario para la función que pidió la clienta (no requiere aviso de cookies).
 * Todo acceso al almacenamiento va con try/catch: en modo privado o con el almacenamiento bloqueado,
 * simplemente no se guarda nada. Sin dependencias del DOM (tests/unit/favoritos.test.ts).
 */

export const CLAVE_FAVORITOS = 'sg-favoritos';
/** Tope de favoritos guardados (los más viejos se descartan). */
export const MAX_FAVORITOS = 100;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Almacen = Pick<Storage, 'getItem' | 'setItem'>;

export function esIdProducto(valor: unknown): valor is string {
  return typeof valor === 'string' && UUID.test(valor);
}

/**
 * Lo que venga (JSON de otra versión, algo editado a mano) → lista de uuids en minúsculas, sin repetir, en el
 * orden guardado y con los más NUEVOS al final (se recorta por el principio).
 */
export function sanearIds(valor: unknown): string[] {
  if (!Array.isArray(valor)) return [];
  const vistos = new Set<string>();
  for (const v of valor) {
    if (typeof v !== 'string') continue;
    const id = v.trim().toLowerCase();
    if (UUID.test(id)) vistos.add(id);
  }
  return [...vistos].slice(-MAX_FAVORITOS);
}

export function leerFavoritos(almacen: Almacen | null): string[] {
  try {
    const texto = almacen?.getItem(CLAVE_FAVORITOS);
    return texto ? sanearIds(JSON.parse(texto) as unknown) : [];
  } catch {
    return [];
  }
}

/** true si se pudo guardar. */
export function guardarFavoritos(almacen: Almacen | null, ids: readonly string[]): boolean {
  try {
    if (!almacen) return false;
    almacen.setItem(CLAVE_FAVORITOS, JSON.stringify(sanearIds(ids)));
    return true;
  } catch {
    return false;
  }
}

/** Agrega o saca un producto (un id inválido no cambia nada). */
export function alternarFavorito(ids: readonly string[], id: string): { ids: string[]; agregado: boolean } {
  const limpio = id.trim().toLowerCase();
  if (!UUID.test(limpio)) return { ids: sanearIds(ids), agregado: false };
  const actuales = sanearIds(ids);
  if (actuales.includes(limpio)) return { ids: actuales.filter((x) => x !== limpio), agregado: false };
  return { ids: sanearIds([...actuales, limpio]), agregado: true };
}

/** "?ids=a,b,c" → ids válidos (hasta MAX_FAVORITOS). */
export function idsDesdeParametro(texto: string | null): string[] {
  if (!texto || texto.length > MAX_FAVORITOS * 40) return [];
  return sanearIds(texto.split(','));
}
