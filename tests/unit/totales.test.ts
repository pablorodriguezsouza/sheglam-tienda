import { describe, expect, it } from 'vitest';
import type {
  CuponTotales,
  EntradaTotales,
  LineaTotales,
  MetodoPago,
  PromoTotales,
  Totales,
} from '../../src/lib/checkout/contrato';
import { aplicarDescuento } from '../../src/lib/precios/calcularPrecios';
import {
  MAX_UNIDADES,
  MOTIVO_CUPON_CARRITO_VACIO,
  MOTIVO_CUPON_NO_COMBINABLE,
  MOTIVO_CUPON_SIN_BASE,
  calcularTotales,
} from '../../src/lib/precios/totales';
import type { ConfigPrecios } from '../../src/lib/precios/tipos';

/** MP al instante (5,99 + 2,49) × 1,22 = 10,3456% → 10% para transferencia y efectivo. */
const CONFIG: ConfigPrecios = {
  mp_comision_pct: 5.99,
  mp_cuotas_sin_interes_pct: 2.49,
  iva_pct: 22,
  cuotas_sin_interes_max: 6,
  descuento_transferencia_pct_override: null,
  descuento_efectivo_pct: null,
};

const TOPS = 'cat-tops';
const CALZAS = 'cat-calzas';
const LARGAS = 'cat-calzas-largas';
const DROP = 'col-drop';

function top(varianteId: string, precioLista: number, cantidad = 1): LineaTotales {
  return {
    varianteId,
    productoId: `prod-${varianteId}`,
    categoriaIds: [TOPS],
    coleccionIds: [],
    precioLista,
    cantidad,
  };
}

function calza(varianteId: string, precioLista: number, cantidad = 1): LineaTotales {
  return {
    varianteId,
    productoId: `prod-${varianteId}`,
    categoriaIds: [LARGAS, CALZAS],
    coleccionIds: [],
    precioLista,
    cantidad,
  };
}

const PROMO_2_TOPS: PromoTotales = {
  id: 'promo-tops',
  nombre: '2 tops x $ 1.250',
  tipo: 'n_por_precio',
  cantidad: 2,
  precio: 1250,
  porcentaje: null,
  prioridad: 1,
  aplica_descuento_metodo: true,
  productos: [],
  categorias: [TOPS],
  colecciones: [],
};

function promoPct(porcentaje: number, cambios: Partial<PromoTotales> = {}): PromoTotales {
  return {
    id: 'promo-pct',
    nombre: `−${String(porcentaje)}% calzas`,
    tipo: 'porcentaje',
    cantidad: null,
    precio: null,
    porcentaje,
    prioridad: 0,
    aplica_descuento_metodo: true,
    productos: [],
    categorias: [CALZAS],
    colecciones: [],
    ...cambios,
  };
}

function cupon(cambios: Partial<CuponTotales> = {}): CuponTotales {
  return {
    codigo: 'BIENVENIDA10',
    tipo: 'porcentaje',
    valor: 10,
    minimo_compra: 0,
    combinable_con_promos: true,
    ...cambios,
  };
}

function entrada(cambios: Partial<EntradaTotales> = {}): EntradaTotales {
  return {
    lineas: [],
    promos: [],
    cupon: null,
    envio: null,
    metodoPago: null,
    config: CONFIG,
    envioGratisUmbral: null,
    ...cambios,
  };
}

/** La fórmula del contrato (y del CHECK orders_total_cuadra). */
function cuadra(t: Totales): boolean {
  return t.total === t.subtotal - t.descuentoPromos - t.descuentoCupon - t.descuentoMetodoPago + t.costoEnvio;
}

