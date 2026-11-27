/**
 * Pago con tarjeta por Mercado Pago (Checkout Pro, API de Orders): la lógica de los endpoints, sin Astro.
 *
 *   procesarCheckoutMercadoPago   POST /api/checkout/mercadopago: las mismas validaciones que /api/checkout
 *                                 (crearPedidoCheckout: Zod, Turnstile, rate limits, idempotencia, totales con
 *                                 precio de lista, crear_pedido) y después la order en Mercado Pago.
 *   procesarWebhookMp             POST /api/webhooks/mercadopago: firma → GET de la order → aplicar_order_mp.
 *   reconciliarMercadoPago        POST /api/mercadopago/reconciliar (cron): pedidos con la reserva vencida.
 *   vistaResultadoPago            /pago/resultado: estado REAL (consulta la order si sigue pendiente).
 *
 * Nunca se confía en lo que manda el navegador ni en el cuerpo del webhook: el estado del pago sale SIEMPRE de
 * GET /v1/orders/{id} con el access token de la tienda, y aplicar_order_mp (en la base, bajo el lock del pedido)
 * verifica pedido, order, moneda y monto antes de mover el stock. Todo es idempotente.
 *
 * Logs: sin datos personales (ni email, ni teléfono, ni IP): número de pedido, id de la order y tipo de error.
 */
import { MENSAJE_MP_NO_DISPONIBLE, type CheckoutMercadoPagoRespuesta } from '../checkout/contrato';
import {
  GRACIA_RECONCILIACION_MP_MINUTOS,
  INTERVALO_SINCRONIZAR_RESULTADO_SEGUNDOS,
  MAX_RECONCILIAR_MP_POR_CORRIDA,
  MIN_MINUTOS_ORDER_MP,
} from '../checkout/limites';
import { emailPagoRecibido } from '../email/plantillas';
import { formatearNumeroPedido, parsearNumeroPedido } from '../formato/numeroPedido';
import { avisarAlertaMercadoPago, avisarCuotaEmails, type AlertaMercadoPago, type DepsAviso } from '../pedidos/avisos';
import { crearPedidoCheckout, type DepsCheckout, type PedidoCheckout } from '../pedidos/checkout';
import { rutaPedido, rutaResultadoPago, urlPedidoConToken } from '../pedidos/consulta';
import {
  ESTADOS_PAGADOS,
  type PedidoMp,
  type PedidoPagoCliente,
  type RepositorioPedidos,
  type ResultadoAplicarOrderMp,
} from '../pedidos/repositorio';
import { TOKEN_VALIDO, describirError, generarToken, hmacHex, sha256Hex } from '../pedidos/seguridad';
import {
  ErrorMercadoPago,
  centavos,
  describirErrorMp,
  duracionIso,
  montoMp,
  resumirOrder,
  type ClienteMercadoPago,
  type CuerpoOrderMp,
  type OrderMp,
} from './api';
import { checkoutUrlValida } from './config';
import { verificarFirmaWebhook } from './firma';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Error de Mercado Pago al log (401/403 son de configuración: ALERTA). Nunca el cuerpo de la respuesta. */
function registrarErrorMp(contexto: string, error: unknown): void {
  if (error instanceof ErrorMercadoPago) {
    const texto = `${contexto} (${describirErrorMp(error)})`;
    if (error.status === 401 || error.status === 403) console.error(`ALERTA ${texto}`);
    else if (error.status === 429) console.warn(texto);
    else console.error(texto);
    return;
  }
  console.error(`${contexto} (${describirError(error)})`);
}

// ---------------------------------------------------------------------------
// POST /api/checkout/mercadopago
// ---------------------------------------------------------------------------
export interface DepsMercadoPago extends DepsCheckout {
  mp: ClienteMercadoPago;
  /** En producción la checkout_url tiene que ser https y de Mercado Pago (nunca un redirect abierto). */
  produccion: boolean;
  /** Origen absoluto del sitio (https://sheglam.uy): las back URLs de la order. */
  origen: string;
}

export interface RespuestaCheckoutMp {
  status: number;
  cuerpo: CheckoutMercadoPagoRespuesta;
}

const interno = (): RespuestaCheckoutMp => ({ status: 500, cuerpo: { ok: false, error: 'interno' } });

