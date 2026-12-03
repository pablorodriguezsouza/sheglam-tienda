/**
 * Reglas de envío del checkout (puras): qué datos pide cada método, si está habilitado, si se puede
 * pagar en efectivo y cuánto cuesta. La configuración sale de settings (leída fresca de la base).
 */
import type { ConfigEnvios, MetodoEnvio, MetodoPago } from '../checkout/contrato';
import type { Departamento } from '../validacion/uruguay';

/** El envío de la solicitud ya validada por CheckoutSolicitudSchema (textos recortados, vacíos → undefined). */
export interface SolicitudEnvio {
  metodo: MetodoEnvio;
  departamento?: Departamento | undefined;
  localidad?: string | undefined;
  direccion?: string | undefined;
  agencia?: string | undefined;
  notas?: string | undefined;
}

export interface DatosEnvioPedido {
  metodo: MetodoEnvio;
  departamento: string | null;
  localidad: string | null;
  direccion: string | null;
  agencia: string | null;
  notas: string | null;
}

export interface ConfigEnvioCheckout {
  envios: ConfigEnvios;
  efectivoMetodosEnvio: readonly MetodoEnvio[];
}

export type ResultadoEnvio =
  | { ok: true; datos: DatosEnvioPedido; costo: number }
  | { ok: false; error: 'envio'; motivo: string }
  | { ok: false; error: 'validacion'; campos: Record<string, string> };

export const NOMBRE_ENVIO: Readonly<Record<MetodoEnvio, string>> = {
  retiro_salinas: 'retiro en Salinas',
  entrega_montevideo: 'entrega en Montevideo',
  agencia_interior: 'envío por agencia',
};

/** ['a', 'b', 'c'] → 'a, b o c'. */
function listaHumana(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} o ${items.at(-1) as string}`;
}

/** Datos obligatorios según el método (no depende de la config). */
export function camposFaltantesEnvio(envio: SolicitudEnvio): Record<string, string> {
  const campos: Record<string, string> = {};
  if (envio.metodo === 'entrega_montevideo') {
    if (!envio.departamento) campos['envio.departamento'] = 'Elegí tu departamento';
    if (!envio.direccion) campos['envio.direccion'] = 'Escribí la dirección de entrega';
  } else if (envio.metodo === 'agencia_interior') {
    if (!envio.departamento) campos['envio.departamento'] = 'Elegí tu departamento';
    if (!envio.localidad) campos['envio.localidad'] = 'Escribí tu ciudad o localidad';
    if (!envio.agencia) campos['envio.agencia'] = 'Elegí la agencia';
  }
  return campos;
}

/**
 * Costo del envío antes de "envío gratis". Retiro: 0. Agencia: 0 si se paga al recibir, o el precio
 * fijo configurado. Montevideo: el precio configurado (las zonas todavía no cambian el precio).
 */
export function costoEnvio(metodo: MetodoEnvio, envios: ConfigEnvios): number {
  if (metodo === 'entrega_montevideo') return envios.entrega_montevideo?.precio ?? 0;
  if (metodo === 'agencia_interior') {
    const agencia = envios.agencia_interior;
    return agencia?.modo === 'precio_fijo' ? (agencia.precio ?? 0) : 0;
  }
  return 0;
}

/** Valida el envío contra la config y arma lo que se guarda en el pedido (solo los datos necesarios). */
export function resolverEnvio(
  envio: SolicitudEnvio,
  metodoPago: MetodoPago,
  config: ConfigEnvioCheckout,
): ResultadoEnvio {
  const faltantes = camposFaltantesEnvio(envio);
  if (Object.keys(faltantes).length > 0) return { ok: false, error: 'validacion', campos: faltantes };

  if (config.envios[envio.metodo]?.habilitado !== true) {
    return { ok: false, error: 'envio', motivo: 'Este método de envío no está disponible por ahora. Elegí otro 🤎' };
  }
  if (metodoPago === 'efectivo' && !config.efectivoMetodosEnvio.includes(envio.metodo)) {
    const opciones = config.efectivoMetodosEnvio.filter((m) => config.envios[m]?.habilitado !== false).map((m) => NOMBRE_ENVIO[m]);
    return {
      ok: false,
      error: 'envio',
      motivo:
        opciones.length > 0
          ? `El pago en efectivo es solo con ${listaHumana(opciones)}. Elegí transferencia o cambiá el envío.`
          : 'Por ahora no aceptamos pagos en efectivo. Elegí transferencia.',
    };
  }

  const notas = envio.notas ?? null;
  const costo = costoEnvio(envio.metodo, config.envios);
  switch (envio.metodo) {
    case 'retiro_salinas':
      return {
        ok: true,
        costo,
        datos: { metodo: envio.metodo, departamento: null, localidad: null, direccion: null, agencia: null, notas },
      };
    case 'entrega_montevideo':
      if (envio.departamento !== 'Montevideo') {
        return {
          ok: false,
          error: 'envio',
          motivo: `La entrega a domicilio es solo en Montevideo.${config.envios.agencia_interior?.habilitado ? ' Para el resto del país elegí envío por agencia.' : ''}`,
        };
      }
      return {
        ok: true,
        costo,
        datos: {
          metodo: envio.metodo,
          departamento: 'Montevideo',
          localidad: envio.localidad ?? null,
          direccion: envio.direccion ?? null,
          agencia: null,
          notas,
        },
      };
    case 'agencia_interior': {
      const pedida = (envio.agencia ?? '').toLowerCase();
      const agencia = (config.envios.agencia_interior?.agencias ?? []).find((a) => a.trim().toLowerCase() === pedida);
      if (!agencia)
        return { ok: false, error: 'validacion', campos: { 'envio.agencia': 'Elegí una agencia de la lista' } };
      return {
        ok: true,
        costo,
        datos: {
          metodo: envio.metodo,
          departamento: envio.departamento ?? null,
          localidad: envio.localidad ?? null,
          direccion: envio.direccion ?? null,
          agencia: agencia.trim(),
          notas,
        },
      };
    }
  }
}