describe('subtotal y método de pago sin promos', () => {
  it('suma precio de lista × cantidad y, sin método, no descuenta nada', () => {
    const t = calcularTotales(entrada({ lineas: [calza('c1', 1490, 2), top('t1', 890)] }));
    expect(t).toMatchObject({
      subtotal: 3870,
      descuentoPromos: 0,
      promosAplicadas: [],
      descuentoCupon: 0,
      cupon: null,
      descuentoMetodoPago: 0,
      descuentoMetodoPagoPct: 0,
      costoEnvio: 0,
      envioGratis: false,
      faltaParaEnvioGratis: null,
      total: 3870,
      ahorroTotal: 0,
    });
  });

  it('transferencia descuenta el 10% redondeando el precio final hacia abajo', () => {
    const t = calcularTotales(entrada({ lineas: [calza('c1', 1490)], metodoPago: 'transferencia' }));
    // 1490 × 0,9 = 1341
    expect(t.descuentoMetodoPago).toBe(149);
    expect(t.descuentoMetodoPagoPct).toBe(10);
    expect(t.total).toBe(1341);
  });

  it('Mercado Pago no tiene descuento', () => {
    const t = calcularTotales(entrada({ lineas: [calza('c1', 1490)], metodoPago: 'mercadopago' }));
    expect(t.descuentoMetodoPago).toBe(0);
    expect(t.total).toBe(1490);
  });

  it('transferencia y efectivo con % distintos', () => {
    const config = { ...CONFIG, descuento_transferencia_pct_override: 10, descuento_efectivo_pct: 15 };
    const lineas = [calza('c1', 1490)];
    const transferencia = calcularTotales(entrada({ lineas, config, metodoPago: 'transferencia' }));
    const efectivo = calcularTotales(entrada({ lineas, config, metodoPago: 'efectivo' }));
    expect(transferencia.descuentoMetodoPago).toBe(149);
    // 1490 × 0,85 = 1266,5 → 1266
    expect(efectivo.descuentoMetodoPago).toBe(224);
    expect(efectivo.descuentoMetodoPagoPct).toBe(15);
    expect(efectivo.totalPorMetodo).toEqual({ mercadopago: 1490, transferencia: 1341, efectivo: 1266 });
  });

  it('0% de descuento (override en 0): transferencia paga lo mismo que tarjeta', () => {
    const config = { ...CONFIG, descuento_transferencia_pct_override: 0 };
    const t = calcularTotales(entrada({ lineas: [calza('c1', 1490)], config, metodoPago: 'transferencia' }));
    expect(t.descuentoMetodoPago).toBe(0);
    expect(t.descuentoMetodoPagoPct).toBe(0);
    expect(t.totalPorMetodo).toEqual({ mercadopago: 1490, transferencia: 1490, efectivo: 1490 });
  });

  it('el descuento por método nunca se aplica sobre el envío', () => {
    const t = calcularTotales(
      entrada({
        lineas: [calza('c1', 1490)],
        metodoPago: 'transferencia',
        envio: { metodo: 'entrega_montevideo', costo: 250 },
      }),
    );
    expect(t.descuentoMetodoPago).toBe(149);
    expect(t.costoEnvio).toBe(250);
    expect(t.total).toBe(1341 + 250);
  });

  it('totalPorMetodo tiene los tres métodos con las mismas promos, cupón y envío', () => {
    const t = calcularTotales(
      entrada({
        lineas: [top('t1', 890), top('t2', 790), calza('c1', 1490)],
        promos: [PROMO_2_TOPS],
        cupon: cupon({ tipo: 'monto_fijo', valor: 200 }),
        envio: { metodo: 'entrega_montevideo', costo: 250 },
        metodoPago: null,
      }),
    );
    // 1250 + 1490 − 200 = 2540 de productos; 10% → 2286.
    expect(t.totalPorMetodo).toEqual({ mercadopago: 2540 + 250, transferencia: 2286 + 250, efectivo: 2286 + 250 });
    expect(t.total).toBe(t.totalPorMetodo.mercadopago);
  });
});

