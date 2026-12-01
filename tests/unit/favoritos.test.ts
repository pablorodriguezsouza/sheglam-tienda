/** Favoritos en localStorage: solo uuids saneados, con try/catch (src/lib/favoritos.ts). */
import { describe, expect, it } from 'vitest';
import { CLAVE_FAVORITOS, MAX_FAVORITOS, alternarFavorito, guardarFavoritos, idsDesdeParametro, leerFavoritos, sanearIds } from '../../src/lib/favoritos';

const A = '3f0b6a7e-4c1d-4e2f-9a8b-1c2d3e4f5a6b';
const B = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

function almacen(inicial: Record<string, string> = {}) {
  const datos = new Map(Object.entries(inicial));
  return { getItem: (k: string) => datos.get(k) ?? null, setItem: (k: string, v: string) => void datos.set(k, v), datos };
}

describe('favoritos', () => {
  it('sanea: solo uuids, en minúsculas, sin repetir; descarta lo demás', () => {
    expect(sanearIds([A, A.toUpperCase(), ` ${B} `, 'x', 42, null, '<script>', { id: A }])).toEqual([A, B]);
    expect(sanearIds('no es una lista')).toEqual([]);
    expect(sanearIds(Array.from({ length: MAX_FAVORITOS + 5 }, (_, i) => uuid(i)))).toHaveLength(MAX_FAVORITOS);
    // Se quedan los más nuevos (al final).
    expect(sanearIds(Array.from({ length: MAX_FAVORITOS + 1 }, (_, i) => uuid(i)))[0]).toBe(uuid(1));
  });

  it('agrega y saca; un id inválido no cambia nada', () => {
    expect(alternarFavorito([], A)).toEqual({ ids: [A], agregado: true });
    expect(alternarFavorito([A, B], A.toUpperCase())).toEqual({ ids: [B], agregado: false });
    expect(alternarFavorito([A], 'inventado')).toEqual({ ids: [A], agregado: false });
  });

  it('lee y guarda con try/catch (JSON roto, almacenamiento bloqueado o sin almacenamiento)', () => {
    const a = almacen();
    expect(guardarFavoritos(a, [A, 'x', B])).toBe(true);
    expect(a.datos.get(CLAVE_FAVORITOS)).toBe(JSON.stringify([A, B]));
    expect(leerFavoritos(a)).toEqual([A, B]);
    expect(leerFavoritos(almacen({ [CLAVE_FAVORITOS]: '{roto' }))).toEqual([]);
    expect(leerFavoritos(almacen({ [CLAVE_FAVORITOS]: JSON.stringify({ a: 1 }) }))).toEqual([]);
    const bloqueado = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('QuotaExceededError');
      },
    };
    expect(leerFavoritos(bloqueado)).toEqual([]);
    expect(guardarFavoritos(bloqueado, [A])).toBe(false);
    expect(leerFavoritos(null)).toEqual([]);
    expect(guardarFavoritos(null, [A])).toBe(false);
  });

  it('?ids= de /favoritos/tarjetas', () => {
    expect(idsDesdeParametro(`${A},${B},x`)).toEqual([A, B]);
    expect(idsDesdeParametro(null)).toEqual([]);
    expect(idsDesdeParametro('x'.repeat(MAX_FAVORITOS * 40 + 1))).toEqual([]);
  });
});
