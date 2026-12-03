/**
 * Mercado Pago de punta a punta contra las funciones SQL reales (PGlite + migraciones + seed) y el
 * "MP falso" (tests/mp/mp-falso.ts) inyectado como fetch: checkout, webhook firmado, reconciliación de
 * vencidos, pago tardío, página de vuelta, errores de Mercado Pago y permisos de la migración.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { MENSAJE_MP_NO_DISPONIBLE, type CheckoutMercadoPagoRespuesta } from '../../src/lib/checkout/contrato';
import { PLAZOS_RESERVA_POR_DEFECTO as PLAZOS } from '../../src/lib/checkout/limites';
import type { EnviadorEmail, MensajeEmail } from '../../src/lib/email/resend';
import { crearClienteMercadoPago } from '../../src/lib/mercadopago/api';
import {
  claveIdempotenciaMp,
  procesarCheckoutMercadoPago,
  procesarWebhookMp,
  reconciliarMercadoPago,
  sincronizarOrder,
  vistaResultadoPago,
  type DepsMercadoPago,
} from '../../src/lib/mercadopago/pago';
import { crearPedidoCheckout, procesarCheckout } from '../../src/lib/pedidos/checkout';
import { obtenerPedidoCliente } from '../../src/lib/pedidos/consulta';
import { clavesServidor } from '../../src/lib/pedidos/seguridad';
import { crearMpFalso, type MpFalso } from '../mp/mp-falso';
import { crearBase, type Base } from './base';
import { SECRETO_TEST, crearRepositorioPglite, type RepositorioPglite } from './repositorio-pglite';

const ORIGEN = 'http://localhost:4321';
const BASE_MP = 'http://mp.falso';
const TOKEN_MP = 'TEST-token-del-mp-falso';
const SECRETO_WEBHOOK = 'secreto-del-webhook-de-prueba';
const EMAIL_ADMIN = 'noe.admin@sheglam.uy';

let base: Base;
let repo: RepositorioPglite;
let mp: MpFalso;
let enviados: MensajeEmail[] = [];
const enviador: EnviadorEmail = {
  enviar: (m) => {
    enviados.push(m);
    return Promise.resolve();
  },
};

beforeAll(async () => {
  base = await crearBase();
  repo = crearRepositorioPglite(base);
  mp = crearMpFalso({ token: TOKEN_MP, base: BASE_MP });
  await base.db.query(`update public.settings set max_emails_dia = 10000, email_avisos_admin = $1 where id = 1`, [EMAIL_ADMIN]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const cliente = () => crearClienteMercadoPago({ token: TOKEN_MP, apiUrl: BASE_MP, fetch: mp.fetch });

let ultimaIp = 0;
const ipNueva = () => `2001:db8:${(++ultimaIp).toString(16)}::1`;
let ultimaClienta = 0;
function contactoNuevo() {
  ultimaClienta += 1;
  return { nombre: 'Noelia Pérez', email: `mp${String(ultimaClienta)}@test.uy`, telefono: `09${String(2_000_000 + ultimaClienta)}` };
}

const depsMp = (cambios: Partial<DepsMercadoPago> = {}): DepsMercadoPago => ({
  repo,
  ip: ipNueva(),
  secreto: SECRETO_TEST,
  maxSiteverifyMinuto: 1_000_000,
  mp: cliente(),
  produccion: false,
  origen: ORIGEN,
  email: enviador,
  ...cambios,
});

const depsSync = () => ({ repo, mp: cliente(), email: enviador, origen: ORIGEN });

async function variante(slug: string, stock: number, indice = 0): Promise<string> {
  const { rows } = await base.db.query<{ id: string }>(
    `select v.id from public.product_variants v join public.products p on p.id = v.product_id
     where p.slug = $1 order by v.sku offset $2 limit 1`,
    [slug, indice],
  );
  const id = rows[0]!.id;
  await base.db.query(`update public.product_variants set stock = $2, stock_reservado = 0 where id = $1`, [id, stock]);
  return id;
}

async function stockDe(id: string) {
  return (await base.db.query<{ stock: number; stock_reservado: number }>(`select stock, stock_reservado from public.product_variants where id = $1`, [id])).rows[0]!;
}

interface Fila {
  id: string;
  numero: number;
  estado: string;
  total: number;
  mp_order_id: string | null;
  mp_estado: string | null;
  para_revisar: boolean;
  vencido_at: string | null;
  reserva_horas: number;
  email_enviado_at: string | null;
}
async function fila(numero: number): Promise<Fila> {
  const { rows } = await base.db.query<Fila>(
    `select id, numero::int, estado, total, mp_order_id, mp_estado, para_revisar, vencido_at, email_enviado_at,
            round(extract(epoch from (reserva_vence_at - created_at)) / 3600)::int as reserva_horas
     from public.orders where numero = $1`,
    [numero],
  );
  return rows[0]!;
}
const notas = async (id: string) =>
  (await base.db.query<{ nota: string }>(`select nota from public.order_events where order_id = $1 order by created_at, id`, [id])).rows.map((r) => r.nota);
const contarPedidos = async () => (await base.db.query<{ n: number }>(`select count(*)::int as n from public.orders`)).rows[0]!.n;
const limpiarAvisos = () => base.db.exec(`delete from public.avisos_admin; update public.emails_dia set criticos = 0;`);

function solicitud(items: { varianteId: string; cantidad: number }[], totalEsperado: number, cambios: Record<string, unknown> = {}) {
  return {
    items,
    contacto: contactoNuevo(),
    envio: { metodo: 'entrega_montevideo', departamento: 'Montevideo', direccion: 'Bv. Artigas 1234' },
    metodoPago: 'mercadopago',
    aceptaTerminos: true,
    totalEsperado,
    claveIdempotencia: randomUUID(),
    ...cambios,
  };
}

type Ok = Extract<CheckoutMercadoPagoRespuesta, { ok: true }>;
function esOk(c: CheckoutMercadoPagoRespuesta): asserts c is Ok {
  expect(c, JSON.stringify(c)).toMatchObject({ ok: true });
}

/** Total real (precio de lista) con un primer intento con totalEsperado 0 → 409 precio_cambio. */
async function totalMp(varianteId: string, cantidad = 1): Promise<number> {
  const previa = await procesarCheckoutMercadoPago(solicitud([{ varianteId, cantidad }], 0), depsMp());
  expect(previa.status).toBe(409);
  return (previa.cuerpo as { totales: { total: number } }).totales.total;
}

