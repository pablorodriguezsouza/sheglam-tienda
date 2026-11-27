/**
 * "Recalcular precios de lista" (panel → Configuración → Pagos y precios): cuando cambian las comisiones,
 * el precio de lista de cada producto se recalcula MANTENIENDO SU NETO ACTUAL (lo que la tienda recibe con
 * transferencia con la configuración guardada):
 *   neto    = aplicarDescuento(lista, % de transferencia actual)       (mínimo $ 1)
 *   después = precioListaDesdeNeto(neto, configuración nueva)         (hacia arriba a …90)
 * La base hace la misma cuenta (admin_recalcular_precios, aritmética decimal exacta) y es la que aplica;
 * esto es para mostrar el ejemplo en vivo en el formulario y para comprobar que las dos coinciden
 * (tests/db/admin-contenido.test.ts).
 */
import { aplicarDescuento, descuentoTransferenciaPct, precioListaDesdeNeto } from './calcularPrecios';
import type { ConfigPrecios } from './tipos';

export interface Recalculo {
  neto: number;
  despues: number;
}

export function recalcularPrecioLista(lista: number, actual: ConfigPrecios, nueva: ConfigPrecios): Recalculo {
  const neto = Math.max(1, aplicarDescuento(lista, descuentoTransferenciaPct(actual)));
  return { neto, despues: precioListaDesdeNeto(neto, nueva) };
}

export interface ProductoRecalculo {
  id: string;
  nombre: string;
  precio_lista: number;
  precio_anterior: number | null;
}

export interface FilaRecalculo extends Recalculo {
  id: string;
  nombre: string;
  antes: number;
  precio_anterior: number | null;
  /** El tachado se queda; si deja de ser mayor que el precio nuevo, se quita (null). */
  precio_anterior_despues: number | null;
  cambia: boolean;
}

export interface VistaPreviaRecalculo {
  pctActual: number;
  pctNuevo: number;
  filas: FilaRecalculo[];
  /** Cuántos productos cambian (precio de lista o tachado). */
  cambian: number;
}

export function vistaPreviaRecalcular(productos: readonly ProductoRecalculo[], actual: ConfigPrecios, nueva: ConfigPrecios): VistaPreviaRecalculo {
  const filas = productos.map((p): FilaRecalculo => {
    const { neto, despues } = recalcularPrecioLista(p.precio_lista, actual, nueva);
    const anteriorDespues = p.precio_anterior !== null && p.precio_anterior > despues ? p.precio_anterior : null;
    return {
      id: p.id,
      nombre: p.nombre,
      antes: p.precio_lista,
      neto,
      despues,
      precio_anterior: p.precio_anterior,
      precio_anterior_despues: anteriorDespues,
      cambia: despues !== p.precio_lista || anteriorDespues !== p.precio_anterior,
    };
  });
  return {
    pctActual: descuentoTransferenciaPct(actual),
    pctNuevo: descuentoTransferenciaPct(nueva),
    filas,
    cambian: filas.filter((f) => f.cambia).length,
  };
}
