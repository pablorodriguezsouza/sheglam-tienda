/**
 * Mercado Pago, partes puras: firma del webhook (vectores calculados aparte con node:crypto), montos, duración
 * ISO, resumen de la order, cliente de la API (errores mapeados) y configuración por entorno.
 */
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ErrorMercadoPago,
  centavos,
  crearClienteMercadoPago,
  describirErrorMp,
  duracionIso,
  montoMp,
  resumirOrder,
  URL_API_MP,
} from '../../src/lib/mercadopago/api';
import { checkoutUrlValida, resolverMercadoPago } from '../../src/lib/mercadopago/config';
import {
  TOLERANCIA_FIRMA_MS,
  firmarWebhook,
  manifiestoFirma,
  parsearFirma,
  tsEnMs,
  verificarFirmaWebhook,
} from '../../src/lib/mercadopago/firma';

const SECRETO = 'secreto-de-prueba';
const DATA_ID = 'ORD01JQ4S4KY8HWQ6NA5PXB65B3D3';
const REQUEST_ID = 'bb56a2f1-6aae-46ac-982e-9dcd3581d08e';
const TS = '1742505638683';
/** HMAC-SHA256 hex de 'id:ord01jq4s4ky8hwq6na5pxb65b3d3;request-id:bb56a2f1-…;ts:1742505638683;' con SECRETO. */
const V1 = '1c6fe30d443a360e6cb186268d717a6f190f398dbd4a343f1f6f3c68111221d2';
/** Sin x-request-id y con ts en segundos: 'id:123456789;ts:1704908010;'. */
const V1_SIN_REQUEST_ID = '61e47e3136f5fda1710f4987a0b5f61987fceef9490440995b007880b3a7769d';
const AHORA = new Date(Number(TS) + 60_000);

