/**
 * Precio en el formulario de producto del panel, con dos modos:
 *   - 'lista': la admin carga el precio de lista (= tarjeta) y ve lo que queda con transferencia/efectivo.
 *   - 'neto':  carga lo que quiere cobrar (con transferencia) y el precio de lista sale de
 *              precioListaDesdeNeto (redondeado hacia arriba a …90).
 * En los dos se muestran SIEMPRE los dos valores (lista y transferencia/efectivo) con calcularPrecios, la
 * misma función que usan la card, la ficha, el carrito y el checkout. Lo que se guarda es el precio de lista;
 * la base lo vuelve a validar.
 */
import { calcularPrecios, precioListaDesdeNeto } from './calcularPrecios';
import type { ConfigPrecios, Precios } from './tipos';

export type ModoPrecio = 'lista' | 'neto';

/** Tope de cualquier precio del panel (igual que admin_guardar_producto). */
export const PRECIO_MAXIMO = 10_000_000;

/**
 * Lo que escribe la admin → pesos enteros: "1390", "1.390", "$ 1.390". null si no es un entero de pesos
 * entre 1 y PRECIO_MAXIMO (centavos, letras, "1.5", 0…).
 */
export function parsearMonto(texto: string): number | null {
  const limpio = texto.replace(/[\s$]/g, '');
  if (!/^(\d+|\d{1,3}(\.\d{3})+)$/.test(limpio)) return null;
  const monto = Number(limpio.replaceAll('.', ''));
  return monto >= 1 && monto <= PRECIO_MAXIMO ? monto : null;
}

export type ResultadoPrecio =
  | {
      ok: true;
      modo: ModoPrecio;
      /** Lo que escribió (lista o neto, según el modo). */
      ingresado: number;
      /** El precio de lista que se guarda. */
      lista: number;
      precios: Precios;
    }
  | { ok: false; error: string };

export const MENSAJE_PRECIO_VACIO = 'Cargá el precio.';
export const MENSAJE_PRECIO_INVALIDO = 'Escribí un número entero de pesos, sin centavos (por ejemplo 1390).';
export const MENSAJE_PRECIO_ALTO = 'Ese precio es demasiado alto.';
export const MENSAJE_CONFIG_INVALIDA = 'No pudimos calcular los precios con la configuración actual (revisá Configuración).';

export function resolverPrecio(modo: ModoPrecio, texto: string, config: ConfigPrecios): ResultadoPrecio {
  const ingresado = parsearMonto(texto);
  if (ingresado === null) return { ok: false, error: texto.trim() === '' ? MENSAJE_PRECIO_VACIO : MENSAJE_PRECIO_INVALIDO };
  let lista: number;
  let precios: Precios;
  try {
    lista = modo === 'lista' ? ingresado : precioListaDesdeNeto(ingresado, config);
    precios = calcularPrecios(lista, config);
  } catch {
    return { ok: false, error: MENSAJE_CONFIG_INVALIDA };
  }
  if (lista > PRECIO_MAXIMO) return { ok: false, error: MENSAJE_PRECIO_ALTO };
  return { ok: true, modo, ingresado, lista, precios };
}

/**
 * Texto del campo al cambiar de modo, para que el precio no cambie de golpe: a 'neto' se pasa lo que queda
 * con transferencia; a 'lista', el precio de lista calculado. Si el precio actual no es válido, queda igual.
 * (Un precio de lista que no termina en 90, al pasar por el neto, se redondea a …90: se ve en los dos
 * valores lado a lado antes de guardar.)
 */
export function textoAlCambiarModo(nuevo: ModoPrecio, actual: ResultadoPrecio, texto: string): string {
  if (!actual.ok || actual.modo === nuevo) return texto;
  return String(nuevo === 'neto' ? actual.precios.transferencia : actual.lista);
}

export type ResultadoPrecioAnterior = { ok: true; valor: number | null } | { ok: false; error: string };

/** Precio anterior (tachado), opcional: vacío = sin tachado; si está, mayor que el de lista. */
export function validarPrecioAnterior(texto: string, lista: number | null): ResultadoPrecioAnterior {
  if (texto.trim() === '') return { ok: true, valor: null };
  const valor = parsearMonto(texto);
  if (valor === null) return { ok: false, error: MENSAJE_PRECIO_INVALIDO };
  if (lista !== null && valor <= lista) {
    return { ok: false, error: 'El precio anterior (el tachado) tiene que ser mayor que el precio de lista.' };
  }
  return { ok: true, valor };
}