describe('promo n_por_precio ("2 tops x $ 1.250")', () => {
  it('con 2 tops de distinto precio: el par paga $ 1.250', () => {
    const t = calcularTotales(entrada({ lineas: [top('t1', 890), top('t2', 790)], promos: [PROMO_2_TOPS] }));
    expect(t.subtotal).toBe(1680);
    expect(t.descuentoPromos).toBe(430);
    expect(t.promosAplicadas).toEqual([{ id: 'promo-tops', nombre: '2 tops x $ 1.250', ahorro: 430, unidades: 2 }]);
    expect(t.total).toBe(1250);
  });

  it('con 3 tops: entran los 2 más caros y el tercero va a precio de lista', () => {
    const t = calcularTotales(
      entrada({ lineas: [top('t-barato', 790), top('t-caro', 950), top('t-medio', 890)], promos: [PROMO_2_TOPS] }),
    );
    // (950 + 890) → 1250: ahorro 590. 790 a precio de lista.
    expect(t.subtotal).toBe(2630);
    expect(t.descuentoPromos).toBe(590);
    expect(t.promosAplicadas[0]).toMatchObject({ ahorro: 590, unidades: 2 });
    expect(t.total).toBe(1250 + 790);
  });

  it('con 4 tops: dos grupos', () => {
    const t = calcularTotales(
      entrada({ lineas: [top('t1', 950), top('t2', 890), top('t3', 790, 2)], promos: [PROMO_2_TOPS] }),
    );
    // (950 + 890) → 1250 = 590; (790 + 790) → 1250 = 330.
    expect(t.descuentoPromos).toBe(920);
    expect(t.promosAplicadas[0]).toMatchObject({ ahorro: 920, unidades: 4 });
    expect(t.total).toBe(2500);
  });

  it('una promo que no conviene no se aplica (nunca encarece)', () => {
    const t = calcularTotales(entrada({ lineas: [top('t1', 600), top('t2', 500)], promos: [PROMO_2_TOPS] }));
    expect(t.descuentoPromos).toBe(0);
    expect(t.promosAplicadas).toEqual([]);
    expect(t.total).toBe(1100);
  });

  it('justo igual a la suma tampoco se aplica', () => {
    const t = calcularTotales(entrada({ lineas: [top('t1', 650), top('t2', 600)], promos: [PROMO_2_TOPS] }));
    expect(t.promosAplicadas).toEqual([]);
  });

  it('aplica el primer grupo y deja a precio de lista el grupo que no conviene', () => {
    const t = calcularTotales(
      entrada({ lineas: [top('a', 900), top('b', 800), top('c', 400), top('d', 300)], promos: [PROMO_2_TOPS] }),
    );
    expect(t.descuentoPromos).toBe(450);
    expect(t.promosAplicadas[0]).toMatchObject({ unidades: 2 });
    expect(t.total).toBe(1250 + 700);
  });

  it('se puede apuntar por producto o por colección, y por categoría ancestra', () => {
    const lineaDrop: LineaTotales = { ...top('d1', 990), categoriaIds: ['otra'], coleccionIds: [DROP] };
    const porProducto = { ...PROMO_2_TOPS, categorias: [], productos: ['prod-t1'] };
    expect(calcularTotales(entrada({ lineas: [top('t1', 890, 2)], promos: [porProducto] })).descuentoPromos).toBe(530);
    const porColeccion = { ...PROMO_2_TOPS, categorias: [], colecciones: [DROP] };
    expect(
      calcularTotales(entrada({ lineas: [lineaDrop, { ...lineaDrop, varianteId: 'd2' }], promos: [porColeccion] }))
        .descuentoPromos,
    ).toBe(730);
    const porAncestra = { ...PROMO_2_TOPS, categorias: [CALZAS] };
    expect(calcularTotales(entrada({ lineas: [calza('c1', 1490, 2)], promos: [porAncestra] })).descuentoPromos).toBe(
      1730,
    );
    const ajena = { ...PROMO_2_TOPS, categorias: ['nada'] };
    expect(calcularTotales(entrada({ lineas: [top('t1', 890, 2)], promos: [ajena] })).promosAplicadas).toEqual([]);
  });

  it('el empate de precio se desempata por varianteId (resultado independiente del orden del carrito)', () => {
    // Tres tops de $ 900: entran los de varianteId 'a' y 'b'; la promo exclusiva de 'c' queda libre para 'c'.
    const soloC: PromoTotales = { ...promoPct(50), id: 'promo-c', categorias: [], productos: ['prod-c'], prioridad: 0 };
    const lineas = [top('c', 900), top('b', 900), top('a', 900)];
    const t = calcularTotales(entrada({ lineas, promos: [soloC, PROMO_2_TOPS] }));
    expect(t.promosAplicadas.map((p) => [p.id, p.unidades])).toEqual([
      ['promo-tops', 2],
      ['promo-c', 1],
    ]);
    expect(calcularTotales(entrada({ lineas: [...lineas].reverse(), promos: [PROMO_2_TOPS, soloC] }))).toEqual(t);
  });

  it('dos líneas de la misma variante se tratan como unidades iguales', () => {
    const t = calcularTotales(entrada({ lineas: [top('t1', 890), top('t1', 890)], promos: [PROMO_2_TOPS] }));
    expect(t.promosAplicadas[0]).toMatchObject({ unidades: 2, ahorro: 530 });
  });
});

describe('promo porcentaje', () => {
  it('aplica el % unidad por unidad con aritmética exacta', () => {
    const t = calcularTotales(entrada({ lineas: [calza('c1', 1490, 2)], promos: [promoPct(15)] }));
    // 1490 × 0,85 = 1266,5 → 1266 por unidad.
    expect(t.descuentoPromos).toBe(448);
    expect(t.promosAplicadas).toEqual([{ id: 'promo-pct', nombre: '−15% calzas', ahorro: 448, unidades: 2 }]);
  });

  it('acepta % con decimales', () => {
    const t = calcularTotales(entrada({ lineas: [calza('c1', 1490)], promos: [promoPct(12.5)] }));
    // 1490 × 0,875 = 1303,75 → 1303
    expect(t.descuentoPromos).toBe(187);
  });

  it('no toca unidades que no son elegibles', () => {
    const t = calcularTotales(entrada({ lineas: [top('t1', 890)], promos: [promoPct(15)] }));
    expect(t.promosAplicadas).toEqual([]);
  });
});