describe('firma del webhook (vectores)', () => {
  it('el manifest es id:<data.id en minúsculas>;request-id:<x-request-id>;ts:<ts>; (sin request-id si falta)', () => {
    expect(manifiestoFirma({ dataId: DATA_ID, requestId: REQUEST_ID, ts: TS })).toBe(
      `id:ord01jq4s4ky8hwq6na5pxb65b3d3;request-id:${REQUEST_ID};ts:${TS};`,
    );
    expect(manifiestoFirma({ dataId: '123456789', requestId: null, ts: '1704908010' })).toBe('id:123456789;ts:1704908010;');
  });

  it('firmarWebhook coincide con los vectores (y con node:crypto)', async () => {
    expect(await firmarWebhook({ dataId: DATA_ID, requestId: REQUEST_ID, ts: TS, secreto: SECRETO })).toBe(V1);
    expect(await firmarWebhook({ dataId: '123456789', requestId: null, ts: '1704908010', secreto: SECRETO })).toBe(V1_SIN_REQUEST_ID);
    const manifest = manifiestoFirma({ dataId: DATA_ID, requestId: REQUEST_ID, ts: TS });
    expect(createHmac('sha256', SECRETO).update(manifest).digest('hex')).toBe(V1);
  });

  it('acepta la firma válida (también con v1 en mayúsculas, espacios y partes extra en el header)', async () => {
    const base = { requestId: REQUEST_ID, dataId: DATA_ID, secreto: SECRETO, ahora: AHORA };
    expect(await verificarFirmaWebhook({ ...base, firma: `ts=${TS},v1=${V1}` })).toEqual({ ok: true });
    expect(await verificarFirmaWebhook({ ...base, firma: ` ts=${TS} , v1=${V1.toUpperCase()} ,v2=otra` })).toEqual({ ok: true });
    expect(
      await verificarFirmaWebhook({
        firma: `ts=1704908010,v1=${V1_SIN_REQUEST_ID}`,
        requestId: null,
        dataId: '123456789',
        secreto: SECRETO,
        ahora: new Date(1704908010_000 + 1000),
      }),
    ).toEqual({ ok: true });
  });

  it('rechaza firma de otro secreto, otro data.id, otro request-id u otro ts', async () => {
    const base = { firma: `ts=${TS},v1=${V1}`, requestId: REQUEST_ID, dataId: DATA_ID, secreto: SECRETO, ahora: AHORA };
    expect(await verificarFirmaWebhook({ ...base, secreto: 'otro-secreto' })).toEqual({ ok: false, motivo: 'firma' });
    expect(await verificarFirmaWebhook({ ...base, dataId: 'ORD01JQ4S4KY8HWQ6NA5PXB65B3D4' })).toEqual({ ok: false, motivo: 'firma' });
    expect(await verificarFirmaWebhook({ ...base, requestId: 'otro-request' })).toEqual({ ok: false, motivo: 'firma' });
    expect(await verificarFirmaWebhook({ ...base, requestId: null })).toEqual({ ok: false, motivo: 'firma' });
    expect(await verificarFirmaWebhook({ ...base, firma: `ts=${String(Number(TS) + 1)},v1=${V1}` })).toEqual({ ok: false, motivo: 'firma' });
  });

  it('rechaza un ts fuera de la tolerancia (replay) en los dos sentidos', async () => {
    const base = { firma: `ts=${TS},v1=${V1}`, requestId: REQUEST_ID, dataId: DATA_ID, secreto: SECRETO };
    expect(await verificarFirmaWebhook({ ...base, ahora: new Date(Number(TS) + TOLERANCIA_FIRMA_MS + 1) })).toEqual({ ok: false, motivo: 'vencida' });
    expect(await verificarFirmaWebhook({ ...base, ahora: new Date(Number(TS) - TOLERANCIA_FIRMA_MS - 1) })).toEqual({ ok: false, motivo: 'vencida' });
    expect(await verificarFirmaWebhook({ ...base, ahora: new Date(Number(TS) + TOLERANCIA_FIRMA_MS) })).toEqual({ ok: true });
  });

  it('rechaza headers mal formados sin calcular nada', async () => {
    const base = { requestId: REQUEST_ID, dataId: DATA_ID, secreto: SECRETO, ahora: AHORA };
    for (const firma of [null, '', 'v1=abc', `ts=${TS}`, `ts=abc,v1=${V1}`, `ts=${TS},v1=${V1.slice(1)}`, `ts=${TS},v1=${'z'.repeat(64)}`, 'x'.repeat(600)]) {
      expect(await verificarFirmaWebhook({ ...base, firma })).toEqual({ ok: false, motivo: 'formato' });
    }
    expect(await verificarFirmaWebhook({ ...base, firma: `ts=${TS},v1=${V1}`, dataId: null })).toEqual({ ok: false, motivo: 'formato' });
    expect(await verificarFirmaWebhook({ ...base, firma: `ts=${TS},v1=${V1}`, dataId: 'ORD 1' })).toEqual({ ok: false, motivo: 'formato' });
    expect(await verificarFirmaWebhook({ ...base, firma: `ts=${TS},v1=${V1}`, requestId: 'a;b' })).toEqual({ ok: false, motivo: 'formato' });
    expect(await verificarFirmaWebhook({ ...base, firma: `ts=${TS},v1=${V1}`, secreto: '' })).toEqual({ ok: false, motivo: 'formato' });
    expect(parsearFirma(`ts=${TS},v1=${V1}`)).toEqual({ ts: TS, v1: V1 });
  });

  it('ts de 10 dígitos son segundos; de 13, milisegundos', () => {
    expect(tsEnMs('1704908010')).toBe(1704908010_000);
    expect(tsEnMs(TS)).toBe(Number(TS));
  });
});

describe('montos y duraciones', () => {
  it('centavos: texto o número de la API → centavos enteros (o null)', () => {
    expect(centavos('1490.00')).toBe(149_000);
    expect(centavos('1490')).toBe(149_000);
    expect(centavos('1490.5')).toBe(149_050);
    expect(centavos(1490.25)).toBe(149_025);
    for (const malo of ['1490.001', '-1', 'abc', '', null, undefined, Number.NaN, -3, 0.001]) expect(centavos(malo)).toBeNull();
  });

  it('montoMp: pesos enteros → "1490.00"; rechaza lo que no es un entero no negativo', () => {
    expect(montoMp(1490)).toBe('1490.00');
    expect(montoMp(0)).toBe('0.00');
    expect(() => montoMp(1.5)).toThrow(RangeError);
    expect(() => montoMp(-1)).toThrow(RangeError);
  });

  it('duracionIso', () => {
    expect(duracionIso(120)).toBe('PT2H');
    expect(duracionIso(90)).toBe('PT1H30M');
    expect(duracionIso(45)).toBe('PT45M');
    expect(duracionIso(0)).toBe('PT1M');
  });
});

