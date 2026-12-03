/** Panel de búsqueda del header: sugerencias (misma búsqueda y precios que la tienda) y búsqueda en vivo. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import demo from '../../src/data/catalogo-demo.json';
import { MAX_CONSULTA, MIN_CONSULTA, limpiarConsulta, urlResultados, urlSugerencias } from '../../src/lib/buscador/consulta';
import { ESPERA_MS, crearBusquedaEnVivo, type EstadoBusqueda } from '../../src/lib/buscador/en-vivo';
import { buscar, filtrosDesdeUrl } from '../../src/lib/catalogo/consultas';
import { MAX_SUGERENCIAS, consultaParaSugerir, sugerencias } from '../../src/lib/catalogo/sugerencias';
import { CatalogoSchema } from '../../src/lib/catalogo/tipos';
import { formatearPrecio } from '../../src/lib/formato/moneda';
import { calcularPrecios } from '../../src/lib/precios/calcularPrecios';

const catalogo = CatalogoSchema.parse(demo);

describe('consulta', () => {
  it('recorta igual que ?q= en /buscar', () => {
    const larga = `  ${'a'.repeat(200)}  `;
    expect(limpiarConsulta(larga)).toBe(filtrosDesdeUrl(new URLSearchParams({ q: larga })).q);
    expect(limpiarConsulta(larga)).toHaveLength(MAX_CONSULTA);
  });

  it('arma las URLs escapando lo escrito', () => {
    expect(urlResultados(' calza & top ')).toBe('/buscar?q=calza+%26+top');
    expect(urlSugerencias('bordó')).toBe('/buscar/sugerencias?q=bord%C3%B3');
  });

  it('con menos letras que el mínimo no se sugiere nada', () => {
    expect(consultaParaSugerir('')).toBeNull();
    expect(consultaParaSugerir(` ${'a'.repeat(MIN_CONSULTA - 1)} `)).toBeNull();
    expect(consultaParaSugerir(' top ')).toBe('top');
  });
});

describe('sugerencias', () => {
  it('son los primeros resultados de /buscar, en el mismo orden, sin importar tildes ni plurales', () => {
    const r = sugerencias(catalogo, 'CALZAS');
    const todos = buscar(catalogo, 'calza');
    expect(todos.length).toBeGreaterThan(0);
    expect(r.total).toBe(todos.length);
    expect(r.items.map((i) => i.href)).toEqual(todos.slice(0, MAX_SUGERENCIAS).map((p) => `/producto/${p.slug}`));
    expect(r.hrefTodos).toBe('/buscar?q=CALZAS');
  });

  it('muestra como mucho 5, con el precio de lista de calcularPrecios, el tachado y la foto', () => {
    // "a" no es palabra vacía: coincide con muchos productos.
    const r = sugerencias(catalogo, 'ca');
    expect(r.total).toBeGreaterThan(MAX_SUGERENCIAS);
    expect(r.items).toHaveLength(MAX_SUGERENCIAS);
    expect(r.anuncio).toBe(`${r.total} resultados. Se muestran los primeros ${MAX_SUGERENCIAS}.`);
    const chaqueta = catalogo.productos.find((p) => p.slug.startsWith('chaqueta'))!;
    const [item] = sugerencias(catalogo, chaqueta.nombre).items;
    expect(item!.precio).toBe(formatearPrecio(calcularPrecios(chaqueta.precio_lista, catalogo.config).lista));
    expect(item!.precioAnterior).toBe(formatearPrecio(chaqueta.precio_anterior!));
    expect(item!.imagen?.path).toBeTruthy();
  });

  it('anuncia uno, ninguno y marca los agotados', () => {
    const uno = catalogo.productos[0]!;
    const solo = { ...catalogo, productos: [{ ...uno, variantes: uno.variantes.map((v) => ({ ...v, disponible: 0 })), imagenes: [] }] };
    const r = sugerencias(solo, uno.nombre);
    expect(r.anuncio).toBe('1 resultado.');
    expect(r.items[0]).toMatchObject({ agotado: true, imagen: null });
    expect(sugerencias(catalogo, 'zapatillas')).toMatchObject({ total: 0, items: [], anuncio: 'No encontramos productos para “zapatillas”.' });
  });
});

describe('búsqueda en vivo', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function armar() {
    const estados: EstadoBusqueda[] = [];
    const pedidos: { consulta: string; senal: AbortSignal; responder: (html: string) => void; fallar: () => void }[] = [];
    const busqueda = crearBusquedaEnVivo({
      mostrar: (e) => void estados.push(e),
      pedir: (consulta, senal) =>
        new Promise<string>((resolve, reject) => pedidos.push({ consulta, senal, responder: resolve, fallar: () => reject(new Error('sin red')) })),
    });
    const ultimo = () => estados.at(-1);
    return { busqueda, pedidos, estados, ultimo };
  }

  it('espera una pausa: pide una sola vez lo último escrito', async () => {
    const { busqueda, pedidos } = armar();
    for (const texto of ['t', 'to', 'top']) {
      busqueda.escribir(texto);
      await vi.advanceTimersByTimeAsync(ESPERA_MS - 50);
    }
    await vi.advanceTimersByTimeAsync(ESPERA_MS);
    expect(pedidos.map((p) => p.consulta)).toEqual(['top']);
  });

  it('cancela el pedido viejo y no pinta su respuesta', async () => {
    const { busqueda, pedidos, estados, ultimo } = armar();
    busqueda.escribir('top');
    await vi.advanceTimersByTimeAsync(ESPERA_MS);
    busqueda.escribir('calza');
    expect(pedidos[0]!.senal.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(ESPERA_MS);
    pedidos[1]!.responder('<calza>');
    pedidos[0]!.responder('<top>');
    await vi.advanceTimersByTimeAsync(0);
    expect(ultimo()).toEqual({ tipo: 'resultados', consulta: 'calza', html: '<calza>' });
    expect(estados.filter((e) => e.tipo === 'resultados')).toHaveLength(1);
  });

  it('recuerda lo ya pedido, vuelve al inicio con poco texto y se olvida al reiniciar', async () => {
    const { busqueda, pedidos, ultimo } = armar();
    busqueda.escribir('top');
    await vi.advanceTimersByTimeAsync(ESPERA_MS);
    pedidos[0]!.responder('<top>');
    await vi.advanceTimersByTimeAsync(0);
    busqueda.escribir('t');
    expect(ultimo()).toEqual({ tipo: 'inicio' });
    busqueda.escribir('top ');
    expect(ultimo()).toMatchObject({ tipo: 'resultados', html: '<top>' });
    expect(pedidos).toHaveLength(1);
    busqueda.reiniciar();
    busqueda.escribir('top');
    await vi.advanceTimersByTimeAsync(ESPERA_MS);
    expect(pedidos).toHaveLength(2);
  });

  it('si falla avisa, y la misma consulta se puede reintentar', async () => {
    const { busqueda, pedidos, ultimo } = armar();
    busqueda.escribir('top');
    await vi.advanceTimersByTimeAsync(ESPERA_MS);
    pedidos[0]!.fallar();
    await vi.advanceTimersByTimeAsync(0);
    expect(ultimo()).toEqual({ tipo: 'error', consulta: 'top' });
    busqueda.escribir('top');
    await vi.advanceTimersByTimeAsync(ESPERA_MS);
    expect(pedidos).toHaveLength(2);
  });
});