async function comprar(varianteId: string, { deps = depsMp(), cantidad = 1 } = {}) {
  const total = await totalMp(varianteId, cantidad);
  const s = solicitud([{ varianteId, cantidad }], total);
  const r = await procesarCheckoutMercadoPago(s, deps);
  esOk(r.cuerpo);
  const numero = Number(r.cuerpo.pedido.numero.slice(3));
  const pedido = await fila(numero);
  const order = mp.dePedido(pedido.id);
  if (!order) throw new Error('no se creó la order');
  return { r: r.cuerpo, s, total, numero, pedido, order, deps };
}

async function webhook(orderId: string, { secretoFirma = SECRETO_WEBHOOK, ahora }: { secretoFirma?: string; ahora?: Date } = {}) {
  const req = await mp.solicitudWebhook(orderId, { url: `${ORIGEN}/api/webhooks/mercadopago`, secreto: secretoFirma, ...(ahora ? { ahora } : {}) });
  return procesarWebhookMp({ url: new URL(req.url), headers: req.headers }, { ...depsSync(), secreto: SECRETO_WEBHOOK });
}

const vencer = (id: string, minutos = 20) =>
  base.db.query(`update public.orders set reserva_vence_at = now() - make_interval(mins => $2) where id = $1`, [id, minutos]);

// ---------------------------------------------------------------------------------------------

