/**
 * "Mercado Pago falso" para los tests (sin internet): la parte de la API de Orders que usa la tienda y un
 * checkout con Aprobar / Rechazar / Dejar pendiente que vuelve a las back URLs.
 *
 *   POST /v1/orders            valida token, X-Idempotency-Key y cuerpo (Σ ítems = total_amount, etc.).
 *                              Misma key + mismo cuerpo → la MISMA order; misma key + otro cuerpo → 409.
 *   GET  /v1/orders/{id}       la order (404 si no existe)
 *   GET  /checkout/{id}        la "página de pago" (HTML con tres botones)
 *   POST /checkout/{id}/{accion}  aprobar | rechazar | pendiente: cambia la order, manda el webhook firmado (si
 *                              está configurado) y redirige (303) a success_url / failure_url / pending_url
 *
 * En Vitest se usa `fetch` (no abre puertos); en Playwright lo levanta scripts/mp-falso.ts. Los cambios de
 * estado también se pueden hacer directo (aprobar, rechazar, cambiar…) y `fallarProximas` simula errores de
 * Mercado Pago (401, 409, 429 con Retry-After, red caída).
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { firmarWebhook } from '../../src/lib/mercadopago/firma';

export interface PagoFalso {
  id: string;
  amount: string;
  paid_amount: string;
  status: string;
  status_detail: string;
}

export interface OrderFalsa {
  id: string;
  status: string;
  status_detail: string;
  external_reference: string;
  total_amount: string;
  total_paid_amount: string;
  currency: string;
  checkout_url: string;
  transactions: { payments: PagoFalso[]; refunds: { id: string; status: string }[]; chargebacks: { id: string; status: string }[] };
  /** Lo que mandó la tienda (para verificar el cuerpo en los tests). */
  cuerpo: CuerpoRecibido;
  idempotencia: string;
}

export interface CuerpoRecibido {
  type: string;
  processing_mode: string;
  total_amount: string;
  external_reference: string;
  expiration_time: string;
  payer: { email: string };
  items: { title: string; unit_price: string; quantity: number }[];
  config: {
    online: { success_url: string; failure_url: string; pending_url: string; auto_return: string };
    payment_method: Record<string, unknown>;
  };
}

/** Un error simulado: 'red' (fetch tira, como un timeout) o una respuesta HTTP de error de Mercado Pago. */
export type FalloMp = 'red' | { status: number; codigo: string; retryAfter?: number };

export interface OpcionesMpFalso {
  /** El access token que acepta (otro → 401 invalid_credentials). */
  token: string;
  /** Origen público del MP falso (para las checkout_url): 'http://127.0.0.1:54329'. */
  base: string;
  /** Si está, al aprobar / rechazar / dejar pendiente desde el checkout manda el webhook firmado. */
  webhook?: { url: string; secreto: string } | null;
}

const MONTO = /^\d{1,13}\.\d{2}$/;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

const json = (status: number, cuerpo: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(cuerpo), { status, headers: { 'content-type': 'application/json', ...headers } });

const errorMp = (status: number, codigo: string, headers: Record<string, string> = {}) =>
  json(status, { errors: [{ code: codigo, message: `Error simulado (${codigo})` }] }, headers);

const centavos = (monto: string) => Math.round(Number(monto) * 100);