describe('varias promos', () => {
  const PROMO_TOP_CRUZADO: PromoTotales = {
    ...promoPct(20),
    id: 'promo-cruzado',
    nombre: '−20% top cruzado',
    categorias: [],
    productos: ['prod-cruzado'],
    prioridad: 2,
  };
  const lineas = [top('cruzado', 890, 2), top('basico', 790)];

  it('la de mayor prioridad elige primero y cada unidad entra en una sola promo', () => {
    const t = calcularTotales(entrada({ lineas, promos: [PROMO_2_TOPS, PROMO_TOP_CRUZADO] }));
    // −20%: 890 → 712 (×2 = 356 de ahorro). Al 2x le queda solo el básico: no arma grupo.
    expect(t.promosAplicadas).toEqual([{ id: 'promo-cruzado', nombre: '−20% top cruzado', ahorro: 356, unidades: 2 }]);
    expect(t.descuentoPromos).toBe(356);
  });

  it('con la prioridad al revés, gana el 2x', () => {
    const t = calcularTotales(entrada({ lineas, promos: [PROMO_2_TOPS, { ...PROMO_TOP_CRUZADO, prioridad: 0 }] }));
    // (890 + 890) → 1250 = 530; el −20% ya no tiene unidades libres de su producto.
    expect(t.promosAplicadas).toEqual([{ id: 'promo-tops', nombre: '2 tops x $ 1.250', ahorro: 530, unidades: 2 }]);
  });

  it('con la misma prioridad, desempata por id', () => {
    const a = { ...PROMO_TOP_CRUZADO, id: 'a', prioridad: 1 };
    const z = { ...PROMO_2_TOPS, id: 'z', prioridad: 1 };
    expect(calcularTotales(entrada({ lineas, promos: [z, a] })).promosAplicadas.map((p) => p.id)).toEqual(['a']);
    const a2 = { ...PROMO_2_TOPS, id: 'a', prioridad: 1 };
    const z2 = { ...PROMO_TOP_CRUZADO, id: 'z', prioridad: 1 };
    expect(calcularTotales(entrada({ lineas, promos: [z2, a2] })).promosAplicadas.map((p) => p.id)).toEqual(['a']);
  });
});