export async function procesarCheckoutMercadoPago(entrada: unknown, deps: DepsMercadoPago): Promise<RespuestaCheckoutMp> {
  try {
    const r = await crearPedidoCheckout(entrada, deps, { metodos: ['mercadopago'] });
    if (!r.ok) {
      const { status, cuerpo } = r.respuesta;
      return cuerpo.ok ? interno() : { status, cuerpo };
    }
    const p = r.pedido;
    const checkoutUrl = await linkDePago(p, deps);
    if (!checkoutUrl) {
      return { status: 502, cuerpo: { ok: false, error: 'mercadopago', motivo: MENSAJE_MP_NO_DISPONIBLE } };
    }
    return {
      status: 201,
      cuerpo: {
        ok: true,
        pedido: {
          numero: formatearNumeroPedido(p.numero),
          token: p.token,
          total: p.total,
          metodoPago: 'mercadopago',
          urlConfirmacion: rutaPedido(p.numero),
        },
        checkoutUrl,
      },
    };
  } catch (error) {
    console.error(`checkout mercadopago: error interno (${describirError(error)})`);
    return interno();
  }
}

/**
 * X-Idempotency-Key de la order: HMAC de la clave de idempotencia del navegador (no se le manda la clave
 * misma a Mercado Pago). Un reintento del mismo intento de compra manda la MISMA.
 */
export async function claveIdempotenciaMp(p: Pick<PedidoCheckout, 'claves' | 'claveIdempotencia'>): Promise<string> {
  return `sg-mp-${(await hmacHex(p.claves.idempotencia, `mercadopago-order:${p.claveIdempotencia.toLowerCase()}`)).slice(0, 48)}`;
}

/**
 * Cuerpo de la order. Un solo ítem con el total del pedido: así Σ ítems = total_amount EXACTO (el total ya
 * tiene promos, cupón y envío, recalculados en el servidor). Vence a la par de la reserva (vigencia del pedido,
 * fija: un reintento manda el mismo cuerpo con la misma X-Idempotency-Key). Sin Abitab / Red Pagos ('ticket')
 * y con las cuotas sin interés con las que se calculó el precio de lista.
 */
export function cuerpoOrder(pedido: PedidoMp, email: string, urlResultado: string): CuerpoOrderMp {
  const monto = montoMp(pedido.total);
  const cuotas = pedido.cuotas_max;
  return {
    type: 'online',
    processing_mode: 'manual',
    total_amount: monto,
    external_reference: pedido.id,
    expiration_time: duracionIso(pedido.vigencia_minutos),
    payer: { email },
    items: [{ title: `Pedido ${formatearNumeroPedido(pedido.numero)}`, unit_price: monto, quantity: 1 }],
    config: {
      online: { success_url: urlResultado, failure_url: urlResultado, pending_url: urlResultado, auto_return: 'approved' },
      payment_method: {
        max_installments: cuotas,
        not_allowed_types: ['ticket'],
        not_allowed_ids: [],
        ...(cuotas >= 2 ? { installments: { interest_free: { type: 'range' as const, values: [2, cuotas] as [number, number] } } } : {}),
      },
    },
  };
}

/**
 * El link de pago del pedido (o null: no se pudo; el pedido quedó cancelado y la reserva liberada).
 *   - ya pagado → /pago/resultado; ya tenía order → la MISMA checkout_url (reintento idempotente)
 *   - si no, crea la order y la guarda (registrar_order_mp: una por pedido; si un intento simultáneo ya guardó
 *     otra, gana la guardada)
 */