function cuerpoValido(c: unknown): c is CuerpoRecibido {
  const b = c as Partial<CuerpoRecibido> | null;
  if (!b || b.type !== 'online' || b.processing_mode !== 'manual') return false;
  if (typeof b.total_amount !== 'string' || !MONTO.test(b.total_amount)) return false;
  if (typeof b.external_reference !== 'string' || b.external_reference.length < 1 || b.external_reference.length > 64) return false;
  if (typeof b.expiration_time !== 'string' || !/^PT(\d+H)?(\d+M)?$/.test(b.expiration_time) || b.expiration_time === 'PT') return false;
  if (typeof b.payer?.email !== 'string' || !b.payer.email.includes('@')) return false;
  if (!Array.isArray(b.items) || b.items.length === 0) return false;
  let suma = 0;
  for (const i of b.items) {
    if (typeof i.title !== 'string' || !i.title || typeof i.unit_price !== 'string' || !MONTO.test(i.unit_price)) return false;
    if (!Number.isInteger(i.quantity) || i.quantity < 1) return false;
    suma += centavos(i.unit_price) * i.quantity;
  }
  if (suma !== centavos(b.total_amount)) return false;
  const online = b.config?.online;
  return !!online && [online.success_url, online.failure_url, online.pending_url].every((u) => typeof u === 'string' && /^https?:\/\//.test(u));
}

export function crearMpFalso(opciones: OpcionesMpFalso) {
  const orders = new Map<string, OrderFalsa>();
  const porClave = new Map<string, { id: string; huella: string }>();
  const fallosCrear: FalloMp[] = [];
  const fallosConsultar: FalloMp[] = [];
  const llamadas = { crear: 0, consultar: 0 };

  const nuevoId = (prefijo: string) => `${prefijo}${randomBytes(13).toString('hex').toUpperCase()}`;

  function publica(o: OrderFalsa) {
    const { cuerpo: _c, idempotencia: _i, ...resto } = o;
    return resto;
  }

  function obtener(id: string): OrderFalsa {
    const o = orders.get(id);
    if (!o) throw new Error(`MP falso: no existe la order ${id}`);
    return o;
  }

  function pago(o: OrderFalsa, status: string, detalle: string, pagado = o.total_amount): PagoFalso {
    return { id: nuevoId('PAY'), amount: o.total_amount, paid_amount: pagado, status, status_detail: detalle };
  }

  const estados = {
    /** processed/accredited. `pagado`/`moneda`: para simular un pago que no coincide con el pedido. */
    aprobar(id: string, { pagado, moneda }: { pagado?: string; moneda?: string } = {}) {
      const o = obtener(id);
      o.status = 'processed';
      o.status_detail = 'accredited';
      o.total_paid_amount = pagado ?? o.total_amount;
      if (moneda) o.currency = moneda;
      o.transactions.payments = [pago(o, 'processed', 'accredited', pagado ?? o.total_amount)];
    },
    rechazar(id: string) {
      const o = obtener(id);
      o.status = 'failed';
      o.status_detail = 'rejected_by_issuer';
      o.transactions.payments = [pago(o, 'failed', 'rejected_by_issuer', '0.00')];
    },
    pendiente(id: string) {
      const o = obtener(id);
      o.status = 'processing';
      o.status_detail = 'in_process';
      o.transactions.payments = [pago(o, 'processing', 'in_process', '0.00')];
    },
    /** canceled/canceled (también es como queda una order vencida: no existe "expired"). */
    cancelar(id: string) {
      const o = obtener(id);
      o.status = 'canceled';
      o.status_detail = 'canceled';
    },
    reembolsar(id: string) {
      const o = obtener(id);
      o.status = 'refunded';
      o.status_detail = 'refunded';
      o.transactions.refunds = [{ id: nuevoId('REF'), status: 'processed' }];
    },
    contracargo(id: string) {
      obtener(id).transactions.chargebacks = [{ id: nuevoId('CHB'), status: 'processed' }];
    },
    cambiar(id: string, cambios: Partial<Omit<OrderFalsa, 'id'>>) {
      Object.assign(obtener(id), cambios);
    },
  };

  /** La notificación firmada que mandaría Mercado Pago (POST <url>?data.id=…&type=order). */
  async function solicitudWebhook(
    id: string,
    { url, secreto, ahora = new Date(), requestId = randomUUID() }: { url: string; secreto: string; ahora?: Date; requestId?: string },
  ): Promise<Request> {
    const ts = String(ahora.getTime());
    const v1 = await firmarWebhook({ dataId: id, requestId, ts, secreto });
    const destino = new URL(url);
    destino.searchParams.set('data.id', id);
    destino.searchParams.set('type', 'order');
    return new Request(destino, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-signature': `ts=${ts},v1=${v1}`, 'x-request-id': requestId },
      body: JSON.stringify({ action: 'order.updated', type: 'order', data: { id } }),
    });
  }

  function crear(req: Request, cuerpo: unknown): Response {
    llamadas.crear += 1;
    const clave = req.headers.get('x-idempotency-key') ?? '';
    if (clave.length < 1 || clave.length > 128) return errorMp(400, 'invalid_idempotency_key');
    if (!cuerpoValido(cuerpo)) return errorMp(400, 'invalid_request');
    const huella = JSON.stringify(cuerpo);
    const previa = porClave.get(clave);
    if (previa) return previa.huella === huella ? json(201, publica(obtener(previa.id))) : errorMp(409, 'idempotency_key_already_used');
    const id = nuevoId('ORD');
    const o: OrderFalsa = {
      id,
      status: 'created',
      status_detail: 'created',
      external_reference: cuerpo.external_reference,
      total_amount: cuerpo.total_amount,
      total_paid_amount: '0.00',
      currency: 'UYU',
      checkout_url: `${opciones.base}/checkout/${id}`,
      transactions: { payments: [], refunds: [], chargebacks: [] },
      cuerpo,
      idempotencia: clave,
    };
    orders.set(id, o);
    porClave.set(clave, { id, huella });
    return json(201, publica(o));
  }

  function paginaCheckout(o: OrderFalsa): Response {
    const boton = (accion: string, texto: string) =>
      `<form method="post" action="/checkout/${o.id}/${accion}"><button type="submit" data-accion="${accion}">${texto}</button></form>`;
    const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Mercado Pago (falso)</title></head>
<body><main><h1>Mercado Pago (falso)</h1><p data-total>Total: $ ${o.total_amount}</p><p>Order ${o.id} (${o.status})</p>
${boton('aprobar', 'Aprobar')}${boton('rechazar', 'Rechazar')}${boton('pendiente', 'Dejar pendiente')}</main></body></html>`;
    return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  }

  async function accionCheckout(o: OrderFalsa, accion: string): Promise<Response> {
    const destinos = { aprobar: 'success_url', rechazar: 'failure_url', pendiente: 'pending_url' } as const;
    if (!(accion in destinos)) return new Response('Acción inválida', { status: 404 });
    const clave = accion as keyof typeof destinos;
    estados[clave](o.id);
    if (opciones.webhook) {
      try {
        await fetch(await solicitudWebhook(o.id, opciones.webhook), { signal: AbortSignal.timeout(20_000) });
      } catch {
        // Como Mercado Pago: si el webhook falla, la vuelta igual sigue (la página de resultado concilia).
      }
    }
    const vuelta = new URL(o.cuerpo.config.online[destinos[clave]]);
    const estadoVuelta = { aprobar: 'approved', rechazar: 'rejected', pendiente: 'pending' }[clave];
    vuelta.searchParams.set('status', estadoVuelta);
    vuelta.searchParams.set('order_id', o.id);
    vuelta.searchParams.set('external_reference', o.external_reference);
    return new Response(null, { status: 303, headers: { location: vuelta.toString() } });
  }

  async function manejar(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const ruta = url.pathname;
    const checkout = /^\/checkout\/([A-Za-z0-9_-]{1,64})(?:\/([a-z]+))?$/.exec(ruta);
    if (checkout) {
      const o = orders.get(checkout[1] ?? '');
      if (!o) return new Response('No existe la order', { status: 404 });
      if (req.method === 'GET' && !checkout[2]) return paginaCheckout(o);
      if (req.method === 'POST' && checkout[2]) return accionCheckout(o, checkout[2]);
      return new Response('Método no permitido', { status: 405 });
    }

    if (!ruta.startsWith('/v1/orders')) return errorMp(404, 'not_found');
    if (req.headers.get('authorization') !== `Bearer ${opciones.token}`) return errorMp(401, 'invalid_credentials');

    if (ruta === '/v1/orders' && req.method === 'POST') {
      const fallo = fallosCrear.shift();
      if (fallo && fallo !== 'red') {
        llamadas.crear += 1;
        return errorMp(fallo.status, fallo.codigo, fallo.retryAfter === undefined ? {} : { 'retry-after': String(fallo.retryAfter) });
      }
      let cuerpo: unknown;
      try {
        cuerpo = await req.json();
      } catch {
        return errorMp(400, 'invalid_json');
      }
      return crear(req, cuerpo);
    }
    const consulta = /^\/v1\/orders\/([^/]+)$/.exec(ruta);
    if (consulta && req.method === 'GET') {
      llamadas.consultar += 1;
      const fallo = fallosConsultar.shift();
      if (fallo && fallo !== 'red') return errorMp(fallo.status, fallo.codigo);
      const id = decodeURIComponent(consulta[1] ?? '');
      const o = ID.test(id) ? orders.get(id) : undefined;
      return o ? json(200, publica(o)) : errorMp(404, 'order_not_found');
    }
    return errorMp(404, 'not_found');
  }

  /** fetch para inyectar en crearClienteMercadoPago (Vitest): un fallo 'red' tira como un timeout. */
  const fetchFalso: typeof fetch = async (entrada, init) => {
    const req = new Request(entrada, init);
    const ruta = new URL(req.url).pathname;
    const cola = req.method === 'POST' && ruta === '/v1/orders' ? fallosCrear : req.method === 'GET' ? fallosConsultar : null;
    if (cola?.[0] === 'red') {
      cola.shift();
      if (cola === fallosCrear) llamadas.crear += 1;
      else llamadas.consultar += 1;
      const error = new Error('The operation was aborted due to timeout');
      error.name = 'TimeoutError';
      throw error;
    }
    return manejar(req);
  };

  return {
    orders,
    llamadas,
    manejar,
    fetch: fetchFalso,
    solicitudWebhook,
    ...estados,
    /** Las próximas creaciones fallan así (en orden). */
    fallarProximasCreaciones(...fallos: FalloMp[]) {
      fallosCrear.push(...fallos);
    },
    /** Las próximas consultas fallan así (en orden). */
    fallarProximasConsultas(...fallos: FalloMp[]) {
      fallosConsultar.push(...fallos);
    },
    /** La order que se creó para un pedido (por external_reference). */
    dePedido(pedidoId: string): OrderFalsa | undefined {
      return [...orders.values()].find((o) => o.external_reference === pedidoId);
    },
  };
}

export type MpFalso = ReturnType<typeof crearMpFalso>;