describe('cupón', () => {
  const lineas = [top('t1', 890), top('t2', 790), calza('c1', 1490)];

  it('porcentaje combinable: base = todo después de promos', () => {
    const t = calcularTotales(entrada({ lineas, promos: [PROMO_2_TOPS], cupon: cupon() }));
    // 1250 + 1490 = 2740; −10% = 2466 → descuento 274
    expect(t.descuentoCupon).toBe(274);
    expect(t.cupon).toEqual({ codigo: 'BIENVENIDA10', aplicado: true, motivo: null });
    expect(t.total).toBe(2466);
  });

  it('porcentaje NO combinable: base = solo unidades sin promo', () => {
    const t = calcularTotales(
      entrada({ lineas, promos: [PROMO_2_TOPS], cupon: cupon({ combinable_con_promos: false }) }),
    );
    expect(t.descuentoCupon).toBe(149);
    expect(t.total).toBe(1250 + 1490 - 149);
  });

  it('no combinable y todo el carrito en promo → no se aplica, con motivo', () => {
    const t = calcularTotales(
      entrada({
        lineas: [top('t1', 890), top('t2', 790)],
        promos: [PROMO_2_TOPS],
        cupon: cupon({ combinable_con_promos: false }),
      }),
    );
    expect(t.cupon).toEqual({ codigo: 'BIENVENIDA10', aplicado: false, motivo: MOTIVO_CUPON_NO_COMBINABLE });
    expect(t.descuentoCupon).toBe(0);
  });

  it('carrito vacío → no se aplica', () => {
    const t = calcularTotales(entrada({ cupon: cupon({ combinable_con_promos: false }) }));
    expect(t.cupon).toEqual({ codigo: 'BIENVENIDA10', aplicado: false, motivo: MOTIVO_CUPON_CARRITO_VACIO });
    expect(t.total).toBe(0);
  });

  it('combinable pero las promos dejaron el carrito en $ 0 → no se aplica', () => {
    const casiGratis = { ...promoPct(99), categorias: [TOPS] };
    const t = calcularTotales(entrada({ lineas: [top('t1', 1)], promos: [casiGratis], cupon: cupon() }));
    expect(t.subtotal).toBe(1);
    expect(t.descuentoPromos).toBe(1);
    expect(t.cupon).toEqual({ codigo: 'BIENVENIDA10', aplicado: false, motivo: MOTIVO_CUPON_SIN_BASE });
  });

  it('compra mínima: se mide sobre subtotal − promos', () => {
    // subtotal 3170, con promo 2740.
    const noLlega = calcularTotales(entrada({ lineas, promos: [PROMO_2_TOPS], cupon: cupon({ minimo_compra: 3000 }) }));
    expect(noLlega.cupon).toEqual({
      codigo: 'BIENVENIDA10',
      aplicado: false,
      motivo: 'La compra mínima para este cupón es $ 3.000',
    });
    expect(noLlega.descuentoCupon).toBe(0);
    const justo = calcularTotales(entrada({ lineas, promos: [PROMO_2_TOPS], cupon: cupon({ minimo_compra: 2740 }) }));
    expect(justo.cupon?.aplicado).toBe(true);
  });

  it('monto fijo menor que la base', () => {
    const t = calcularTotales(
      entrada({ lineas: [calza('c1', 1490)], cupon: cupon({ tipo: 'monto_fijo', valor: 300 }) }),
    );
    expect(t.descuentoCupon).toBe(300);
    expect(t.total).toBe(1190);
  });

  it('monto fijo mayor que la base: descuenta solo la base (nunca negativo)', () => {
    const t = calcularTotales(
      entrada({
        lineas: [calza('c1', 1490)],
        cupon: cupon({ tipo: 'monto_fijo', valor: 5000 }),
        envio: { metodo: 'entrega_montevideo', costo: 250 },
        metodoPago: 'transferencia',
      }),
    );
    expect(t.descuentoCupon).toBe(1490);
    expect(t.descuentoMetodoPago).toBe(0);
    expect(t.total).toBe(250);
  });

  it('100% descuenta toda la base', () => {
    const t = calcularTotales(entrada({ lineas: [calza('c1', 1490)], cupon: cupon({ valor: 100 }) }));
    expect(t.descuentoCupon).toBe(1490);
    expect(t.total).toBe(0);
  });

  it('envío gratis: costoEnvio 0 y cuenta como ahorro', () => {
    const t = calcularTotales(
      entrada({
        lineas: [calza('c1', 1490)],
        cupon: cupon({ tipo: 'envio_gratis', valor: 0 }),
        envio: { metodo: 'entrega_montevideo', costo: 250 },
        envioGratisUmbral: 3500,
      }),
    );
    expect(t.cupon?.aplicado).toBe(true);
    expect(t.descuentoCupon).toBe(0);
    expect(t.costoEnvio).toBe(0);
    expect(t.envioGratis).toBe(true);
    expect(t.faltaParaEnvioGratis).toBeNull();
    expect(t.ahorroTotal).toBe(250);
    expect(t.total).toBe(1490);
  });

  it('el descuento del cupón baja la base del descuento por método de pago', () => {
    const t = calcularTotales(entrada({ lineas: [calza('c1', 1490)], cupon: cupon(), metodoPago: 'transferencia' }));
    // 1490 − 149 = 1341; −10% = 1206 → 135
    expect(t.descuentoCupon).toBe(149);
    expect(t.descuentoMetodoPago).toBe(135);
    expect(t.total).toBe(1206);
  });
});

describe('promos con aplica_descuento_metodo = false', () => {
  const sinMetodo = { ...PROMO_2_TOPS, aplica_descuento_metodo: false };
  const lineas = [top('t1', 890), top('t2', 790), calza('c1', 1490)];

  it('la transferencia no descuenta sobre las unidades de esa promo', () => {
    const con = calcularTotales(entrada({ lineas, promos: [PROMO_2_TOPS], metodoPago: 'transferencia' }));
    const sin = calcularTotales(entrada({ lineas, promos: [sinMetodo], metodoPago: 'transferencia' }));
    // con: 10% de 2740 = 274; sin: 10% de 1490 = 149
    expect(con.descuentoMetodoPago).toBe(274);
    expect(sin.descuentoMetodoPago).toBe(149);
    expect(sin.total).toBe(1250 + 1341);
  });

  it('con cupón combinable, se descuenta la parte proporcional del cupón (piso para la parte con método)', () => {
    const t = calcularTotales(
      entrada({
        lineas,
        promos: [sinMetodo],
        cupon: cupon({ tipo: 'monto_fijo', valor: 100 }),
        metodoPago: 'transferencia',
      }),
    );
    // Base cupón 2740; parte de la calza = piso(100 × 1490 / 2740) = piso(54,38) = 54.
    // Base método = 1490 − 54 = 1436; −10% = 1292,4 → 1292 → descuento 144.
    expect(t.descuentoCupon).toBe(100);
    expect(t.descuentoMetodoPago).toBe(144);
    expect(t.total).toBe(3170 - 430 - 100 - 144);
  });

  it('con cupón NO combinable, todo el cupón cae sobre las unidades sin promo', () => {
    const t = calcularTotales(
      entrada({
        lineas,
        promos: [sinMetodo],
        cupon: cupon({ combinable_con_promos: false }),
        metodoPago: 'transferencia',
      }),
    );
    // Cupón 10% de 1490 = 149 → base método 1341 → descuento 135
    expect(t.descuentoCupon).toBe(149);
    expect(t.descuentoMetodoPago).toBe(135);
  });

  it('una promo % sin método también queda excluida', () => {
    const t = calcularTotales(
      entrada({
        lineas: [calza('c1', 1490)],
        promos: [promoPct(20, { aplica_descuento_metodo: false })],
        metodoPago: 'efectivo',
      }),
    );
    expect(t.descuentoPromos).toBe(298);
    expect(t.descuentoMetodoPago).toBe(0);
  });
});

