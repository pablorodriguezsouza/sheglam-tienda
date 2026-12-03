/**
 * Seguimiento de pedido (/seguimiento): número (SG-000123) + email → línea de tiempo del pedido.
 *
 * Anti-enumeración: si el número y el email no coinciden, la respuesta es la MISMA (mensaje, status y
 * forma) que si el pedido no existe, y tarda lo mismo: la base hace una sola consulta con las dos
 * condiciones y la respuesta no sale antes de TIEMPO_MINIMO_SEGUIMIENTO_MS (encuentre o no, falle o no).
 * Rate limit de la conexión individual y Turnstile (action 'seguimiento') si está configurado. Un formato
 * inválido (número o email mal escritos) se avisa enseguida: no dice nada de ningún pedido.
 *
 * Lo que se muestra es lo mínimo (seguimiento_pedido): estados con fecha, envío, agencia y número de
 * seguimiento, prendas y total. Nada de nombre, dirección, teléfono ni email.
 */
import { LIMITES_IP, TIEMPO_MINIMO_SEGUIMIENTO_MS } from '../checkout/limites';
import { parsearNumeroPedido } from '../formato/numeroPedido';
import { describirError } from '../pedidos/seguridad';
import { EmailClientaSchema, clavesDe, conTiempoMinimo, limitarConexion, verificarCaptcha, type DepsClientas } from './comun';
import type { EstadoPedidoSeguimiento, Seguimiento } from './repositorio';

export const MAX_BYTES_SEGUIMIENTO = 4 * 1024;

/** El MISMO mensaje si el pedido no existe o si el email no es el del pedido. */
export const MENSAJE_SEGUIMIENTO_NO_ENCONTRADO =
  'No encontramos un pedido con ese número y ese email. Revisá que estén bien escritos (el número aparece en la página de confirmación del pedido). Si lo perdiste, escribinos por WhatsApp 🤎';
export const MENSAJE_NUMERO_INVALIDO = 'Revisá el número de pedido: tiene la forma SG-000123.';

export type ResultadoSeguimiento =
  | { resultado: 'encontrado'; pedido: Seguimiento }
  | { resultado: 'no_encontrado' }
  | { resultado: 'invalido'; campo: 'numero' | 'email'; mensaje: string }
  | { resultado: 'turnstile' }
  | { resultado: 'limite'; reintentarEnSegundos: number }
  | { resultado: 'error' };

export interface EntradaSeguimiento {
  numero: string;
  email: string;
  turnstile?: string | undefined;
}

export async function consultarSeguimiento(entrada: EntradaSeguimiento, deps: DepsClientas): Promise<ResultadoSeguimiento> {
  const numero = parsearNumeroPedido(entrada.numero.slice(0, 40));
  if (numero === null) return { resultado: 'invalido', campo: 'numero', mensaje: MENSAJE_NUMERO_INVALIDO };
  const email = EmailClientaSchema.safeParse(entrada.email);
  if (!email.success) return { resultado: 'invalido', campo: 'email', mensaje: email.error.issues[0]?.message ?? 'Revisá el email.' };
  const token = entrada.turnstile && entrada.turnstile.length <= 2048 ? entrada.turnstile : undefined;
  if (deps.turnstile && !token) return { resultado: 'turnstile' };
  try {
    const claves = await clavesDe(deps);
    const espera = await limitarConexion(deps, claves, 'seguimiento', LIMITES_IP.seguimiento);
    if (espera > 0) return { resultado: 'limite', reintentarEnSegundos: espera };
    const captcha = await verificarCaptcha(deps, claves, token, 'seguimiento');
    if (captcha === 'turnstile') return { resultado: 'turnstile' };
    if (captcha !== 'ok') return { resultado: 'limite', reintentarEnSegundos: captcha };
  } catch (error) {
    console.error(`seguimiento: error interno (${describirError(error)})`);
    return { resultado: 'error' };
  }
  // Desde acá, el mismo tiempo mínimo para todo resultado.
  try {
    const pedido = await conTiempoMinimo(deps, TIEMPO_MINIMO_SEGUIMIENTO_MS, () => deps.clientas.seguimientoPedido(numero, email.data));
    return pedido ? { resultado: 'encontrado', pedido } : { resultado: 'no_encontrado' };
  } catch (error) {
    console.error(`seguimiento: error interno (${describirError(error)})`);
    return { resultado: 'error' };
  }
}