async function linkDePago(p: PedidoCheckout, deps: DepsMercadoPago): Promise<string | null> {
  const numero = formatearNumeroPedido(p.numero);
  const resultado = `${deps.origen}${rutaResultadoPago(p.numero)}`;
  const pedido = await deps.repo.pedidoMp(p.id);
  if (!pedido) throw new Error('pedido_mp: no se encontró el pedido recién creado');
  if (ESTADOS_PAGADOS.has(pedido.estado)) return resultado;
  if (pedido.estado !== 'pendiente_pago') {
    console.warn(`checkout mercadopago: ${numero} ya no está pendiente de pago (${pedido.estado}): no se ofrece el pago`);
    return null;
  }
  if (pedido.mp_checkout_url) return pedido.mp_checkout_url;

  const ahora = (deps.ahora ?? new Date()).getTime();
  const restantes = pedido.reserva_vence_at ? (Date.parse(pedido.reserva_vence_at) - ahora) / 60_000 : 0;
  if (!(restantes >= MIN_MINUTOS_ORDER_MP)) {
    console.warn(`checkout mercadopago: a la reserva de ${numero} le quedan menos de ${String(MIN_MINUTOS_ORDER_MP)} minutos: no se crea la order`);
    return sinOrder(p.id, deps);
  }

  let order: OrderMp;
  try {
    order = await deps.mp.crearOrder(cuerpoOrder(pedido, p.email, resultado), await claveIdempotenciaMp(p));
  } catch (error) {
    registrarErrorMp(`checkout mercadopago: no se pudo crear la order de ${numero}`, error);
    return sinOrder(p.id, deps);
  }
  const url = order.checkout_url ?? '';
  const totalOrder = order.total_amount === null || order.total_amount === undefined ? pedido.total * 100 : centavos(order.total_amount);
  if (order.external_reference !== pedido.id || totalOrder !== pedido.total * 100 || !checkoutUrlValida(url, { produccion: deps.produccion })) {
    console.error(`checkout mercadopago: la order ${order.id} que devolvió Mercado Pago para ${numero} no es la esperada (referencia, monto o checkout_url): no se usa`);
    return sinOrder(p.id, deps);
  }

  const registro = await deps.repo.registrarOrderMp(p.id, order.id, url);
  if (registro.ok) return registro.checkout_url;
  switch (registro.error) {
    case 'distinta':
      return registro.checkout_url;
    case 'estado':
      return ESTADOS_PAGADOS.has(registro.estado) ? resultado : null;
    default:
      throw new Error(`registrar_order_mp: ${registro.error}`);
  }
}

/**
 * No hay order para darle a la clienta. Si mientras tanto un reintento simultáneo guardó una (y su link), esa;
 * si no, se cancela el pedido y se libera la reserva (cancelar_pedido_mp_sin_order: solo si sigue sin order).
 */
async function sinOrder(pedidoId: string, deps: DepsMercadoPago): Promise<string | null> {
  const actual = await deps.repo.pedidoMp(pedidoId);
  if (actual?.estado === 'pendiente_pago' && actual.mp_checkout_url) return actual.mp_checkout_url;
  await deps.repo.cancelarPedidoMpSinOrder(pedidoId);
  return null;
}

// ---------------------------------------------------------------------------
// Aplicar el estado REAL de una order (webhook, reconciliación, página de vuelta)
// ---------------------------------------------------------------------------
export interface DepsSincronizar extends DepsAviso {
  repo: RepositorioPedidos;
  mp: ClienteMercadoPago;
}

export type Sincronizacion =
  | { tipo: 'aplicada'; pedidoId: string; resultado: ResultadoAplicarOrderMp }
  /** Mercado Pago no conoce la order (404). */
  | { tipo: 'desconocida' }
  /** La order no trae la referencia de un pedido de la tienda (no es de este checkout). */
  | { tipo: 'sin_referencia' };

const ALERTA_DE_ACCION: Partial<Record<string, AlertaMercadoPago>> = {
  monto_no_coincide: 'monto_no_coincide',
  pago_sin_stock: 'pago_sin_stock',
  pago_cancelado: 'pago_cancelado',
  reembolso: 'reembolso',
  contracargo: 'contracargo',
  revisar: 'revisar',
};

/**
 * GET /v1/orders/{id} y aplicar_order_mp sobre el pedido de su external_reference (o sobre `pedidoId`, el que
 * tiene guardada esa order: la base verifica que la referencia sea la suya). Puede tirar ErrorMercadoPago
 * (Mercado Pago caído): quien llama decide (el webhook responde 500 y Mercado Pago reintenta).
 */
