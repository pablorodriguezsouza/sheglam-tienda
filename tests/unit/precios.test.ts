import { describe, expect, it } from 'vitest';
import {
  aplicarDescuento,
  calcularPrecios,
  costoMpPct,
  descuentoEfectivoPct,
  descuentoTransferenciaPct,
  precioListaDesdeNeto,
  redondearPrecioComercial,
} from '../../src/lib/precios/calcularPrecios';
import type { ConfigPrecios } from '../../src/lib/precios/tipos';

/** Config de referencia: MP al instante (5,99% + 2,49% cuotas) + IVA 22%, 6 cuotas, sin overrides. */
const CONFIG_BASE: ConfigPrecios = {
  mp_comision_pct: 5.99,
  mp_cuotas_sin_interes_pct: 2.49,
  iva_pct: 22,
  cuotas_sin_interes_max: 6,
  descuento_transferencia_pct_override: null,
  descuento_efectivo_pct: null,
};

function config(cambios: Partial<ConfigPrecios> = {}): ConfigPrecios {
  return { ...CONFIG_BASE, ...cambios };
}

/** Config con datos "sucios" (como podrían venir de la base o de un JSON) para probar la validación. */
function configSucia(cambios: Record<string, unknown>): ConfigPrecios {
  return { ...CONFIG_BASE, ...cambios } as unknown as ConfigPrecios;
}

/** Piso de a / b con enteros, sin coma flotante (oráculo independiente de la implementación). */
function pisoEntero(a: number, b: number): number {
  return (a - (a % b)) / b;
}

/** Precios terminados en 90: 90, 190, …, 99.990. */
const PRECIOS_TERMINADOS_EN_90 = Array.from({ length: 1000 }, (_, i) => i * 100 + 90);

/**
 * % a probar con su factor (1 − pct/100) escrito como fracción exacta.
 * 7, 30 y 33 son los que rompen la cuenta ingenua `Math.floor(monto * (1 - pct / 100))`.
 */
const PCTS_CON_FRACCION: readonly [pct: number, numerador: number, denominador: number][] = [
  [9, 91, 100],
  [10, 90, 100],
  [10.35, 8965, 10000],
  [12.5, 875, 1000],
  [7, 93, 100],
  [30, 70, 100],
  [33, 67, 100],
];

describe('costoMpPct', () => {
  it('ejemplo de referencia: (5,99 + 2,49) × 1,22 = 10,3456 exacto (sin el 10.345600000000001 de la coma flotante)', () => {
    expect(costoMpPct(CONFIG_BASE)).toBe(10.3456);
  });

  it('acreditación a 21 días: (4,99 + 2,49) × 1,22 = 9,1256', () => {
    expect(costoMpPct(config({ mp_comision_pct: 4.99 }))).toBe(9.1256);
  });

  it('sin IVA y sin costo de cuotas', () => {
    expect(costoMpPct(config({ iva_pct: 0 }))).toBe(8.48);
    expect(costoMpPct(config({ mp_comision_pct: 0, mp_cuotas_sin_interes_pct: 0 }))).toBe(0);
  });

  it('acepta % muy chicos (notación exponencial en JS)', () => {
    expect(costoMpPct(config({ mp_comision_pct: 1.5e-7, mp_cuotas_sin_interes_pct: 0, iva_pct: 0 }))).toBe(1.5e-7);
  });

  it('no se ve afectado por los overrides (es informativo)', () => {
    expect(costoMpPct(config({ descuento_transferencia_pct_override: 12, descuento_efectivo_pct: 15 }))).toBe(10.3456);
  });
});

