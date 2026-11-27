/**
 * Cliente mínimo de la API de Orders de Mercado Pago (Checkout Pro), con fetch: sin SDK.
 *
 *   POST /v1/orders        crea la order (headers Authorization: Bearer <token> y X-Idempotency-Key)
 *   GET  /v1/orders/{id}   la order con su estado REAL (lo único en lo que se confía)
 *
 * Las respuestas se validan con Zod y los montos llegan como texto ("1490.00"): se pasan a centavos enteros.
 * Los errores nunca llevan el cuerpo de la respuesta (puede repetir el email de la clienta): solo el status y,
 * si tiene un formato razonable, el código de error de Mercado Pago (p. ej. idempotency_key_already_used).
 */
import { z } from 'zod';
import { DATA_ID } from './firma';

export const URL_API_MP = 'https://api.mercadopago.com';
/** Tiempo máximo por llamada (el webhook tiene que responder en menos de 22 s). */
export const TIMEOUT_MP_MS = 8000;

export class ErrorMercadoPago extends Error {
  constructor(
    readonly operacion: 'crear' | 'consultar',
    /** HTTP status de Mercado Pago; null si no respondió (red, timeout). */
    readonly status: number | null,
    mensaje: string,
    /** Código de error de Mercado Pago ('invalid_credentials', 'idempotency_key_already_used', …), si vino. */
    readonly codigo: string | null = null,
    /** 429: segundos del header Retry-After (si vino). */
    readonly reintentarEnSegundos: number | null = null,
  ) {
    super(`Mercado Pago (${operacion}): ${mensaje}${codigo ? ` [${codigo}]` : ''}`);
    this.name = 'ErrorMercadoPago';
  }
}

const CAUSAS: Readonly<Record<number, string>> = {
  400: 'solicitud rechazada (revisá el cuerpo de la order)',
  401: 'credenciales inválidas: revisá MP_ACCESS_TOKEN (la API de Orders no acepta credenciales de prueba: en el sandbox van las credenciales de PRODUCCIÓN de un usuario de prueba)',
  403: 'sin permiso para esta operación (revisá la aplicación y las credenciales en el panel de Mercado Pago)',
  409: 'la X-Idempotency-Key ya se usó (idempotency_key_already_used)',
  423: 'la order está bloqueada por otra operación en curso (resource_locked)',
  429: 'demasiadas solicitudes (too_many_requests)',
};

/** Texto para el log (sin datos personales) de un error de Mercado Pago, con la causa más probable. */
export function describirErrorMp(error: ErrorMercadoPago): string {
  let causa = error.status === null ? null : (CAUSAS[error.status] ?? (error.status >= 500 ? 'error de Mercado Pago' : null));
  if (causa && error.status === 429 && error.reintentarEnSegundos !== null) {
    causa += `; reintentar en ${String(error.reintentarEnSegundos)} s`;
  }
  return `${error.message}${causa ? `: ${causa}` : ''}`;
}

const CODIGO_ERROR = /^[a-z][a-z0-9_]{1,60}$/;

/** El código de error del cuerpo ({ errors: [{ code }] }, { code } o { error }), solo si parece un código. */
async function codigoDeError(r: Response): Promise<string | null> {
  try {
    const texto = await r.text();
    if (texto.length > 16_384) return null;
    const json = JSON.parse(texto) as { errors?: { code?: unknown }[]; code?: unknown; error?: unknown } | null;
    for (const c of [json?.errors?.[0]?.code, json?.code, json?.error]) {
      if (typeof c === 'string' && CODIGO_ERROR.test(c)) return c;
    }
    return null;
  } catch {
    return null;
  }
}

function segundosRetryAfter(r: Response): number | null {
  const valor = r.headers.get('retry-after')?.trim() ?? '';
  return /^\d{1,6}$/.test(valor) ? Number(valor) : null;
}

const monto = z.union([z.string().max(20), z.number()]);
const textoCorto = z.string().max(120);

export const PagoOrderMpSchema = z.object({
  id: z.string().max(80).nullish(),
  amount: monto.nullish(),
  paid_amount: monto.nullish(),
  status: textoCorto.nullish(),
  status_detail: textoCorto.nullish(),
});

