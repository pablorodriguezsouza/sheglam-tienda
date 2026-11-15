import { describe, expect, it } from 'vitest';
import { formatearPorcentaje, formatearPrecio } from '../../src/lib/formato/moneda';

describe('formatearPrecio', () => {
  it.each([
    [0, '$ 0'],
    [5, '$ 5'],
    [415, '$ 415'],
    [1250, '$ 1.250'],
    [2490, '$ 2.490'],
    [12490, '$ 12.490'],
    [1234567, '$ 1.234.567'],
  ])('%d → %s', (monto, esperado) => {
    expect(formatearPrecio(monto)).toBe(esperado);
  });

  it('redondea al peso (sin decimales)', () => {
    expect(formatearPrecio(2232.285)).toBe('$ 2.232');
    expect(formatearPrecio(207.5)).toBe('$ 208');
  });

  it('formatea negativos con signo menos tipográfico', () => {
    expect(formatearPrecio(-258)).toBe('−$ 258');
  });

  it('rechaza valores no finitos', () => {
    expect(() => formatearPrecio(Number.NaN)).toThrow(RangeError);
    expect(() => formatearPrecio(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});

describe('formatearPorcentaje', () => {
  it('usa coma decimal', () => {
    expect(formatearPorcentaje(10)).toBe('10%');
    expect(formatearPorcentaje(10.35, 2)).toBe('10,35%');
    expect(formatearPorcentaje(10.349, 1)).toBe('10,3%');
  });
  it('rechaza valores no finitos', () => {
    expect(() => formatearPorcentaje(Number.NaN)).toThrow(RangeError);
  });
});