describe('descuentoTransferenciaPct', () => {
  it('por defecto redondea el costo de MP a entero hacia abajo: 10,3456% → 10%', () => {
    expect(descuentoTransferenciaPct(CONFIG_BASE)).toBe(10);
  });

  it('a 21 días: 9,1256% → 9%', () => {
    expect(descuentoTransferenciaPct(config({ mp_comision_pct: 4.99 }))).toBe(9);
  });

  it('el override se usa tal cual, sin redondear', () => {
    expect(descuentoTransferenciaPct(config({ descuento_transferencia_pct_override: 10.35 }))).toBe(10.35);
    expect(descuentoTransferenciaPct(config({ descuento_transferencia_pct_override: 12 }))).toBe(12);
    expect(descuentoTransferenciaPct(config({ descuento_transferencia_pct_override: 0 }))).toBe(0);
  });

  it('el override se usa aunque el costo de MP calculado sea ≥ 100%', () => {
    const cara = config({
      mp_comision_pct: 60,
      mp_cuotas_sin_interes_pct: 40,
      descuento_transferencia_pct_override: 10,
    });
    expect(descuentoTransferenciaPct(cara)).toBe(10);
  });

  it('el piso es exacto cuando el costo da un entero justo (la coma flotante da 7,999…)', () => {
    // (4,1 + 2,3) × 1,25 = 8 exacto, pero en coma flotante da 7.999999999999999 y Math.floor daría 7.
    const cfg = config({ mp_comision_pct: 4.1, mp_cuotas_sin_interes_pct: 2.3, iva_pct: 25 });
    expect(Math.floor((4.1 + 2.3) * (1 + 25 / 100))).toBe(7);
    expect(costoMpPct(cfg)).toBe(8);
    expect(descuentoTransferenciaPct(cfg)).toBe(8);
  });

  it('coincide con Math.floor(costoMpPct) en una grilla de comisiones realistas', () => {
    for (let comision = 300; comision <= 800; comision += 7) {
      for (let cuotas = 0; cuotas <= 400; cuotas += 13) {
        for (const iva of [0, 10, 22]) {
          const cfg = config({
            mp_comision_pct: comision / 100,
            mp_cuotas_sin_interes_pct: cuotas / 100,
            iva_pct: iva,
          });
          // Oráculo entero: (c + q) × (100 + iva) / 10.000 con c y q en centésimos.
          const esperado = pisoEntero((comision + cuotas) * (100 + iva), 10000);
          expect(descuentoTransferenciaPct(cfg)).toBe(esperado);
          expect(descuentoTransferenciaPct(cfg)).toBe(Math.floor(costoMpPct(cfg)));
        }
      }
    }
  });
});

describe('descuentoEfectivoPct', () => {
  it('null = mismo % que transferencia', () => {
    expect(descuentoEfectivoPct(CONFIG_BASE)).toBe(10);
    expect(descuentoEfectivoPct(config({ descuento_transferencia_pct_override: 12.5 }))).toBe(12.5);
  });

  it('si está configurado, se usa tal cual', () => {
    expect(descuentoEfectivoPct(config({ descuento_efectivo_pct: 15 }))).toBe(15);
    expect(descuentoEfectivoPct(config({ descuento_efectivo_pct: 7.5 }))).toBe(7.5);
    expect(descuentoEfectivoPct(config({ descuento_efectivo_pct: 0 }))).toBe(0);
  });
});

describe('aplicarDescuento', () => {
  it('ejemplo de referencia: 2.490 con −10% = 2.241', () => {
    expect(aplicarDescuento(2490, 10)).toBe(2241);
  });

  it('redondea al peso hacia abajo (favorece a la clienta)', () => {
    expect(aplicarDescuento(2490, 10.35)).toBe(2232); // 2.232,285
    expect(aplicarDescuento(2490, 15)).toBe(2116); // 2.116,5
    expect(aplicarDescuento(999, 50)).toBe(499); // 499,5
  });

  it('con 0% devuelve el mismo monto', () => {
    expect(aplicarDescuento(2490, 0)).toBe(2490);
    expect(aplicarDescuento(1, 0)).toBe(1);
  });

  it('monto 0 da 0', () => {
    expect(aplicarDescuento(0, 10)).toBe(0);
  });

  it('% casi 100 y % muy chicos (notación exponencial)', () => {
    expect(aplicarDescuento(10000, 99.99)).toBe(1);
    expect(aplicarDescuento(9999, 99.99)).toBe(0);
    expect(aplicarDescuento(100, 1.5e-7)).toBe(99);
    expect(aplicarDescuento(1_000_000_000, 1e-7)).toBe(999_999_999);
  });

  it('montos grandes sin perder precisión', () => {
    expect(aplicarDescuento(Number.MAX_SAFE_INTEGER, 10)).toBe(8106479329266891); // piso de 8.106.479.329.266.891,9
  });

  it('la cuenta ingenua con coma flotante se equivoca (por eso se hace exacta)', () => {
    expect(Math.floor(90 * (1 - 30 / 100))).toBe(62); // 62,99999999999999
    expect(aplicarDescuento(90, 30)).toBe(63);
    expect(Math.floor(500 * (1 - 7 / 100))).toBe(464); // 464,99999999999994
    expect(aplicarDescuento(500, 7)).toBe(465);
  });

  it.each(PCTS_CON_FRACCION)(
    'precios terminados en 90 con −%s%% coinciden con la cuenta entera exacta',
    (pct, num, den) => {
      for (const precio of PRECIOS_TERMINADOS_EN_90) {
        expect(aplicarDescuento(precio, pct)).toBe(pisoEntero(precio * num, den));
      }
    },
  );

  it('en la grilla hay casos donde la cuenta ingenua falla (el test de arriba es significativo)', () => {
    let fallasIngenuas = 0;
    for (const [pct, num, den] of PCTS_CON_FRACCION) {
      for (const precio of PRECIOS_TERMINADOS_EN_90) {
        if (Math.floor(precio * (1 - pct / 100)) !== pisoEntero(precio * num, den)) fallasIngenuas++;
      }
    }
    expect(fallasIngenuas).toBeGreaterThan(100);
  });

  it('todos los montos de 1 a 20.000 con −10,35% y −30% son exactos', () => {
    for (let monto = 1; monto <= 20000; monto++) {
      expect(aplicarDescuento(monto, 10.35)).toBe(pisoEntero(monto * 8965, 10000));
      expect(aplicarDescuento(monto, 30)).toBe(pisoEntero(monto * 70, 100));
    }
  });
});

