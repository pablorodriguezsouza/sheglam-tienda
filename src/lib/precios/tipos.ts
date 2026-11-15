/**
 * Tipos de la lógica de precios de SHE GLAM.
 * Montos: pesos uruguayos enteros. Porcentajes: de 0 a 100 (10,35% se escribe 10.35).
 */

/** Insumos de precios que se guardan en `settings` (se guardan los insumos, no solo el resultado). */
export interface ConfigPrecios {
  /** Comisión de cobro de Mercado Pago, sin IVA (ej. 5.99). */
  mp_comision_pct: number;
  /** Costo adicional por ofrecer cuotas sin interés, sin IVA (ej. 2.49). */
  mp_cuotas_sin_interes_pct: number;
  /** IVA sobre las comisiones de Mercado Pago, no sobre la venta (ej. 22). */
  iva_pct: number;
  /** Máximo de cuotas sin interés con tarjeta. Tiene que coincidir con lo configurado en la cuenta de MP. */
  cuotas_sin_interes_max: 1 | 3 | 6 | 9 | 12;
  /** Si no es null, es el % de descuento por transferencia y se usa tal cual (no se redondea). */
  descuento_transferencia_pct_override: number | null;
  /** % de descuento pagando en efectivo; null = el mismo % que transferencia. */
  descuento_efectivo_pct: number | null;
}

/** Resultado de `calcularPrecios`: lo que muestran card, ficha, carrito y checkout. */
export interface Precios {
  /** Precio con tarjeta (contado o cuotas sin interés, mismo precio). */
  lista: number;
  /** Cantidad de cuotas sin interés (= `cuotas_sin_interes_max`). */
  cuotas: number;
  /** Valor de cada cuota, redondeado al peso hacia arriba. */
  valorCuota: number;
  /** Precio pagando con transferencia (redondeado al peso hacia abajo). */
  transferencia: number;
  /** Precio pagando en efectivo (redondeado al peso hacia abajo). */
  efectivo: number;
  /** `lista - transferencia`. */
  ahorro: number;
  /** % de descuento por transferencia que se muestra; es siempre el mismo que se aplica. */
  ahorroPct: number;
  /** `lista - efectivo`. */
  ahorroEfectivo: number;
  /** % de descuento en efectivo que se muestra; es siempre el mismo que se aplica. */
  ahorroEfectivoPct: number;
}