export async function sincronizarOrder(
  mpOrderId: string,
  deps: DepsSincronizar,
  opciones: { pedidoId?: string | undefined; cancelarCreadaVencida?: boolean; graciaMinutos?: number } = {},
): Promise<Sincronizacion> {
  const order = await deps.mp.obtenerOrder(mpOrderId);
  if (!order) {
    console.warn(`mercadopago: Mercado Pago no conoce la order ${mpOrderId}`);
    return { tipo: 'desconocida' };
  }
  const resumen = resumirOrder(order);
  const referencia = (resumen.external_reference ?? '').trim().toLowerCase();
  const pedidoId = opciones.pedidoId ?? referencia;
  if (!UUID.test(pedidoId)) {
    console.warn(`mercadopago: la order ${order.id} no tiene la referencia de un pedido de la tienda: se ignora`);
    return { tipo: 'sin_referencia' };
  }
  const resultado = await deps.repo.aplicarOrderMp(
    pedidoId,
    { ...resumen, external_reference: referencia || null },
    { cancelarCreadaVencida: opciones.cancelarCreadaVencida ?? false, graciaMinutos: opciones.graciaMinutos ?? GRACIA_RECONCILIACION_MP_MINUTOS },
  );
  await despuesDeAplicar(pedidoId, order.id, resultado, deps);
  return { tipo: 'aplicada', pedidoId, resultado };
}

/** Email "Recibimos tu pago" y alertas a la admin (en segundo plano si se puede; nunca tira). */
async function despuesDeAplicar(pedidoId: string, mpOrderId: string, r: ResultadoAplicarOrderMp, deps: DepsSincronizar): Promise<void> {
  if (!r.ok) {
    if (r.error === 'no_encontrado') {
      console.warn(`mercadopago: la order ${mpOrderId} apunta a un pedido que no existe`);
      return;
    }
    const numero = formatearNumeroPedido(r.numero);
    console.error(`ALERTA mercadopago: la order ${mpOrderId} no corresponde a ${numero} (${r.error}): no se tocó el pedido`);
    if (r.error === 'order_distinta' && r.alerta) await avisarAlertaMercadoPago(deps, { numero: r.numero, tipo: 'order_distinta' });
    return;
  }
  const numero = formatearNumeroPedido(r.numero);
  if (r.accion === 'pagado' || r.accion === 'pagado_tardio') {
    await programarEmailPago(deps, pedidoId, r.numero);
    return;
  }
  const alerta = ALERTA_DE_ACCION[r.accion];
  if (alerta && r.nuevo) {
    console.error(`ALERTA mercadopago: ${numero} → ${r.accion} (order ${mpOrderId}): queda para revisar`);
    await avisarAlertaMercadoPago(deps, { numero: r.numero, tipo: alerta });
  }
}

/**
 * "Recibimos tu pago": una vez por pedido (registrar_email_pago), con un link nuevo cuyo token solo existe en
 * el email (en la base, su hash: token_pago_hash). Un error de email nunca hace fallar el webhook.
 */
async function programarEmailPago(deps: DepsSincronizar, pedidoId: string, numero: number): Promise<void> {
  const enviador = deps.email;
  if (!enviador) return;
  const texto = formatearNumeroPedido(numero);
  const tarea = (async () => {
    const token = generarToken();
    const hash = await sha256Hex(token);
    const registro = await deps.repo.registrarEmailPago(pedidoId, hash);
    if (!registro.ok) {
      if (registro.motivo === 'cuota_dia') console.error(`email: no se manda "Recibimos tu pago" de ${texto} (se llegó a la cuota diaria de emails)`);
      else if (registro.motivo !== 'ya_enviado') console.warn(`email: no se manda "Recibimos tu pago" de ${texto} (${registro.motivo})`);
      return;
    }
    const depsAviso = { repo: deps.repo, email: enviador, origen: deps.origen };
    if (registro.alerta_cuota) await avisarCuotaEmails(depsAviso);
    const datos = await deps.repo.pedidoCliente(numero, hash);
    if (!datos) return;
    const email = emailPagoRecibido(datos, { urlPedido: `${deps.origen ?? ''}${urlPedidoConToken(numero, token)}` });
    await enviador.enviar({ para: registro.email, ...email, idempotencia: `pago-recibido/${texto}` });
  })().catch((error: unknown) => {
    console.error(`email: no se pudo enviar "Recibimos tu pago" de ${texto} (${describirError(error)})`);
  });
  if (deps.enSegundoPlano) deps.enSegundoPlano(tarea);
  else await tarea;
}