describe('checkout con Mercado Pago', () => {
  it('aprobado: precio de lista, order con Σ ítems = total y el webhook firmado lo marca pagado (stock y email)', async () => {
    const calza = await variante('calza-scrunch', 3);
    const { r, s, total, numero, pedido, order } = await comprar(calza);

    expect(r.checkoutUrl).toBe(order.checkout_url);
    expect(r.checkoutUrl.startsWith(`${BASE_MP}/checkout/ORD`)).toBe(true);
    expect(r.pedido).toMatchObject({ metodoPago: 'mercadopago', total, urlConfirmacion: `/pedido/${r.pedido.numero}` });
    // 1490 (lista, sin descuento por método) + 250 de envío
    expect(total).toBe(1740);
    expect(pedido).toMatchObject({ estado: 'pendiente_pago', total, mp_order_id: order.id, mp_estado: 'created', reserva_horas: PLAZOS.mercadoPago });
    expect(await stockDe(calza)).toEqual({ stock: 3, stock_reservado: 1 });

    // El cuerpo de la order: lo que pide la API de Orders, recalculado en el servidor.
    const resultado = `${ORIGEN}/pago/resultado?pedido=${r.pedido.numero}`;
    expect(order.cuerpo).toEqual({
      type: 'online',
      processing_mode: 'manual',
      total_amount: '1740.00',
      external_reference: pedido.id,
      expiration_time: 'PT2H',
      payer: { email: s.contacto.email },
      items: [{ title: `Pedido ${r.pedido.numero}`, unit_price: '1740.00', quantity: 1 }],
      config: {
        online: { success_url: resultado, failure_url: resultado, pending_url: resultado, auto_return: 'approved' },
        payment_method: {
          max_installments: 6,
          not_allowed_types: ['ticket'],
          not_allowed_ids: [],
          installments: { interest_free: { type: 'range', values: [2, 6] } },
        },
      },
    });
    // La X-Idempotency-Key sale de la clave del navegador, pero no es la clave.
    expect(order.idempotencia).toMatch(/^sg-mp-[0-9a-f]{48}$/);
    expect(order.idempotencia).not.toContain(s.claveIdempotencia);
    expect(order.idempotencia).toBe(await claveIdempotenciaMp({ claves: await clavesServidor(SECRETO_TEST), claveIdempotencia: s.claveIdempotencia }));

    // Volver de Mercado Pago sin pagar: el pedido sigue pendiente.
    const token = r.pedido.token;
    expect(await vistaResultadoPago({ numero: r.pedido.numero, token }, { ...depsSync() })).toMatchObject({ estado: 'sin_pagar', checkoutUrl: order.checkout_url });

    enviados = [];
    mp.aprobar(order.id);
    expect(await webhook(order.id)).toEqual({ status: 200, cuerpo: { ok: true } });
    expect(await fila(numero)).toMatchObject({ estado: 'pagado', mp_estado: 'processed' });
    expect(await stockDe(calza)).toEqual({ stock: 2, stock_reservado: 0 });
    const { rows: pagos } = await base.db.query<{ mp_payment_id: string }>(`select mp_payment_id from public.orders where id = $1`, [pedido.id]);
    expect(pagos[0]!.mp_payment_id).toBe(order.transactions.payments[0]!.id);

    // "Recibimos tu pago", con un link propio que abre el pedido.
    expect(enviados).toHaveLength(1);
    const email = enviados[0]!;
    expect(email).toMatchObject({ para: s.contacto.email, idempotencia: `pago-recibido/${r.pedido.numero}` });
    expect(email.asunto).toBe(`Recibimos tu pago: pedido ${r.pedido.numero} 🤎`);
    const tokenEmail = /#t=([A-Za-z0-9_-]+)/.exec(email.texto)?.[1];
    expect(tokenEmail).toBeTruthy();
    expect(tokenEmail).not.toBe(token);
    expect(await obtenerPedidoCliente(r.pedido.numero, tokenEmail, repo)).toMatchObject({ estado: 'pagado', metodoPago: 'mercadopago' });
    expect(await vistaResultadoPago({ numero: r.pedido.numero, token }, depsSync())).toMatchObject({ estado: 'aprobado', total });
  });

  it('webhook duplicado (y concurrente): no descuenta stock dos veces ni manda otro email', async () => {
    const calza = await variante('calza-scrunch', 4);
    const { numero, order, pedido } = await comprar(calza);
    mp.aprobar(order.id);
    enviados = [];
    const respuestas = await Promise.all([webhook(order.id), webhook(order.id)]);
    expect(respuestas.map((x) => x.status)).toEqual([200, 200]);
    expect(await webhook(order.id)).toMatchObject({ status: 200 });
    expect(await fila(numero)).toMatchObject({ estado: 'pagado' });
    expect(await stockDe(calza)).toEqual({ stock: 3, stock_reservado: 0 });
    expect(enviados.filter((m) => m.asunto.startsWith('Recibimos tu pago'))).toHaveLength(1);
    const { rows } = await base.db.query<{ n: number }>(`select count(*)::int as n from public.mp_events where order_id = $1`, [pedido.id]);
    expect(rows[0]!.n).toBe(1);
  });

  it('reintento con la misma clave (también simultáneo): la MISMA checkoutUrl, un solo pedido y una sola order', async () => {
    const calza = await variante('calza-scrunch', 5);
    const total = await totalMp(calza);
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], total);
    const deps = depsMp();
    const antes = mp.llamadas.crear;
    const pedidosAntes = await contarPedidos();
    const [a, b] = await Promise.all([procesarCheckoutMercadoPago(s, deps), procesarCheckoutMercadoPago(s, deps)]);
    esOk(a.cuerpo);
    esOk(b.cuerpo);
    expect(b.cuerpo.checkoutUrl).toBe(a.cuerpo.checkoutUrl);
    const c = await procesarCheckoutMercadoPago(s, deps);
    esOk(c.cuerpo);
    expect(c.cuerpo.checkoutUrl).toBe(a.cuerpo.checkoutUrl);
    expect(c.cuerpo.pedido.token).toBe(a.cuerpo.pedido.token);
    expect(await contarPedidos()).toBe(pedidosAntes + 1);
    // Dos llamadas simultáneas pueden llegar a Mercado Pago con la MISMA key (devuelve la misma order); el
    // reintento posterior ya no llama.
    expect(mp.llamadas.crear - antes).toBeLessThanOrEqual(2);
    const url = a.cuerpo.checkoutUrl;
    expect([...mp.orders.values()].filter((o) => o.checkout_url === url)).toHaveLength(1);
    expect(await stockDe(calza)).toEqual({ stock: 5, stock_reservado: 1 });
  });

  it('rechazado: el webhook cancela el pedido y libera la reserva; la vuelta dice que no se completó', async () => {
    const calza = await variante('calza-scrunch', 2);
    const { r, numero, order } = await comprar(calza);
    mp.rechazar(order.id);
    expect(await webhook(order.id)).toMatchObject({ status: 200 });
    const f = await fila(numero);
    expect(f).toMatchObject({ estado: 'cancelado', mp_estado: 'failed' });
    expect(f.vencido_at).not.toBeNull(); // reactivable si igual llegara un pago
    expect(await stockDe(calza)).toEqual({ stock: 2, stock_reservado: 0 });
    expect(await vistaResultadoPago({ numero: r.pedido.numero, token: r.pedido.token }, depsSync())).toMatchObject({ estado: 'no_completado' });
  });

  it('pendiente (processing): no se toca el pedido ni el stock; la vuelta dice "en proceso"', async () => {
    const calza = await variante('calza-scrunch', 2);
    const { r, numero, order } = await comprar(calza);
    mp.pendiente(order.id);
    expect(await webhook(order.id)).toMatchObject({ status: 200 });
    expect(await fila(numero)).toMatchObject({ estado: 'pendiente_pago', mp_estado: 'processing' });
    expect(await stockDe(calza)).toEqual({ stock: 2, stock_reservado: 1 });
    expect(await vistaResultadoPago({ numero: r.pedido.numero, token: r.pedido.token }, depsSync())).toMatchObject({ estado: 'en_proceso' });
  });

  it('firma inválida o vieja → 401 sin consultar a Mercado Pago; sin MP_WEBHOOK_SECRET → 503', async () => {
    const calza = await variante('calza-scrunch', 2);
    const { numero, order } = await comprar(calza);
    mp.aprobar(order.id);
    const consultas = mp.llamadas.consultar;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await webhook(order.id, { secretoFirma: 'otro-secreto' })).toEqual({ status: 401, cuerpo: { ok: false } });
    expect(await webhook(order.id, { ahora: new Date(Date.now() - 60 * 60 * 1000) })).toMatchObject({ status: 401 });
    // Sin firma, o con el data.id cambiado en la URL.
    const req = await mp.solicitudWebhook(order.id, { url: `${ORIGEN}/api/webhooks/mercadopago`, secreto: SECRETO_WEBHOOK });
    const otraUrl = new URL(req.url);
    otraUrl.searchParams.set('data.id', 'ORD0000000000000000000000000');
    expect(await procesarWebhookMp({ url: otraUrl, headers: req.headers }, { ...depsSync(), secreto: SECRETO_WEBHOOK })).toMatchObject({ status: 401 });
    expect(await procesarWebhookMp({ url: new URL(req.url), headers: new Headers() }, { ...depsSync(), secreto: SECRETO_WEBHOOK })).toMatchObject({ status: 401 });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await procesarWebhookMp({ url: new URL(req.url), headers: req.headers }, { ...depsSync(), secreto: null })).toEqual({ status: 503, cuerpo: { ok: false } });
    expect(mp.llamadas.consultar).toBe(consultas);
    expect(await fila(numero)).toMatchObject({ estado: 'pendiente_pago' });
  });

  it('Mercado Pago caído al consultar → 500 (Mercado Pago reintenta) y después se aplica', async () => {
    const calza = await variante('calza-scrunch', 2);
    const { numero, order } = await comprar(calza);
    mp.aprobar(order.id);
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mp.fallarProximasConsultas('red');
    expect(await webhook(order.id)).toEqual({ status: 500, cuerpo: { ok: false } });
    mp.fallarProximasConsultas({ status: 423, codigo: 'resource_locked' });
    expect(await webhook(order.id)).toMatchObject({ status: 500 });
    expect(errores.mock.calls.flat().join(' ')).toContain('resource_locked');
    expect(await fila(numero)).toMatchObject({ estado: 'pendiente_pago' });
    expect(await webhook(order.id)).toMatchObject({ status: 200 });
    expect(await fila(numero)).toMatchObject({ estado: 'pagado' });
  });

  it('monto o moneda distintos: NO se marca pagado; evento, para revisar y alerta a la admin', async () => {
    await limpiarAvisos();
    const calza = await variante('calza-scrunch', 3);
    const { numero, order, pedido } = await comprar(calza);
    mp.aprobar(order.id, { pagado: '1.00' });
    enviados = [];
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await webhook(order.id)).toMatchObject({ status: 200 });
    expect(await fila(numero)).toMatchObject({ estado: 'pendiente_pago', para_revisar: true });
    expect(await stockDe(calza)).toEqual({ stock: 3, stock_reservado: 1 });
    expect((await notas(pedido.id)).some((n) => n.includes('no coincide con el pedido'))).toBe(true);
    const alerta = enviados.find((m) => m.para === EMAIL_ADMIN);
    expect(alerta?.asunto).toContain('no coincide');
    expect(alerta?.texto).toContain(`SG-${String(numero).padStart(6, '0')}`);

    // Moneda distinta (con el monto bien): tampoco.
    const otro = await comprar(calza);
    mp.aprobar(otro.order.id, { moneda: 'USD' });
    await webhook(otro.order.id);
    expect(await fila(otro.numero)).toMatchObject({ estado: 'pendiente_pago', para_revisar: true });
    // total_paid_amount bien pero el pago acreditado no: tampoco.
    const tercero = await comprar(calza, { deps: depsMp() });
    mp.aprobar(tercero.order.id);
    tercero.order.transactions.payments[0]!.paid_amount = '10.00';
    await webhook(tercero.order.id);
    expect(await fila(tercero.numero)).toMatchObject({ estado: 'pendiente_pago', para_revisar: true });
  });

  it('external_reference ajeno: otro método, un pedido que no existe, sin referencia u otra order del mismo pedido', async () => {
    await limpiarAvisos();
    const calza = await variante('calza-scrunch', 6);
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    // Una order que apunta a un pedido de TRANSFERENCIA: no lo toca.
    const transferencia = await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { metodoPago: 'transferencia' }),
      { repo, ip: ipNueva(), secreto: SECRETO_TEST, maxSiteverifyMinuto: 1_000_000 },
    );
    expect(transferencia.status).toBe(201);
    const numeroTransferencia = Number((transferencia.cuerpo as { pedido: { numero: string } }).pedido.numero.slice(3));
    const pedidoTransferencia = await fila(numeroTransferencia);
    const { order } = await comprar(calza);
    mp.cambiar(order.id, { external_reference: pedidoTransferencia.id });
    mp.aprobar(order.id);
    expect(await webhook(order.id)).toMatchObject({ status: 200 });
    expect(await fila(numeroTransferencia)).toMatchObject({ estado: 'pendiente_pago', mp_order_id: null });
    expect(errores.mock.calls.flat().join(' ')).toContain('metodo');

    // Un uuid que no es un pedido, y una referencia que no es un uuid: 200 sin tocar nada.
    const fantasma = await comprar(calza);
    mp.cambiar(fantasma.order.id, { external_reference: randomUUID() });
    mp.aprobar(fantasma.order.id);
    expect(await webhook(fantasma.order.id)).toMatchObject({ status: 200 });
    mp.cambiar(fantasma.order.id, { external_reference: 'otra-cosa' });
    expect(await webhook(fantasma.order.id)).toMatchObject({ status: 200 });
    expect(await fila(fantasma.numero)).toMatchObject({ estado: 'pendiente_pago' });

    // Otra order (pagada) con la referencia de un pedido que ya tiene la suya: alerta urgente, pedido intacto.
    const a = await comprar(calza);
    const otra = await cliente().crearOrder({ ...a.order.cuerpo } as never, 'otra-clave-de-idempotencia');
    mp.aprobar(otra.id);
    enviados = [];
    expect(await webhook(otra.id)).toMatchObject({ status: 200 });
    expect(await fila(a.numero)).toMatchObject({ estado: 'pendiente_pago', mp_order_id: a.order.id, para_revisar: true });
    expect(enviados.find((m) => m.para === EMAIL_ADMIN)?.asunto).toContain('URGENTE');
    // Una order desconocida para Mercado Pago (404): 200, nada.
    expect(await webhook('ORD00000000000000000000NOEXISTE')).toMatchObject({ status: 200 });
  });

  it('precio manipulado o método equivocado: no se crea pedido ni order', async () => {
    const calza = await variante('calza-scrunch', 2);
    const total = await totalMp(calza);
    const crear = mp.llamadas.crear;
    const pedidos = await contarPedidos();
    // El navegador dice que paga menos: el servidor recalcula (precio de lista) y pide confirmar.
    const barato = await procesarCheckoutMercadoPago(solicitud([{ varianteId: calza, cantidad: 1 }], total - 149), depsMp());
    expect(barato).toMatchObject({ status: 409, cuerpo: { ok: false, error: 'precio_cambio', totales: { total } } });
    // Transferencia por el endpoint de Mercado Pago, y Mercado Pago por el de transferencia: 400 metodoPago.
    const transf = await procesarCheckoutMercadoPago(solicitud([{ varianteId: calza, cantidad: 1 }], total, { metodoPago: 'transferencia' }), depsMp());
    expect(transf).toMatchObject({ status: 400, cuerpo: { error: 'validacion', campos: { metodoPago: expect.any(String) } } });
    const mpEnManual = await procesarCheckout(solicitud([{ varianteId: calza, cantidad: 1 }], total), {
      repo,
      ip: ipNueva(),
      secreto: SECRETO_TEST,
    });
    expect(mpEnManual).toMatchObject({ status: 400, cuerpo: { error: 'validacion', campos: { metodoPago: expect.any(String) } } });
    expect(mp.llamadas.crear).toBe(crear);
    expect(await contarPedidos()).toBe(pedidos);
  });

  it('stock insuficiente → 409 stock, sin order', async () => {
    const calza = await variante('calza-scrunch', 1);
    const total = await totalMp(calza);
    const crear = mp.llamadas.crear;
    const r = await procesarCheckoutMercadoPago(solicitud([{ varianteId: calza, cantidad: 2 }], total * 2), depsMp());
    expect(r).toMatchObject({ status: 409, cuerpo: { error: 'stock' } });
    expect(mp.llamadas.crear).toBe(crear);
  });

  it('Mercado Pago caído o con error (red, 401, 409, 429): 502 con el mensaje, pedido cancelado y reserva liberada; logs sin datos personales', async () => {
    const calza = await variante('calza-scrunch', 2);
    const total = await totalMp(calza);
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const avisos = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fallos = [
      'red' as const,
      { status: 401, codigo: 'invalid_credentials' },
      { status: 409, codigo: 'idempotency_key_already_used' },
      { status: 429, codigo: 'too_many_requests', retryAfter: 30 },
      { status: 500, codigo: 'internal_error' },
    ];
    for (const fallo of fallos) {
      mp.fallarProximasCreaciones(fallo);
      const s = solicitud([{ varianteId: calza, cantidad: 1 }], total);
      const r = await procesarCheckoutMercadoPago(s, depsMp());
      expect(r).toEqual({ status: 502, cuerpo: { ok: false, error: 'mercadopago', motivo: MENSAJE_MP_NO_DISPONIBLE } });
      const { rows } = await base.db.query<{ estado: string }>(`select estado from public.orders where email = $1`, [s.contacto.email]);
      expect(rows.map((x) => x.estado)).toEqual(['cancelado']);
      expect(await stockDe(calza)).toEqual({ stock: 2, stock_reservado: 0 });
      const log = [...errores.mock.calls, ...avisos.mock.calls].flat().join(' ');
      expect(log).not.toContain(s.contacto.email);
      expect(log).not.toContain(s.contacto.telefono.slice(2));
    }
    const log = [...errores.mock.calls, ...avisos.mock.calls].flat().join(' ');
    expect(log).toContain('sin respuesta (TimeoutError)');
    expect(log).toContain('ALERTA');
    expect(log).toContain('invalid_credentials');
    expect(log).toContain('idempotency_key_already_used');
    expect(log).toContain('reintentar en 30 s');
    // Después, un intento nuevo anda.
    const ok = await procesarCheckoutMercadoPago(solicitud([{ varianteId: calza, cantidad: 1 }], total), depsMp());
    esOk(ok.cuerpo);
  });

  it('una respuesta de Mercado Pago que no es la esperada (otra referencia o checkout_url fuera de Mercado Pago en producción) no se usa', async () => {
    const calza = await variante('calza-scrunch', 2);
    const total = await totalMp(calza);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // En "producción" la checkout_url del MP falso (http://mp.falso) no es de Mercado Pago: no se manda a la clienta ahí.
    const r = await procesarCheckoutMercadoPago(solicitud([{ varianteId: calza, cantidad: 1 }], total), depsMp({ produccion: true }));
    expect(r).toMatchObject({ status: 502, cuerpo: { error: 'mercadopago' } });
    expect(await stockDe(calza)).toEqual({ stock: 2, stock_reservado: 0 });
  });
});