const MovimientoMpSchema = z.object({ id: z.string().max(80).nullish(), status: textoCorto.nullish() });

export const OrderMpSchema = z.object({
  id: z.string().regex(DATA_ID),
  status: z.string().min(1).max(60),
  status_detail: z.string().max(60).nullish(),
  external_reference: z.string().max(200).nullish(),
  total_amount: monto.nullish(),
  total_paid_amount: monto.nullish(),
  currency: z.string().max(10).nullish(),
  checkout_url: z.string().max(2048).nullish(),
  transactions: z
    .object({
      payments: z.array(PagoOrderMpSchema).max(50).nullish(),
      refunds: z.array(MovimientoMpSchema).max(50).nullish(),
      chargebacks: z.array(MovimientoMpSchema).max(50).nullish(),
    })
    .nullish(),
});
export type OrderMp = z.infer<typeof OrderMpSchema>;

/** Monto de la API ("1490.00", "1490", 1490.5) → centavos enteros; null si no es un monto válido. */
export function centavos(valor: string | number | null | undefined): number | null {
  if (typeof valor === 'number') {
    if (!Number.isFinite(valor) || valor < 0) return null;
    const c = Math.round(valor * 100);
    return Math.abs(c - valor * 100) < 1e-6 && Number.isSafeInteger(c) ? c : null;
  }
  const m = /^(\d{1,13})(?:\.(\d{1,2}))?$/.exec(valor?.trim() ?? '');
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

/** Pesos enteros → "1490.00" (como pide total_amount / unit_price). */
export function montoMp(pesos: number): string {
  if (!Number.isSafeInteger(pesos) || pesos < 0) throw new RangeError(`Monto inválido: ${String(pesos)}`);
  return `${String(pesos)}.00`;
}

/** Minutos → duración ISO 8601 ("PT2H", "PT1H30M", "PT45M"). */
export function duracionIso(minutos: number): string {
  const m = Math.max(1, Math.floor(minutos));
  const horas = Math.floor(m / 60);
  const resto = m % 60;
  return `PT${horas > 0 ? `${String(horas)}H` : ''}${resto > 0 ? `${String(resto)}M` : ''}`;
}

/**
 * Lo que la base necesita de la order (aplicar_order_mp): sin datos de la clienta.
 *   pagado_centavos      total_paid_amount de la order
 *   acreditado_centavos  suma de los pagos processed/accredited (paid_amount o, si falta, amount). Para dar el
 *                        pedido por pagado, los dos tienen que ser el total del pedido
 *   pago_id              el del pago acreditado (o el último) si tiene un formato razonable
 *   contracargo          la order tiene contracargos (transactions.chargebacks)
 */
export interface ResumenOrderMp {
  id: string;
  status: string;
  status_detail: string;
  external_reference: string | null;
  currency: string | null;
  total_centavos: number | null;
  pagado_centavos: number | null;
  acreditado_centavos: number | null;
  pago_id: string | null;
  contracargo: boolean;
}

const normalizar = (texto: string | null | undefined) => (texto ?? '').trim().toLowerCase();
const estaAcreditado = (p: z.infer<typeof PagoOrderMpSchema>) =>
  normalizar(p.status) === 'processed' && normalizar(p.status_detail) === 'accredited';

export function resumirOrder(order: OrderMp): ResumenOrderMp {
  const pagos = order.transactions?.payments ?? [];
  const pago = pagos.find(estaAcreditado) ?? pagos.at(-1);
  let acreditado: number | null = 0;
  for (const p of pagos.filter(estaAcreditado)) {
    const c = centavos(p.paid_amount ?? p.amount);
    acreditado = c === null || acreditado === null ? null : acreditado + c;
  }
  return {
    id: order.id,
    status: normalizar(order.status),
    status_detail: normalizar(order.status_detail),
    external_reference: order.external_reference ?? null,
    currency: order.currency ?? null,
    total_centavos: centavos(order.total_amount),
    pagado_centavos: centavos(order.total_paid_amount ?? '0'),
    acreditado_centavos: acreditado,
    pago_id: pago?.id && DATA_ID.test(pago.id) ? pago.id : null,
    contracargo: (order.transactions?.chargebacks ?? []).length > 0,
  };
}

/**
 * Cuerpo de POST /v1/orders (Checkout Pro: type online, processing_mode manual). Solo los campos que documenta
 * la API de Orders para Uruguay (sin notification_url: el webhook se configura en el panel).
 */
export interface CuerpoOrderMp {
  type: 'online';
  processing_mode: 'manual';
  /** = Σ items unit_price × quantity, con 2 decimales. */
  total_amount: string;
  /** El id (uuid) del pedido: máximo 64 caracteres. */
  external_reference: string;
  /** Duración ISO 8601 ("PT1H59M"): la order vence a la par de la reserva. */
  expiration_time: string;
  payer: { email: string };
  items: { title: string; unit_price: string; quantity: number }[];
  config: {
    online: { success_url: string; failure_url: string; pending_url: string; auto_return: 'approved' | 'all' };
    payment_method: {
      max_installments: number;
      /** 'ticket': Abitab / Red Pagos (efectivo): no se ofrecen. */
      not_allowed_types: string[];
      not_allowed_ids: string[];
      /** Cuotas sin interés (las absorbe la tienda: ya están en el precio de lista). Solo con 2 o más. */
      installments?: { interest_free: { type: 'range'; values: [number, number] } };
    };
  };
}

export interface ClienteMercadoPago {
  /** Crea la order. Misma `idempotencia` → la MISMA order (Mercado Pago no crea otra). */
  crearOrder(cuerpo: CuerpoOrderMp, idempotencia: string): Promise<OrderMp>;
  /** La order con su estado actual; null si Mercado Pago no la conoce (404). */
  obtenerOrder(id: string): Promise<OrderMp | null>;
}

export interface OpcionesClienteMp {
  token: string;
  /** Base de la API (solo fuera de producción se puede cambiar: MP falso de los tests). */
  apiUrl?: string | undefined;
  fetch?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
}

export function crearClienteMercadoPago({ token, apiUrl = URL_API_MP, fetch: f, timeoutMs = TIMEOUT_MP_MS }: OpcionesClienteMp): ClienteMercadoPago {
  // Sin `this`: en Workers, fetch guardado en un objeto y llamado como método tira "Illegal invocation".
  const llamar = f ?? ((entrada: RequestInfo | URL, init?: RequestInit) => fetch(entrada, init));
  const base = apiUrl.replace(/\/+$/, '');

  async function pedir(operacion: 'crear' | 'consultar', ruta: string, init: RequestInit): Promise<Response> {
    try {
      return await llamar(`${base}${ruta}`, {
        ...init,
        headers: { accept: 'application/json', authorization: `Bearer ${token}`, ...(init.headers as Record<string, string>) },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const nombre = error instanceof Error ? error.name : 'error';
      throw new ErrorMercadoPago(operacion, null, `sin respuesta (${nombre})`);
    }
  }

  async function leer(operacion: 'crear' | 'consultar', r: Response): Promise<OrderMp> {
    let json: unknown;
    try {
      json = await r.json();
    } catch {
      throw new ErrorMercadoPago(operacion, r.status, 'respuesta que no es JSON');
    }
    const order = OrderMpSchema.safeParse(json);
    if (!order.success) throw new ErrorMercadoPago(operacion, r.status, 'respuesta con un formato inesperado');
    return order.data;
  }

  const fallo = async (operacion: 'crear' | 'consultar', r: Response) =>
    new ErrorMercadoPago(operacion, r.status, `HTTP ${String(r.status)}`, await codigoDeError(r), segundosRetryAfter(r));

  return {
    async crearOrder(cuerpo, idempotencia) {
      const r = await pedir('crear', '/v1/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-idempotency-key': idempotencia },
        body: JSON.stringify(cuerpo),
      });
      if (!r.ok) throw await fallo('crear', r);
      return leer('crear', r);
    },
    async obtenerOrder(id) {
      if (!DATA_ID.test(id)) return null;
      const r = await pedir('consultar', `/v1/orders/${encodeURIComponent(id)}`, { method: 'GET' });
      if (r.status === 404) {
        await r.body?.cancel().catch(() => undefined);
        return null;
      }
      if (!r.ok) throw await fallo('consultar', r);
      return leer('consultar', r);
    },
  };
}
