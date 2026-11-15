import type { ConfigPrecios, Precios } from './tipos';

/**
 * Lógica de precios de SHE GLAM (ver docs/propuesta-inicial.md, "Otras correcciones", punto 2).
 *
 * - Precio de lista = precio con tarjeta (contado o cuotas sin interés). El costo de Mercado Pago
 *   ya está cargado en él; transferencia y efectivo reciben un descuento equivalente.
 * - El % que se muestra es SIEMPRE el que se aplica. Por defecto el costo de MP se redondea a
 *   entero hacia abajo (10,35% → 10%), salvo que haya un override.
 * - Los precios con descuento se redondean al peso hacia abajo (favorece a la clienta).
 *
 * Todas las cuentas con % se hacen con aritmética decimal exacta (BigInt): nunca se multiplica un
 * monto por un factor en coma flotante, porque `90 * (1 - 30 / 100)` da 62,999… y el piso daría 62.
 */

const CUOTAS_VALIDAS: readonly number[] = [1, 3, 6, 9, 12];

/** Los precios comerciales terminan en este valor: $ 1.390, $ 1.490… */
const TERMINACION_COMERCIAL = 90;

// ---------------------------------------------------------------------------------------------
// Decimal exacto (interno)
// ---------------------------------------------------------------------------------------------

/** Número decimal exacto y no negativo: valor = mantisa / 10^escala. */
interface Decimal {
  readonly mantisa: bigint;
  readonly escala: number;
}

const CIEN: Decimal = { mantisa: 100n, escala: 0 };

function potenciaDeDiez(exponente: number): bigint {
  return 10n ** BigInt(exponente);
}

/**
 * Convierte un % ya validado (0 ≤ valor < 100) a decimal exacto usando su representación decimal más
 * corta, que es la que escribió la persona: 10.35 vale 1035 / 10² y no 10,349999999999999644… (su
 * valor binario real). Como el valor es < 100, si JS usa notación exponencial el exponente es
 * negativo ("1.5e-7"), así que la escala nunca queda negativa.
 */
function aDecimal(valor: number): Decimal {
  const texto = String(valor);
  const posicionE = texto.indexOf('e');
  const coeficiente = posicionE === -1 ? texto : texto.slice(0, posicionE);
  const exponente = posicionE === -1 ? 0 : Number(texto.slice(posicionE + 1));
  const punto = coeficiente.indexOf('.');
  const decimales = punto === -1 ? 0 : coeficiente.length - punto - 1;
  return { mantisa: BigInt(coeficiente.replace('.', '')), escala: decimales - exponente };
}

function sumar(a: Decimal, b: Decimal): Decimal {
  const escala = Math.max(a.escala, b.escala);
  const mantisa = a.mantisa * potenciaDeDiez(escala - a.escala) + b.mantisa * potenciaDeDiez(escala - b.escala);
  return { mantisa, escala };
}

function multiplicar(a: Decimal, b: Decimal): Decimal {
  return { mantisa: a.mantisa * b.mantisa, escala: a.escala + b.escala };
}

/** División entera hacia arriba para enteros positivos. */
function dividirHaciaArriba(dividendo: bigint, divisor: bigint): bigint {
  return (dividendo + divisor - 1n) / divisor;
}

// ---------------------------------------------------------------------------------------------
// Validación (nunca se confía en los datos: vienen de la base, de un JSON o de un formulario)
// ---------------------------------------------------------------------------------------------

function validarPct(valor: number, nombre: string): void {
  if (!Number.isFinite(valor) || valor < 0 || valor >= 100) {
    throw new RangeError(`${nombre} tiene que ser un porcentaje entre 0 y menos de 100 (recibido: ${String(valor)})`);
  }
}

function validarMontoEntero(valor: number, nombre: string, minimo: number): void {
  if (!Number.isSafeInteger(valor) || valor < minimo) {
    throw new RangeError(`${nombre} tiene que ser un entero de pesos ≥ ${String(minimo)} (recibido: ${String(valor)})`);
  }
}

/** Valida la config completa, aunque haya override: una config rota es un error aunque no se use todo. */
function validarConfig(config: ConfigPrecios): void {
  validarPct(config.mp_comision_pct, 'mp_comision_pct');
  validarPct(config.mp_cuotas_sin_interes_pct, 'mp_cuotas_sin_interes_pct');
  validarPct(config.iva_pct, 'iva_pct');
  if (!CUOTAS_VALIDAS.includes(config.cuotas_sin_interes_max)) {
    throw new RangeError(
      `cuotas_sin_interes_max tiene que ser 1, 3, 6, 9 o 12 (recibido: ${String(config.cuotas_sin_interes_max)})`,
    );
  }
  // `undefined` no es `null`: un campo faltante es un error de datos, no "sin override".
  if (config.descuento_transferencia_pct_override !== null) {
    validarPct(config.descuento_transferencia_pct_override, 'descuento_transferencia_pct_override');
  }
  if (config.descuento_efectivo_pct !== null) {
    validarPct(config.descuento_efectivo_pct, 'descuento_efectivo_pct');
  }
}

// ---------------------------------------------------------------------------------------------
// API pública
// ---------------------------------------------------------------------------------------------

/** (comisión + cuotas) × (1 + IVA/100) como decimal exacto. No valida. */
function costoMpDecimal(config: ConfigPrecios): Decimal {
  const comisiones = sumar(aDecimal(config.mp_comision_pct), aDecimal(config.mp_cuotas_sin_interes_pct));
  const conIva = multiplicar(comisiones, sumar(CIEN, aDecimal(config.iva_pct)));
  return { mantisa: conIva.mantisa, escala: conIva.escala + 2 }; // ÷ 100
}