describe('reconciliación y pago tardío', () => {
  it('vencido sin pago: se cancela; si después llega el pago (hay stock), se reactiva y queda pagado', async () => {
    const calza = await variante('top-basico', 2);
    const { numero, order, pedido, s } = await comprar(calza);
    await vencer(pedido.id);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const r = await reconciliarMercadoPago(depsSync());
    expect(r.cancelados).toBeGreaterThanOrEqual(1);
    expect(await fila(numero)).toMatchObject({ estado: 'cancelado' });
    expect(await stockDe(calza)).toEqual({ stock: 2, stock_reservado: 0 });

    enviados = [];
    mp.aprobar(order.id);
    expect(await webhook(order.id)).toMatchObject({ status: 200 });
    expect(await fila(numero)).toMatchObject({ estado: 'pagado', vencido_at: null });
    expect(await stockDe(calza)).toEqual({ stock: 1, stock_reservado: 0 });
    expect(enviados.find((m) => m.para === s.contacto.email)?.asunto).toContain('Recibimos tu pago');
    expect((await notas(pedido.id)).join(' | ')).toContain('Pedido reactivado');
  });

  it('pago tardío SIN stock: el pedido queda cancelado, para revisar y alerta URGENTE de reembolso', async () => {
    await limpiarAvisos();
    const top = await variante('top-basico', 1, 1);
    const { numero, order, pedido } = await comprar(top);
    await vencer(pedido.id);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await reconciliarMercadoPago(depsSync());
    expect(await fila(numero)).toMatchObject({ estado: 'cancelado' });
    // Mientras tanto se vendió la última unidad.
    await base.db.query(`update public.product_variants set stock = 0 where id = $1`, [top]);
    enviados = [];
    mp.aprobar(order.id);
    expect(await webhook(order.id)).toMatchObject({ status: 200 });
    expect(await fila(numero)).toMatchObject({ estado: 'cancelado', para_revisar: true });
    expect((await notas(pedido.id)).join(' | ')).toContain('ALERTA URGENTE');
    const alerta = enviados.find((m) => m.para === EMAIL_ADMIN);
    expect(alerta?.asunto).toContain('URGENTE');
    expect(alerta?.texto).toContain('Reembolsá');
  });

  it('pagado sin webhook: la reconciliación lo confirma; en proceso no se toca; sin order se cancela', async () => {
    const calza = await variante('short-running', 5);
    const pagado = await comprar(calza);
    const enProceso = await comprar(calza);
    // Un pedido de Mercado Pago que quedó sin order (el servidor se cortó antes de crearla).
    const sinOrder = await crearPedidoCheckout(solicitud([{ varianteId: calza, cantidad: 1 }], pagado.total), depsMp(), { metodos: ['mercadopago'] });
    if (!sinOrder.ok) throw new Error('no se creó el pedido');
    for (const id of [pagado.pedido.id, enProceso.pedido.id, sinOrder.pedido.id]) await vencer(id);
    mp.aprobar(pagado.order.id);
    mp.pendiente(enProceso.order.id);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const r = await reconciliarMercadoPago(depsSync());
    expect(r.pagados).toBeGreaterThanOrEqual(1);
    expect(await fila(pagado.numero)).toMatchObject({ estado: 'pagado' });
    expect(await fila(enProceso.numero)).toMatchObject({ estado: 'pendiente_pago', mp_estado: 'processing' });
    expect(await fila(sinOrder.pedido.numero)).toMatchObject({ estado: 'cancelado' });
    expect(await stockDe(calza)).toEqual({ stock: 4, stock_reservado: 1 });
    // Una reserva vencida hace menos que la gracia todavía no se toca.
    const reciente = await comprar(calza);
    await vencer(reciente.pedido.id, 5);
    await reconciliarMercadoPago(depsSync());
    expect(await fila(reciente.numero)).toMatchObject({ estado: 'pendiente_pago' });
  });

  it('dos corridas a la vez (Cron Trigger y workflow de GitHub): cada pedido se resuelve una sola vez', async () => {
    await limpiarAvisos();
    const calza = await variante('short-running', 5);
    const pagado = await comprar(calza);
    const sinPagar = await comprar(calza);
    const sinOrder = await crearPedidoCheckout(solicitud([{ varianteId: calza, cantidad: 1 }], pagado.total), depsMp(), { metodos: ['mercadopago'] });
    if (!sinOrder.ok) throw new Error('no se creó el pedido');
    for (const id of [pagado.pedido.id, sinPagar.pedido.id, sinOrder.pedido.id]) await vencer(id);
    mp.aprobar(pagado.order.id);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    enviados = [];
    // Las dos leen la misma lista antes de que ninguna aplique nada.
    const [a, b] = await Promise.all([reconciliarMercadoPago(depsSync()), reconciliarMercadoPago(depsSync())]);
    expect(a.errores + b.errores).toBe(0);
    expect(await fila(pagado.numero)).toMatchObject({ estado: 'pagado' });
    expect(await fila(sinPagar.numero)).toMatchObject({ estado: 'cancelado' });
    expect(await fila(sinOrder.pedido.numero)).toMatchObject({ estado: 'cancelado' });
    // Una venta (sale del stock) y dos reservas liberadas, una vez cada una.
    expect(await stockDe(calza)).toEqual({ stock: 4, stock_reservado: 0 });
    expect(enviados.filter((m) => m.para === pagado.s.contacto.email)).toHaveLength(1);
    for (const id of [pagado.pedido.id, sinPagar.pedido.id, sinOrder.pedido.id]) {
      const { rows } = await base.db.query<{ n: number }>(
        `select count(*)::int as n from public.order_events where order_id = $1 and estado in ('pagado', 'cancelado')`,
        [id],
      );
      expect(rows[0]!.n).toBe(1);
    }
  });

  it('reembolso y contracargo de un pedido pagado: alerta y para revisar, sin tocar el stock', async () => {
    await limpiarAvisos();
    const calza = await variante('short-running', 3, 1);
    const reembolsado = await comprar(calza);
    mp.aprobar(reembolsado.order.id);
    await webhook(reembolsado.order.id);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    enviados = [];
    mp.reembolsar(reembolsado.order.id);
    await webhook(reembolsado.order.id);
    expect(await fila(reembolsado.numero)).toMatchObject({ estado: 'pagado', para_revisar: true });
    expect(enviados.find((m) => m.para === EMAIL_ADMIN)?.asunto).toContain('reembolsó');

    const desconocido = await comprar(calza);
    mp.aprobar(desconocido.order.id);
    await webhook(desconocido.order.id);
    mp.contracargo(desconocido.order.id); // sigue processed/accredited, con un contracargo
    await webhook(desconocido.order.id);
    expect(await fila(desconocido.numero)).toMatchObject({ estado: 'pagado', para_revisar: true });
    expect((await notas(desconocido.pedido.id)).join(' | ')).toContain('contracargo');
    expect(await stockDe(calza)).toEqual({ stock: 1, stock_reservado: 0 });
  });
});