describe('resumirOrder', () => {
  const order = {
    id: 'ORD1',
    status: 'PROCESSED',
    status_detail: 'Accredited',
    external_reference: 'ref',
    total_amount: '1490.00',
    total_paid_amount: '1490.00',
    currency: 'UYU',
    transactions: {
      payments: [
        { id: 'PAY-rechazado', amount: '1490.00', paid_amount: '0.00', status: 'failed', status_detail: 'rejected_by_issuer' },
        { id: 'PAY1', amount: '1490.00', paid_amount: '1490.00', status: 'processed', status_detail: 'accredited' },
      ],
    },
  };

  it('normaliza estados, pasa montos a centavos y suma solo los pagos acreditados', () => {
    expect(resumirOrder(order)).toEqual({
      id: 'ORD1',
      status: 'processed',
      status_detail: 'accredited',
      external_reference: 'ref',
      currency: 'UYU',
      total_centavos: 149_000,
      pagado_centavos: 149_000,
      acreditado_centavos: 149_000,
      pago_id: 'PAY1',
      contracargo: false,
    });
  });

  it('contracargos, pagos sin monto válido y sin pagos', () => {
    const conContracargo = resumirOrder({ ...order, transactions: { ...order.transactions, chargebacks: [{ id: 'CHB1' }] } });
    expect(conContracargo.contracargo).toBe(true);
    const montoRaro = resumirOrder({
      ...order,
      transactions: { payments: [{ id: 'PAY1', amount: 'x', status: 'processed', status_detail: 'accredited' }] },
    });
    expect(montoRaro.acreditado_centavos).toBeNull();
    const sinPagos = resumirOrder({ id: 'ORD2', status: 'created', total_paid_amount: null });
    expect(sinPagos).toMatchObject({ acreditado_centavos: 0, pagado_centavos: 0, pago_id: null, status_detail: '', currency: null });
  });
});

describe('cliente de la API de Orders', () => {
  const respuesta = (status: number, cuerpo: unknown, headers: Record<string, string> = {}) =>
    new Response(typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo), { status, headers });

  it('manda Authorization y X-Idempotency-Key, y valida la respuesta', async () => {
    const vistas: Request[] = [];
    const cliente = crearClienteMercadoPago({
      token: 'TOKEN-123456',
      apiUrl: 'http://mp.test/',
      fetch: (entrada, init) => {
        vistas.push(new Request(entrada, init));
        return Promise.resolve(respuesta(201, { id: 'ORD1', status: 'created', checkout_url: 'https://www.mercadopago.com.uy/x' }));
      },
    });
    const order = await cliente.crearOrder({} as never, 'clave-1');
    expect(order.id).toBe('ORD1');
    expect(vistas[0]?.url).toBe('http://mp.test/v1/orders');
    expect(vistas[0]?.headers.get('authorization')).toBe('Bearer TOKEN-123456');
    expect(vistas[0]?.headers.get('x-idempotency-key')).toBe('clave-1');
  });

  it('errores: status, código de Mercado Pago y Retry-After (nunca el cuerpo)', async () => {
    const con = (r: Response) => crearClienteMercadoPago({ token: 't-1234567890', fetch: () => Promise.resolve(r) });
    const e429 = await con(respuesta(429, { errors: [{ code: 'too_many_requests' }] }, { 'retry-after': '30' }))
      .crearOrder({} as never, 'k')
      .catch((e: unknown) => e);
    expect(e429).toBeInstanceOf(ErrorMercadoPago);
    expect(e429).toMatchObject({ status: 429, codigo: 'too_many_requests', reintentarEnSegundos: 30 });
    expect(describirErrorMp(e429 as ErrorMercadoPago)).toContain('reintentar en 30 s');

    const e401 = (await con(respuesta(401, { code: 'invalid_credentials', message: 'noe@test.uy' })).crearOrder({} as never, 'k').catch((e: unknown) => e)) as ErrorMercadoPago;
    expect(e401.codigo).toBe('invalid_credentials');
    expect(describirErrorMp(e401)).toContain('credenciales de PRODUCCIÓN de un usuario de prueba');
    expect(describirErrorMp(e401)).not.toContain('noe@test.uy');

    const e409 = (await con(respuesta(409, { error: 'idempotency_key_already_used' })).crearOrder({} as never, 'k').catch((e: unknown) => e)) as ErrorMercadoPago;
    expect(describirErrorMp(e409)).toContain('idempotency_key_already_used');
    const e423 = (await con(respuesta(423, 'no es json')).obtenerOrder('ORD1').catch((e: unknown) => e)) as ErrorMercadoPago;
    expect(e423).toMatchObject({ status: 423, codigo: null, operacion: 'consultar' });
    expect(describirErrorMp(e423)).toContain('resource_locked');
    const e500 = (await con(respuesta(500, {})).obtenerOrder('ORD1').catch((e: unknown) => e)) as ErrorMercadoPago;
    expect(describirErrorMp(e500)).toContain('error de Mercado Pago');
    const e418 = (await con(respuesta(418, {})).obtenerOrder('ORD1').catch((e: unknown) => e)) as ErrorMercadoPago;
    expect(describirErrorMp(e418)).toBe('Mercado Pago (consultar): HTTP 418');
  });

  it('404 → null; id inválido → null sin llamar; red caída, no-JSON y formato inesperado → ErrorMercadoPago', async () => {
    let llamadas = 0;
    const c404 = crearClienteMercadoPago({
      token: 't-1234567890',
      fetch: () => {
        llamadas += 1;
        return Promise.resolve(respuesta(404, {}));
      },
    });
    expect(await c404.obtenerOrder('ORD1')).toBeNull();
    expect(await c404.obtenerOrder('../admin')).toBeNull();
    expect(llamadas).toBe(1);

    const caido = crearClienteMercadoPago({ token: 't-1234567890', fetch: () => Promise.reject(new TypeError('fetch failed')) });
    await expect(caido.obtenerOrder('ORD1')).rejects.toMatchObject({ status: null, message: expect.stringContaining('sin respuesta (TypeError)') });
    const noJson = crearClienteMercadoPago({ token: 't-1234567890', fetch: () => Promise.resolve(respuesta(200, '<html>')) });
    await expect(noJson.obtenerOrder('ORD1')).rejects.toThrow('no es JSON');
    const raro = crearClienteMercadoPago({ token: 't-1234567890', fetch: () => Promise.resolve(respuesta(200, { id: 'ORD 1' })) });
    await expect(raro.obtenerOrder('ORD1')).rejects.toThrow('formato inesperado');
  });
});