describe('calcularPrecios', () => {
  it('ejemplo de referencia: lista 2.490, 6 cuotas de 415, transferencia 2.241 (−10%)', () => {
    expect(calcularPrecios(2490, CONFIG_BASE)).toEqual({
      lista: 2490,
      cuotas: 6,
      valorCuota: 415,
      transferencia: 2241,
      efectivo: 2241,
      ahorro: 249,
      ahorroPct: 10,
      ahorroEfectivo: 249,
      ahorroEfectivoPct: 10,
    });
  });

  it('con override de transferencia se aplica y se muestra el mismo %', () => {
    const precios = calcularPrecios(2490, config({ descuento_transferencia_pct_override: 10.35 }));
    expect(precios.transferencia).toBe(2232);
    expect(precios.ahorro).toBe(258);
    expect(precios.ahorroPct).toBe(10.35);
    // Efectivo sigue a transferencia cuando es null.
    expect(precios.efectivo).toBe(2232);
    expect(precios.ahorroEfectivoPct).toBe(10.35);
  });

  it('efectivo con un % distinto al de transferencia', () => {
    const precios = calcularPrecios(2490, config({ descuento_efectivo_pct: 15 }));
    expect(precios.transferencia).toBe(2241);
    expect(precios.ahorroPct).toBe(10);
    expect(precios.efectivo).toBe(2116);
    expect(precios.ahorroEfectivo).toBe(374);
    expect(precios.ahorroEfectivoPct).toBe(15);
  });

  it('con 0% de descuento, transferencia y efectivo = lista', () => {
    const precios = calcularPrecios(2490, config({ descuento_transferencia_pct_override: 0 }));
    expect(precios).toMatchObject({ transferencia: 2490, efectivo: 2490, ahorro: 0, ahorroPct: 0, ahorroEfectivo: 0 });
  });

  it('0% solo en efectivo', () => {
    const precios = calcularPrecios(2490, config({ descuento_efectivo_pct: 0 }));
    expect(precios).toMatchObject({ transferencia: 2241, efectivo: 2490, ahorroEfectivo: 0, ahorroEfectivoPct: 0 });
  });

  it('0% cuando el costo de MP calculado es menor a 1%', () => {
    const precios = calcularPrecios(2490, config({ mp_comision_pct: 0.5, mp_cuotas_sin_interes_pct: 0.3 }));
    expect(precios.ahorroPct).toBe(0);
    expect(precios.transferencia).toBe(2490);
  });

  it('precio de 1 peso', () => {
    expect(calcularPrecios(1, CONFIG_BASE)).toMatchObject({ lista: 1, valorCuota: 1, transferencia: 0, ahorro: 1 });
  });

  it.each([
    [1, 2490],
    [3, 830],
    [6, 415],
    [9, 277], // 276,67
    [12, 208], // 207,5
  ] as const)('2.490 en %i cuotas: cuota de %i (redondeo hacia arriba)', (cuotas, valorCuota) => {
    const precios = calcularPrecios(2490, config({ cuotas_sin_interes_max: cuotas }));
    expect(precios.cuotas).toBe(cuotas);
    expect(precios.valorCuota).toBe(valorCuota);
  });

  it.each([
    [1, 1000],
    [3, 334], // 333,33
    [6, 167], // 166,67
    [9, 112], // 111,11
    [12, 84], // 83,33
  ] as const)('1.000 en %i cuotas: cuota de %i', (cuotas, valorCuota) => {
    expect(calcularPrecios(1000, config({ cuotas_sin_interes_max: cuotas })).valorCuota).toBe(valorCuota);
  });

  it('la suma de las cuotas cubre la lista y nunca se pasa en una cuota entera (1 a 5.000, todas las cuotas)', () => {
    for (const cuotas of [1, 3, 6, 9, 12] as const) {
      const cfg = config({ cuotas_sin_interes_max: cuotas });
      for (let lista = 1; lista <= 5000; lista++) {
        const { valorCuota } = calcularPrecios(lista, cfg);
        expect(valorCuota * cuotas).toBeGreaterThanOrEqual(lista);
        expect((valorCuota - 1) * cuotas).toBeLessThan(lista);
      }
    }
  });

  it('invariantes: el % mostrado es el aplicado y los ahorros cierran (precios terminados en 90)', () => {
    const configs = [
      CONFIG_BASE,
      config({ descuento_transferencia_pct_override: 10.35, descuento_efectivo_pct: 12.5 }),
      config({ descuento_transferencia_pct_override: 30, descuento_efectivo_pct: 7 }),
    ];
    for (const cfg of configs) {
      for (const lista of PRECIOS_TERMINADOS_EN_90) {
        const p = calcularPrecios(lista, cfg);
        expect(p.lista).toBe(lista);
        expect(p.transferencia).toBe(aplicarDescuento(lista, p.ahorroPct));
        expect(p.efectivo).toBe(aplicarDescuento(lista, p.ahorroEfectivoPct));
        expect(p.ahorro).toBe(lista - p.transferencia);
        expect(p.ahorroEfectivo).toBe(lista - p.efectivo);
        expect(p.transferencia).toBeLessThanOrEqual(lista);
        expect(Number.isInteger(p.transferencia) && Number.isInteger(p.efectivo)).toBe(true);
      }
    }
  });
});