describe('envío', () => {
  const lineas = [calza('c1', 1490, 2)]; // 2980

  it('cobra el costo del envío elegido y dice cuánto falta para el umbral', () => {
    const t = calcularTotales(
      entrada({ lineas, envio: { metodo: 'entrega_montevideo', costo: 250 }, envioGratisUmbral: 3500 }),
    );
    expect(t.costoEnvio).toBe(250);
    expect(t.envioGratis).toBe(false);
    expect(t.faltaParaEnvioGratis).toBe(520);
    expect(t.total).toBe(3230);
  });

  it('umbral justo en el límite: es gratis', () => {
    const t = calcularTotales(
      entrada({ lineas, envio: { metodo: 'agencia_interior', costo: 300 }, envioGratisUmbral: 2980 }),
    );
    expect(t.envioGratis).toBe(true);
    expect(t.costoEnvio).toBe(0);
    expect(t.faltaParaEnvioGratis).toBeNull();
    expect(t.ahorroTotal).toBe(300);
  });

  it('un peso debajo del umbral: no es gratis y falta $ 1', () => {
    const t = calcularTotales(
      entrada({ lineas, envio: { metodo: 'agencia_interior', costo: 300 }, envioGratisUmbral: 2981 }),
    );
    expect(t.envioGratis).toBe(false);
    expect(t.faltaParaEnvioGratis).toBe(1);
  });

  it('el umbral se mide después de promos y cupón, pero antes del descuento por método', () => {
    const t = calcularTotales(
      entrada({
        lineas,
        cupon: cupon({ tipo: 'monto_fijo', valor: 100 }),
        envio: { metodo: 'entrega_montevideo', costo: 250 },
        envioGratisUmbral: 2880,
        metodoPago: 'transferencia',
      }),
    );
    expect(t.envioGratis).toBe(true);
    expect(t.totalPorMetodo.transferencia).toBeLessThan(2880);
  });

  it('retiro en Salinas siempre cuesta 0', () => {
    const t = calcularTotales(entrada({ lineas, envio: { metodo: 'retiro_salinas', costo: 300 } }));
    expect(t.costoEnvio).toBe(0);
    expect(t.ahorroTotal).toBe(0);
  });

  it('sin envío elegido no cobra, pero igual informa lo que falta para el umbral', () => {
    const t = calcularTotales(entrada({ lineas, envioGratisUmbral: 3500 }));
    expect(t.costoEnvio).toBe(0);
    expect(t.faltaParaEnvioGratis).toBe(520);
  });

  it('carrito vacío con umbral: falta todo el umbral', () => {
    expect(calcularTotales(entrada({ envioGratisUmbral: 3500 })).faltaParaEnvioGratis).toBe(3500);
  });
});

