import { describe, expect, it } from 'vitest';
import {
  DEPARTAMENTOS,
  esDepartamento,
  formatearTelefonoUY,
  normalizarCedula,
  normalizarTelefonoUY,
  validarCedula,
} from '../../src/lib/validacion/uruguay';

describe('departamentos', () => {
  it('son los 19', () => {
    expect(DEPARTAMENTOS).toHaveLength(19);
    expect(esDepartamento('Canelones')).toBe(true);
    expect(esDepartamento('Buenos Aires')).toBe(false);
  });
});

describe('cédula', () => {
  it.each(['1.234.567-2', '12345672', '1234567-2', '9.999.999-9', '123.456-1'])('válida: %s', (c) => {
    expect(validarCedula(c)).toBe(true);
  });

  it.each(['1.234.567-3', '1234', 'abcdefgh', '', '123456789', '1.234.567-'])('inválida: %s', (c) => {
    expect(validarCedula(c)).toBe(false);
  });

  it('normaliza a solo dígitos', () => {
    expect(normalizarCedula('1.234.567-2')).toBe('12345672');
    expect(normalizarCedula('1.234.567-3')).toBeNull();
  });
});

describe('teléfono', () => {
  it.each([
    ['099 123 456', '59899123456'],
    ['099123456', '59899123456'],
    ['+598 99 123 456', '59899123456'],
    ['00598 99123456', '59899123456'],
    ['(099) 123-456', '59899123456'],
    ['2901 2345', '59829012345'],
    ['4372 1234', '59843721234'],
    ['+598 2901 2345', '59829012345'],
  ])('%s → %s', (entrada, esperado) => {
    expect(normalizarTelefonoUY(entrada)).toBe(esperado);
  });

  it.each(['123', '099 123 45', '+54 11 1234 5678', '0991234567', 'abc', '3901 2345', ''])('inválido: %s', (t) => {
    expect(normalizarTelefonoUY(t)).toBeNull();
  });

  it('formatea para mostrar', () => {
    expect(formatearTelefonoUY('59899123456')).toBe('099 123 456');
    expect(formatearTelefonoUY('59829012345')).toBe('2901 2345');
    expect(formatearTelefonoUY('123')).toBe('123');
  });
});
