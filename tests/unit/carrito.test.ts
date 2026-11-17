import { beforeEach, describe, expect, it } from 'vitest';
import demo from '../../src/data/catalogo-demo.json';
import { CatalogoSchema } from '../../src/lib/catalogo/tipos';
import { datosCarrito } from '../../src/lib/carrito/datos';
import {
  $cantidadTotal,
  $carrito,
  MAX_LINEAS,
  MAX_POR_LINEA,
  MAX_UNIDADES,
  agregar,
  cambiarCantidad,
  quitar,
  reemplazarVariante,
  sanear,
  vaciar,
} from '../../src/stores/carrito';

const catalogo = CatalogoSchema.parse(demo);
const top = catalogo.productos.find((p) => p.slug === 'top-cruzado')!;
const largas = catalogo.productos.find((p) => p.slug === 'calza-scrunch')!;
const [v1, v2] = top.variantes;
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('store del carrito', () => {
  beforeEach(() => vaciar());

  it('agrega, suma la misma variante y respeta el máximo por línea', () => {
    agregar(v1!.id);
    agregar(v1!.id, 2);
    agregar(v2!.id);
    expect($carrito.get()).toEqual([
      { varianteId: v1!.id, cantidad: 3 },
      { varianteId: v2!.id, cantidad: 1 },
    ]);
    expect($cantidadTotal.get()).toBe(4);
    agregar(v1!.id, 50);
    expect($carrito.get()[0]!.cantidad).toBe(MAX_POR_LINEA);
  });

  it('cambia cantidad, quita con 0 y quita directo', () => {
    agregar(v1!.id);
    cambiarCantidad(v1!.id, 4);
    expect($carrito.get()[0]!.cantidad).toBe(4);
    cambiarCantidad(v1!.id, 0);
    expect($carrito.get()).toEqual([]);
    agregar(v2!.id);
    quitar(v2!.id);
    expect($carrito.get()).toEqual([]);
  });

  it('cambiar de talle mantiene el lugar y suma si ya estaba', () => {
    agregar(v1!.id, 2);
    agregar(ID(9));
    reemplazarVariante(v1!.id, v2!.id);
    expect($carrito.get().map((i) => i.varianteId)).toEqual([v2!.id, ID(9)]);
    agregar(v1!.id);
    reemplazarVariante(v1!.id, v2!.id);
    expect($carrito.get()).toEqual([
      { varianteId: v2!.id, cantidad: 3 },
      { varianteId: ID(9), cantidad: 1 },
    ]);
  });

  it('sanea datos corruptos o manipulados del storage', () => {
    expect(sanear('basura')).toEqual([]);
    expect(
      sanear([
        { varianteId: ID(1), cantidad: 2 },
        { varianteId: 'no-uuid', cantidad: 1 },
        { varianteId: ID(2), cantidad: -3 },
        { varianteId: ID(3), cantidad: 1.5 },
        { varianteId: ID(1), cantidad: 99 },
        null,
        { varianteId: ID(4), cantidad: '2' },
      ]),
    ).toEqual([{ varianteId: ID(1), cantidad: MAX_POR_LINEA }]);
    expect(sanear(Array.from({ length: 40 }, (_, i) => ({ varianteId: ID(i + 1), cantidad: 1 })))).toHaveLength(MAX_LINEAS);
  });

  it('A1: mismos topes que el servidor (10 por variante, 20 por pedido)', () => {
    expect([MAX_POR_LINEA, MAX_UNIDADES, MAX_LINEAS]).toEqual([10, 20, 20]);
    // Lo que se pasa del total se recorta en la última línea y lo que sigue no entra.
    expect(
      sanear([
        { varianteId: ID(1), cantidad: 10 },
        { varianteId: ID(2), cantidad: 8 },
        { varianteId: ID(3), cantidad: 5 },
        { varianteId: ID(4), cantidad: 1 },
      ]),
    ).toEqual([
      { varianteId: ID(1), cantidad: 10 },
      { varianteId: ID(2), cantidad: 8 },
      { varianteId: ID(3), cantidad: 2 },
    ]);
    agregar(ID(1), 10);
    agregar(ID(2), 10);
    agregar(ID(3)); // ya hay 20: no entra
    expect($cantidadTotal.get()).toBe(20);
    expect($carrito.get().map((i) => i.varianteId)).toEqual([ID(1), ID(2)]);
    // Subir una línea no puede pasar el total; bajarla sí deja lugar.
    cambiarCantidad(ID(2), 9);
    cambiarCantidad(ID(1), 10);
    expect($cantidadTotal.get()).toBe(19);
    cambiarCantidad(ID(2), 10);
    expect($carrito.get()).toEqual([
      { varianteId: ID(1), cantidad: 10 },
      { varianteId: ID(2), cantidad: 10 },
    ]);
  });
});

describe('datosCarrito', () => {
  it('arma líneas con categorías ancestras, imagen del color y talles del mismo color', () => {
    const variante = largas.variantes.find((v) => v.color === 'Bordó')!;
    const { lineas, promos, config } = datosCarrito(catalogo, [variante.id, ID(77)]);
    expect(lineas).toHaveLength(1); // la inexistente se descarta
    const linea = lineas[0]!;
    const calzas = catalogo.categorias.find((c) => c.slug === 'calzas' && !c.parent_id)!;
    expect(linea.categoriaIds).toContain(calzas.id);
    expect(linea.categoriaIds).toHaveLength(2);
    expect(linea.imagen?.src).toContain('-2-a.svg'); // segunda paleta = Bordó
    expect(linea.talles.map((t) => t.talle)).toEqual(['S', 'M', 'L', 'XL']);
    expect(linea.talles.every((t) => largas.variantes.find((v) => v.id === t.varianteId)?.color === 'Bordó')).toBe(true);
    expect(promos).toHaveLength(2);
    expect(config.cuotas_sin_interes_max).toBe(6);
    expect(Object.keys(config)).not.toContain('whatsapp');
  });
});