/**
 * Costo total de Mercado Pago en %, sin redondear: (comisión + cuotas) × (1 + IVA/100).
 * Ej. (5,99 + 2,49) × 1,22 = 10,3456. Devuelve el double más cercano al valor exacto
 * (10.3456 y no el 10.345600000000001 de hacer la cuenta en coma flotante).
 */
export function costoMpPct(config: ConfigPrecios): number {
  validarConfig(config);
  const costo = costoMpDecimal(config);
  return Number(`${costo.mantisa.toString()}e-${String(costo.escala)}`);
}

/**
 * % de descuento por transferencia: el override tal cual, o el costo de MP redondeado a entero hacia
 * abajo (10,3456% → 10%). El piso se calcula sobre el valor exacto: (4,1 + 2,3) × 1,25 da 8 y no 7.
 * @throws RangeError si la config es inválida o si, sin override, el costo de MP da 100% o más.
 */
export function descuentoTransferenciaPct(config: ConfigPrecios): number {
  validarConfig(config);
  if (config.descuento_transferencia_pct_override !== null) return config.descuento_transferencia_pct_override;
  const costo = costoMpDecimal(config);
  const pct = Number(costo.mantisa / potenciaDeDiez(costo.escala)); // división entera de no negativos = piso
  if (pct >= 100) {
    throw new RangeError(
      `El costo de Mercado Pago da ${String(pct)}% o más: no puede ser el descuento por transferencia`,
    );
  }
  return pct;
}

/** % de descuento en efectivo: el configurado, o el mismo que transferencia si es null. */
export function descuentoEfectivoPct(config: ConfigPrecios): number {
  validarConfig(config);
  return config.descuento_efectivo_pct ?? descuentoTransferenciaPct(config);
}

/**
 * Aplica un descuento y redondea al peso hacia abajo: piso(monto × (1 − pct/100)), con aritmética
 * exacta. Ej. 2.490 con −10% = 2.241; 90 con −30% = 63 (en coma flotante daría 62).
 * @param monto pesos enteros ≥ 0
 * @param pct 0 ≤ pct < 100
 */
export function aplicarDescuento(monto: number, pct: number): number {
  validarMontoEntero(monto, 'monto', 0);
  validarPct(pct, 'pct');
  const descuento = aDecimal(pct);
  const cienPorCiento = CIEN.mantisa * potenciaDeDiez(descuento.escala);
  // División entera de no negativos = piso. El resultado es ≤ monto, así que entra en un entero seguro.
  return Number((BigInt(monto) * (cienPorCiento - descuento.mantisa)) / cienPorCiento);
}

/**
 * Todos los precios de un producto a partir de su precio de lista (precio con tarjeta).
 * Es la única función que usan card, ficha, carrito y checkout; en el servidor se recalcula siempre.
 */
export function calcularPrecios(precioLista: number, config: ConfigPrecios): Precios {
  validarMontoEntero(precioLista, 'precioLista', 1);
  const pctTransferencia = descuentoTransferenciaPct(config);
  const pctEfectivo = descuentoEfectivoPct(config);
  const cuotas = config.cuotas_sin_interes_max;
  const transferencia = aplicarDescuento(precioLista, pctTransferencia);
  const efectivo = aplicarDescuento(precioLista, pctEfectivo);
  return {
    lista: precioLista,
    cuotas,
    valorCuota: Number(dividirHaciaArriba(BigInt(precioLista), BigInt(cuotas))),
    transferencia,
    efectivo,
    ahorro: precioLista - transferencia,
    ahorroPct: pctTransferencia,
    ahorroEfectivo: precioLista - efectivo,
    ahorroEfectivoPct: pctEfectivo,
  };
}

/**
 * Redondea hacia ARRIBA al próximo precio terminado en 90 (si ya termina en 90, queda igual):
 * 1.340 → 1.390, 1.390 → 1.390, 1.391 → 1.490, 50 → 90.
 * @param monto pesos enteros ≥ 1
 */
export function redondearPrecioComercial(monto: number): number {
  validarMontoEntero(monto, 'monto', 1);
  if (monto <= TERMINACION_COMERCIAL) return TERMINACION_COMERCIAL;
  const resto = (monto - TERMINACION_COMERCIAL) % 100; // con enteros, % es exacto
  const redondeado = resto === 0 ? monto : monto + (100 - resto);
  if (!Number.isSafeInteger(redondeado)) {
    throw new RangeError(`El precio comercial de ${String(monto)} no entra en un entero seguro`);
  }
  return redondeado;
}

/**
 * Precio de lista a partir de lo que la tienda quiere cobrar (neto), usando el % de transferencia:
 * redondearPrecioComercial(techo(neto / (1 − pct/100))), con aritmética exacta.
 *
 * Garantía: `aplicarDescuento(resultado, pct) >= neto`, y es el precio terminado en 90 más chico que
 * la cumple. Ojo: si efectivo tiene un % mayor que transferencia, el precio en efectivo sí puede
 * quedar por debajo del neto.
 * @param neto pesos enteros ≥ 1
 */
export function precioListaDesdeNeto(neto: number, config: ConfigPrecios): number {
  validarMontoEntero(neto, 'neto', 1);
  const descuento = aDecimal(descuentoTransferenciaPct(config));
  const cienPorCiento = CIEN.mantisa * potenciaDeDiez(descuento.escala);
  // Lista mínima: lista × (1 − pct/100) ≥ neto  ⇔  lista ≥ neto × 100% / (100% − pct).
  const minimo = dividirHaciaArriba(BigInt(neto) * cienPorCiento, cienPorCiento - descuento.mantisa);
  if (minimo > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError(`El precio de lista para un neto de ${String(neto)} no entra en un entero seguro`);
  }
  return redondearPrecioComercial(Number(minimo));
}
