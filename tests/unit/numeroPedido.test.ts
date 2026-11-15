import { describe, expect, it } from 'vitest';
import { formatearNumeroPedido, parsearNumeroPedido } from '../../src/lib/formato/numeroPedido';

describe('número de pedido', () => {
  it('formatea con prefijo y ceros', () => {
    expect(formatearNumeroPedido(123)).toBe('SG-000123');
    expect(formatearNumeroPedido(1)).toBe('SG-000001');
    expect(formatearNumeroPedido(1234567)).toBe('SG-1234567');
  });

  it('rechaza números inválidos', () => {
    for (const n of [0, -1, 1.5, Number.NaN]) expect(() => formatearNumeroPedido(n)).toThrow(RangeError);
  });

  it('parsea lo que escribe la clienta', () => {
    expect(parsearNumeroPedido('SG-000123')).toBe(123);
    expect(parsearNumeroPedido(' sg-123 ')).toBe(123);
    expect(parsearNumeroPedido('SG123')).toBe(123);
    expect(parsearNumeroPedido('123')).toBe(123);
  });

  it('devuelve null si no es válido', () => {
    for (const t of ['', 'SG-', 'abc', 'SG-12a', '0', 'SG-000000', '1; drop table orders']) {
      expect(parsearNumeroPedido(t)).toBeNull();
    }
  });

  it('ida y vuelta', () => {
    for (const n of [1, 99, 123456, 9999999]) expect(parsearNumeroPedido(formatearNumeroPedido(n))).toBe(n);
  });
});