// ---------------------------------------------------------------------------
// POST /api/webhooks/mercadopago
// ---------------------------------------------------------------------------
export interface DepsWebhook extends DepsSincronizar {
  /** MP_WEBHOOK_SECRET. Sin él: 503 (no se procesa nada sin poder verificar la firma). */
  secreto: string | null;
  ahora?: Date | undefined;
}

export interface RespuestaWebhook {
  status: 200 | 401 | 500 | 503;
  cuerpo: { ok: boolean };
}

/**
 * Firma (x-signature, x-request-id y data.id del query: src/lib/mercadopago/firma.ts) → 401. El cuerpo y el
 * `type`/`action` de la notificación NO se usan: siempre se consulta GET /v1/orders/{data.id}. Si Mercado Pago
 * no responde → 500 (Mercado Pago reintenta la notificación). Todo lo demás → 200 (también una order que no es
 * de la tienda: reintentarla no cambia nada).
 */
export async function procesarWebhookMp(entrada: { url: URL; headers: Headers }, deps: DepsWebhook): Promise<RespuestaWebhook> {
  if (!deps.secreto) {
    console.error('webhook mercadopago: falta MP_WEBHOOK_SECRET: no se puede verificar la firma (503)');
    return { status: 503, cuerpo: { ok: false } };
  }
  const dataId = entrada.url.searchParams.get('data.id');
  const firma = await verificarFirmaWebhook({
    firma: entrada.headers.get('x-signature'),
    requestId: entrada.headers.get('x-request-id'),
    dataId,
    secreto: deps.secreto,
    ahora: deps.ahora,
  });
  if (!firma.ok || !dataId) {
    console.warn(`webhook mercadopago: notificación rechazada (firma: ${firma.ok ? 'ok' : firma.motivo})`);
    return { status: 401, cuerpo: { ok: false } };
  }
  try {
    await sincronizarOrder(dataId, deps);
    return { status: 200, cuerpo: { ok: true } };
  } catch (error) {
    registrarErrorMp(`webhook mercadopago: no se pudo aplicar la order ${dataId} (Mercado Pago va a reintentar)`, error);
    return { status: 500, cuerpo: { ok: false } };
  }
}

// ---------------------------------------------------------------------------
// POST /api/mercadopago/reconciliar (cron)
// ---------------------------------------------------------------------------
export interface ResultadoReconciliacion {
  revisados: number;
  pagados: number;
  cancelados: number;
  sinCambios: number;
  errores: number;
}

/**
 * Los pedidos de Mercado Pago con la reserva vencida hace más de la gracia (expirar_reservas no los toca: puede
 * haber un pago en vuelo): sin order → se cancelan; con order → se consulta y se aplica su estado (si sigue sin
 * pago, se cancela; si se pagó, queda pagado). Un pago que llegue después igual reactiva el pedido (webhook).
 */
export async function reconciliarMercadoPago(
  deps: DepsSincronizar,
  { limite = MAX_RECONCILIAR_MP_POR_CORRIDA, graciaMinutos = GRACIA_RECONCILIACION_MP_MINUTOS } = {},
): Promise<ResultadoReconciliacion> {
  const r: ResultadoReconciliacion = { revisados: 0, pagados: 0, cancelados: 0, sinCambios: 0, errores: 0 };
  for (const p of await deps.repo.pedidosMpParaReconciliar(limite, graciaMinutos)) {
    r.revisados += 1;
    const numero = formatearNumeroPedido(p.numero);
    try {
      if (!p.mp_order_id) {
        if (await deps.repo.expirarReservaMp(p.id, graciaMinutos)) r.cancelados += 1;
        else r.sinCambios += 1;
        continue;
      }
      const s = await sincronizarOrder(p.mp_order_id, deps, { pedidoId: p.id, cancelarCreadaVencida: true, graciaMinutos });
      if (s.tipo !== 'aplicada') {
        r.errores += 1;
        console.error(`reconciliar mercadopago: ${numero} tiene la order ${p.mp_order_id}, que Mercado Pago no devuelve: revisalo a mano`);
      } else if (!s.resultado.ok) r.errores += 1;
      else if (s.resultado.accion === 'pagado' || s.resultado.accion === 'pagado_tardio') r.pagados += 1;
      else if (s.resultado.accion === 'vencido' || s.resultado.accion === 'cancelado') r.cancelados += 1;
      else r.sinCambios += 1;
    } catch (error) {
      r.errores += 1;
      registrarErrorMp(`reconciliar mercadopago: no se pudo revisar ${numero}`, error);
    }
  }
  return r;
}