describe('validación de entradas', () => {
  const ok = [calza('c1', 1490)];
  it.each<[string, Partial<EntradaTotales>]>([
    ['precio 0', { lineas: [calza('c1', 0)] }],
    ['precio con decimales', { lineas: [calza('c1', 1490.5)] }],
    ['precio negativo', { lineas: [calza('c1', -1)] }],
    ['cantidad 0', { lineas: [calza('c1', 1490, 0)] }],
    ['cantidad con decimales', { lineas: [calza('c1', 1490, 1.5)] }],
    ['cantidad NaN', { lineas: [calza('c1', 1490, Number.NaN)] }],
    ['demasiadas unidades', { lineas: [calza('c1', 1, MAX_UNIDADES + 1)] }],
    [
      'subtotal fuera de rango',
      { lineas: [calza('c1', Number.MAX_SAFE_INTEGER), calza('c2', Number.MAX_SAFE_INTEGER)] },
    ],
    ['promo 2x con cantidad 1', { lineas: ok, promos: [{ ...PROMO_2_TOPS, cantidad: 1 }] }],
    ['promo 2x sin cantidad', { lineas: ok, promos: [{ ...PROMO_2_TOPS, cantidad: null }] }],
    ['promo 2x con precio 0', { lineas: ok, promos: [{ ...PROMO_2_TOPS, precio: 0 }] }],
    ['promo 2x sin precio', { lineas: ok, promos: [{ ...PROMO_2_TOPS, precio: null }] }],
    ['promo % en 0', { lineas: ok, promos: [promoPct(0)] }],
    ['promo % en 100', { lineas: ok, promos: [promoPct(100)] }],
    ['promo % NaN', { lineas: ok, promos: [promoPct(Number.NaN)] }],
    ['promo % sin porcentaje', { lineas: ok, promos: [{ ...promoPct(10), porcentaje: null }] }],
    ['cupón % en 0', { lineas: ok, cupon: cupon({ valor: 0 }) }],
    ['cupón % en 101', { lineas: ok, cupon: cupon({ valor: 101 }) }],
    ['cupón % con decimales', { lineas: ok, cupon: cupon({ valor: 10.5 }) }],
    ['cupón monto fijo en 0', { lineas: ok, cupon: cupon({ tipo: 'monto_fijo', valor: 0 }) }],
    ['cupón con mínimo negativo', { lineas: ok, cupon: cupon({ minimo_compra: -1 }) }],
    ['envío negativo', { lineas: ok, envio: { metodo: 'entrega_montevideo', costo: -1 } }],
    ['envío con decimales', { lineas: ok, envio: { metodo: 'entrega_montevideo', costo: 1.5 } }],
    ['umbral negativo', { lineas: ok, envioGratisUmbral: -1 }],
    ['config inválida', { lineas: ok, config: { ...CONFIG, iva_pct: 100 } }],
  ])('RangeError: %s', (_nombre, cambios) => {
    expect(() => calcularTotales(entrada(cambios))).toThrow(RangeError);
  });

  it('el valor de un cupón de envío gratis no se valida (no se usa)', () => {
    expect(
      calcularTotales(entrada({ lineas: ok, cupon: cupon({ tipo: 'envio_gratis', valor: 0 }) })).cupon?.aplicado,
    ).toBe(true);
  });

  it('valida la config aunque el método sea Mercado Pago o ninguno', () => {
    const config = { ...CONFIG, descuento_efectivo_pct: 150 };
    expect(() => calcularTotales(entrada({ lineas: ok, config, metodoPago: 'mercadopago' }))).toThrow(RangeError);
  });
});

// ---------------------------------------------------------------------------------------------
// Invariantes sobre miles de carritos aleatorios (generador con semilla fija: reproducible)
// ---------------------------------------------------------------------------------------------

