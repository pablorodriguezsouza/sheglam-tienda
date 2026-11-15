import { describe, expect, it } from 'vitest';
import demo from '../../src/data/catalogo-demo.json';
import { catalogoDesdeSeed } from '../../scripts/generar-datos-demo';

/** Reemplaza uuids y fechas por marcadores estables para comparar estructura y contenido. */
function normalizar(valor: unknown): unknown {
  const ids = new Map<string, string>();
  const reemplazar = (v: unknown): unknown => {
    if (typeof v === 'string') {
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v)) {
        if (!ids.has(v)) ids.set(v, `id-${ids.size}`);
        return ids.get(v);
      }
      if (/^\d{4}-\d{2}-\d{2}T/.test(v)) return '<fecha>';
      return v;
    }
    if (Array.isArray(v)) return v.map(reemplazar);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, reemplazar(x)]));
    return v;
  };
  return reemplazar(valor);
}

describe('catalogo_publico()', () => {
  it('src/data/catalogo-demo.json está sincronizado con el seed (correr `npm run datos-demo`)', async () => {
    const actual = await catalogoDesdeSeed();
    expect(normalizar(actual)).toEqual(normalizar(demo));
  });

  it('como anon no expone productos en borrador ni datos bancarios', async () => {
    const catalogo = await catalogoDesdeSeed();
    expect(catalogo.productos.map((p) => p.slug)).not.toContain('top-borrador');
    expect(JSON.stringify(catalogo)).not.toContain('datos_bancarios');
    expect(JSON.stringify(catalogo)).not.toContain('stock_reservado');
  });
});
