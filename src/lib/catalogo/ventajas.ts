/**
 * La franja de ventajas que va debajo de la portada. Todo sale de la configuración (panel → Configuración); lo
 * que no aplica no se muestra. Puro (tests/unit/ventajas.test.ts).
 */
import { ConfigEnviosSchema } from '../checkout/contrato';
import { formatearPorcentaje, formatearPrecio } from '../formato/moneda';
import { descuentoTransferenciaPct } from '../precios/calcularPrecios';
import type { ConfigPublica } from './tipos';

export interface Ventaja {
  id: 'envio' | 'cuotas' | 'transferencia' | 'retiro';
  emoji: string;
  texto: string;
}

export function ventajasDe(config: ConfigPublica): Ventaja[] {
  const leidos = ConfigEnviosSchema.safeParse(config.envios);
  const envios = leidos.success ? leidos.data : {};
  const ventajas: Ventaja[] = [];

  // "Envío gratis" solo si hay algún envío habilitado que la tienda cobre: con retiro (ya es gratis) o agencia
  // "paga al recibir" (lo cobra la agencia) el monto mínimo no cambia nada.
  const montevideo = envios.entrega_montevideo;
  const interior = envios.agencia_interior;
  const seCobra =
    (montevideo?.habilitado === true && (montevideo.precio ?? 0) > 0) ||
    (interior?.habilitado === true && interior.modo === 'precio_fijo' && (interior.precio ?? 0) > 0);
  if (config.envio_gratis_umbral !== null && seCobra) {
    // Espacio duro: en el celular no se corta entre el "$" y el número.
    ventajas.push({ id: 'envio', emoji: '🎁', texto: `Envío gratis desde ${formatearPrecio(config.envio_gratis_umbral).replace(' ', ' ')}` });
  }

  if (config.cuotas_sin_interes_max > 1) {
    ventajas.push({ id: 'cuotas', emoji: '💳', texto: `Hasta ${String(config.cuotas_sin_interes_max)} cuotas sin interés` });
  }

  let descuento = 0;
  try {
    descuento = descuentoTransferenciaPct(config);
  } catch {
    // Configuración inválida: no se promete ningún descuento.
  }
  if (descuento > 0) {
    ventajas.push({ id: 'transferencia', emoji: '✨', texto: `−${formatearPorcentaje(descuento, 2)} con transferencia` });
  }

  if (envios.retiro_salinas?.habilitado === true) ventajas.push({ id: 'retiro', emoji: '📍', texto: 'Retiro en Salinas' });
  return ventajas;
}