describe('/pago/resultado', () => {
  it('sin token o con el de otro pedido: null; con el token, concilia en el momento (sin webhook) y no martilla la API', async () => {
    const calza = await variante('calza-scrunch', 3, 1);
    const a = await comprar(calza);
    const b = await comprar(calza);
    expect(await vistaResultadoPago({ numero: a.r.pedido.numero, token: null }, depsSync())).toBeNull();
    expect(await vistaResultadoPago({ numero: a.r.pedido.numero, token: b.r.pedido.token }, depsSync())).toBeNull();
    expect(await vistaResultadoPago({ numero: 'cualquiera', token: a.r.pedido.token }, depsSync())).toBeNull();

    // Recién creada (la última consulta fue hace menos de 5 s): no consulta. Un minuto después, sí.
    const consultas = mp.llamadas.consultar;
    mp.aprobar(a.order.id);
    expect(await vistaResultadoPago({ numero: a.r.pedido.numero, token: a.r.pedido.token }, depsSync())).toMatchObject({ estado: 'sin_pagar' });
    expect(mp.llamadas.consultar).toBe(consultas);
    const despues = { ...depsSync(), ahora: new Date(Date.now() + 60_000) };
    expect(await vistaResultadoPago({ numero: a.r.pedido.numero, token: a.r.pedido.token }, despues)).toMatchObject({ estado: 'aprobado' });
    expect(await fila(a.numero)).toMatchObject({ estado: 'pagado' });
    expect(mp.llamadas.consultar).toBe(consultas + 1);
    // Recargar enseguida después de una consulta no vuelve a consultar.
    mp.pendiente(b.order.id);
    expect(await vistaResultadoPago({ numero: b.r.pedido.numero, token: b.r.pedido.token }, despues)).toMatchObject({ estado: 'en_proceso' });
    await vistaResultadoPago({ numero: b.r.pedido.numero, token: b.r.pedido.token }, depsSync());
    expect(mp.llamadas.consultar).toBe(consultas + 2);
    // Sin Mercado Pago configurado igual muestra el estado guardado.
    expect(await vistaResultadoPago({ numero: b.r.pedido.numero, token: b.r.pedido.token }, { ...depsSync(), mp: null })).toMatchObject({ estado: 'en_proceso' });
    // Mercado Pago caído: muestra lo que hay (sin romper).
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mp.fallarProximasConsultas('red');
    expect(
      await vistaResultadoPago({ numero: b.r.pedido.numero, token: b.r.pedido.token }, { ...depsSync(), ahora: new Date(Date.now() + 60_000) }),
    ).toMatchObject({ estado: 'en_proceso' });
  });

  it('sincronizarOrder ignora una order sin referencia de la tienda', async () => {
    const calza = await variante('calza-scrunch', 2, 2);
    const { order } = await comprar(calza);
    mp.cambiar(order.id, { external_reference: '' });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await sincronizarOrder(order.id, depsSync())).toEqual({ tipo: 'sin_referencia' });
  });
});