function generador(semilla: number) {
  let estado = semilla >>> 0;
  const siguiente = () => {
    // mulberry32
    estado = (estado + 0x6d2b79f5) >>> 0;
    let t = estado;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const entero = (min: number, max: number) => min + Math.floor(siguiente() * (max - min + 1));
  const elegir = <T>(opciones: readonly T[]): T => opciones[entero(0, opciones.length - 1)] as T;
  const subconjunto = <T>(opciones: readonly T[]): T[] => opciones.filter(() => siguiente() < 0.4);
  const mezclar = <T>(lista: readonly T[]): T[] => {
    const copia = [...lista];
    for (let i = copia.length - 1; i > 0; i--) {
      const j = entero(0, i);
      [copia[i], copia[j]] = [copia[j] as T, copia[i] as T];
    }
    return copia;
  };
  return { siguiente, entero, elegir, subconjunto, mezclar };
}

const CATEGORIAS = ['c1', 'c2', 'c3'];
const COLECCIONES = ['k1', 'k2'];
const PRODUCTOS = ['p0', 'p1', 'p2', 'p3', 'p4', 'p5'];

function carritoAleatorio(r: ReturnType<typeof generador>): EntradaTotales {
  const lineas: LineaTotales[] = Array.from({ length: r.entero(0, 8) }, (_, i) => ({
    varianteId: `v${String(i)}`,
    productoId: r.elegir(PRODUCTOS),
    categoriaIds: r.subconjunto(CATEGORIAS),
    coleccionIds: r.subconjunto(COLECCIONES),
    precioLista: r.entero(1, 5000),
    cantidad: r.entero(1, 10),
  }));
  const promos: PromoTotales[] = Array.from({ length: r.entero(0, 3) }, (_, i) => {
    const nPorPrecio = r.siguiente() < 0.6;
    return {
      id: `promo-${String(i)}`,
      nombre: `Promo ${String(i)}`,
      tipo: nPorPrecio ? 'n_por_precio' : 'porcentaje',
      cantidad: nPorPrecio ? r.entero(2, 4) : null,
      precio: nPorPrecio ? r.entero(100, 6000) : null,
      porcentaje: nPorPrecio ? null : r.elegir([5, 10, 12.5, 33, 50, 99]),
      prioridad: r.entero(0, 3),
      aplica_descuento_metodo: r.siguiente() < 0.7,
      productos: r.subconjunto(PRODUCTOS),
      categorias: r.subconjunto(CATEGORIAS),
      colecciones: r.subconjunto(COLECCIONES),
    };
  });
  const tipoCupon = r.elegir(['ninguno', 'porcentaje', 'monto_fijo', 'envio_gratis'] as const);
  const cuponGenerado: CuponTotales | null =
    tipoCupon === 'ninguno'
      ? null
      : {
          codigo: 'AZAR',
          tipo: tipoCupon,
          valor: tipoCupon === 'porcentaje' ? r.entero(1, 100) : tipoCupon === 'monto_fijo' ? r.entero(1, 3000) : 0,
          minimo_compra: r.elegir([0, 0, 1000, 3000, 6000]),
          combinable_con_promos: r.siguiente() < 0.5,
        };
  return {
    lineas,
    promos,
    cupon: cuponGenerado,
    envio:
      r.siguiente() < 0.2
        ? null
        : {
            metodo: r.elegir(['retiro_salinas', 'entrega_montevideo', 'agencia_interior'] as const),
            costo: r.entero(0, 400),
          },
    metodoPago: r.elegir([null, 'mercadopago', 'transferencia', 'efectivo'] as const),
    config: {
      ...CONFIG,
      descuento_transferencia_pct_override: r.elegir([null, 0, 5, 10, 12.5]),
      descuento_efectivo_pct: r.elegir([null, 0, 8, 15]),
    },
    envioGratisUmbral: r.elegir([null, 1000, 3500, 8000]),
  };
}

describe('invariantes en 3.000 carritos aleatorios', () => {
  it('total = subtotal − promos − cupón − método + envío, y el resto de las reglas se cumple', () => {
    const r = generador(20261116);
    for (let caso = 0; caso < 3000; caso++) {
      const e = carritoAleatorio(r);
      const t = calcularTotales(e);
      const contexto = `caso ${String(caso)}: ${JSON.stringify(e)}`;

      expect(cuadra(t), contexto).toBe(true);
      for (const valor of [
        t.subtotal,
        t.descuentoPromos,
        t.descuentoCupon,
        t.descuentoMetodoPago,
        t.costoEnvio,
        t.total,
      ]) {
        expect(Number.isSafeInteger(valor) && valor >= 0, contexto).toBe(true);
      }
      expect(t.subtotal, contexto).toBe(e.lineas.reduce((s, l) => s + l.precioLista * l.cantidad, 0));
      expect(t.descuentoPromos, contexto).toBe(t.promosAplicadas.reduce((s, p) => s + p.ahorro, 0));
      const unidades = e.lineas.reduce((s, l) => s + l.cantidad, 0);
      expect(
        t.promosAplicadas.reduce((s, p) => s + p.unidades, 0),
        contexto,
      ).toBeLessThanOrEqual(unidades);
      for (const p of t.promosAplicadas) expect(p.ahorro > 0 && p.unidades > 0, contexto).toBe(true);
      expect(t.descuentoCupon, contexto).toBeLessThanOrEqual(t.subtotal - t.descuentoPromos);
      if (!t.cupon?.aplicado) expect(t.descuentoCupon, contexto).toBe(0);
      expect(t.descuentoMetodoPago, contexto).toBeLessThanOrEqual(t.subtotal - t.descuentoPromos - t.descuentoCupon);

      const metodo: MetodoPago = e.metodoPago ?? 'mercadopago';
      expect(t.totalPorMetodo[metodo], contexto).toBe(t.total);
      expect(t.totalPorMetodo.transferencia, contexto).toBeLessThanOrEqual(t.totalPorMetodo.mercadopago);
      expect(t.totalPorMetodo.efectivo, contexto).toBeLessThanOrEqual(t.totalPorMetodo.mercadopago);

      const costoElegido = e.envio === null || e.envio.metodo === 'retiro_salinas' ? 0 : e.envio.costo;
      expect([0, costoElegido], contexto).toContain(t.costoEnvio);
      expect(t.ahorroTotal, contexto).toBe(
        t.descuentoPromos + t.descuentoCupon + t.descuentoMetodoPago + costoElegido - t.costoEnvio,
      );
      if (t.faltaParaEnvioGratis !== null) expect(t.faltaParaEnvioGratis, contexto).toBeGreaterThan(0);

      // Sin promos ni cupón, el total es el precio con descuento del subtotal (oráculo independiente).
      if (e.promos.length === 0 && e.cupon === null) {
        expect(t.total - t.costoEnvio, contexto).toBe(aplicarDescuento(t.subtotal, t.descuentoMetodoPagoPct));
      }

      // El orden del carrito y de las promos no cambia nada.
      expect(calcularTotales({ ...e, lineas: r.mezclar(e.lineas), promos: r.mezclar(e.promos) }), contexto).toEqual(t);
    }
  });
});