describe('redondearPrecioComercial', () => {
  it.each([
    [1340, 1390],
    [1390, 1390],
    [1391, 1490],
    [50, 90],
    [90, 90],
    [1, 90],
    [91, 190],
    [100, 190],
    [189, 190],
    [190, 190],
    [2489, 2490],
    [99991, 100090],
  ])('%i → %i', (monto, esperado) => {
    expect(redondearPrecioComercial(monto)).toBe(esperado);
  });

  it('para 1 a 20.000: termina en 90, no baja y es el más chico posible', () => {
    for (let monto = 1; monto <= 20000; monto++) {
      const r = redondearPrecioComercial(monto);
      expect(r % 100).toBe(90);
      expect(r).toBeGreaterThanOrEqual(monto);
      expect(r - 100).toBeLessThan(monto);
    }
  });

  it('funciona cerca del máximo entero seguro', () => {
    expect(redondearPrecioComercial(9007199254740890)).toBe(9007199254740890);
    expect(redondearPrecioComercial(9007199254740800)).toBe(9007199254740890);
  });
});

describe('precioListaDesdeNeto', () => {
  it('ejemplo de referencia: quiero cobrar 2.241 → lista 2.490', () => {
    expect(precioListaDesdeNeto(2241, CONFIG_BASE)).toBe(2490);
  });

  it('redondea hacia arriba al próximo precio terminado en 90', () => {
    // 2.000 / 0,9 = 2.222,2 → 2.223 → 2.290
    expect(precioListaDesdeNeto(2000, CONFIG_BASE)).toBe(2290);
    // 2.242 / 0,9 = 2.491,1 → 2.492 → 2.590 (2.490 ya no alcanza: 2.490 × 0,9 = 2.241 < 2.242)
    expect(precioListaDesdeNeto(2242, CONFIG_BASE)).toBe(2590);
  });

  it('usa el override de transferencia', () => {
    // 2.232 / 0,8965 = 2.489,7 → 2.490
    expect(precioListaDesdeNeto(2232, config({ descuento_transferencia_pct_override: 10.35 }))).toBe(2490);
  });

  it('con 0% la lista es el neto redondeado a precio comercial', () => {
    const sinDescuento = config({ descuento_transferencia_pct_override: 0 });
    expect(precioListaDesdeNeto(1340, sinDescuento)).toBe(1390);
    expect(precioListaDesdeNeto(1390, sinDescuento)).toBe(1390);
  });

  it('es exacto donde la coma flotante falla: neto 343 con −30% → 490 (en coma flotante saldría 590)', () => {
    const treinta = config({ descuento_transferencia_pct_override: 30 });
    // 343 / 0,7 = 490 exacto, pero en coma flotante da 490,00000000000006 → techo 491 → 590.
    expect(Math.ceil(343 / (1 - 30 / 100))).toBe(491);
    expect(precioListaDesdeNeto(343, treinta)).toBe(490);
    expect(aplicarDescuento(490, 30)).toBe(343);
  });

  const CONFIGS_INVERSA: readonly [nombre: string, cfg: ConfigPrecios][] = [
    ['referencia (10%)', CONFIG_BASE],
    ['21 días (9%)', config({ mp_comision_pct: 4.99 })],
    ['override 10,35%', config({ descuento_transferencia_pct_override: 10.35 })],
    ['override 12,5%', config({ descuento_transferencia_pct_override: 12.5 })],
    ['override 0%', config({ descuento_transferencia_pct_override: 0 })],
    ['override 7%', config({ descuento_transferencia_pct_override: 7 })],
    ['override 30%', config({ descuento_transferencia_pct_override: 30 })],
    ['override 33%', config({ descuento_transferencia_pct_override: 33 })],
    ['override 99,99%', config({ descuento_transferencia_pct_override: 99.99 })],
  ];

  it.each(CONFIGS_INVERSA)(
    'propiedad con %s: para todo neto de 100 a 5.000 la lista cubre el neto y es mínima',
    (_, cfg) => {
      const pct = descuentoTransferenciaPct(cfg);
      for (let neto = 100; neto <= 5000; neto++) {
        const lista = precioListaDesdeNeto(neto, cfg);
        // Termina en 90.
        expect(lista % 100).toBe(90);
        // Garantía: con el descuento aplicado nunca se cobra menos que el neto.
        expect(aplicarDescuento(lista, pct)).toBeGreaterThanOrEqual(neto);
        expect(calcularPrecios(lista, cfg).transferencia).toBeGreaterThanOrEqual(neto);
        // Mínima: el precio comercial anterior ya no alcanza (no se infla la lista de más).
        if (lista > 90) expect(aplicarDescuento(lista - 100, pct)).toBeLessThan(neto);
      }
    },
  );
});