// ---------------------------------------------------------------------------
// Línea de tiempo
// ---------------------------------------------------------------------------
export interface PasoSeguimiento {
  clave: EstadoPedidoSeguimiento;
  titulo: string;
  /** ISO, o null si todavía no pasó (o no hay registro). */
  fecha: string | null;
  estado: 'hecho' | 'actual' | 'pendiente';
  detalle: string | null;
}

const CAMINO = ['pendiente_pago', 'pagado', 'preparando', 'enviado', 'entregado'] as const satisfies readonly EstadoPedidoSeguimiento[];

function tituloDe(estado: EstadoPedidoSeguimiento, p: Seguimiento): string {
  switch (estado) {
    case 'pendiente_pago':
      return 'Recibimos tu pedido';
    case 'pagado':
      return 'Pago confirmado';
    case 'preparando':
      return 'Lo estamos preparando';
    case 'enviado':
      return p.metodo_envio === 'retiro_salinas' ? 'Listo para retirar en Salinas' : 'Enviado';
    case 'entregado':
      return p.metodo_envio === 'retiro_salinas' ? 'Retirado' : 'Entregado';
    case 'cancelado':
      return 'Cancelado';
  }
}

function detalleDe(estado: EstadoPedidoSeguimiento, p: Seguimiento, actual: boolean): string | null {
  if (estado === 'pendiente_pago' && actual) {
    return p.metodo_pago === 'mercadopago'
      ? 'Esperando la confirmación de Mercado Pago.'
      : p.metodo_pago === 'transferencia'
        ? 'Esperando tu transferencia.'
        : 'Te escribimos por WhatsApp para coordinar el pago en efectivo.';
  }
  if (estado === 'enviado' && p.metodo_envio !== 'retiro_salinas') {
    const partes = [p.metodo_envio === 'agencia_interior' && p.agencia ? `Por ${p.agencia}.` : null, p.seguimiento ? `Número de seguimiento: ${p.seguimiento}` : null];
    const texto = partes.filter(Boolean).join(' ');
    return texto || null;
  }
  if (estado === 'cancelado') return 'Si tenés dudas, escribinos por WhatsApp.';
  return null;
}

/**
 * Pasos para mostrar: recibido → pagado → preparando → enviado (o "listo para retirar") → entregado, con la
 * fecha en que se llegó a cada uno (la ÚLTIMA vez: un pedido reactivado muestra la fecha nueva). Un pedido
 * cancelado muestra los pasos a los que llegó y "Cancelado" al final.
 */
export function lineaDeTiempo(p: Seguimiento): PasoSeguimiento[] {
  const fechas = new Map<EstadoPedidoSeguimiento, string>();
  for (const e of p.eventos) fechas.set(e.estado, e.fecha);
  const recibido = (estado: PasoSeguimiento['estado']): PasoSeguimiento => ({
    clave: 'pendiente_pago',
    titulo: tituloDe('pendiente_pago', p),
    fecha: p.creado_at,
    estado,
    detalle: detalleDe('pendiente_pago', p, estado === 'actual'),
  });

  if (p.estado === 'cancelado') {
    const alcanzados = CAMINO.slice(1)
      .filter((e) => fechas.has(e))
      .map((e): PasoSeguimiento => ({ clave: e, titulo: tituloDe(e, p), fecha: fechas.get(e) ?? null, estado: 'hecho', detalle: null }));
    return [
      recibido('hecho'),
      ...alcanzados,
      { clave: 'cancelado', titulo: tituloDe('cancelado', p), fecha: fechas.get('cancelado') ?? null, estado: 'actual', detalle: detalleDe('cancelado', p, true) },
    ];
  }

  const indiceActual = CAMINO.indexOf(p.estado);
  return CAMINO.map((e, i): PasoSeguimiento => {
    if (i === 0) return recibido(indiceActual === 0 ? 'actual' : 'hecho');
    const estado = i < indiceActual ? 'hecho' : i === indiceActual ? 'actual' : 'pendiente';
    return {
      clave: e,
      titulo: tituloDe(e, p),
      fecha: estado === 'pendiente' ? null : (fechas.get(e) ?? null),
      estado,
      detalle: estado === 'pendiente' ? null : detalleDe(e, p, estado === 'actual'),
    };
  });
}