describe('configuración por entorno', () => {
  it('sin token: no está configurado (sin error en el log)', () => {
    expect(resolverMercadoPago({ produccion: true })).toEqual({ ok: false, error: null });
    expect(resolverMercadoPago({ produccion: false, token: '  ' })).toEqual({ ok: false, error: null });
  });

  it('token con formato raro → error', () => {
    expect(resolverMercadoPago({ produccion: false, token: 'corto' })).toMatchObject({ ok: false, error: expect.stringContaining('MP_ACCESS_TOKEN') });
  });

  it('producción: exige MP_WEBHOOK_SECRET e ignora MP_API_URL', () => {
    expect(resolverMercadoPago({ produccion: true, token: 'APP_USR-123456' })).toMatchObject({ ok: false, error: expect.stringContaining('MP_WEBHOOK_SECRET') });
    expect(resolverMercadoPago({ produccion: true, token: 'APP_USR-123456', webhookSecret: 's', apiUrl: 'http://127.0.0.1:54329' })).toEqual({
      ok: true,
      config: { token: 'APP_USR-123456', apiUrl: URL_API_MP, webhookSecret: 's' },
      aviso: expect.stringContaining('se ignora') as unknown as string,
    });
  });

  it('desarrollo: MP_API_URL (http o https) y aviso si falta el secreto del webhook', () => {
    expect(resolverMercadoPago({ produccion: false, token: 'TEST-1234567', apiUrl: 'http://127.0.0.1:54329/x' })).toMatchObject({
      ok: true,
      config: { apiUrl: 'http://127.0.0.1:54329', webhookSecret: null },
      aviso: expect.stringContaining('MP_WEBHOOK_SECRET'),
    });
    expect(resolverMercadoPago({ produccion: false, token: 'TEST-1234567', apiUrl: 'ftp://x' })).toMatchObject({ ok: false });
    expect(resolverMercadoPago({ produccion: false, token: 'TEST-1234567', apiUrl: 'no es url' })).toMatchObject({ ok: false });
    expect(resolverMercadoPago({ produccion: false, token: 'TEST-1234567', webhookSecret: 's' })).toMatchObject({ ok: true, aviso: null });
  });

  it('checkoutUrlValida: en producción solo https de Mercado Pago', () => {
    const prod = { produccion: true };
    expect(checkoutUrlValida('https://www.mercadopago.com.uy/checkout/v1/redirect?pref_id=1', prod)).toBe(true);
    expect(checkoutUrlValida('https://sandbox.mercadopago.com.uy/checkout', prod)).toBe(true);
    expect(checkoutUrlValida('http://www.mercadopago.com.uy/checkout', prod)).toBe(false);
    expect(checkoutUrlValida('https://mercadopago.com.uy.atacante.com/x', prod)).toBe(false);
    expect(checkoutUrlValida('https://user:pass@www.mercadopago.com.uy/x', prod)).toBe(false);
    expect(checkoutUrlValida('javascript:alert(1)', prod)).toBe(false);
    expect(checkoutUrlValida('no es url', prod)).toBe(false);
    expect(checkoutUrlValida('http://127.0.0.1:54329/checkout/ORD1', { produccion: false })).toBe(true);
    expect(checkoutUrlValida('javascript:alert(1)', { produccion: false })).toBe(false);
  });
});