describe('entradas inválidas', () => {
  const NO_ENTEROS_POSITIVOS: unknown[] = [
    0,
    -1,
    -2490,
    1.5,
    2490.01,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    '2490',
    null,
    undefined,
  ];

  it.each(NO_ENTEROS_POSITIVOS)('calcularPrecios rechaza precioLista = %s', (precio) => {
    expect(() => calcularPrecios(precio as number, CONFIG_BASE)).toThrow(RangeError);
  });

  it.each(NO_ENTEROS_POSITIVOS)('precioListaDesdeNeto rechaza neto = %s', (neto) => {
    expect(() => precioListaDesdeNeto(neto as number, CONFIG_BASE)).toThrow(RangeError);
  });

  it.each(NO_ENTEROS_POSITIVOS)('redondearPrecioComercial rechaza monto = %s', (monto) => {
    expect(() => redondearPrecioComercial(monto as number)).toThrow(RangeError);
  });

  it.each([-1, 1.5, Number.NaN, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '100'])(
    'aplicarDescuento rechaza monto = %s',
    (monto) => {
      expect(() => aplicarDescuento(monto as number, 10)).toThrow(RangeError);
    },
  );

  const PCTS_INVALIDOS: unknown[] = [-0.01, -10, 100, 100.5, 1000, Number.NaN, Number.POSITIVE_INFINITY, '10', null];

  it.each(PCTS_INVALIDOS)('aplicarDescuento rechaza pct = %s', (pct) => {
    expect(() => aplicarDescuento(2490, pct as number)).toThrow(RangeError);
  });

  const CAMPOS_PCT = [
    'mp_comision_pct',
    'mp_cuotas_sin_interes_pct',
    'iva_pct',
    'descuento_transferencia_pct_override',
    'descuento_efectivo_pct',
  ] as const;

  const FUNCIONES_CON_CONFIG: readonly [nombre: string, fn: (cfg: ConfigPrecios) => unknown][] = [
    ['costoMpPct', costoMpPct],
    ['descuentoTransferenciaPct', descuentoTransferenciaPct],
    ['descuentoEfectivoPct', descuentoEfectivoPct],
    ['calcularPrecios', (cfg) => calcularPrecios(2490, cfg)],
    ['precioListaDesdeNeto', (cfg) => precioListaDesdeNeto(2241, cfg)],
  ];

  it.each(FUNCIONES_CON_CONFIG)('%s valida cada % de la config (aunque haya override)', (_, fn) => {
    for (const campo of CAMPOS_PCT) {
      for (const valor of [-1, 100, 150, Number.NaN, Number.POSITIVE_INFINITY, '5.99']) {
        const sucia = configSucia({
          descuento_transferencia_pct_override: 10,
          descuento_efectivo_pct: 10,
          [campo]: valor,
        });
        expect(() => fn(sucia), `${campo} = ${String(valor)}`).toThrow(RangeError);
      }
    }
    // Los campos obligatorios no pueden faltar (undefined no es null).
    for (const campo of CAMPOS_PCT) {
      expect(() => fn(configSucia({ [campo]: undefined })), `${campo} = undefined`).toThrow(RangeError);
    }
  });

  it.each(FUNCIONES_CON_CONFIG)('%s rechaza cuotas_sin_interes_max fuera de 1/3/6/9/12', (_, fn) => {
    for (const cuotas of [0, 2, 4, 18, 24, -6, 6.5, '6', null, undefined]) {
      expect(() => fn(configSucia({ cuotas_sin_interes_max: cuotas })), `cuotas = ${String(cuotas)}`).toThrow(
        RangeError,
      );
    }
  });

  it('sin override, un costo de MP ≥ 100% es inválido (no puede haber descuento del 100%)', () => {
    const exacto100 = config({ mp_comision_pct: 40, mp_cuotas_sin_interes_pct: 40, iva_pct: 25 }); // 80 × 1,25 = 100
    const mas100 = config({ mp_comision_pct: 50, mp_cuotas_sin_interes_pct: 40 }); // 90 × 1,22 = 109,8
    for (const cfg of [exacto100, mas100]) {
      expect(() => descuentoTransferenciaPct(cfg)).toThrow(RangeError);
      expect(() => descuentoEfectivoPct(cfg)).toThrow(RangeError);
      expect(() => calcularPrecios(2490, cfg)).toThrow(RangeError);
      expect(() => precioListaDesdeNeto(2241, cfg)).toThrow(RangeError);
    }
    // 99,xx% todavía es válido: el piso da 99.
    expect(
      descuentoTransferenciaPct(config({ mp_comision_pct: 40, mp_cuotas_sin_interes_pct: 39.9, iva_pct: 25 })),
    ).toBe(99);
  });

  it('redondearPrecioComercial rechaza resultados fuera del rango entero seguro', () => {
    expect(() => redondearPrecioComercial(Number.MAX_SAFE_INTEGER)).toThrow(RangeError);
  });

  it('precioListaDesdeNeto rechaza netos cuya lista no entra en un entero seguro', () => {
    // Con −10%: el mínimo (neto / 0,9) ya se pasa del entero seguro.
    expect(() => precioListaDesdeNeto(Number.MAX_SAFE_INTEGER, CONFIG_BASE)).toThrow(RangeError);
    expect(() => precioListaDesdeNeto(8106479329266892, CONFIG_BASE)).toThrow(RangeError);
    expect(precioListaDesdeNeto(8106479329266891, config({ descuento_transferencia_pct_override: 10 }))).toBe(
      9007199254740990,
    );
    // Con 0%: el mínimo entra, pero el redondeo a precio terminado en 90 se pasa.
    expect(() =>
      precioListaDesdeNeto(Number.MAX_SAFE_INTEGER, config({ descuento_transferencia_pct_override: 0 })),
    ).toThrow(RangeError);
  });
});