describe('migración 20261117000001_mercadopago.sql', () => {
  const FUNCIONES = [
    'pedido_mp(uuid)',
    'pedido_pago_cliente(bigint, text)',
    'registrar_order_mp(uuid, text, text)',
    'aplicar_order_mp(uuid, jsonb, boolean, integer)',
    'expirar_reserva_mp(uuid, integer)',
    'cancelar_pedido_mp_sin_order(uuid)',
    'pedidos_mp_para_reconciliar(integer, integer)',
    'registrar_email_pago(uuid, text)',
    'pedido_cliente(bigint, text)',
  ];

  it('las funciones nuevas: solo service_role, SECURITY DEFINER y search_path vacío', async () => {
    for (const f of FUNCIONES) {
      const { rows } = await base.db.query<{ anon: boolean; auth: boolean; servicio: boolean; publico: boolean; definer: boolean; config: string | null }>(
        `select has_function_privilege('anon', $1::text, 'execute') as anon,
                has_function_privilege('authenticated', $1::text, 'execute') as auth,
                has_function_privilege('service_role', $1::text, 'execute') as servicio,
                exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a where a.grantee = 0 and a.privilege_type = 'EXECUTE') as publico,
                p.prosecdef as definer,
                array_to_string(p.proconfig, ',') as config
         from pg_proc p where p.oid = $1::text::regprocedure`,
        [`public.${f}`],
      );
      expect(rows[0], f).toEqual({ anon: false, auth: false, servicio: true, publico: false, definer: true, config: 'search_path=""' });
    }
    const { rows } = await base.db.query<{ servicio: boolean; config: string }>(
      `select has_function_privilege('service_role', 'public.horas_reserva(public.metodo_pago)', 'execute') as servicio,
              array_to_string(proconfig, ',') as config from pg_proc where oid = 'public.horas_reserva(public.metodo_pago)'::regprocedure`,
    );
    expect(rows[0]).toEqual({ servicio: false, config: 'search_path=""' });
  });

  it('settings.horas_reserva_mercadopago: de fábrica la de limites.ts, editable (1–168) y en la config pública', async () => {
    const { rows } = await base.db.query<{ horas: number; publica: number }>(
      `select horas_reserva_mercadopago as horas, (public.obtener_config_publica() ->> 'horas_reserva_mercadopago')::int as publica from public.settings where id = 1`,
    );
    expect(rows[0]).toEqual({ horas: PLAZOS.mercadoPago, publica: PLAZOS.mercadoPago });
    await expect(base.db.query(`update public.settings set horas_reserva_mercadopago = 0 where id = 1`)).rejects.toThrow();
    const anon = await base.como({ tipo: 'anon' }, () => base.db.query<{ c: Record<string, unknown> }>(`select public.obtener_config_publica() as c`));
    expect(anon.rows[0]!.c['horas_reserva_mercadopago']).toBe(PLAZOS.mercadoPago);
  });

  it('aplicar_order_mp valida el resumen; registrar_order_mp guarda una sola order; cancelar_pedido_mp_sin_order no toca uno con order', async () => {
    const calza = await variante('calza-scrunch', 2, 3);
    const { pedido, order, numero } = await comprar(calza);
    await expect(repo.aplicarOrderMp(pedido.id, { id: 'ORD 1' } as never)).rejects.toThrow();
    await expect(
      repo.aplicarOrderMp(pedido.id, {
        id: 'ORD1',
        status: 'processed',
        status_detail: 'accredited',
        external_reference: pedido.id,
        currency: 'UYU',
        total_centavos: 1,
        pagado_centavos: 1,
        acreditado_centavos: 1,
        pago_id: 'id con espacios',
        contracargo: false,
      }),
    ).rejects.toThrow();
    expect(await repo.registrarOrderMp(pedido.id, 'ORDOTRA', 'https://www.mercadopago.com.uy/x')).toEqual({
      ok: false,
      error: 'distinta',
      mp_order_id: order.id,
      checkout_url: order.checkout_url,
    });
    expect(await repo.registrarOrderMp(pedido.id, order.id, order.checkout_url)).toMatchObject({ ok: true, checkout_url: order.checkout_url });
    await expect(repo.registrarOrderMp(pedido.id, order.id, 'javascript:alert(1)')).rejects.toThrow();
    expect(await repo.cancelarPedidoMpSinOrder(pedido.id)).toBe(false);
    expect(await repo.expirarReservaMp(pedido.id, 0)).toBe(false);
    expect(await fila(numero)).toMatchObject({ estado: 'pendiente_pago' });
    // Otro método: no se le puede asociar una order.
    const transferencia = await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { metodoPago: 'transferencia' }),
      { repo, ip: ipNueva(), secreto: SECRETO_TEST },
    );
    const n = Number((transferencia.cuerpo as { pedido: { numero: string } }).pedido.numero.slice(3));
    expect(await repo.registrarOrderMp((await fila(n)).id, 'ORDX', 'https://www.mercadopago.com.uy/x')).toEqual({ ok: false, error: 'metodo' });
    await expect(base.db.query(`update public.orders set mp_order_id = 'ORDX' where numero = $1`, [n])).rejects.toThrow();
  });
});
