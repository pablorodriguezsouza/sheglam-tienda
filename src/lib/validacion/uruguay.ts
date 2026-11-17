/** Datos y validaciones propias de Uruguay. */

export const DEPARTAMENTOS = [
  'Artigas',
  'Canelones',
  'Cerro Largo',
  'Colonia',
  'Durazno',
  'Flores',
  'Florida',
  'Lavalleja',
  'Maldonado',
  'Montevideo',
  'Paysandú',
  'Río Negro',
  'Rivera',
  'Rocha',
  'Salto',
  'San José',
  'Soriano',
  'Tacuarembó',
  'Treinta y Tres',
] as const;
export type Departamento = (typeof DEPARTAMENTOS)[number];

export function esDepartamento(valor: string): valor is Departamento {
  return (DEPARTAMENTOS as readonly string[]).includes(valor);
}

/**
 * Cédula uruguaya: 6 o 7 dígitos + dígito verificador. Acepta puntos y guión ("1.234.567-2").
 * Verificador: pesos 2,9,8,7,6,3,4 sobre los 7 dígitos (con 0 a la izquierda); dv = (10 − suma mod 10) mod 10.
 */
export function validarCedula(texto: string): boolean {
  const digitos = texto.replace(/[.\-\s]/g, '');
  if (!/^\d{7,8}$/.test(digitos)) return false;
  const cuerpo = digitos.slice(0, -1).padStart(7, '0');
  const dv = Number(digitos.at(-1));
  const pesos = [2, 9, 8, 7, 6, 3, 4];
  const suma = pesos.reduce((s, p, i) => s + p * Number(cuerpo[i]), 0);
  return (10 - (suma % 10)) % 10 === dv;
}

/** "1.234.567-2" → "12345672" (solo dígitos) o null si no es válida. */
export function normalizarCedula(texto: string): string | null {
  return validarCedula(texto) ? texto.replace(/[.\-\s]/g, '') : null;
}

/**
 * Teléfono uruguayo → formato E.164 sin "+" (ej. "59899123456"), o null si no es válido.
 * Acepta celulares (09X XXX XXX) y fijos (2XXX XXXX / 4XXX XXXX), con o sin +598, espacios o guiones.
 */
export function normalizarTelefonoUY(texto: string): string | null {
  let d = texto.replace(/[\s\-().]/g, '');
  if (d.startsWith('+')) d = d.slice(1);
  if (d.startsWith('00598')) d = d.slice(2);
  if (d.startsWith('598')) d = d.slice(3);
  if (!/^\d+$/.test(d)) return null;
  if (/^09\d{7}$/.test(d)) return `598${d.slice(1)}`; // celular con 0
  if (/^9\d{7}$/.test(d)) return `598${d}`; // celular sin 0 (venía con +598)
  if (/^[24]\d{7}$/.test(d)) return `598${d}`; // fijo
  return null;
}

/** Para mostrar: "59899123456" → "099 123 456"; fijos "2XXX XXXX". */
export function formatearTelefonoUY(e164: string): string {
  const local = e164.replace(/^598/, '');
  if (/^9\d{7}$/.test(local)) return `0${local.slice(0, 2)} ${local.slice(2, 5)} ${local.slice(5)}`;
  if (/^[24]\d{7}$/.test(local)) return `${local.slice(0, 4)} ${local.slice(4)}`;
  return e164;
}