// ---------------------------------------------------------------------------
// /pago/resultado
// ---------------------------------------------------------------------------
export type EstadoVistaPago =
  /** Pagado (o más adelante: preparando, enviado…). */
  | 'aprobado'
  /** Mercado Pago lo está procesando (o quedó para revisar): todavía no está confirmado. */
  | 'en_proceso'
  /** Pendiente y sin pago: puede volver al checkout de Mercado Pago. */
  | 'sin_pagar'
  /** Rechazado, vencido o cancelado: reintentar o pagar con transferencia. */
  | 'no_completado'
  /** Mercado Pago cobró, pero el pedido ya estaba cancelado y no se pudo reactivar (p. ej. sin stock):
   *  la tienda tiene que devolver la plata. NUNCA ofrecer reintentar (sería un segundo cobro). */
  | 'cobrado_sin_pedido';

export interface VistaPago {
  numero: number;
  estado: EstadoVistaPago;
  total: number;
  esMercadoPago: boolean;
  /** Solo con 'sin_pagar': volver a pagar en Mercado Pago. */
  checkoutUrl: string | null;
}

export type DepsResultado = Omit<DepsSincronizar, 'mp'> & { mp: ClienteMercadoPago | null; ahora?: Date | undefined };

const EN_PROCESO = new Set(['processing', 'action_required', 'processed']);

function vista(p: PedidoPagoCliente): VistaPago {
  let estado: EstadoVistaPago;
  if (ESTADOS_PAGADOS.has(p.estado)) estado = 'aprobado';
  else if (p.estado === 'cancelado') estado = p.mp_estado === 'processed' ? 'cobrado_sin_pedido' : 'no_completado';
  else if (p.mp_estado && EN_PROCESO.has(p.mp_estado)) estado = 'en_proceso';
  else estado = 'sin_pagar';
  return {
    numero: p.numero,
    estado,
    total: p.total,
    esMercadoPago: p.metodo_pago === 'mercadopago',
    checkoutUrl: estado === 'sin_pagar' ? p.mp_checkout_url : null,
  };
}

/**
 * El estado del pago para la clienta que vuelve de Mercado Pago. Solo con el token del pedido (cookie
 * sg_pago_<numero>): sin él, null (no dice si el pedido existe). Si sigue pendiente y tiene order, la consulta
 * a Mercado Pago en el momento (como mucho una vez cada INTERVALO_SINCRONIZAR_RESULTADO_SEGUNDOS): así el pago
 * se confirma aunque el webhook no haya llegado (o no exista, en desarrollo). Los query params que agrega
 * Mercado Pago a la vuelta (status, payment_id…) se ignoran.
 */
export async function vistaResultadoPago(
  entrada: { numero: string | null; token: string | null | undefined },
  deps: DepsResultado,
): Promise<VistaPago | null> {
  const numero = parsearNumeroPedido(entrada.numero ?? '');
  if (numero === null || !entrada.token || !TOKEN_VALIDO.test(entrada.token)) return null;
  const hash = await sha256Hex(entrada.token);
  let p = await deps.repo.pedidoPagoCliente(numero, hash);
  if (!p) return null;

  const ahora = (deps.ahora ?? new Date()).getTime();
  const reciente = p.mp_sincronizado_at !== null && ahora - Date.parse(p.mp_sincronizado_at) < INTERVALO_SINCRONIZAR_RESULTADO_SEGUNDOS * 1000;
  if (p.metodo_pago === 'mercadopago' && p.estado === 'pendiente_pago' && p.mp_order_id && deps.mp && !reciente) {
    try {
      await sincronizarOrder(p.mp_order_id, { ...deps, mp: deps.mp }, { pedidoId: p.id });
      p = (await deps.repo.pedidoPagoCliente(numero, hash)) ?? p;
    } catch (error) {
      registrarErrorMp(`resultado mercadopago: no se pudo consultar la order de ${formatearNumeroPedido(numero)}`, error);
    }
  }
  return vista(p);
}
