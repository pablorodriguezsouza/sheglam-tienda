/**
 * procesarCheckout / procesarComprobante / validarCuponPreview de punta a punta contra las funciones
 * SQL reales (PGlite + migraciones + seed) a través del repositorio PGlite.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  CheckoutSolicitudSchema,
  MENSAJE_CUPON_NO_DISPONIBLE,
  MENSAJE_ITEMS_REPETIDOS,
  MENSAJE_MAX_UNIDADES,
  MENSAJE_NOMBRE_CARACTERES,
  MENSAJE_PENDIENTES_CONEXION,
  MENSAJE_TALLE_RESERVADO,
  type CheckoutRespuesta,
  type PedidoCliente,
} from '../../src/lib/checkout/contrato';
import {
  CLAVE_SITEVERIFY_GLOBAL,
  LIMITE_CUPONES_FALLIDOS_CHECKOUT,
  LIMITES_IP,
  MAX_BYTES_COMPROBANTES_DIA,
  MAX_EMAILS_POR_DESTINATARIO_DIA,
  MAX_EMAILS_POR_IP_HORA,
  MAX_SITEVERIFY_POR_MINUTO,
  MENSAJE_PRESUPUESTO_BYTES,
  NIVELES_IP,
  RESERVA_EMAILS_CRITICOS_DIA,
  NOTA_REVISAR_CONTACTO,
  NOTA_REVISAR_RED,
  PLAZOS_RESERVA_POR_DEFECTO as PLAZOS,
  UMBRAL_REVISAR_CONTACTO,
  VENTANA_CHECKOUT_SEGUNDOS,
} from '../../src/lib/checkout/limites';
import { emailPedidoRecibido } from '../../src/lib/email/plantillas';
import { ErrorEmail, crearEnviadorResend, type EnviadorEmail, type MensajeEmail } from '../../src/lib/email/resend';
import { procesarCancelacion } from '../../src/lib/pedidos/cancelar';
import {
  MENSAJE_IDEMPOTENCIA,
  camposDeZod,
  procesarCheckout,
  type DepsCheckout,
  type RespuestaCheckout,
} from '../../src/lib/pedidos/checkout';
import {
  MAX_COMPROBANTE_BYTES,
  detectarTipoArchivo,
  procesarComprobante,
  type EntradaComprobante,
  type LecturaFormulario,
} from '../../src/lib/pedidos/comprobante';
import { obtenerPedidoCliente, rutaPedido } from '../../src/lib/pedidos/consulta';
import { ESPERA_CUPONES_GLOBAL_SEGUNDOS, validarCuponPreview } from '../../src/lib/pedidos/cupones';
import { costoEnvio, resolverEnvio } from '../../src/lib/pedidos/envio';
import {
  WHATSAPP_RESPALDO,
  enSegundoPlanoDe,
  ipDe,
  leerCuerpoAcotado,
  leerFormulario,
  leerJson,
  respuestaJson,
  verificarSolicitud,
} from '../../src/lib/pedidos/http';
import { repositorioDesdeRpc, type RepositorioPedidos } from '../../src/lib/pedidos/repositorio';
import {
  LARGO_TOKEN,
  claveTasa,
  clavesServidor,
  generarToken,
  nivelesIp,
  normalizarIp,
  sha256Hex,
  tokenDePedido,
} from '../../src/lib/pedidos/seguridad';
import { MENSAJE_SESION_NO_ENCONTRADO, procesarSesion } from '../../src/lib/pedidos/sesion';
import { ACCION_TURNSTILE, MENSAJE_TURNSTILE, URL_SITEVERIFY } from '../../src/lib/pedidos/turnstile';
import { crearBase, type Base } from './base';
import { SECRETO_TEST, crearRepositorioPglite, type RepositorioPglite } from './repositorio-pglite';

let base: Base;
let repo: RepositorioPglite;

beforeAll(async () => {
  base = await crearBase();
  repo = crearRepositorioPglite(base);
  // La cuota diaria de emails (B4) cuenta todos los de este archivo: alta, salvo en los tests que la prueban.
  await base.db.query(`update public.settings set max_emails_dia = 10000 where id = 1`);
});

afterEach(() => {
  vi.restoreAllMocks();
});

let ultimaIp = 0;
/**
 * Una IPv6 de otro /48 por llamada para que el rate limit y los pendientes por conexión no crucen tests
 * (salvo los tests del límite): los niveles /56 y /48 también cuentan.
 */
const ipNueva = () => `2001:db8:${(++ultimaIp).toString(16)}::1`;

const deps = (cambios: Partial<DepsCheckout> = {}): DepsCheckout => ({
  repo,
  ip: ipNueva(),
  secreto: SECRETO_TEST,
  // El tope GLOBAL de siteverify por minuto lo comparten todos los tests del archivo: alto, salvo en el que lo prueba.
  maxSiteverifyMinuto: 1_000_000,
  ...cambios,
});

let ultimaClienta = 0;
/** Email y celular distintos por pedido (con 3+ pendientes del mismo contacto el pedido queda para revisar). */
function contactoNuevo(cambios: Record<string, unknown> = {}) {
  ultimaClienta += 1;
  return {
    nombre: 'Noelia Pérez',
    email: `noe${String(ultimaClienta)}@test.uy`,
    telefono: `09${String(1_000_000 + ultimaClienta)}`,
    ...cambios,
  };
}

async function variante(slug: string, { stock = 5, indice = 0 } = {}): Promise<string> {
  const { rows } = await base.db.query<{ id: string }>(
    `select v.id from public.product_variants v join public.products p on p.id = v.product_id
     where p.slug = $1 order by v.sku offset $2 limit 1`,
    [slug, indice],
  );
  const id = rows[0]!.id;
  await base.db.query(`update public.product_variants set stock = $2, stock_reservado = 0 where id = $1`, [id, stock]);
  return id;
}

async function reservado(id: string): Promise<number> {
  const { rows } = await base.db.query<{ r: number }>(
    `select stock_reservado as r from public.product_variants where id = $1`,
    [id],
  );
  return rows[0]!.r;
}

async function contarPedidos(): Promise<number> {
  return (await base.db.query<{ n: number }>(`select count(*)::int as n from public.orders`)).rows[0]!.n;
}

type Solicitud = Record<string, unknown> & { envio: Record<string, unknown>; contacto: Record<string, unknown> };

function solicitud(
  items: { varianteId: string; cantidad: number }[],
  totalEsperado: number,
  cambios: Partial<Solicitud> = {},
): Solicitud {
  return {
    items,
    contacto: contactoNuevo(),
    envio: { metodo: 'entrega_montevideo', departamento: 'Montevideo', direccion: 'Bv. Artigas 1234' },
    metodoPago: 'transferencia',
    aceptaTerminos: true,
    totalEsperado,
    claveIdempotencia: randomUUID(),
    ...cambios,
  };
}

function esOk(c: CheckoutRespuesta): asserts c is Extract<CheckoutRespuesta, { ok: true }> {
  expect(c.ok).toBe(true);
}

/** Cambia un setting y lo devuelve a su valor al terminar. */
async function conSetting<T>(columna: string, valor: unknown, fn: () => Promise<T>): Promise<T> {
  const { rows } = await base.db.query<{ v: unknown }>(`select ${columna} as v from public.settings where id = 1`);
  await base.db.query(`update public.settings set ${columna} = $1 where id = 1`, [valor]);
  try {
    return await fn();
  } finally {
    await base.db.query(`update public.settings set ${columna} = $1 where id = 1`, [rows[0]!.v]);
  }
}

const EMAIL_ADMIN = 'noe.admin@sheglam.uy';
/** Borra el presupuesto de avisos a la admin (cada test arranca con la hora libre). */
/** Presupuestos de avisos (por tipo) y el cupo diario de alertas críticas (B5: emails_dia.criticos). */
const limpiarAvisos = () => base.db.exec(`delete from public.avisos_admin; update public.emails_dia set criticos = 0;`);

function enviadorFalso(): EnviadorEmail & { enviados: MensajeEmail[] } {
  const enviados: MensajeEmail[] = [];
  return {
    enviados,
    enviar: (m) => {
      enviados.push(m);
      return Promise.resolve();
    },
  };
}

// ---------------------------------------------------------------------------------------------

describe('checkout con transferencia', () => {
  it('crea el pedido con los totales de la BASE, reserva stock y guarda solo el hash del token', async () => {
    const calza = await variante('calza-scrunch', { stock: 4 });
    const antes = await contarPedidos();
    // 1490 − 10% (149) + envío Montevideo 250 = 1591
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591, {
      contacto: contactoNuevo({ telefono: '099 123 456' }),
    });
    const { status, cuerpo } = await procesarCheckout(s, deps());
    expect(status).toBe(201);
    esOk(cuerpo);
    const { numero, token, total, metodoPago, urlConfirmacion } = cuerpo.pedido;
    expect(numero).toMatch(/^SG-\d{6,}$/);
    expect(token).toHaveLength(LARGO_TOKEN);
    expect(total).toBe(1591);
    expect(metodoPago).toBe('transferencia');
    // #6: la URL de confirmación NO lleva el token (la cookie la deja la respuesta HTTP).
    expect(urlConfirmacion).toBe(`/pedido/${numero}`);
    expect(urlConfirmacion).not.toContain(token);

    expect(await contarPedidos()).toBe(antes + 1);
    expect(await reservado(calza)).toBe(1);
    const { rows } = await base.db.query<Record<string, unknown>>(
      `select subtotal, descuento_metodo_pago, costo_envio, total, telefono, departamento, direccion, token_consulta_hash,
              estado::text, precios_snapshot -> 'totales' ->> 'total' as total_snapshot
       from public.orders where numero = $1`,
      [Number(numero.slice(3))],
    );
    expect(rows[0]).toEqual({
      subtotal: 1490,
      descuento_metodo_pago: 149,
      costo_envio: 250,
      total: 1591,
      telefono: '59899123456',
      departamento: 'Montevideo',
      direccion: 'Bv. Artigas 1234',
      token_consulta_hash: await sha256Hex(token),
      estado: 'pendiente_pago',
      total_snapshot: '1591',
    });

    const pedido = await obtenerPedidoCliente(numero, token, repo);
    expect(pedido).toMatchObject({
      numero,
      total: 1591,
      estado: 'pendiente_pago',
      datosBancarios: { numero: '000000000' },
    });
    expect(await obtenerPedidoCliente(numero, generarToken(), repo)).toBeNull();
    expect(await obtenerPedidoCliente(numero, 'corto', repo)).toBeNull();
    expect(await obtenerPedidoCliente(numero, null, repo)).toBeNull();
    expect(await obtenerPedidoCliente('cualquiera', token, repo)).toBeNull();
  });

  it('aplica la promo 2 tops x $ 1.250 y el descuento por transferencia sobre el precio promo', async () => {
    const cruzado = await variante('top-cruzado');
    const basico = await variante('top-basico');
    const items = [
      { varianteId: cruzado, cantidad: 1 },
      { varianteId: basico, cantidad: 1 },
    ];
    const envio = { metodo: 'retiro_salinas' };
    // 890 + 790 → 1250; −10% = 1125; retiro sin costo.
    const { status, cuerpo } = await procesarCheckout(solicitud(items, 1125, { envio }), deps());
    expect(status).toBe(201);
    esOk(cuerpo);
    const { rows } = await base.db.query<Record<string, unknown>>(
      `select subtotal, descuento_promos, descuento_metodo_pago, costo_envio, total, departamento, direccion
       from public.orders where numero = $1`,
      [Number(cuerpo.pedido.numero.slice(3))],
    );
    expect(rows[0]).toEqual({
      subtotal: 1680,
      descuento_promos: 430,
      descuento_metodo_pago: 125,
      costo_envio: 0,
      total: 1125,
      departamento: null,
      direccion: null,
    });
  });
});

describe('A1: topes del pedido (Zod)', () => {
  it('la misma variante repetida (aunque sea con otra capitalización): 400 items, sin tocar la base', async () => {
    const calza = await variante('calza-scrunch', { stock: 50 });
    const limitar = vi.spyOn(repo, 'limitarTasas');
    for (const items of [
      [
        { varianteId: calza, cantidad: 1 },
        { varianteId: calza, cantidad: 1 },
      ],
      [
        { varianteId: calza, cantidad: 10 },
        { varianteId: calza.toUpperCase(), cantidad: 10 },
      ],
    ]) {
      const { status, cuerpo } = await procesarCheckout(solicitud(items, 2932), deps());
      expect(status).toBe(400);
      expect(cuerpo).toEqual({ ok: false, error: 'validacion', campos: { items: MENSAJE_ITEMS_REPETIDOS } });
    }
    expect(limitar).not.toHaveBeenCalled();
    expect(await reservado(calza)).toBe(0);
  });

  it('más de 10 unidades de una variante o más de 20 en total: 400 items', async () => {
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    const once = await procesarCheckout(solicitud([{ varianteId: a, cantidad: 11 }], 1), deps());
    expect(once).toEqual({
      status: 400,
      cuerpo: { ok: false, error: 'validacion', campos: { items: 'Revisá los productos de tu carrito' } },
    });
    const veintiuno = [
      { varianteId: a, cantidad: 10 },
      { varianteId: b, cantidad: 10 },
      { varianteId: c, cantidad: 1 },
    ];
    expect((await procesarCheckout(solicitud(veintiuno, 1), deps())).cuerpo).toEqual({
      ok: false,
      error: 'validacion',
      campos: { items: MENSAJE_MAX_UNIDADES },
    });
    // 21 líneas de 1: también (el máximo de líneas es 20).
    const lineas = Array.from({ length: 21 }, () => ({ varianteId: randomUUID(), cantidad: 1 }));
    expect((await procesarCheckout(solicitud(lineas, 1), deps())).status).toBe(400);
    expect(CheckoutSolicitudSchema.safeParse(solicitud(lineas.slice(0, 20), 1)).success).toBe(true);
  });
});

describe('M1 / M2: pedidos esperando el pago por conexión (solo rechaza la conexión individual)', () => {
  const pedir = (ip: string, cambios: Partial<Solicitud> = {}) =>
    procesarCheckout(solicitud([{ varianteId: calzaId, cantidad: 1 }], 1591, cambios), deps({ ip }));
  // M1 (c): todo 429 trae el link de WhatsApp de la tienda.
  const bloqueado = { status: 429, cuerpo: { ok: false, error: 'pendientes', motivo: MENSAJE_PENDIENTES_CONEXION, whatsapp: WHATSAPP_RESPALDO } };
  let calzaId = '';
  const [v6_64, v6_56, v6_48] = NIVELES_IP.ipv6.map((n) => n.maxPendientes) as [number, number, number];
  const [v4_32, v4_24] = NIVELES_IP.ipv4.map((n) => n.maxPendientes) as [number, number];

  async function fila(numero: string) {
    const { rows } = await base.db.query<{ horas: number; red: boolean }>(
      `select round(extract(epoch from o.reserva_vence_at - o.created_at) / 3600)::int as horas,
              exists (select 1 from public.order_events e where e.order_id = o.id and e.nota = $2) as red
       from public.orders o where o.numero = $1`,
      [Number(numero.slice(3)), NOTA_REVISAR_RED],
    );
    return rows[0]!;
  }
  /** Efectivo (72 h) para distinguir el plazo normal del de red compartida (6 h). */
  const enEfectivo = async (ip: string) => {
    const r = await pedir(ip, { metodoPago: 'efectivo' });
    expect(r.status).toBe(201);
    esOk(r.cuerpo);
    return fila(r.cuerpo.pedido.numero);
  };
  const normal = { horas: PLAZOS.efectivo, red: false };
  const red = { horas: PLAZOS.redCompartida, red: true };

  it(`IPv6: ${String(v6_64)} por /64 rechaza; pasados ${String(v6_56)} en el /56 o ${String(v6_48)} en el /48, sale con reserva de red compartida (no se bloquea a nadie)`, async () => {
    calzaId = await variante('calza-scrunch', { stock: 40 });
    const avisos = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // Todas las direcciones de un /64 son la misma conexión.
    for (let i = 0; i < v6_64; i++) expect(await enEfectivo(`2001:db8:f00:aa00::${String(i + 1)}`)).toEqual(normal);
    const antes = await contarPedidos();
    expect(await pedir('2001:db8:f00:aa00:ffff::1')).toEqual(bloqueado);
    expect(await contarPedidos()).toBe(antes);
    // Otros /64 del mismo /56 (2001:db8:f00:aa00::/56): normales hasta el tope del /56; después, red compartida.
    for (let i = v6_64; i < v6_56; i++) {
      expect(await enEfectivo(`2001:db8:f00:aa${(i + 1).toString(16).padStart(2, '0')}::1`)).toEqual(normal);
    }
    expect(await enEfectivo('2001:db8:f00:aaff::1')).toEqual(red);
    // Otros /56 del mismo /48 (2001:db8:f00::/48): normales hasta el tope del /48; después, red compartida.
    for (let i = v6_56 + 1; i < v6_48; i++) expect(await enEfectivo(`2001:db8:f00:${(i + 1).toString(16)}00::1`)).toEqual(normal);
    expect(await enEfectivo('2001:db8:f00:ff00::1')).toEqual(red);
    expect(await enEfectivo('2001:db8:f01::1')).toEqual(normal); // otro /48
    expect(await reservado(calzaId)).toBe(v6_48 + 2);
    // El log avisa con el número de pedido (sin IP ni datos de la clienta).
    expect(avisos.mock.calls.flat().join(' ')).toMatch(/SG-\d+ queda para revisar \(muchos pendientes desde la misma red\)/);
  });

  it(`IPv4: ${String(v4_32)} por IP (alto por CGNAT) rechaza; pasados ${String(v4_24)} en el /24, reserva de red compartida`, async () => {
    calzaId = await variante('calza-scrunch', { stock: 40 });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (let i = 0; i < v4_32; i++) expect((await pedir('198.51.100.7')).status).toBe(201);
    expect(await pedir('198.51.100.7')).toEqual(bloqueado);
    // IPv4 mapeada en IPv6: la misma conexión.
    expect(await pedir('::ffff:198.51.100.7')).toEqual(bloqueado);
    for (let i = v4_32; i < v4_24; i++) expect(await enEfectivo(`198.51.100.${String(100 + i)}`)).toEqual(normal);
    expect(await enEfectivo('198.51.100.250')).toEqual(red);
    expect(await enEfectivo('198.51.101.1')).toEqual(normal);
  });

  it('N1: el quinto pedido de un /64 con 4 pendientes con comprobante se crea, pero el noveno no (tope total)', async () => {
    calzaId = await variante('calza-scrunch', { stock: 30 });
    const ip = '2001:db8:f03:1::1';
    const pdf = () => {
      const f = new FormData();
      f.set('archivo', new File([new TextEncoder().encode('%PDF-1.4\n%%EOF')], 'c.pdf'));
      return f;
    };
    const crearYSubir = async (subir: boolean) => {
      const r = await pedir(ip, { envio: { metodo: 'retiro_salinas' }, totalEsperado: 1341 });
      expect(r.status).toBe(201);
      esOk(r.cuerpo);
      if (subir) {
        const formulario = pdf();
        const subido = await procesarComprobante(
          { numero: r.cuerpo.pedido.numero, tokenCookie: r.cuerpo.pedido.token, leerFormulario: () => Promise.resolve({ ok: true, formulario }) },
          { repo, secreto: SECRETO_TEST, ip },
        );
        expect(subido.status).toBe(200);
      }
    };
    for (let i = 0; i < 4; i++) await crearYSubir(true);
    await crearYSubir(false); // el quinto: 0 sin comprobante, 4 en total
    await crearYSubir(true);
    await crearYSubir(true);
    await crearYSubir(false); // 6 con comprobante + 2 sin = 8
    const antes = await contarPedidos();
    expect(await pedir(ip, { envio: { metodo: 'retiro_salinas' }, totalEsperado: 1341 })).toEqual(bloqueado);
    expect(await contarPedidos()).toBe(antes);
    expect(await reservado(calzaId)).toBe(8);
  });

  it('B1: en una red amplia, subir PDFs falsos no esquiva la reserva corta ni la marca de red compartida', async () => {
    calzaId = await variante('calza-scrunch', { stock: 40 });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const [, n56] = NIVELES_IP.ipv6 as [(typeof NIVELES_IP.ipv6)[number], (typeof NIVELES_IP.ipv6)[number]];
    const pdf = () => {
      const f = new FormData();
      f.set('archivo', new File([new TextEncoder().encode('%PDF-1.4\n%%EOF')], 'c.pdf'));
      return f;
    };
    // n56.maxPendientesTotales (16) pedidos desde /64 distintos del mismo /56, cada uno con su "comprobante".
    for (let i = 0; i < n56.maxPendientesTotales; i++) {
      const ip = `2001:db8:f04:${(i + 1).toString(16)}::1`;
      const r = await pedir(ip, { envio: { metodo: 'retiro_salinas' }, totalEsperado: 1341 });
      expect(r.status).toBe(201);
      esOk(r.cuerpo);
      const formulario = pdf();
      const subido = await procesarComprobante(
        { numero: r.cuerpo.pedido.numero, tokenCookie: r.cuerpo.pedido.token, leerFormulario: () => Promise.resolve({ ok: true, formulario }) },
        { repo, secreto: SECRETO_TEST, ip },
      );
      expect(subido.status).toBe(200);
    }
    // Sin comprobante quedan 0 (< 8): antes salía normal. Ahora cuentan todos contra 16: red compartida.
    expect(await enEfectivo('2001:db8:f04:ff::1')).toEqual(red);
  });

  it('con el comprobante subido, el pedido ya no cuenta como "sin comprobante" (pero sí en el total)', async () => {
    calzaId = await variante('calza-scrunch', { stock: 20 });
    const ip = '2001:db8:f02:1::1';
    const creados = [];
    for (let i = 0; i < v6_64; i++) {
      const r = await pedir(ip, { envio: { metodo: 'retiro_salinas' }, totalEsperado: 1341 });
      esOk(r.cuerpo);
      creados.push(r.cuerpo.pedido);
    }
    expect(await pedir(ip)).toEqual(bloqueado);
    const pdf = new FormData();
    pdf.set('archivo', new File([new TextEncoder().encode('%PDF-1.4\n%%EOF')], 'c.pdf'));
    const subido = await procesarComprobante(
      { numero: creados[0]!.numero, tokenCookie: creados[0]!.token, leerFormulario: () => Promise.resolve({ ok: true, formulario: pdf }) },
      { repo, secreto: SECRETO_TEST },
    );
    expect(subido.status).toBe(200);
    expect((await pedir(ip)).status).toBe(201);
  });
});

describe('#2 / B2: el email y el teléfono no bloquean (son una señal para revisar)', () => {
  async function filaPedido(numero: string) {
    const { rows } = await base.db.query<{ id: string; horas: number }>(
      `select id, round(extract(epoch from reserva_vence_at - created_at) / 3600)::int as horas
       from public.orders where numero = $1`,
      [Number(numero.slice(3))],
    );
    return rows[0]!;
  }

  it(`con el mismo email (normalizado, aunque cambie la IP) se siguen creando; desde ${String(UMBRAL_REVISAR_CONTACTO)} pendientes, con la reserva de revisar y evento`, async () => {
    const calza = await variante('calza-scrunch', { stock: 20 });
    const avisos = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // El mismo buzón de Gmail escrito de varias formas.
    const formas = ['Victima.Perez@Gmail.com', 'victimaperez+tienda@gmail.com', 'VICTIMA.PEREZ@googlemail.com', 'v.ictimaperez@gmail.com', 'victimaperez@gmail.com'];
    const numeros: string[] = [];
    for (const email of formas) {
      // Efectivo (72 h) para distinguir el plazo normal del de revisar (12 h).
      const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { metodoPago: 'efectivo', contacto: contactoNuevo({ email }) });
      const r = await procesarCheckout(s, deps());
      expect(r.status).toBe(201);
      esOk(r.cuerpo);
      numeros.push(r.cuerpo.pedido.numero);
    }
    const filas = await Promise.all(numeros.map(filaPedido));
    const [e, rv] = [PLAZOS.efectivo, PLAZOS.revisarContacto];
    expect(filas.map((f) => f.horas)).toEqual([e, e, e, rv, rv]);
    const { rows } = await base.db.query<{ nota: string }>(
      `select nota from public.order_events where order_id = $1 order by id`,
      [filas[3]!.id],
    );
    expect(rows.map((r) => r.nota)).toContain(NOTA_REVISAR_CONTACTO);
    // El log avisa con el número de pedido, sin el email.
    const log = avisos.mock.calls.flat().join(' ');
    expect(log).toContain(`${numeros[3]!} queda para revisar`);
    expect(log.toLowerCase()).not.toContain('victima');
  });

  it('lo mismo con el teléfono escrito de distintas formas', async () => {
    const calza = await variante('calza-scrunch', { stock: 20 });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const formas = ['098 765 432', '+598 98 765 432', '098765432', '59898765432'];
    const estados: boolean[] = [];
    for (const telefono of formas) {
      const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { metodoPago: 'efectivo', contacto: contactoNuevo({ telefono }) });
      const r = await procesarCheckout(s, deps());
      esOk(r.cuerpo);
      estados.push((await filaPedido(r.cuerpo.pedido.numero)).horas === PLAZOS.revisarContacto);
    }
    expect(estados).toEqual([false, false, false, true]);
  });
});

describe('M2 / N1: tope de reservas de pedidos pendientes por variante (settings.tope_reserva_pendientes_pct)', () => {
  it('con tope: 409 stock con el mensaje para la clienta; sin tope (NULL), normal', async () => {
    const short = await variante('short-running', { stock: 4, indice: 1 });
    const { rows: pendientes } = await base.db.query<{ id: string }>(
      `select distinct o.id from public.orders o join public.order_items i on i.order_id = o.id
       where i.variant_id = $1 and o.estado = 'pendiente_pago'`,
      [short],
    );
    for (const { id } of pendientes) await base.db.query(`select public.liberar_reserva($1, 'test')`, [id]);
    await variante('short-running', { stock: 4, indice: 1 });
    // El total real: un intento con totalEsperado 0 responde 409 con los totales (no crea nada).
    const previa = await procesarCheckout(
      solicitud([{ varianteId: short, cantidad: 1 }], 0, { envio: { metodo: 'retiro_salinas' } }),
      deps(),
    );
    const total = (previa.cuerpo as { totales: { total: number } }).totales.total;
    const pedirShort = () =>
      procesarCheckout(solicitud([{ varianteId: short, cantidad: 1 }], total, { envio: { metodo: 'retiro_salinas' } }), deps());
    await base.db.query(`update public.settings set tope_reserva_pendientes_pct = 50 where id = 1`);
    try {
      expect((await pedirShort()).status).toBe(201);
      expect((await pedirShort()).status).toBe(201);
      // 50% de 4 = 2 unidades retenidas sin comprobante: el tercero no (aunque haya stock).
      expect(await pedirShort()).toEqual({
        status: 409,
        cuerpo: { ok: false, error: 'stock', variantes: [{ varianteId: short, disponible: 0 }], motivo: MENSAJE_TALLE_RESERVADO },
      });
      expect(await reservado(short)).toBe(2);
    } finally {
      await base.db.query(`update public.settings set tope_reserva_pendientes_pct = null where id = 1`);
    }
    expect((await pedirShort()).status).toBe(201);
  });
});

describe('B6: idempotencia', () => {
  it('reintento con la misma clave y el mismo pedido: devuelve el MISMO pedido (201) sin crear ni reservar otro', async () => {
    const calza = await variante('calza-scrunch', { stock: 1 });
    const enviador = enviadorFalso();
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591, {
      contacto: contactoNuevo({ telefono: '091 234 567' }),
    });
    const primero = await procesarCheckout(s, deps({ email: enviador }));
    expect(primero.status).toBe(201);
    esOk(primero.cuerpo);
    const antes = await contarPedidos();

    // Se cortó la red y el navegador reintenta (ya no queda stock: igual devuelve el pedido, no un 409).
    // El teléfono con otro formato es la misma solicitud.
    const reintento = { ...s, contacto: { ...s.contacto, telefono: '+598 91 234 567' } };
    const segundo = await procesarCheckout(reintento, deps({ email: enviador }));
    expect(segundo).toEqual(primero);
    expect(await contarPedidos()).toBe(antes);
    expect(await reservado(calza)).toBe(1);
    expect(enviador.enviados).toHaveLength(1); // el reintento no manda otro email
    // El link sigue sirviendo (el token sale de la clave, no se guarda).
    expect(await obtenerPedidoCliente(primero.cuerpo.pedido.numero, primero.cuerpo.pedido.token, repo)).not.toBeNull();
  });

  it('misma clave con OTRO contenido: 409 validacion { solicitud } y no crea nada', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591);
    expect((await procesarCheckout(s, deps())).status).toBe(201);
    const antes = await contarPedidos();
    const otro = { ...s, items: [{ varianteId: calza, cantidad: 2 }], totalEsperado: 2932 };
    expect(await procesarCheckout(otro, deps())).toEqual({
      status: 409,
      cuerpo: { ok: false, error: 'validacion', campos: { solicitud: MENSAJE_IDEMPOTENCIA } },
    });
    expect(await contarPedidos()).toBe(antes);
    expect(await reservado(calza)).toBe(1);
  });

  it('dos reintentos que llegan juntos a crear_pedido (la consulta previa no lo vio): uno solo, sin otro email', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const enviador = enviadorFalso();
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591);
    const primero = await procesarCheckout(s, deps({ email: enviador }));
    const ciego: RepositorioPedidos = { ...repo, pedidoIdempotente: () => Promise.resolve(null) };
    const segundo = await procesarCheckout(s, deps({ repo: ciego, email: enviador }));
    expect(segundo).toEqual(primero);
    expect(await reservado(calza)).toBe(1);
    expect(enviador.enviados).toHaveLength(1);
    // Y con otro contenido, crear_pedido también lo frena.
    const otro = { ...s, metodoPago: 'efectivo', totalEsperado: 1591 };
    expect(await procesarCheckout(otro, deps({ repo: ciego }))).toMatchObject({ status: 409 });
  });

  /**
   * #5: el reintento consulta la idempotencia ANTES de que termine su primer intento (no lo ve), el
   * primero termina y se lleva la última unidad / el último cupón, y el reintento lee la base sin stock.
   * Antes de responder el error, vuelve a consultar: el pedido ya existe → 201 con ese pedido.
   */
  function repoEnCarrera(primerIntento: () => Promise<RespuestaCheckout>) {
    const estado: { primero: RespuestaCheckout | null; consultas: number } = { primero: null, consultas: 0 };
    const enCarrera: RepositorioPedidos = {
      ...repo,
      pedidoIdempotente(hash) {
        estado.consultas += 1;
        return estado.consultas === 1 ? Promise.resolve(null) : repo.pedidoIdempotente(hash);
      },
      async datosCheckout(variantes, cupon) {
        estado.primero ??= await primerIntento();
        return repo.datosCheckout(variantes, cupon);
      },
    };
    return { enCarrera, estado };
  }

  it('#5: reintento que pierde la carrera por la ÚLTIMA unidad: devuelve el pedido del primer intento (201)', async () => {
    const calza = await variante('calza-scrunch', { stock: 1 });
    const enviador = enviadorFalso();
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591);
    const { enCarrera, estado } = repoEnCarrera(() => procesarCheckout(s, deps({ email: enviador })));
    const antes = await contarPedidos();
    const segundo = await procesarCheckout(s, deps({ repo: enCarrera, email: enviador }));
    expect(estado.primero).toMatchObject({ status: 201 });
    expect(segundo).toEqual(estado.primero);
    expect(estado.consultas).toBe(2); // la de antes y la de después del error de stock
    expect(await contarPedidos()).toBe(antes + 1);
    expect(await reservado(calza)).toBe(1);
    expect(enviador.enviados).toHaveLength(1);
  });

  it('#5: lo mismo con el ÚLTIMO uso de un cupón (422 cupón → 201)', async () => {
    await base.db.query(
      `insert into public.coupons (codigo, tipo, valor, usos_max) values ('CARRERA', 'monto_fijo', 100, 1)`,
    );
    const calza = await variante('calza-scrunch', { stock: 5 });
    // 1490 − 100 = 1390; −10% = 1251 (139); + 250 = 1501
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1501, { cupon: 'CARRERA' });
    const { enCarrera, estado } = repoEnCarrera(() => procesarCheckout(s, deps()));
    const segundo = await procesarCheckout(s, deps({ repo: enCarrera }));
    expect(estado.primero).toMatchObject({ status: 201 });
    expect(segundo).toEqual(estado.primero);
    expect(await reservado(calza)).toBe(1);
  });

  it('#5: si el primer intento tenía OTROS datos, el reintento recibe el 409 de idempotencia', async () => {
    const calza = await variante('calza-scrunch', { stock: 1 });
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591);
    const distinto = { ...s, metodoPago: 'efectivo', envio: { metodo: 'retiro_salinas' }, totalEsperado: 1341 };
    const { enCarrera } = repoEnCarrera(() => procesarCheckout(distinto, deps()));
    expect(await procesarCheckout(s, deps({ repo: enCarrera }))).toEqual({
      status: 409,
      cuerpo: { ok: false, error: 'validacion', campos: { solicitud: MENSAJE_IDEMPOTENCIA } },
    });
  });

  it('#5: sin pedido previo, el error de stock / precio se responde igual (consultando la idempotencia de nuevo)', async () => {
    const calza = await variante('calza-scrunch', { stock: 0 });
    const consultas = vi.spyOn(repo, 'pedidoIdempotente');
    expect((await procesarCheckout(solicitud([{ varianteId: calza, cantidad: 1 }], 1591), deps())).status).toBe(409);
    expect(consultas).toHaveBeenCalledTimes(2);
    consultas.mockClear();
    const otra = await variante('calza-capri', { stock: 3 });
    expect((await procesarCheckout(solicitud([{ varianteId: otra, cantidad: 1 }], 1), deps())).cuerpo).toMatchObject({
      error: 'precio_cambio',
    });
    expect(consultas).toHaveBeenCalledTimes(2);
  });

  it('el token es HMAC de la clave con una clave derivada del secreto (no se puede calcular sin él)', async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const clave = randomUUID();
    const { cuerpo } = await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { claveIdempotencia: clave }),
      deps(),
    );
    esOk(cuerpo);
    expect(cuerpo.pedido.token).toBe(await tokenDePedido(await clavesServidor(SECRETO_TEST), clave));
    expect(cuerpo.pedido.token).not.toBe(await tokenDePedido(await clavesServidor('otro-secreto'), clave));
    const { rows } = await base.db.query<{ clave: string | null }>(
      `select clave_idempotencia_hash as clave from public.orders where numero = $1`,
      [Number(cuerpo.pedido.numero.slice(3))],
    );
    expect(rows[0]!.clave).toMatch(/^[0-9a-f]{64}$/);
    expect(rows[0]!.clave).not.toBe(await sha256Hex(clave));
  });

  it('claveIdempotencia obligatoria y UUID v4', async () => {
    for (const claveIdempotencia of [undefined, 'no-es-uuid', '6ba7b810-9dad-11d1-80b4-00c04fd430c8']) {
      const r = await procesarCheckout(solicitud([], 1, { claveIdempotencia }), deps());
      expect(r.status).toBe(400);
      expect(Object.keys((r.cuerpo as { campos: object }).campos)).toContain('claveIdempotencia');
    }
  });
});

describe('checkout con efectivo', () => {
  it('con retiro en Salinas: OK', async () => {
    const calza = await variante('calza-scrunch');
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1341, {
      metodoPago: 'efectivo',
      envio: { metodo: 'retiro_salinas', direccion: 'no se guarda' },
    });
    const { status, cuerpo } = await procesarCheckout(s, deps());
    expect(status).toBe(201);
    esOk(cuerpo);
    expect(cuerpo.pedido.metodoPago).toBe('efectivo');
    const pedido = await obtenerPedidoCliente(cuerpo.pedido.numero, cuerpo.pedido.token, repo);
    expect(pedido).toMatchObject({
      metodoPago: 'efectivo',
      metodoEnvio: 'retiro_salinas',
      datosBancarios: null,
      costoEnvio: 0,
    });
    // B4: el efectivo reserva 72 h.
    const horas = (new Date(pedido!.reservaVenceAt!).getTime() - new Date(pedido!.creadoAt).getTime()) / 3_600_000;
    expect(Math.round(horas)).toBe(72);
  });

  it('con envío por agencia: rechazo (efectivo solo con retiro o entrega en Montevideo)', async () => {
    const calza = await variante('calza-scrunch');
    const antes = await contarPedidos();
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1341, {
      metodoPago: 'efectivo',
      envio: { metodo: 'agencia_interior', departamento: 'Salto', localidad: 'Salto', agencia: 'DAC' },
    });
    const { status, cuerpo } = await procesarCheckout(s, deps());
    expect(status).toBe(422);
    expect(cuerpo).toEqual({
      ok: false,
      error: 'envio',
      motivo:
        'El pago en efectivo es solo con retiro en Salinas o entrega en Montevideo. Elegí transferencia o cambiá el envío.',
    });
    expect(await contarPedidos()).toBe(antes);
  });
});

describe('nunca se confía en el cliente', () => {
  it('precio manipulado / viejo (totalEsperado distinto): 409 con los totales reales y NO crea pedido', async () => {
    const calza = await variante('calza-scrunch');
    const antes = await contarPedidos();
    const { status, cuerpo } = await procesarCheckout(solicitud([{ varianteId: calza, cantidad: 1 }], 1), deps());
    expect(status).toBe(409);
    expect(cuerpo).toMatchObject({ ok: false, error: 'precio_cambio', totales: { subtotal: 1490, total: 1591 } });
    expect(await contarPedidos()).toBe(antes);
    expect(await reservado(calza)).toBe(0);
  });

  it('los precios que mande el cliente se ignoran (solo cuentan varianteId y cantidad)', async () => {
    const calza = await variante('calza-scrunch');
    const s = solicitud([{ varianteId: calza, cantidad: 1, precioLista: 1 } as never], 1591, { subtotal: 1, total: 1 });
    const { status, cuerpo } = await procesarCheckout(s, deps());
    expect(status).toBe(201);
    esOk(cuerpo);
    expect(cuerpo.pedido.total).toBe(1591);
  });

  it('si el precio cambia entre el cálculo y la reserva: 409 con los totales nuevos', async () => {
    const calza = await variante('calza-capri');
    const repoConCarrera: RepositorioPedidos = {
      ...repo,
      async crearPedido(pedido, items) {
        // La admin cambia el precio justo en el medio.
        await base.db.query(`update public.products set precio_lista = 1390 where slug = 'calza-capri'`);
        return repo.crearPedido(pedido, items);
      },
    };
    const antes = await contarPedidos();
    try {
      // 1290 − 129 + 250 = 1411 con el precio viejo
      const { status, cuerpo } = await procesarCheckout(
        solicitud([{ varianteId: calza, cantidad: 1 }], 1411),
        deps({ repo: repoConCarrera }),
      );
      expect(status).toBe(409);
      // 1390 − 139 + 250 = 1501
      expect(cuerpo).toMatchObject({ ok: false, error: 'precio_cambio', totales: { subtotal: 1390, total: 1501 } });
      expect(await contarPedidos()).toBe(antes);
      expect(await reservado(calza)).toBe(0);
    } finally {
      await base.db.query(`update public.products set precio_lista = 1290 where slug = 'calza-capri'`);
    }
  });

  it('stock insuficiente: 409 con lo disponible', async () => {
    const calza = await variante('calza-scrunch', { stock: 1 });
    const { status, cuerpo } = await procesarCheckout(solicitud([{ varianteId: calza, cantidad: 2 }], 2932), deps());
    expect(status).toBe(409);
    expect(cuerpo).toEqual({ ok: false, error: 'stock', variantes: [{ varianteId: calza, disponible: 1 }] });
  });

  it('si el stock se agota entre el cálculo y la reserva, lo detecta crear_pedido', async () => {
    const calza = await variante('calza-scrunch', { stock: 1 });
    const repoConCarrera: RepositorioPedidos = {
      ...repo,
      async crearPedido(pedido, items) {
        await base.db.query(`update public.product_variants set stock_reservado = 1 where id = $1`, [calza]);
        return repo.crearPedido(pedido, items);
      },
    };
    const { status, cuerpo } = await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1591),
      deps({ repo: repoConCarrera }),
    );
    expect(status).toBe(409);
    expect(cuerpo).toEqual({ ok: false, error: 'stock', variantes: [{ varianteId: calza, disponible: 0 }] });
  });

  it('variante inexistente: 409 stock con disponible 0', async () => {
    const id = '22222222-2222-4222-8222-222222222222';
    const { status, cuerpo } = await procesarCheckout(solicitud([{ varianteId: id, cantidad: 1 }], 1000), deps());
    expect(status).toBe(409);
    expect(cuerpo).toEqual({ ok: false, error: 'stock', variantes: [{ varianteId: id, disponible: 0 }] });
  });

  it('producto despublicado: 409 stock con disponible 0', async () => {
    const polar = await variante('campera-polar');
    await base.db.query(`update public.products set estado = 'borrador' where slug = 'campera-polar'`);
    try {
      const { status, cuerpo } = await procesarCheckout(solicitud([{ varianteId: polar, cantidad: 1 }], 2311), deps());
      expect(status).toBe(409);
      expect(cuerpo).toEqual({ ok: false, error: 'stock', variantes: [{ varianteId: polar, disponible: 0 }] });
    } finally {
      await base.db.query(`update public.products set estado = 'publicado' where slug = 'campera-polar'`);
    }
  });
});

describe('cupón en el checkout', () => {
  const usos = async (codigo: string) =>
    (await base.db.query<{ n: number }>(`select usos_count as n from public.coupons where codigo = $1`, [codigo])).rows[0]!.n;

  it('BIENVENIDA10 (10%, mínimo $ 2.000): se aplica; el uso se cuenta recién al pagar (M2)', async () => {
    const calza = await variante('calza-scrunch');
    const usosAntes = await usos('BIENVENIDA10');
    // 2980 − 298 (cupón) = 2682; −10% transferencia = 2413 (269); + 250 = 2663
    const s = solicitud([{ varianteId: calza, cantidad: 2 }], 2663, { cupon: 'bienvenida10' });
    const { status, cuerpo } = await procesarCheckout(s, deps());
    expect(status).toBe(201);
    esOk(cuerpo);
    const { rows } = await base.db.query<Record<string, unknown>>(
      `select o.id, o.descuento_cupon, o.descuento_metodo_pago, o.total, c.codigo::text as codigo
       from public.orders o join public.coupons c on c.id = o.coupon_id where o.numero = $1`,
      [Number(cuerpo.pedido.numero.slice(3))],
    );
    const { id, ...resto } = rows[0]!;
    expect(resto).toEqual({ descuento_cupon: 298, descuento_metodo_pago: 269, total: 2663, codigo: 'BIENVENIDA10' });
    expect(await usos('BIENVENIDA10')).toBe(usosAntes);
    await base.como({ tipo: 'service_role' }, () => base.db.query(`select public.marcar_pagado($1, 'admin')`, [id]));
    expect(await usos('BIENVENIDA10')).toBe(usosAntes + 1);
  });

  it('sin llegar a la compra mínima (cupón vigente): 422 con el motivo del mínimo', async () => {
    const calza = await variante('calza-scrunch');
    const { status, cuerpo } = await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { cupon: 'BIENVENIDA10' }),
      deps(),
    );
    expect(status).toBe(422);
    expect(cuerpo).toEqual({ ok: false, error: 'cupon', motivo: 'La compra mínima para este cupón es $ 2.000' });
  });

  it('B3: cupón inexistente o agotado: 422 con el MISMO mensaje', async () => {
    const calza = await variante('calza-scrunch');
    const r1 = await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { cupon: 'NOEXISTE' }),
      deps(),
    );
    expect(r1).toEqual({ status: 422, cuerpo: { ok: false, error: 'cupon', motivo: MENSAJE_CUPON_NO_DISPONIBLE } });
    await base.db.query(
      `insert into public.coupons (codigo, tipo, valor, usos_max, usos_count) values ('AGOTADO', 'monto_fijo', 100, 1, 1)`,
    );
    const r2 = await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { cupon: 'AGOTADO' }),
      deps(),
    );
    expect(r2).toEqual(r1);
  });

  it('si el cupón se agota entre el cálculo y la reserva: 422 y no crea nada', async () => {
    await base.db.query(
      `insert into public.coupons (codigo, tipo, valor, usos_max) values ('UNO-SOLO', 'monto_fijo', 100, 1)`,
    );
    const calza = await variante('calza-scrunch');
    const repoConCarrera: RepositorioPedidos = {
      ...repo,
      async crearPedido(pedido, items) {
        await base.db.query(`update public.coupons set usos_count = 1 where codigo = 'UNO-SOLO'`);
        return repo.crearPedido(pedido, items);
      },
    };
    const antes = await contarPedidos();
    // 1490 − 100 = 1390; −10% = 1251 (139); + 250 = 1501
    const r = await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1501, { cupon: 'UNO-SOLO' }),
      deps({ repo: repoConCarrera }),
    );
    expect(r).toEqual({ status: 422, cuerpo: { ok: false, error: 'cupon', motivo: MENSAJE_CUPON_NO_DISPONIBLE } });
    expect(await contarPedidos()).toBe(antes);
    expect(await reservado(calza)).toBe(0);
  });
});

describe('B3: el checkout no es un oráculo de cupones', () => {
  const contador = async (clave: string) =>
    (await base.db.query<{ n: number }>(`select coalesce(sum(contador), 0)::int as n from public.rate_limits where clave = $1`, [clave])).rows[0]!.n;
  const generico = { status: 422, cuerpo: { ok: false, error: 'cupon', motivo: MENSAJE_CUPON_NO_DISPONIBLE } };

  it(`${String(LIMITE_CUPONES_FALLIDOS_CHECKOUT.max['v4-32'])} cupones que no sirven por conexión cada 10 min; después, 422 genérico SIN validar (aunque sea bueno)`, async () => {
    const calza = await variante('calza-scrunch', { stock: 10 });
    const ip = '198.18.33.7';
    const servidor = await clavesServidor(SECRETO_TEST);
    const clave = await claveTasa(servidor, 'cupon-checkout-v4-32', ip);
    // 2 calzas ($ 2.980) llegan a la compra mínima de BIENVENIDA10; el total que manda es viejo (1): si el cupón
    // sirve, la respuesta es 409 precio_cambio (no crea nada).
    const con = (cupon: string, direccion = ip, cantidad = 2) =>
      procesarCheckout(solicitud([{ varianteId: calza, cantidad }], 1, { cupon }), deps({ ip: direccion }));
    // Un cupón bueno que no llega a la compra mínima NO cuenta como fallido (el código existe).
    expect((await con('BIENVENIDA10', ip, 1)).cuerpo).toMatchObject({ error: 'cupon', motivo: 'La compra mínima para este cupón es $ 2.000' });
    expect(await contador(clave)).toBe(0);
    const max = LIMITE_CUPONES_FALLIDOS_CHECKOUT.max['v4-32'];
    for (let i = 0; i < max; i++) expect(await con(`NOEXISTE-B3-${String(i)}`)).toEqual(generico);
    expect(await contador(clave)).toBe(max);
    // Pasado el tope: el MISMO 422 genérico, sin consultar el código (aunque sea bueno), y sin sumar más.
    const datos = vi.spyOn(repo, 'datosCheckout');
    expect(await con('BIENVENIDA10')).toEqual(generico);
    expect(datos).not.toHaveBeenCalled();
    expect(await contador(clave)).toBe(max);
    // Sin cupón, esa conexión compra normal (no se bloquea el checkout).
    expect((await procesarCheckout(solicitud([{ varianteId: calza, cantidad: 1 }], 1), deps({ ip }))).cuerpo).toMatchObject({ error: 'precio_cambio' });
    // Otra conexión del mismo /24: el cupón bueno se valida.
    expect((await con('BIENVENIDA10', '198.18.33.8')).cuerpo).toMatchObject({ error: 'precio_cambio', cupon: { codigo: 'BIENVENIDA10' } });
  });

  it('cada cupón fallido del checkout suma al contador GLOBAL (sin cortar el checkout) y, al pasarlo, ERROR + alerta a la admin', async () => {
    const calza = await variante('calza-scrunch', { stock: 10 });
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await limpiarAvisos();
    const { rows } = await base.db.query<{ e: string }>(`select public.estimar_tasa_en('cupon-fallidos:global', 3600, now()) as e`);
    const maxCuponesFallidosHora = Math.ceil(Number(rows[0]!.e)) + 1;
    const enviador = enviadorFalso();
    const con = (cupon: string) =>
      procesarCheckout(
        solicitud([{ varianteId: calza, cantidad: 2 }], 1, { cupon }),
        deps({ maxCuponesFallidosHora, email: enviador, origen: 'https://sheglam.uy' }),
      );
    await conSetting('email_avisos_admin', EMAIL_ADMIN, async () => {
      expect(await con('NOEXISTE-GLOBAL-1')).toEqual(generico);
      expect(errores).not.toHaveBeenCalled();
      expect(await con('NOEXISTE-GLOBAL-2')).toEqual(generico); // pasa el global: el checkout responde igual
      expect(await con('NOEXISTE-GLOBAL-3')).toEqual(generico);
    });
    expect(errores.mock.calls.flat().join(' ')).toMatch(/cupones: ALERTA demasiados cupones fallidos/);
    expect(enviador.enviados.filter((m) => m.asunto === 'ALERTA: posible fuerza bruta de cupones')).toHaveLength(1);
    // El checkout sigue aplicando cupones buenos (con el global pasado)…
    expect((await con('BIENVENIDA10')).cuerpo).toMatchObject({ error: 'precio_cambio', cupon: { codigo: 'BIENVENIDA10' } });
    // …y la vista previa, que comparte el contador, corta.
    expect(await validarCuponPreview({ codigo: 'BIENVENIDA10' }, { repo, ip: ipNueva(), secreto: SECRETO_TEST, maxFallidosHora: maxCuponesFallidosHora })).toMatchObject({
      status: 429,
      cuerpo: { error: 'limite_global', whatsapp: WHATSAPP_RESPALDO },
    });
  });
});

describe('validación de datos', () => {
  it('teléfono y cédula de Uruguay', async () => {
    const calza = await variante('calza-scrunch');
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591, {
      contacto: { nombre: 'Noelia Pérez', email: 'noe@test.uy', telefono: '12345678', cedula: '1.234.567-1' },
    });
    const { status, cuerpo } = await procesarCheckout(s, deps());
    expect(status).toBe(400);
    expect(cuerpo).toMatchObject({ ok: false, error: 'validacion' });
    expect(Object.keys((cuerpo as { campos: object }).campos).sort()).toEqual(['contacto.cedula', 'contacto.telefono']);
  });

  it('guarda la cédula normalizada si es válida', async () => {
    const calza = await variante('calza-scrunch');
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591, {
      contacto: contactoNuevo({ telefono: '+598 97 654 321', cedula: '1.234.567-2' }),
    });
    const { cuerpo } = await procesarCheckout(s, deps());
    esOk(cuerpo);
    const { rows } = await base.db.query<{ cedula: string }>(`select cedula from public.orders where numero = $1`, [
      Number(cuerpo.pedido.numero.slice(3)),
    ]);
    expect(rows[0]!.cedula).toBe('12345672');
  });

  it('errores del esquema con mensajes en español por campo', async () => {
    const { status, cuerpo } = await procesarCheckout(
      {
        items: [{ varianteId: 'x', cantidad: 11 }],
        contacto: { nombre: 'N', telefono: '099123456' },
        envio: { metodo: 'avion' },
        aceptaTerminos: false,
      },
      deps(),
    );
    expect(status).toBe(400);
    expect(cuerpo).toEqual({
      ok: false,
      error: 'validacion',
      campos: {
        items: 'Revisá los productos de tu carrito',
        'contacto.nombre': 'Escribí tu nombre y apellido',
        'contacto.email': 'Revisá el email',
        'envio.metodo': 'Elegí cómo querés recibir tu pedido',
        metodoPago: 'Elegí cómo vas a pagar',
        aceptaTerminos: 'Tenés que aceptar los términos y condiciones',
        totalEsperado: 'No pudimos leer el total. Recargá la página y probá de nuevo.',
        claveIdempotencia: 'No pudimos leer tu pedido. Recargá la página y probá de nuevo.',
      },
    });
    expect((await procesarCheckout(null, deps())).cuerpo).toEqual({
      ok: false,
      error: 'validacion',
      campos: { solicitud: 'No pudimos leer tu pedido. Recargá la página y probá de nuevo.' },
    });
  });

  it('campos demasiado largos o desconocidos', () => {
    const parseo = CheckoutSolicitudSchema.safeParse({ contacto: { nombre: 'x'.repeat(81) }, raro: { a: 1 } });
    expect(parseo.success).toBe(false);
    if (!parseo.success) {
      const campos = camposDeZod(parseo.error);
      expect(campos['contacto.nombre']).toBe('Es demasiado largo');
      expect(campos['contacto']).toBeUndefined();
    }
  });

  it('entrega en Montevideo: exige dirección y que el departamento sea Montevideo', async () => {
    const calza = await variante('calza-scrunch');
    const sinDireccion = await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { envio: { metodo: 'entrega_montevideo' } }),
      deps(),
    );
    expect(sinDireccion).toEqual({
      status: 400,
      cuerpo: {
        ok: false,
        error: 'validacion',
        campos: { 'envio.departamento': 'Elegí tu departamento', 'envio.direccion': 'Escribí la dirección de entrega' },
      },
    });
    const otroDepartamento = await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1591, {
        envio: { metodo: 'entrega_montevideo', departamento: 'Canelones', direccion: 'Calle 1' },
      }),
      deps(),
    );
    expect(otroDepartamento.status).toBe(422);
    expect(otroDepartamento.cuerpo).toMatchObject({
      error: 'envio',
      motivo: expect.stringMatching(/solo en Montevideo/),
    });
  });

  it('agencia al interior: exige departamento, localidad y una agencia de la lista', async () => {
    const calza = await variante('calza-scrunch');
    const faltan = await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1341, {
        envio: { metodo: 'agencia_interior', departamento: 'Salto' },
      }),
      deps(),
    );
    expect(faltan.cuerpo).toEqual({
      ok: false,
      error: 'validacion',
      campos: { 'envio.localidad': 'Escribí tu ciudad o localidad', 'envio.agencia': 'Elegí la agencia' },
    });
    const fueraDeLista = await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1341, {
        envio: { metodo: 'agencia_interior', departamento: 'Salto', localidad: 'Salto', agencia: 'Mi primo' },
      }),
      deps(),
    );
    expect(fueraDeLista.cuerpo).toEqual({
      ok: false,
      error: 'validacion',
      campos: { 'envio.agencia': 'Elegí una agencia de la lista' },
    });
    // Agencia de la lista (paga al recibir: sin costo de envío en la web). 1490 − 149 = 1341.
    const ok = await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1341, {
        envio: {
          metodo: 'agencia_interior',
          departamento: 'Salto',
          localidad: 'Salto',
          agencia: 'dac',
          direccion: 'Sucursal centro',
        },
      }),
      deps(),
    );
    expect(ok.status).toBe(201);
    esOk(ok.cuerpo);
    const { rows } = await base.db.query<Record<string, unknown>>(
      `select agencia, departamento, localidad, direccion, costo_envio from public.orders where numero = $1`,
      [Number(ok.cuerpo.pedido.numero.slice(3))],
    );
    expect(rows[0]).toEqual({
      agencia: 'DAC',
      departamento: 'Salto',
      localidad: 'Salto',
      direccion: 'Sucursal centro',
      costo_envio: 0,
    });
  });

  it('método de envío deshabilitado en settings: 422', async () => {
    const calza = await variante('calza-scrunch');
    await base.db.query(
      `update public.settings set envios = jsonb_set(envios, '{entrega_montevideo,habilitado}', 'false') where id = 1`,
    );
    try {
      const r = await procesarCheckout(solicitud([{ varianteId: calza, cantidad: 1 }], 1591), deps());
      expect(r.status).toBe(422);
      expect(r.cuerpo).toMatchObject({ error: 'envio', motivo: expect.stringMatching(/no está disponible/) });
    } finally {
      await base.db.query(
        `update public.settings set envios = jsonb_set(envios, '{entrega_montevideo,habilitado}', 'true') where id = 1`,
      );
    }
  });
});

describe('reglas de envío (puras)', () => {
  it('costos según el modo', () => {
    expect(costoEnvio('retiro_salinas', {})).toBe(0);
    expect(costoEnvio('entrega_montevideo', {})).toBe(0);
    expect(costoEnvio('entrega_montevideo', { entrega_montevideo: { habilitado: true, precio: 250 } })).toBe(250);
    expect(
      costoEnvio('agencia_interior', { agencia_interior: { habilitado: true, modo: 'paga_al_recibir', precio: 300 } }),
    ).toBe(0);
    expect(
      costoEnvio('agencia_interior', { agencia_interior: { habilitado: true, modo: 'precio_fijo', precio: 300 } }),
    ).toBe(300);
    expect(
      costoEnvio('agencia_interior', { agencia_interior: { habilitado: true, modo: 'precio_fijo', precio: null } }),
    ).toBe(0);
  });

  it('efectivo deshabilitado del todo', () => {
    const r = resolverEnvio({ metodo: 'retiro_salinas' }, 'efectivo', {
      envios: { retiro_salinas: { habilitado: true } },
      efectivoMetodosEnvio: [],
    });
    expect(r).toEqual({
      ok: false,
      error: 'envio',
      motivo: 'Por ahora no aceptamos pagos en efectivo. Elegí transferencia.',
    });
    const solo = resolverEnvio(
      { metodo: 'agencia_interior', departamento: 'Salto', localidad: 'Salto', agencia: 'DAC' },
      'efectivo',
      {
        envios: { agencia_interior: { habilitado: true, agencias: ['DAC'] } },
        efectivoMetodosEnvio: ['retiro_salinas'],
      },
    );
    expect(solo).toMatchObject({
      motivo: 'El pago en efectivo es solo con retiro en Salinas. Elegí transferencia o cambiá el envío.',
    });
  });
});

describe('M1 / B2 / #1: rate limit de intentos por IP (jerárquico)', () => {
  const [v4_32, v4_24] = NIVELES_IP.ipv4 as [(typeof NIVELES_IP.ipv4)[number], (typeof NIVELES_IP.ipv4)[number]];
  const [v6_64, v6_56] = NIVELES_IP.ipv6 as [(typeof NIVELES_IP.ipv6)[number], (typeof NIVELES_IP.ipv6)[number]];
  /** Intento que llega a la base y termina en 409 (precio viejo): cuenta para el rate limit. */
  const intento = (ip: string, calza: string) =>
    procesarCheckout(solicitud([{ varianteId: calza, cantidad: 1 }], 1), deps({ ip }));

  it(`IPv4: ${String(v4_32.maxIntentos)} intentos por IP que llegan a la base; los 400 de validación no cuentan`, async () => {
    const ip = '203.0.113.7';
    const calza = await variante('calza-scrunch');
    for (let i = 0; i < 30; i++) expect((await procesarCheckout({}, deps({ ip }))).status).toBe(400);
    // Cada intento con otro email y teléfono (CGNAT: muchas clientas detrás de la misma IP).
    for (let i = 0; i < v4_32.maxIntentos; i++) expect((await intento(ip, calza)).status).toBe(409);
    const r = await intento(ip, calza);
    expect(r.status).toBe(429);
    expect(r.cuerpo).toMatchObject({ ok: false, error: 'limite' });
    const espera = (r.cuerpo as { reintentarEnSegundos: number }).reintentarEnSegundos;
    expect(espera).toBeGreaterThan(0);
    expect(espera).toBeLessThanOrEqual(2 * VENTANA_CHECKOUT_SEGUNDOS);
    // Otra IP del mismo /24 no se ve afectada (el /24 tiene su propio cupo, más grande).
    expect((await intento('203.0.113.8', calza)).status).toBe(409);

    // B2: las claves son HMAC (ni la IP en claro ni su SHA-256, que se revierte probando todas las IPv4).
    const { rows } = await base.db.query<{ clave: string }>(`select clave from public.rate_limits`);
    const claves = rows.map((x) => x.clave);
    const servidor = await clavesServidor(SECRETO_TEST);
    expect(claves).toContain(await claveTasa(servidor, 'checkout-v4-32', ip));
    expect(claves).toContain(await claveTasa(servidor, 'checkout-v4-24', '203.0.113.0/24'));
    const sha = (await sha256Hex(ip)).slice(0, 32);
    expect(claves.filter((c) => c.includes('203.0.113') || c.includes(sha))).toEqual([]);
  });

  it(`IPv4: ${String(v4_24.maxIntentos)} intentos por /24 aunque cada uno venga de otra IP`, async () => {
    const calza = await variante('calza-scrunch');
    for (let i = 0; i < v4_24.maxIntentos; i++) {
      expect((await intento(`192.0.2.${String((i % 250) + 1)}`, calza)).status).toBe(409);
    }
    expect((await intento('192.0.2.251', calza)).status).toBe(429);
    expect((await intento('192.0.3.1', calza)).status).toBe(409);
  });

  it(`IPv6: ${String(v6_64.maxIntentos)} por /64 (cualquier dirección del bloque) y ${String(v6_56.maxIntentos)} por /56`, async () => {
    const calza = await variante('calza-scrunch');
    for (let i = 0; i < v6_64.maxIntentos; i++) {
      expect((await intento(`2001:db8:1:200:${(i + 1).toString(16)}::${String(i)}`, calza)).status).toBe(409);
    }
    expect((await intento('2001:db8:1:200::ffff', calza)).status).toBe(429);
    // Otro /64 del mismo /56 sigue hasta completar el /56.
    for (let i = v6_64.maxIntentos; i < v6_56.maxIntentos; i++) {
      expect((await intento(`2001:db8:1:2${(i % 200).toString(16).padStart(2, '0')}::1`, calza)).status).toBe(409);
    }
    expect((await intento('2001:db8:1:2ff::1', calza)).status).toBe(429);
    expect((await intento('2001:db8:1:300::1', calza)).status).toBe(409); // otro /56
  });

  it('#9: con la IP bloqueada no se crean ni cuentan claves de los otros niveles', async () => {
    const calza = await variante('calza-scrunch');
    const ip = '2001:db8:2:300::1';
    for (let i = 0; i < v6_64.maxIntentos; i++) await intento(ip, calza);
    const servidor = await clavesServidor(SECRETO_TEST);
    const clave56 = await claveTasa(servidor, 'checkout-v6-56', '2001:db8:2:300::/56');
    const contador = async () =>
      (await base.db.query<{ n: number }>(`select coalesce(sum(contador), 0)::int as n from public.rate_limits where clave = $1`, [clave56]))
        .rows[0]!.n;
    const antes = await contador();
    expect(antes).toBe(v6_64.maxIntentos);
    for (let i = 0; i < 10; i++) expect((await intento(ip, calza)).status).toBe(429);
    expect(await contador()).toBe(antes);
  });

  it('M1 (b): con un /24 bloqueado, 300 requests desde una IP la bloquean a ELLA y no al /24 (que se libera solo)', async () => {
    const calza = await variante('calza-scrunch');
    const servidor = await clavesServidor(SECRETO_TEST);
    const ella = '198.18.7.10';
    const k24 = await claveTasa(servidor, 'checkout-v4-24', '198.18.7.0/24');
    const k32 = await claveTasa(servidor, 'checkout-v4-32', ella);
    const contador = async (clave: string) =>
      (await base.db.query<{ n: number }>(`select coalesce(sum(contador), 0)::int as n from public.rate_limits where clave = $1`, [clave])).rows[0]!.n;
    expect((await intento(ella, calza)).status).toBe(409); // ya pidió algo: su conexión tiene fila
    // El /24 se llenó (como si 300 clientas del mismo CGNAT hubieran confirmado).
    await base.db.query(`update public.rate_limits set contador = $2 where clave = $1`, [k24, v4_24.maxIntentos]);
    for (let i = 0; i < 300; i++) {
      const r = await intento(ella, calza);
      expect(r.status).toBe(429);
      expect(r.cuerpo).toMatchObject({ error: 'limite', whatsapp: WHATSAPP_RESPALDO }); // M1 (c)
    }
    // Todo lo sumó SU conexión; el /24 no creció (antes llegaba a 600 y quedaba bloqueado otra ventana más).
    expect(await contador(k24)).toBe(v4_24.maxIntentos);
    expect(await contador(k32)).toBe(301);
    // Pasan las ventanas del /24 (no creció: se libera solo): una vecina compra; ella, que sigue martillando, no.
    await base.db.query(`update public.rate_limits set ventana_inicio = ventana_inicio - interval '20 minutes' where clave = $1`, [k24]);
    expect((await intento('198.18.7.11', calza)).status).toBe(409);
    expect((await intento(ella, calza)).status).toBe(429);
  });

  it('#2: el email y el teléfono NO limitan intentos (no se puede bloquear a una clienta escribiendo su email)', async () => {
    const calza = await variante('calza-scrunch');
    const email = 'insistente@test.uy';
    for (let i = 0; i < 25; i++) {
      const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1, {
        contacto: contactoNuevo({ email, telefono: '093 333 333' }),
      });
      expect((await procesarCheckout(s, deps())).status).toBe(409);
    }
    const { rows } = await base.db.query<{ n: number }>(
      `select count(*)::int as n from public.rate_limits where clave like 'checkout-email%' or clave like 'checkout-tel%'`,
    );
    expect(rows[0]!.n).toBe(0);
  });
});

describe('A1 / #3 / B1 / B5: Cloudflare Turnstile', () => {
  const HOST = 'sheglam.uy';
  function siteverifyFalso(respuesta: () => Response | Promise<Response>) {
    const llamadas: { url: string; cuerpo: string }[] = [];
    const fetchFalso = ((url: string, init: RequestInit) => {
      llamadas.push({ url, cuerpo: String(init.body) });
      return Promise.resolve(respuesta());
    }) as typeof fetch;
    return { llamadas, fetchFalso };
  }
  const aprobado = (cambios: Record<string, unknown> = {}) =>
    siteverifyFalso(() => Response.json({ success: true, hostname: HOST, action: ACCION_TURNSTILE, ...cambios }));
  const esperado = { status: 400, cuerpo: { ok: false, error: 'turnstile', motivo: MENSAJE_TURNSTILE } };

  /** Repositorio que anota qué métodos se llamaron (y con qué claves de rate limit). */
  function espiar() {
    const tocadas: string[] = [];
    const clavesTasa: string[] = [];
    const espia: RepositorioPedidos = new Proxy(repo, {
      get(objetivo, prop, receptor) {
        const valor = Reflect.get(objetivo, prop, receptor) as unknown;
        if (typeof valor !== 'function') return valor;
        return (...args: unknown[]) => {
          tocadas.push(String(prop));
          if (prop === 'limitarTasas') clavesTasa.push(...(args[0] as { clave: string }[]).map((l) => l.clave));
          return (valor as (...a: unknown[]) => unknown).apply(objetivo, args);
        };
      },
    });
    return { espia, tocadas, clavesTasa };
  }

  it('configurado: sin token, token rechazado o Cloudflare caído → 400 turnstile, SIN tocar stock ni rate limit de checkout', async () => {
    const calza = await variante('calza-scrunch');
    const { espia, tocadas, clavesTasa } = espiar();
    const rechazo = siteverifyFalso(() => Response.json({ success: false, 'error-codes': ['invalid-input-response'] }));
    const caido = siteverifyFalso(() => Promise.reject(new Error('red caída')));
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(await procesarCheckout(s, deps({ repo: espia, hostname: HOST, turnstile: { secreto: 's', fetch: rechazo.fetchFalso } }))).toEqual(
      esperado,
    );
    expect(rechazo.llamadas).toHaveLength(0); // sin token ni se consulta (ni se cuenta)
    expect(tocadas).toEqual([]); // B-a: ni la consulta de idempotencia

    expect(
      await procesarCheckout(
        { ...s, turnstile: 'token-falso' },
        deps({ repo: espia, ip: '190.64.1.2', hostname: HOST, turnstile: { secreto: 'sec-1', fetch: rechazo.fetchFalso } }),
      ),
    ).toEqual(esperado);
    expect(rechazo.llamadas).toEqual([
      { url: URL_SITEVERIFY, cuerpo: 'secret=sec-1&response=token-falso&remoteip=190.64.1.2' },
    ]);
    expect(
      await procesarCheckout({ ...s, turnstile: 'x' }, deps({ repo: espia, hostname: HOST, turnstile: { secreto: 's', fetch: caido.fetchFalso } })),
    ).toEqual(esperado);
    const noJson = siteverifyFalso(() => new Response('<html>', { status: 502 }));
    expect(
      await procesarCheckout({ ...s, turnstile: 'x' }, deps({ repo: espia, hostname: HOST, turnstile: { secreto: 's', fetch: noJson.fetchFalso } })),
    ).toEqual(esperado);
    // Solo la idempotencia (lectura) y el contador barato de Turnstile: ni rate limit de checkout, ni stock, ni pedido.
    expect(new Set(tocadas)).toEqual(new Set(['pedidoIdempotente', 'limitarTasas']));
    expect(clavesTasa.length).toBeGreaterThan(0);
    expect(clavesTasa.filter((c) => !c.startsWith('turnstile-'))).toEqual([]);
  });

  it('B-a: sin token no se consulta la idempotencia (aunque la clave ya haya creado un pedido): 400 turnstile', async () => {
    const calza = await variante('calza-scrunch');
    const ok = aprobado();
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { turnstile: 'token-bueno' });
    expect((await procesarCheckout(s, deps({ hostname: HOST, turnstile: { secreto: 's', fetch: ok.fetchFalso } }))).status).toBe(201);
    const { espia, tocadas } = espiar();
    const sinToken = { ...s, turnstile: undefined };
    expect(await procesarCheckout(sinToken, deps({ repo: espia, hostname: HOST, turnstile: { secreto: 's', fetch: ok.fetchFalso } }))).toEqual(
      esperado,
    );
    expect(tocadas).toEqual([]);
    expect(ok.llamadas).toHaveLength(1);
    // Sin Turnstile configurado (desarrollo, e2e), el reintento sin token sí recibe su pedido.
    expect((await procesarCheckout(sinToken, deps())).status).toBe(201);
  });

  it('M1 (a) / M2: el contador previo a siteverify usa SOLO la conexión individual (/64 o /32); el global por minuto solo cuenta (alerta)', async () => {
    const calza = await variante('calza-scrunch');
    const tasas = vi.spyOn(repo, 'limitarTasas');
    const rechazo = siteverifyFalso(() => Response.json({ success: false }));
    const ip = '2001:db8:7e59:1::1';
    const servidor = await clavesServidor(SECRETO_TEST);
    await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { turnstile: 't' }),
      deps({ ip, hostname: HOST, turnstile: { secreto: 's', fetch: rechazo.fetchFalso }, maxSiteverifyMinuto: undefined }),
    );
    expect(tasas.mock.calls.map((c) => c[0])).toEqual([
      [{ clave: await claveTasa(servidor, 'turnstile-v6-64', normalizarIp(ip)), max: LIMITES_IP.turnstile.max['v6-64'], ventanaSegundos: 600, amplio: false }],
      // De fábrica, MAX_SITEVERIFY_POR_MINUTO (no amplio: con el umbral pasado sigue contando; es solo alerta).
      [{ clave: CLAVE_SITEVERIFY_GLOBAL, max: MAX_SITEVERIFY_POR_MINUTO, ventanaSegundos: 60, amplio: false }],
    ]);
    expect(MAX_SITEVERIFY_POR_MINUTO).toBe(120);
    // Con el token rechazado no llegó al rate limit de checkout (ni a sus niveles amplios).
    expect(JSON.stringify(tasas.mock.calls)).not.toContain('checkout-');
  });

  it('configurado y con token válido para este sitio y esta acción: sigue normal', async () => {
    const calza = await variante('calza-scrunch');
    const ok = aprobado();
    const r = await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { turnstile: 'token-bueno' }),
      deps({ hostname: HOST, turnstile: { secreto: 's', fetch: ok.fetchFalso } }),
    );
    expect(r.status).toBe(201);
    expect(ok.llamadas).toHaveLength(1);
  });

  it('B5: un token de otro sitio (hostname) o de otra acción no sirve; sin hostname de la request, tampoco', async () => {
    const calza = await variante('calza-scrunch');
    const avisos = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { turnstile: 'token' });
    for (const [respuesta, hostname] of [
      [aprobado({ hostname: 'otro-sitio.example' }), HOST],
      [aprobado({ action: 'login' }), HOST],
      [aprobado({ action: undefined }), HOST],
      [aprobado(), undefined],
    ] as const) {
      expect(await procesarCheckout(s, deps({ hostname, turnstile: { secreto: 's', fetch: respuesta.fetchFalso } }))).toEqual(esperado);
    }
    expect(avisos.mock.calls.flat().join(' ')).toMatch(/hostname no coincide.*action no coincide/s);
    // El host se compara sin importar mayúsculas.
    const mayus = aprobado({ hostname: 'SheGlam.UY' });
    expect((await procesarCheckout(s, deps({ hostname: HOST, turnstile: { secreto: 's', fetch: mayus.fetchFalso } }))).status).toBe(201);
    // Con la clave de PRUEBA de Cloudflare (solo fuera de producción) el hostname y la acción son ficticios.
    const prueba = siteverifyFalso(() => Response.json({ success: true, hostname: 'example.com', action: '' }));
    const conPrueba = await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { turnstile: 'XXXX.DUMMY.TOKEN.XXXX' }),
      deps({ hostname: HOST, turnstile: { secreto: '1x0000000000000000000000000000000AA', fetch: prueba.fetchFalso } }),
    );
    expect(conPrueba.status).toBe(201);
  });

  it(`B5 / M1 (a): contador ANTES de siteverify (${String(LIMITES_IP.turnstile.max['v6-64'])} por /64 cada 10 min): después, 429 sin llamar a Cloudflare; rotar /64 no bloquea al /56`, async () => {
    const calza = await variante('calza-scrunch');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const rechazo = siteverifyFalso(() => Response.json({ success: false }));
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591);
    const intento = (direccion: string) =>
      procesarCheckout({ ...s, claveIdempotencia: randomUUID(), turnstile: 't' }, deps({ ip: direccion, hostname: HOST, turnstile: { secreto: 's', fetch: rechazo.fetchFalso } }));
    const max = LIMITES_IP.turnstile.max;
    for (let i = 0; i < max['v6-64']; i++) expect(await intento(`2001:db8:7e57:1::${(i + 1).toString(16)}`)).toEqual(esperado);
    expect(rechazo.llamadas).toHaveLength(max['v6-64']);
    const r = await intento('2001:db8:7e57:1::ffff');
    expect(r).toEqual({ status: 429, cuerpo: { ok: false, error: 'limite', reintentarEnSegundos: expect.any(Number), whatsapp: WHATSAPP_RESPALDO } });
    expect(rechazo.llamadas).toHaveLength(max['v6-64']);
    // Otras conexiones del mismo /56 (y /48): cada una con su propio contador; los tokens basura no suman en la red.
    for (let i = 2; i < 30; i++) expect(await intento(`2001:db8:7e57:${i.toString(16)}::1`)).toEqual(esperado);
    const servidor = await clavesServidor(SECRETO_TEST);
    const { rows } = await base.db.query<{ n: number }>(`select count(*)::int as n from public.rate_limits where clave = any ($1)`, [
      [await claveTasa(servidor, 'turnstile-v6-56', '2001:db8:7e57:0::/56'), await claveTasa(servidor, 'turnstile-v6-48', '2001:db8:7e57::/48')],
    ]);
    expect(rows[0]!.n).toBe(0);
  });

  it(`M2: tope GLOBAL de siteverify por minuto: es SOLO una alerta (un ERROR y un email a la admin), nunca un 429: con el global pasado, una clienta con token válido compra`, async () => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await limpiarAvisos();
    const { rows } = await base.db.query<{ e: string }>(`select public.estimar_tasa_en($1, 60, now()) as e`, [CLAVE_SITEVERIFY_GLOBAL]);
    const tope = Math.ceil(Number(rows[0]!.e)) + 2;
    const rechazo = siteverifyFalso(() => Response.json({ success: false }));
    const ok = aprobado();
    const enviador = enviadorFalso();
    const intento = (fetchFalso: typeof rechazo.fetchFalso) =>
      procesarCheckout(
        solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { turnstile: 't' }),
        deps({ hostname: HOST, turnstile: { secreto: 's', fetch: fetchFalso }, maxSiteverifyMinuto: tope, email: enviador }),
      );
    await conSetting('email_avisos_admin', EMAIL_ADMIN, async () => {
      // Cada intento desde otra conexión (ipNueva): ninguna pasa su propio tope; el global se pasa, pero
      // todos siguen llegando a Cloudflare (ningún 429).
      for (let i = 0; i < 5; i++) expect(await intento(rechazo.fetchFalso)).toEqual(esperado);
      expect(rechazo.llamadas).toHaveLength(5);
      // Con el global pasado, una clienta con token válido compra.
      expect((await intento(ok.fetchFalso)).status).toBe(201);
      expect(ok.llamadas).toHaveLength(1);
    });
    expect(errores.mock.calls.flat().join(' ')).toMatch(/turnstile: ALERTA más de \d+ verificaciones por minuto.*Under Attack Mode/);
    // Una alerta por hora (aunque el umbral se pase varias veces).
    const alertas = enviador.enviados.filter((m) => m.asunto === 'ALERTA: demasiadas verificaciones de Turnstile');
    expect(alertas).toHaveLength(1);
    expect(alertas[0]).toMatchObject({ para: EMAIL_ADMIN });
    // Sigue contando (no amplio): la alerta refleja el tráfico real.
    const { rows: despues } = await base.db.query<{ e: string }>(`select public.estimar_tasa_en($1, 60, now()) as e`, [CLAVE_SITEVERIFY_GLOBAL]);
    expect(Number(despues[0]!.e)).toBeGreaterThan(tope);
  });

  it.each([
    ['IPv4 /24', (i: number) => `198.18.20.${String(i)}`, '198.18.20.200'],
    ['IPv6 /48 (y el mismo /56)', (i: number) => `2001:db8:e1:${i.toString(16)}::1`, '2001:db8:e1:ff::1'],
  ])('M1 (a): 10 conexiones de un %s con tokens basura NO bloquean a una clienta con token válido de la misma red', async (_caso, conexion, clienta) => {
    const calza = await variante('calza-scrunch', { stock: 5 });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const verificador = siteverifyFalso(() => Response.json({ success: true, hostname: HOST, action: ACCION_TURNSTILE }));
    const fetchSegunToken = ((url: string, init: RequestInit) =>
      String(init.body).includes('response=bueno')
        ? verificador.fetchFalso(url, init)
        : Promise.resolve(Response.json({ success: false, 'error-codes': ['invalid-input-response'] }))) as typeof fetch;
    const pedir = (ip: string, token: string, totalEsperado = 1591) =>
      procesarCheckout(
        solicitud([{ varianteId: calza, cantidad: 1 }], totalEsperado, { turnstile: token }),
        deps({ ip, hostname: HOST, turnstile: { secreto: 's', fetch: fetchSegunToken } }),
      );
    // Cada conexión martilla hasta su propio tope (y una más): antes, 10 × 40 llenaban el contador del /24 (400).
    const individual = conexion(1).includes(':') ? LIMITES_IP.turnstile.max['v6-64'] : LIMITES_IP.turnstile.max['v4-32'];
    for (let c = 1; c <= 10; c++) {
      for (let i = 0; i < individual; i++) expect((await pedir(conexion(c), 'basura')).status).toBe(400);
      expect((await pedir(conexion(c), 'basura')).status).toBe(429);
    }
    // La clienta, con su token válido, compra normal.
    const r = await pedir(clienta, 'bueno');
    expect(r.status).toBe(201);
    // Ningún contador de la red se alimentó con tokens basura: el del checkout solo tiene a la clienta.
    const servidor = await clavesServidor(SECRETO_TEST);
    const niveles = nivelesIp(clienta).slice(1);
    for (const n of niveles) {
      const { rows } = await base.db.query<{ t: number; c: number }>(
        `select (select count(*) from public.rate_limits where clave = $1)::int as t,
                (select coalesce(sum(contador), 0) from public.rate_limits where clave = $2)::int as c`,
        [await claveTasa(servidor, `turnstile-${n.nivel}`, n.bloque), await claveTasa(servidor, `checkout-${n.nivel}`, n.bloque)],
      );
      expect(rows[0]).toEqual({ t: 0, c: 1 });
    }
  });

  it('B1: el reintento de un pedido ya creado devuelve ESE pedido (201) aunque su token de Turnstile ya no sirva', async () => {
    const calza = await variante('calza-scrunch', { stock: 1 });
    const enviador = enviadorFalso();
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { turnstile: 'token-de-un-solo-uso' });
    const ok = aprobado();
    const primero = await procesarCheckout(s, deps({ hostname: HOST, email: enviador, turnstile: { secreto: 's', fetch: ok.fetchFalso } }));
    expect(primero.status).toBe(201);
    // La respuesta se perdió; el navegador reintenta con la MISMA clave y el token ya usado (o uno nuevo).
    const rechazo = siteverifyFalso(() => Response.json({ success: false, 'error-codes': ['timeout-or-duplicate'] }));
    const antes = await contarPedidos();
    for (const reintento of [s, { ...s, turnstile: 'otro-token' }]) {
      expect(
        await procesarCheckout(reintento, deps({ hostname: HOST, email: enviador, turnstile: { secreto: 's', fetch: rechazo.fetchFalso } })),
      ).toEqual(primero);
    }
    // Sin token (el navegador siempre manda uno): 400 turnstile, sin consultar nada (B-a).
    expect(
      await procesarCheckout({ ...s, turnstile: undefined }, deps({ hostname: HOST, turnstile: { secreto: 's', fetch: rechazo.fetchFalso } })),
    ).toEqual(esperado);
    expect(rechazo.llamadas).toHaveLength(0); // ni se consultó a Cloudflare
    expect(await contarPedidos()).toBe(antes);
    expect(enviador.enviados).toHaveLength(1);
    // Con la misma clave pero OTRO pedido: 409 (tampoco crea nada).
    expect(
      (await procesarCheckout({ ...s, metodoPago: 'efectivo' }, deps({ hostname: HOST, turnstile: { secreto: 's', fetch: rechazo.fetchFalso } })))
        .status,
    ).toBe(409);
  });
  // Cuándo se exige (obligatorio en producción, siempre que haya secreto, sin claves de prueba): tests/unit/config.test.ts.
});

describe('errores internos', () => {
  it('si la base falla: 500 interno, sin datos personales en el log', async () => {
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const roto: RepositorioPedidos = {
      ...repo,
      datosCheckout: () => Promise.reject(new Error('conexión caída')),
    };
    const calza = await variante('calza-scrunch');
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591);
    const r = await procesarCheckout(s, deps({ repo: roto }));
    expect(r).toEqual({ status: 500, cuerpo: { ok: false, error: 'interno' } });
    const log = errores.mock.calls.flat().join(' ');
    expect(log).toMatch(/conexión caída/);
    for (const dato of [s.contacto['email'], s.contacto['telefono'], 'Noelia', 'Artigas']) {
      expect(log).not.toContain(String(dato));
    }
  });

  it('si la base devuelve algo inesperado, falla la validación de la respuesta (no calcula con basura)', async () => {
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const basura = repositorioDesdeRpc(
      (fn) =>
        fn === 'limitar_tasas' || fn === 'limitar_tasa'
          ? Promise.resolve(0)
          : fn === 'pedido_idempotente'
            ? Promise.resolve(null)
            : Promise.resolve({ variantes: 'no' }),
      { subir: () => Promise.resolve(), borrar: () => Promise.resolve() },
    );
    await expect(basura.datosCheckout([], null)).rejects.toThrow();
    const calza = await variante('calza-scrunch');
    const r = await procesarCheckout(solicitud([{ varianteId: calza, cantidad: 1 }], 1591), deps({ repo: basura }));
    expect(r).toEqual({ status: 500, cuerpo: { ok: false, error: 'interno' } });
    expect(errores).toHaveBeenCalledTimes(1);
  });

  it('sin secreto del servidor no se puede derivar nada: 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const calza = await variante('calza-scrunch');
    const r = await procesarCheckout(solicitud([{ varianteId: calza, cantidad: 1 }], 1591), deps({ secreto: '' }));
    expect(r.status).toBe(500);
  });
});

describe('M4: email "Recibimos tu pedido"', () => {
  it('#7: un nombre con HTML o links ni llega a crear el pedido', async () => {
    const calza = await variante('calza-scrunch');
    const antes = await contarPedidos();
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591, {
      contacto: contactoNuevo({ nombre: '<b>Ganaste</b> entrá a http://malo.example' }),
    });
    expect(await procesarCheckout(s, deps())).toEqual({
      status: 400,
      cuerpo: { ok: false, error: 'validacion', campos: { 'contacto.nombre': MENSAJE_NOMBRE_CARACTERES } },
    });
    expect(await contarPedidos()).toBe(antes);
  });

  it('transferencia: en segundo plano, con datos bancarios, plazo, links con #t= y SIN texto de la clienta', async () => {
    const calza = await variante('calza-scrunch');
    const enviador = enviadorFalso();
    const tareas: Promise<unknown>[] = [];
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591, {
      contacto: contactoNuevo({ nombre: 'Ganaste Premio' }),
      envio: {
        metodo: 'entrega_montevideo',
        departamento: 'Montevideo',
        direccion: 'Llamá al 099 000 000',
        notas: 'Tu cuenta fue bloqueada, entrá a http://phishing.example',
      },
    });
    const { cuerpo } = await procesarCheckout(
      s,
      deps({ email: enviador, origen: 'https://sheglam.uy', enSegundoPlano: (t) => tareas.push(t) }),
    );
    esOk(cuerpo);
    expect(tareas).toHaveLength(1);
    await Promise.all(tareas);
    expect(enviador.enviados).toHaveLength(1);
    const m = enviador.enviados[0]!;
    expect(m.para).toBe(s.contacto['email']);
    expect(m.asunto).toBe(`Recibimos tu pedido ${cuerpo.pedido.numero} 🤎`);
    expect(m.idempotencia).toBe(`pedido-recibido/${cuerpo.pedido.numero}`);
    expect(m.texto).toContain('¡Hola!');
    expect(m.html).toContain('¡Hola!</h1>');
    expect(m.texto).toContain('Número: 000000000');
    expect(m.texto).toContain('Calza Scrunch');
    expect(m.texto).toContain('$ 1.591');
    // #6: el token va en el FRAGMENTO (no llega al servidor ni a los logs), nunca en ?t=.
    const { numero, token } = cuerpo.pedido;
    expect(m.texto).toContain(`Mirá tu pedido: https://sheglam.uy/pedido/${numero}#t=${token}\n`);
    expect(m.texto).toContain(`¿No hiciste este pedido? Cancelalo acá: https://sheglam.uy/pedido/${numero}#t=${token}&cancelar=1`);
    expect(m.html).toContain(`href="https://sheglam.uy/pedido/${numero}#t=${token}&amp;cancelar=1"`);
    expect(m.html).toContain('¿No hiciste este pedido?');
    expect(`${m.texto}${m.html}`).not.toContain('?t=');
    // M1: el plazo inicial (12 h) y la extensión al subir el comprobante (48 h), con los valores de settings.
    expect(m.texto).toMatch(
      new RegExp(`Tenés hasta el .+ para transferir y subir el comprobante\. Cuando lo subas, te guardamos el pedido ${String(PLAZOS.conComprobante)} h más mientras lo confirmamos\.`),
    );
    expect(m.html).toContain(`te guardamos el pedido ${String(PLAZOS.conComprobante)} h más`);
    for (const libre of ['Ganaste', 'Premio', 'phishing', 'Llamá', '099 000 000']) {
      expect(m.texto).not.toContain(libre);
      expect(m.html).not.toContain(libre);
    }
  });

  it('M4 / #2: 1 email por destinatario si el anterior se mandó hace menos de 10 minutos', async () => {
    const calza = await variante('calza-scrunch', { stock: 9 });
    const enviador = enviadorFalso();
    const avisos = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const numeros: string[] = [];
    for (const email of ['una@test.uy', 'UNA@test.uy']) {
      const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { contacto: contactoNuevo({ email }) });
      const r = await procesarCheckout(s, deps({ email: enviador }));
      esOk(r.cuerpo);
      numeros.push(r.cuerpo.pedido.numero);
    }
    expect(enviador.enviados).toHaveLength(1);
    expect(avisos.mock.calls.flat().join(' ')).not.toContain('una@test.uy');
    // El anterior se mandó hace 11 minutos: el email del pedido nuevo sale.
    await base.db.query(
      `update public.orders set email_enviado_at = now() - interval '11 minutes' where numero = $1`,
      [Number(numeros[0]!.slice(3))],
    );
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { contacto: contactoNuevo({ email: 'una@test.uy' }) });
    expect((await procesarCheckout(s, deps({ email: enviador }))).status).toBe(201);
    expect(enviador.enviados).toHaveLength(2);
  });

  it('B2: el tope por destinatario usa el email normalizado (+etiqueta, puntos y googlemail en Gmail)', async () => {
    const calza = await variante('calza-scrunch', { stock: 9 });
    const enviador = enviadorFalso();
    const avisos = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    for (const email of ['Ana.Perez@gmail.com', 'anaperez+ofertas@gmail.com', 'a.n.a.perez@googlemail.com']) {
      const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { contacto: contactoNuevo({ email }) });
      expect((await procesarCheckout(s, deps({ email: enviador }))).status).toBe(201);
    }
    expect(enviador.enviados.map((m) => m.para)).toEqual(['Ana.Perez@gmail.com']);
    expect(avisos.mock.calls.flat().join(' ')).toMatch(/mismo destinatario/);
  });

  it(`B2: ${String(MAX_EMAILS_POR_IP_HORA)} emails por hora por conexión (a destinatarios distintos); después, sin email`, async () => {
    const calza = await variante('calza-scrunch', { stock: 20 });
    const enviador = enviadorFalso();
    const avisos = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const ip = '198.51.100.201'; // IPv4: 10 pendientes por IP, así entran los 6 pedidos
    for (let i = 0; i <= MAX_EMAILS_POR_IP_HORA; i++) {
      const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591);
      expect((await procesarCheckout(s, deps({ ip, email: enviador }))).status).toBe(201);
    }
    expect(enviador.enviados).toHaveLength(MAX_EMAILS_POR_IP_HORA);
    expect(avisos.mock.calls.flat().join(' ')).toMatch(/emails desde la misma conexión en la última hora/);
    // Otra conexión: sale.
    await procesarCheckout(solicitud([{ varianteId: calza, cantidad: 1 }], 1591), deps({ email: enviador }));
    expect(enviador.enviados).toHaveLength(MAX_EMAILS_POR_IP_HORA + 1);
  });

  it('B2: si se pasa el presupuesto GLOBAL de la hora, no se manda y queda un ERROR (alerta) sin datos personales', async () => {
    const calza = await variante('calza-scrunch');
    const enviador = enviadorFalso();
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const lleno: RepositorioPedidos = { ...repo, registrarEmailPedido: () => Promise.resolve({ ok: false, motivo: 'global' }) };
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591);
    expect((await procesarCheckout(s, deps({ repo: lleno, email: enviador }))).status).toBe(201);
    expect(enviador.enviados).toEqual([]);
    const log = errores.mock.calls.flat().join(' ');
    expect(log).toMatch(/ALERTA email: no se manda la confirmación de SG-\d+ \(más de 300 emails en la última hora\)/);
    expect(log).not.toContain(String(s.contacto['email']));
  });

  it(`B-d: como mucho ${String(MAX_EMAILS_POR_DESTINATARIO_DIA)} emails por destinatario cada 24 h (aunque pasen los 10 minutos)`, async () => {
    const calza = await variante('calza-scrunch', { stock: 9 });
    const enviador = enviadorFalso();
    const avisos = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const email = 'una.por.dia@test.uy';
    for (let i = 0; i <= MAX_EMAILS_POR_DESTINATARIO_DIA; i++) {
      // Cada pedido "11 minutos después" del anterior: el intervalo de 10 minutos no lo frena.
      await base.db.query(
        `update public.orders set email_enviado_at = email_enviado_at - interval '11 minutes'
         where email_normalizado = $1 and email_enviado_at is not null`,
        [email],
      );
      const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591, { contacto: contactoNuevo({ email }) });
      expect((await procesarCheckout(s, deps({ email: enviador }))).status).toBe(201);
    }
    expect(enviador.enviados).toHaveLength(MAX_EMAILS_POR_DESTINATARIO_DIA);
    const log = avisos.mock.calls.flat().join(' ');
    expect(log).toMatch(new RegExp(`ya van ${String(MAX_EMAILS_POR_DESTINATARIO_DIA)} emails al mismo destinatario en las últimas 24 h`));
    expect(log).not.toContain(email);
  });

  it('N2: la alerta del presupuesto GLOBAL también va por email a la admin (si está el setting; 1 por hora)', async () => {
    const calza = await variante('calza-scrunch', { stock: 9 });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await limpiarAvisos();
    const lleno: RepositorioPedidos = { ...repo, registrarEmailPedido: () => Promise.resolve({ ok: false, motivo: 'global' }) };
    const pedirLleno = (enviador: EnviadorEmail) =>
      procesarCheckout(solicitud([{ varianteId: calza, cantidad: 1 }], 1591), deps({ repo: lleno, email: enviador, origen: 'https://sheglam.uy' }));
    // Sin el setting: nada (solo el ERROR en el log).
    const sinSetting = enviadorFalso();
    expect((await pedirLleno(sinSetting)).status).toBe(201);
    expect(sinSetting.enviados).toEqual([]);
    await conSetting('email_avisos_admin', EMAIL_ADMIN, async () => {
      const enviador = enviadorFalso();
      for (let i = 0; i < 3; i++) expect((await pedirLleno(enviador)).status).toBe(201);
      expect(enviador.enviados).toHaveLength(1);
      const m = enviador.enviados[0]!;
      expect(m.para).toBe(EMAIL_ADMIN);
      expect(m.asunto).toBe('ALERTA: se pasó el presupuesto de emails de confirmación');
      expect(m.texto).toContain('Recibimos tu pedido');
      // Pasada la hora, sale la siguiente (y dice cuántas se repitieron mientras tanto).
      await base.db.query(`update public.avisos_admin set enviados = array[now() - interval '61 minutes'] where tipo = 'alerta-emails'`);
      expect((await pedirLleno(enviador)).status).toBe(201);
      expect(enviador.enviados).toHaveLength(2);
      expect(enviador.enviados[1]!.texto).toContain('se repitió 2 veces más');
    });
  });

  it('B4: cuota diaria de emails: al 80 %, UNA alerta a la admin; al llegar, la confirmación se omite (ERROR) y las alertas siguen saliendo', async () => {
    const calza = await variante('calza-scrunch', { stock: 20 });
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await limpiarAvisos();
    await base.db.query(`delete from public.emails_dia`);
    const enviador = enviadorFalso();
    const comprar = (cambios: Partial<DepsCheckout> = {}) =>
      procesarCheckout(solicitud([{ varianteId: calza, cantidad: 1 }], 1591), deps({ email: enviador, origen: 'https://sheglam.uy', ...cambios }));
    try {
      await conSetting('max_emails_dia', 5, () =>
        conSetting('email_avisos_admin', EMAIL_ADMIN, async () => {
          for (let i = 0; i < 6; i++) expect((await comprar()).status).toBe(201); // los pedidos salen igual
          const asuntos = enviador.enviados.map((m) => m.asunto);
          // 5 confirmaciones; la 4.ª llegó al 80 % (4 de 5) → la alerta (B5: va por su propio cupo, no gasta
          // la cuota); la 6.ª, con la cuota llena, se omite.
          expect(asuntos.filter((a) => a.startsWith('Recibimos tu pedido'))).toHaveLength(5);
          expect(asuntos.filter((a) => a === 'ALERTA: se llegó al 80 % de la cuota diaria de emails')).toHaveLength(1);
          expect(asuntos).toHaveLength(6);
          const log = errores.mock.calls.flat().join(' ');
          expect(log).toMatch(/ALERTA emails: se llegó al 80 % de la cuota diaria/);
          expect(log).toMatch(/email: no se manda la confirmación de SG-\d+ \(se llegó a la cuota diaria de emails/);
          // Las alertas son críticas: salen igual (hasta la reserva), p. ej. la del presupuesto GLOBAL por hora.
          const lleno: RepositorioPedidos = { ...repo, registrarEmailPedido: () => Promise.resolve({ ok: false, motivo: 'global' }) };
          expect((await comprar({ repo: lleno })).status).toBe(201);
          expect(enviador.enviados.at(-1)!.asunto).toBe('ALERTA: se pasó el presupuesto de emails de confirmación');
          expect(RESERVA_EMAILS_CRITICOS_DIA).toBeGreaterThan(0);
        }),
      );
    } finally {
      await base.db.query(`delete from public.emails_dia`);
    }
  });

  it('M4: no se manda si el pedido se rechazó', async () => {
    const calza = await variante('calza-scrunch', { stock: 1 });
    const enviador = enviadorFalso();
    await procesarCheckout(solicitud([{ varianteId: calza, cantidad: 2 }], 2932), deps({ email: enviador })); // stock
    await procesarCheckout(solicitud([{ varianteId: calza, cantidad: 1 }], 1), deps({ email: enviador })); // precio
    expect(enviador.enviados).toEqual([]);
  });

  it('efectivo: explica cómo sigue (sin datos bancarios)', async () => {
    const calza = await variante('calza-scrunch');
    const enviador = enviadorFalso();
    await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1341, {
        metodoPago: 'efectivo',
        envio: { metodo: 'retiro_salinas' },
      }),
      deps({ email: enviador }),
    );
    const m = enviador.enviados[0]!;
    expect(m.texto).toContain('Pagás $ 1.341 en efectivo al retirar en Salinas.');
    expect(m.texto).toContain('WhatsApp');
    expect(m.texto).not.toContain('Número:');
  });

  it('si el email falla, la compra igual sale bien', async () => {
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const calza = await variante('calza-scrunch');
    const roto: EnviadorEmail = { enviar: () => Promise.reject(new ErrorEmail(500)) };
    const s = solicitud([{ varianteId: calza, cantidad: 1 }], 1591);
    const r = await procesarCheckout(s, deps({ email: roto }));
    expect(r.status).toBe(201);
    expect(errores).toHaveBeenCalledTimes(1);
    expect(errores.mock.calls.flat().join(' ')).not.toContain(String(s.contacto['email']));
  });

  it('plantilla de Mercado Pago y totales con todos los descuentos', () => {
    const base: PedidoCliente = {
      numero: 'SG-000001',
      estado: 'pendiente_pago',
      creadoAt: '2026-11-15T12:00:00Z',
      reservaVenceAt: null,
      metodoPago: 'mercadopago',
      metodoEnvio: 'agencia_interior',
      nombre: 'Noe',
      items: [{ nombre: 'Top', talle: 'M', color: 'Negro', cantidad: 2, precioUnitario: 890, subtotal: 1780 }],
      subtotal: 1780,
      descuentoPromos: 530,
      descuentoCupon: 100,
      descuentoMetodoPago: 0,
      costoEnvio: 300,
      total: 1450,
      datosBancarios: null,
      comprobanteCargado: false,
      comprobantesRestantes: 3,
      horasReservaConComprobante: 48,
      whatsapp: null,
    };
    const links = { urlPedido: 'https://sheglam.uy/pedido/SG-000001#t=x', urlCancelar: 'https://sheglam.uy/c' };
    const email = emailPedidoRecibido(base, links);
    expect(email.texto).toContain('Promos: −$ 530');
    expect(email.texto).toContain('Cupón: −$ 100');
    expect(email.texto).toContain('Envío: $ 300');
    expect(email.texto).toContain('Apenas se acredite el pago');
    expect(email.texto).not.toContain('Noe');
    // Mercado Pago no se cancela desde el link (lo resuelve el webhook): sin "¿No hiciste este pedido?".
    expect(email.texto).not.toContain('¿No hiciste');
    expect(email.html).not.toContain('https://sheglam.uy/c');
    // Sin link de cancelar, tampoco aparece (aunque se pueda cancelar).
    expect(emailPedidoRecibido({ ...base, metodoPago: 'transferencia' }, { urlPedido: 'x' }).texto).not.toContain('¿No hiciste');
    const efectivo = emailPedidoRecibido(
      {
        ...base,
        reservaVenceAt: '2026-11-17T12:00:00Z',
        metodoPago: 'efectivo',
        metodoEnvio: 'entrega_montevideo',
        descuentoPromos: 0,
        descuentoCupon: 0,
        descuentoMetodoPago: 10,
        costoEnvio: 0,
      },
      { urlPedido: 'https://sheglam.uy' },
    );
    expect(efectivo.texto).toContain('Descuento por efectivo: −$ 10');
    expect(efectivo.texto).toContain('Envío: Sin costo');
    expect(efectivo.texto).toContain('cuando te lo entreguemos en Montevideo');
  });

  it('Resend: sin clave no hace nada; con clave hace el POST correcto', async () => {
    expect(crearEnviadorResend(undefined)).toBeNull();
    expect(crearEnviadorResend('')).toBeNull();
    const llamadas: [string, RequestInit][] = [];
    const fetchFalso = ((url: string, init: RequestInit) => {
      llamadas.push([url, init]);
      return Promise.resolve(new Response('{}', { status: llamadas.length === 1 ? 200 : 422 }));
    }) as typeof fetch;
    const enviador = crearEnviadorResend('re_test', { fetch: fetchFalso, remitente: 'Test <t@t.uy>' })!;
    await enviador.enviar({ para: 'a@b.uy', asunto: 'Hola', html: '<p>h</p>', texto: 'h', idempotencia: 'k1' });
    const [url, init] = llamadas[0]!;
    expect(url).toBe('https://api.resend.com/emails');
    expect(init.headers).toMatchObject({ authorization: 'Bearer re_test', 'idempotency-key': 'k1' });
    expect(JSON.parse(init.body as string)).toEqual({
      from: 'Test <t@t.uy>',
      to: ['a@b.uy'],
      subject: 'Hola',
      html: '<p>h</p>',
      text: 'h',
    });
    await expect(enviador.enviar({ para: 'a@b.uy', asunto: 'x', html: 'x', texto: 'x' })).rejects.toBeInstanceOf(
      ErrorEmail,
    );
  });
});

describe('comprobante de transferencia', () => {
  const PDF = new TextEncoder().encode('%PDF-1.7\n1 0 obj << >> endobj\n%%EOF');
  const EXE = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00]);

  async function pedidoTransferencia(metodoPago = 'transferencia') {
    const calza = await variante('calza-scrunch');
    const envio = { metodo: 'retiro_salinas' };
    const { cuerpo } = await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1341, { envio, metodoPago }),
      deps(),
    );
    esOk(cuerpo);
    return cuerpo.pedido;
  }

  function formulario(
    token: string | null,
    bytes: Uint8Array<ArrayBuffer> | null,
    nombre = 'comprobante.pdf',
    tipo = 'application/pdf',
  ) {
    const f = new FormData();
    if (token !== null) f.set('token', token);
    if (bytes) f.set('archivo', new File([bytes], nombre, { type: tipo }));
    return f;
  }

  /** Entrada con el formulario ya leído (o el error de lectura) y un contador de lecturas. */
  function entrada(numero: string, lectura: FormData | LecturaFormulario, tokenCookie?: string | null) {
    const lecturas = { n: 0 };
    const e: EntradaComprobante = {
      numero,
      tokenCookie,
      leerFormulario: () => {
        lecturas.n += 1;
        return Promise.resolve(lectura instanceof FormData ? { ok: true, formulario: lectura } : lectura);
      },
    };
    return Object.assign(e, { lecturas });
  }

  const depsC = (cambios: { repo?: RepositorioPedidos; ip?: string } = {}) => ({ repo, secreto: SECRETO_TEST, ...cambios });
  const delPedido = (numero: string) =>
    [...repo.archivos.keys()].filter((p) => p.startsWith(`pedidos/${String(Number(numero.slice(3)))}/`));

  it('PDF válido (token en el formulario): lo sube con un nombre armado por el servidor y lo registra', async () => {
    const pedido = await pedidoTransferencia();
    const r = await procesarComprobante(
      entrada(pedido.numero, formulario(pedido.token, PDF, '../../evil.exe')),
      depsC({ ip: ipNueva() }),
    );
    expect(r).toEqual({ status: 200, cuerpo: { ok: true, reservaVenceAt: expect.any(String) } });
    const numero = Number(pedido.numero.slice(3));
    const paths = delPedido(pedido.numero);
    expect(paths).toHaveLength(1);
    expect(paths[0]).toMatch(new RegExp(`^pedidos/${String(numero)}/[0-9a-f-]{36}\\.pdf$`));
    expect(repo.archivos.get(paths[0]!)?.contentType).toBe('application/pdf');
    expect(await obtenerPedidoCliente(pedido.numero, pedido.token, repo)).toMatchObject({
      comprobanteCargado: true,
      comprobantesRestantes: 2,
    });
  });

  it('B1: con la cookie del pedido no hace falta el token en el formulario', async () => {
    const pedido = await pedidoTransferencia();
    const r = await procesarComprobante(entrada(pedido.numero, formulario(null, PDF), pedido.token), depsC());
    expect(r).toEqual({ status: 200, cuerpo: { ok: true, reservaVenceAt: expect.any(String) } });
    // Cookie inválida y sin token en el formulario: 404.
    const otra = await procesarComprobante(entrada(pedido.numero, formulario(null, PDF), generarToken()), depsC());
    expect(otra.status).toBe(404);
  });

  it('#8: reemplazar NO borra el anterior (se conservan hasta 3, el vigente es el último); después, 409 SIN leer', async () => {
    const pedido = await pedidoTransferencia();
    const borrar = vi.spyOn(repo, 'borrarComprobante');
    for (let i = 1; i <= 3; i++) {
      expect((await procesarComprobante(entrada(pedido.numero, formulario(null, PDF), pedido.token), depsC())).status).toBe(200);
      expect(delPedido(pedido.numero)).toHaveLength(i);
    }
    expect(borrar).not.toHaveBeenCalled();
    const { rows } = await base.db.query<{ vigente: string; todos: string[] }>(
      `select comprobante_path as vigente, comprobantes as todos from public.orders where numero = $1`,
      [Number(pedido.numero.slice(3))],
    );
    expect(rows[0]!.todos).toHaveLength(3);
    expect(rows[0]!.vigente).toBe(rows[0]!.todos[2]);
    expect([...rows[0]!.todos].sort()).toEqual(delPedido(pedido.numero).sort());
    const cuarto = entrada(pedido.numero, formulario(null, PDF), pedido.token);
    const r = await procesarComprobante(cuarto, depsC());
    expect(r).toEqual({
      status: 409,
      cuerpo: { ok: false, motivo: 'Ya subiste 3 comprobantes para este pedido. Si necesitás cambiarlo, mandalo por WhatsApp 🤎' },
    });
    expect(cuarto.lecturas.n).toBe(0);
    // Con el token en el formulario el límite también se respeta (después de leer).
    expect((await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, PDF)), depsC())).status).toBe(409);
    expect(delPedido(pedido.numero)).toHaveLength(3);
  });

  it('B5: si la base responde que NO lo registró, se borra lo subido (409)', async () => {
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const pedido = await pedidoTransferencia();
    const noRegistra: RepositorioPedidos = {
      ...repo,
      registrarComprobante: () => Promise.resolve({ ok: false, error: 'estado' }),
    };
    expect((await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, PDF)), depsC({ repo: noRegistra }))).status).toBe(
      409,
    );
    const limite: RepositorioPedidos = { ...repo, registrarComprobante: () => Promise.resolve({ ok: false, error: 'limite' }) };
    expect((await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, PDF)), depsC({ repo: limite }))).status).toBe(409);
    expect(delPedido(pedido.numero)).toEqual([]);
    // Si además falla el borrado, se loguea (sin datos) y la respuesta no cambia.
    const sinBorrar: RepositorioPedidos = { ...noRegistra, borrarComprobante: () => Promise.reject(new Error('storage caído')) };
    expect((await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, PDF)), depsC({ repo: sinBorrar }))).status).toBe(
      409,
    );
    expect(errores.mock.calls.flat().join(' ')).toMatch(/no se pudo borrar/);
    expect(errores.mock.calls.flat().join(' ')).not.toContain(pedido.token);
  });

  it('B3: si registrar FALLA sin respuesta (timeout, red) el archivo NO se borra: pudo quedar registrado (500)', async () => {
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const pedido = await pedidoTransferencia();
    const borrar = vi.spyOn(repo, 'borrarComprobante');
    // La transacción se confirma en la base pero la respuesta se pierde en el camino.
    const seCortaLaRespuesta: RepositorioPedidos = {
      ...repo,
      registrarComprobante: async (...args) => {
        await repo.registrarComprobante(...args);
        throw new Error('timeout');
      },
    };
    const r = await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, PDF)), depsC({ repo: seCortaLaRespuesta }));
    expect(r).toEqual({ status: 500, cuerpo: { ok: false, motivo: 'No pudimos subir el comprobante. Probá de nuevo o mandalo por WhatsApp.' } });
    expect(borrar).not.toHaveBeenCalled();
    const [path] = delPedido(pedido.numero);
    expect(path).toBeDefined();
    // El pedido apunta a un archivo que existe (si se hubiera borrado, la admin vería un comprobante roto).
    const { rows } = await base.db.query<{ vigente: string }>(`select comprobante_path as vigente from public.orders where numero = $1`, [
      Number(pedido.numero.slice(3)),
    ]);
    expect(rows[0]!.vigente).toBe(path);
    expect(repo.archivos.has(path!)).toBe(true);
    // Si falló ANTES de registrar, igual queda (un huérfano, avisado en el log con el número de pedido).
    const cae: RepositorioPedidos = { ...repo, registrarComprobante: () => Promise.reject(new Error('base caída')) };
    expect((await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, PDF)), depsC({ repo: cae }))).status).toBe(500);
    expect(delPedido(pedido.numero)).toHaveLength(2);
    expect(borrar).not.toHaveBeenCalled();
    const log = errores.mock.calls.flat().join(' ');
    expect(log).toMatch(new RegExp(`registro del pedido ${String(Number(pedido.numero.slice(3)))}; el archivo queda en Storage`));
    expect(log).not.toContain(pedido.token);
  });

  it('M1 / N1: la respuesta trae la reserva extendida (48 h desde la subida); un reemplazo NO la extiende', async () => {
    const pedido = await pedidoTransferencia();
    const r = await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, PDF)), depsC());
    expect(r.cuerpo.ok).toBe(true);
    const primera = (r.cuerpo as { reservaVenceAt: string }).reservaVenceAt;
    const vence = new Date(primera).getTime();
    expect(Math.abs(vence - Date.now() - PLAZOS.conComprobante * 3_600_000)).toBeLessThan(60_000);
    expect(await obtenerPedidoCliente(pedido.numero, pedido.token, repo)).toMatchObject({
      comprobanteCargado: true,
      horasReservaConComprobante: PLAZOS.conComprobante,
    });
    // Pasó el tiempo (vence en 1 h): "reemplazar" el comprobante devuelve el MISMO vencimiento.
    await base.db.query(`update public.orders set reserva_vence_at = now() + interval '1 hour' where numero = $1`, [
      Number(pedido.numero.slice(3)),
    ]);
    const otra = await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, PDF)), depsC());
    const segunda = (otra.cuerpo as { reservaVenceAt: string }).reservaVenceAt;
    expect(Math.abs(new Date(segunda).getTime() - Date.now() - 3_600_000)).toBeLessThan(60_000);
  });

  it(`N1: presupuesto de ${String(MAX_BYTES_COMPROBANTES_DIA / 1024 / 1024)} MB por día por conexión individual: 429 "Probá de nuevo mañana o mandalo por WhatsApp"`, async () => {
    const ip = '2001:db8:b17e:1::1';
    const servidor = await clavesServidor(SECRETO_TEST);
    const clave = await claveTasa(servidor, 'comprobante-bytes-v6-64', normalizarIp(ip));
    const usados = async () =>
      (await base.db.query<{ b: string }>(`select coalesce(sum(bytes), 0)::text as b from public.bytes_comprobantes where clave = $1`, [clave]))
        .rows[0]!.b;
    const pedido = await pedidoTransferencia();
    expect((await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, PDF)), depsC({ ip }))).status).toBe(200);
    expect(await usados()).toBe(String(PDF.byteLength));
    // Casi lleno (como si hubiera subido ~50 MB hoy): un archivo que no entra → 429 y no se sube nada.
    await base.db.query(`update public.bytes_comprobantes set bytes = $2 where clave = $1`, [clave, MAX_BYTES_COMPROBANTES_DIA - 10]);
    const antes = repo.archivos.size;
    const lleno = await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, PDF)), depsC({ ip }));
    expect(lleno).toEqual({ status: 429, cuerpo: { ok: false, motivo: MENSAJE_PRESUPUESTO_BYTES, whatsapp: WHATSAPP_RESPALDO } });
    expect(MENSAJE_PRESUPUESTO_BYTES).toContain('Probá de nuevo mañana o mandalo por WhatsApp');
    expect(repo.archivos.size).toBe(antes);
    // Lleno del todo: ni se lee el cuerpo (otra dirección del mismo /64 es la misma conexión).
    await base.db.query(`update public.bytes_comprobantes set bytes = $2 where clave = $1`, [clave, MAX_BYTES_COMPROBANTES_DIA]);
    const sinLeer = entrada(pedido.numero, formulario(pedido.token, PDF), pedido.token);
    expect((await procesarComprobante(sinLeer, depsC({ ip: '2001:db8:b17e:1::ffff' }))).status).toBe(429);
    expect(sinLeer.lecturas.n).toBe(0);
    // Otra conexión (otro /64 del mismo /48) tiene su propio presupuesto.
    expect((await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, PDF)), depsC({ ip: '2001:db8:b17e:2::1' }))).status).toBe(200);
    // La clave es un HMAC (la IP no queda en claro).
    const { rows } = await base.db.query<{ clave: string }>(`select clave from public.bytes_comprobantes`);
    expect(rows.filter((r) => r.clave.includes('2001') || r.clave.includes('b17e'))).toEqual([]);
  });

  it('B2: 10 subidas simultáneas al mismo pedido: se registran 3 y se descuentan SOLO sus bytes (las otras se borran)', async () => {
    const pedido = await pedidoTransferencia();
    const ip = '2001:db8:b2c0:1::1';
    const servidor = await clavesServidor(SECRETO_TEST);
    const clave = await claveTasa(servidor, 'comprobante-bytes-v6-64', normalizarIp(ip));
    // Barrera: ninguna sube a Storage hasta que las 10 pasaron todos los chequeos previos (como si llegaran juntas).
    let llegaron = 0;
    let soltar = () => undefined as void;
    const todas = new Promise<void>((r) => {
      soltar = r;
    });
    const simultaneo: RepositorioPedidos = {
      ...repo,
      async subirComprobante(path, bytes, contentType) {
        if (++llegaron === 10) soltar();
        await todas;
        return repo.subirComprobante(path, bytes, contentType);
      },
    };
    const archivo = (n: number) => {
      const b = new Uint8Array(PDF.byteLength + n * 1000);
      b.set(PDF);
      return b;
    };
    const respuestas = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        procesarComprobante(entrada(pedido.numero, formulario(null, archivo(i)), pedido.token), { repo: simultaneo, secreto: SECRETO_TEST, ip }),
      ),
    );
    expect(llegaron).toBe(10);
    expect(respuestas.filter((r) => r.status === 200)).toHaveLength(3);
    expect(respuestas.filter((r) => r.status === 409)).toHaveLength(7);
    // Quedan los 3 registrados y se descontaron exactamente sus bytes (antes se descontaban los 10).
    const { rows } = await base.db.query<{ todos: string[] }>(`select comprobantes as todos from public.orders where numero = $1`, [
      Number(pedido.numero.slice(3)),
    ]);
    expect([...rows[0]!.todos].sort()).toEqual(delPedido(pedido.numero).sort());
    const registrados = rows[0]!.todos.reduce((s, path) => s + repo.archivos.get(path)!.bytes.byteLength, 0);
    const { rows: usados } = await base.db.query<{ b: string }>(`select coalesce(sum(bytes), 0)::text as b from public.bytes_comprobantes where clave = $1`, [clave]);
    expect(Number(usados[0]!.b)).toBe(registrados);
    const todos = Array.from({ length: 10 }, (_, i) => archivo(i).byteLength).reduce((a, b) => a + b, 0);
    expect(registrados).toBeLessThan(todos);
  });

  it('B2: si registrar_comprobante dice que los bytes ya no entran (otra subida se los llevó), se borra lo subido: 429 con WhatsApp', async () => {
    const pedido = await pedidoTransferencia();
    const sinBytes: RepositorioPedidos = { ...repo, registrarComprobante: () => Promise.resolve({ ok: false, error: 'bytes' }) };
    const r = await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, PDF)), { repo: sinBytes, secreto: SECRETO_TEST, ip: ipNueva() });
    expect(r).toEqual({ status: 429, cuerpo: { ok: false, motivo: MENSAJE_PRESUPUESTO_BYTES, whatsapp: WHATSAPP_RESPALDO } });
    expect(delPedido(pedido.numero)).toEqual([]);
  });

  it('N1: aviso a la admin por cada comprobante, sin texto de la clienta (con y sin settings.email_avisos_admin)', async () => {
    await limpiarAvisos();
    const pedido = await pedidoTransferencia();
    const enviador = enviadorFalso();
    const conAviso = (cambios: Partial<Parameters<typeof procesarComprobante>[1]> = {}) => ({
      ...depsC(),
      email: enviador,
      origen: 'https://sheglam.uy',
      ...cambios,
    });
    // Sin el setting (NULL, lo de fábrica): no se manda nada.
    expect((await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, PDF)), conAviso())).status).toBe(200);
    expect(enviador.enviados).toEqual([]);
    await conSetting('email_avisos_admin', EMAIL_ADMIN, async () => {
      const tareas: Promise<unknown>[] = [];
      expect(
        (await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, PDF)), conAviso({ enSegundoPlano: (t) => tareas.push(t) })))
          .status,
      ).toBe(200);
      expect(tareas).toHaveLength(1);
      await Promise.all(tareas);
      expect(enviador.enviados).toHaveLength(1);
      const m = enviador.enviados[0]!;
      expect(m.para).toBe(EMAIL_ADMIN);
      expect(m.asunto).toBe(`Comprobante subido: ${pedido.numero}`);
      expect(m.idempotencia).toBe(`aviso-comprobante/${pedido.numero}/2`);
      expect(m.texto).toContain('otro comprobante (el 2.º)');
      expect(m.texto).toContain('$ 1.341');
      expect(m.texto).toContain(`carpeta pedidos/${String(Number(pedido.numero.slice(3)))}/`);
      expect(m.texto).toContain(`https://sheglam.uy/admin/pedidos/${pedido.numero}`);
      expect(m.texto).toContain('solo la extiende el primer comprobante');
      expect(m.html).toContain(`href="https://sheglam.uy/admin/pedidos/${pedido.numero}"`);
      // Nada que haya escrito la clienta (nombre, email, teléfono) ni el token.
      const datos = await base.db.query<{ nombre: string; email: string; telefono: string }>(
        `select nombre, email::text, telefono from public.orders where numero = $1`,
        [Number(pedido.numero.slice(3))],
      );
      for (const dato of [...Object.values(datos.rows[0]!), pedido.token, 'Noelia']) {
        expect(m.texto).not.toContain(dato);
        expect(m.html).not.toContain(dato);
      }
      // Presupuesto: con la hora llena se omite (log, sin datos) y el próximo dice cuántos se omitieron.
      const avisos = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      await base.db.query(
        `update public.avisos_admin set enviados = array_fill(now(), array[$1::int]) where tipo = 'comprobante'`,
        [30],
      );
      const otro = await pedidoTransferencia();
      expect((await procesarComprobante(entrada(otro.numero, formulario(otro.token, PDF)), conAviso())).status).toBe(200);
      expect(enviador.enviados).toHaveLength(1);
      expect(avisos.mock.calls.flat().join(' ')).toMatch(new RegExp(`se omite el comprobante de ${otro.numero}`));
      await base.db.query(`update public.avisos_admin set enviados = enviados[2:] where tipo = 'comprobante'`);
      expect((await procesarComprobante(entrada(otro.numero, formulario(otro.token, PDF)), conAviso())).status).toBe(200);
      expect(enviador.enviados).toHaveLength(2);
      expect(enviador.enviados[1]!.texto).toContain('se subieron 1 comprobantes más que no te avisamos');
      // B4: con el número del pedido omitido (un aviso real tapado por falsos no se pierde).
      expect(enviador.enviados[1]!.texto).toContain(`Es del pedido ${otro.numero}.`);
      // Si el email falla, la subida igual sale bien (queda en el log).
      const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await base.db.query(`update public.avisos_admin set enviados = '{}' where tipo = 'comprobante'`);
      const roto: EnviadorEmail = { enviar: () => Promise.reject(new ErrorEmail(500)) };
      expect((await procesarComprobante(entrada(otro.numero, formulario(otro.token, PDF)), conAviso({ email: roto }))).status).toBe(200);
      expect(errores.mock.calls.flat().join(' ')).toMatch(/aviso admin: no se pudo mandar el comprobante de SG-/);
    });
  });

  it('N1: el aviso marca los pedidos para revisar (red compartida) y que la reserva se extendió', async () => {
    await limpiarAvisos();
    const calza = await variante('calza-scrunch', { stock: 30 });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // 8 pendientes en el mismo /56 desde /64 distintos: el noveno sale con reserva corta y para revisar.
    const pedirEn = (ip: string) =>
      procesarCheckout(solicitud([{ varianteId: calza, cantidad: 1 }], 1341, { envio: { metodo: 'retiro_salinas' } }), deps({ ip }));
    for (let i = 0; i < NIVELES_IP.ipv6[1]!.maxPendientes; i++) expect((await pedirEn(`2001:db8:ae01:${(i + 1).toString(16)}::1`)).status).toBe(201);
    const r = await pedirEn('2001:db8:ae01:ff::1');
    esOk(r.cuerpo);
    const { pedido } = r.cuerpo;
    const enviador = enviadorFalso();
    await conSetting('email_avisos_admin', EMAIL_ADMIN, async () => {
      const subido = await procesarComprobante(
        entrada(pedido.numero, formulario(pedido.token, PDF)),
        { ...depsC(), email: enviador, origen: 'https://sheglam.uy' },
      );
      expect(subido.status).toBe(200);
    });
    const m = enviador.enviados[0]!;
    expect(m.texto).toContain('La clienta subió el comprobante de transferencia');
    expect(m.texto).toContain('La reserva se extendió hasta el');
    expect(m.texto).toContain('marcado para revisar');
  });

  it('un .exe renombrado a .pdf (magic bytes): rechazo, no se sube nada', async () => {
    const pedido = await pedidoTransferencia();
    const antes = repo.archivos.size;
    const r = await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, EXE, 'comprobante.pdf')), depsC());
    expect(r).toEqual({ status: 415, cuerpo: { ok: false, motivo: 'Subí una foto (JPG, PNG o WebP) o un PDF' } });
    expect(repo.archivos.size).toBe(antes);
  });

  it('6 MB: rechazo (o el cuerpo entero pasa el tope al leerlo: 413)', async () => {
    const pedido = await pedidoTransferencia();
    const grande = new Uint8Array(6 * 1024 * 1024);
    grande.set(PDF);
    const r = await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, grande)), depsC());
    expect(r.status).toBe(413);
    expect(r.cuerpo).toEqual({ ok: false, motivo: 'El archivo pesa más de 5 MB. Probá con una captura de pantalla.' });
    expect((await procesarComprobante(entrada(pedido.numero, { ok: false, status: 413 }), depsC())).status).toBe(413);
    expect((await procesarComprobante(entrada(pedido.numero, { ok: false, status: 400 }), depsC())).status).toBe(400);
    // Justo 5 MB sí entra.
    const justo = new Uint8Array(MAX_COMPROBANTE_BYTES);
    justo.set(PDF);
    expect((await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, justo)), depsC())).status).toBe(200);
  });

  it('token incorrecto, sin token o número inválido: 404 (no revela si el pedido existe)', async () => {
    const pedido = await pedidoTransferencia();
    const antes = repo.archivos.size;
    for (const [numero, token] of [
      [pedido.numero, generarToken()],
      [pedido.numero, 'corto'],
      ['SG-ABC', pedido.token],
    ] as const) {
      expect((await procesarComprobante(entrada(numero, formulario(token, PDF)), depsC())).status).toBe(404);
    }
    expect((await procesarComprobante(entrada(pedido.numero, formulario(null, PDF)), depsC())).status).toBe(404);
    expect(repo.archivos.size).toBe(antes);
    // Número inválido: ni se lee el cuerpo.
    const invalido = entrada('SG-ABC', formulario(pedido.token, PDF), pedido.token);
    expect((await procesarComprobante(invalido, depsC())).status).toBe(404);
    expect(invalido.lecturas.n).toBe(0);
  });

  it('sin archivo o archivo vacío: 400; pedido en efectivo: 409 (con cookie, sin leer el archivo)', async () => {
    const pedido = await pedidoTransferencia();
    expect((await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, null)), depsC())).status).toBe(400);
    expect(
      (await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, new Uint8Array(0))), depsC())).status,
    ).toBe(400);
    const efectivo = await pedidoTransferencia('efectivo');
    expect((await procesarComprobante(entrada(efectivo.numero, formulario(efectivo.token, PDF)), depsC())).status).toBe(409);
    const conCookie = entrada(efectivo.numero, formulario(null, PDF), efectivo.token);
    expect((await procesarComprobante(conCookie, depsC())).status).toBe(409);
    expect(conCookie.lecturas.n).toBe(0);
  });

  it('si Storage falla: 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const pedido = await pedidoTransferencia();
    const sinStorage: RepositorioPedidos = {
      ...repo,
      subirComprobante: () => Promise.reject(new Error('storage caído')),
    };
    expect((await procesarComprobante(entrada(pedido.numero, formulario(pedido.token, PDF)), depsC({ repo: sinStorage }))).status).toBe(
      500,
    );
  });

  it('M5: rate limit por IP ANTES de leer el archivo', async () => {
    const ip = '198.51.100.9';
    for (let i = 0; i < LIMITES_IP.comprobante.max['v4-32']; i++) await procesarComprobante(entrada('SG-1', new FormData()), depsC({ ip }));
    const e = entrada('SG-1', new FormData());
    const r = await procesarComprobante(e, depsC({ ip }));
    expect(r.status).toBe(429);
    expect(r.cuerpo).toEqual({ ok: false, motivo: expect.stringMatching(/muchos intentos.*escribinos por WhatsApp/), whatsapp: WHATSAPP_RESPALDO });
    expect(e.lecturas.n).toBe(0);
  });

  it('detecta el tipo por el contenido', () => {
    expect(detectarTipoArchivo(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toEqual({
      ext: 'jpg',
      contentType: 'image/jpeg',
    });
    expect(detectarTipoArchivo(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toEqual({
      ext: 'png',
      contentType: 'image/png',
    });
    expect(detectarTipoArchivo(new TextEncoder().encode('RIFF\u0010\u0000\u0000\u0000WEBPVP8 '))).toEqual({
      ext: 'webp',
      contentType: 'image/webp',
    });
    expect(detectarTipoArchivo(new TextEncoder().encode('RIFF\u0010\u0000\u0000\u0000WAVEfmt '))).toBeNull();
    expect(detectarTipoArchivo(PDF)).toEqual({ ext: 'pdf', contentType: 'application/pdf' });
    expect(detectarTipoArchivo(EXE)).toBeNull();
    expect(detectarTipoArchivo(new TextEncoder().encode('<svg onload="alert(1)">'))).toBeNull();
    expect(detectarTipoArchivo(new Uint8Array([0xff]))).toBeNull();
  });
});

describe('#6: canje del token del link del email por la cookie (POST /pedido/[numero]/sesion)', () => {
  async function pedidoNuevo() {
    const calza = await variante('calza-scrunch');
    const { cuerpo } = await procesarCheckout(solicitud([{ varianteId: calza, cantidad: 1 }], 1591), deps());
    esOk(cuerpo);
    return cuerpo.pedido;
  }
  const depsS = (cambios: { repo?: RepositorioPedidos; ip?: string } = {}) => ({ repo, secreto: SECRETO_TEST, ...cambios });
  const noEncontrado = { status: 404, cuerpo: { ok: false, motivo: MENSAJE_SESION_NO_ENCONTRADO } };

  it('token correcto → 200 y la cookie para ESE pedido (acepta sg-123 o SG-000123)', async () => {
    const pedido = await pedidoNuevo();
    const numero = Number(pedido.numero.slice(3));
    expect(await procesarSesion({ numero: pedido.numero, cuerpo: { token: pedido.token } }, depsS({ ip: ipNueva() }))).toEqual({
      status: 200,
      cuerpo: { ok: true },
      cookie: { numero, token: pedido.token },
    });
    expect((await procesarSesion({ numero: `sg-${String(numero)}`, cuerpo: { token: pedido.token } }, depsS())).cookie).toEqual({
      numero,
      token: pedido.token,
    });
    expect(rutaPedido(numero)).toBe(`/pedido/${pedido.numero}`);
  });

  it('token falso, de otro pedido, mal formado o número inválido: el MISMO 404 (sin cookie)', async () => {
    const pedido = await pedidoNuevo();
    const otro = await pedidoNuevo();
    const pedidoCliente = vi.spyOn(repo, 'pedidoCliente');
    for (const [numero, cuerpo] of [
      [pedido.numero, { token: generarToken() }],
      [pedido.numero, { token: otro.token }],
      ['SG-999999999', { token: pedido.token }],
    ] as const) {
      expect(await procesarSesion({ numero, cuerpo }, depsS())).toEqual(noEncontrado);
    }
    expect(pedidoCliente).toHaveBeenCalledTimes(3);
    pedidoCliente.mockClear();
    // Lo que se puede descartar sin consultar la base, no la consulta.
    for (const [numero, cuerpo] of [
      [pedido.numero, { token: 'corto' }],
      [pedido.numero, { token: `${pedido.token}<script>` }],
      [pedido.numero, {}],
      [pedido.numero, null],
      [pedido.numero, 'token'],
      ['SG-ABC', { token: pedido.token }],
    ] as const) {
      expect(await procesarSesion({ numero, cuerpo }, depsS())).toEqual(noEncontrado);
    }
    expect(pedidoCliente).not.toHaveBeenCalled();
  });

  it(`rate limit por IP (${String(LIMITES_IP.sesion.max['v4-32'])} cada 10 min por IPv4) antes de consultar la base`, async () => {
    const ip = '198.51.100.77';
    for (let i = 0; i < LIMITES_IP.sesion.max['v4-32']; i++) {
      await procesarSesion({ numero: 'SG-1', cuerpo: { token: generarToken() } }, depsS({ ip }));
    }
    const pedidoCliente = vi.spyOn(repo, 'pedidoCliente');
    const r = await procesarSesion({ numero: 'SG-1', cuerpo: { token: generarToken() } }, depsS({ ip }));
    expect(r.status).toBe(429);
    expect(r.cuerpo).toEqual({ ok: false, motivo: expect.stringMatching(/muchos intentos.*escribinos por WhatsApp/), whatsapp: WHATSAPP_RESPALDO });
    expect(pedidoCliente).not.toHaveBeenCalled();
  });

  it('si la base falla: 500 sin el token en el log', async () => {
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const token = generarToken();
    const roto: RepositorioPedidos = { ...repo, pedidoCliente: () => Promise.reject(new Error('caída')) };
    expect((await procesarSesion({ numero: 'SG-1', cuerpo: { token } }, depsS({ repo: roto }))).status).toBe(500);
    expect(errores.mock.calls.flat().join(' ')).not.toContain(token);
  });
});

describe('#2: "¿No hiciste este pedido? Cancelalo" (POST /pedido/[numero]/cancelar)', () => {
  async function pedidoNuevo(metodoPago = 'transferencia') {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const envio = { metodo: 'retiro_salinas' };
    const { cuerpo } = await procesarCheckout(solicitud([{ varianteId: calza, cantidad: 2 }], 2682, { envio, metodoPago }), deps());
    esOk(cuerpo);
    return { ...cuerpo.pedido, calza };
  }
  function form(campos: Record<string, string>): LecturaFormulario {
    const f = new FormData();
    for (const [k, v] of Object.entries(campos)) f.set(k, v);
    return { ok: true, formulario: f };
  }
  const entradaC = (numero: string, lectura: LecturaFormulario, tokenCookie?: string | null) => {
    const lecturas = { n: 0 };
    return Object.assign(
      {
        numero,
        tokenCookie,
        leerFormulario: () => {
          lecturas.n += 1;
          return Promise.resolve(lectura);
        },
      },
      { lecturas },
    );
  };
  const depsX = (cambios: { repo?: RepositorioPedidos; ip?: string } = {}) => ({ repo, secreto: SECRETO_TEST, ...cambios });

  it('con la cookie y la confirmación: cancela y devuelve el stock; otra vez: ya no se puede', async () => {
    const pedido = await pedidoNuevo();
    const numero = Number(pedido.numero.slice(3));
    expect(await reservado(pedido.calza)).toBe(2);
    expect(await procesarCancelacion(entradaC(pedido.numero, form({ confirmar: '1' }), pedido.token), depsX({ ip: ipNueva() }))).toEqual({
      resultado: 'cancelado',
      numero,
    });
    expect(await reservado(pedido.calza)).toBe(0);
    expect(await obtenerPedidoCliente(pedido.numero, pedido.token, repo)).toMatchObject({ estado: 'cancelado' });
    expect(await procesarCancelacion(entradaC(pedido.numero, form({ confirmar: '1' }), pedido.token), depsX())).toEqual({
      resultado: 'no_disponible',
      numero,
    });
  });

  it('sin cookie usa el token del formulario; cookie vieja + token bueno en el formulario también', async () => {
    const pedido = await pedidoNuevo('efectivo');
    expect(
      await procesarCancelacion(entradaC(pedido.numero, form({ confirmar: '1', token: pedido.token }), generarToken()), depsX()),
    ).toMatchObject({ resultado: 'cancelado' });
    const otro = await pedidoNuevo();
    expect(await procesarCancelacion(entradaC(otro.numero, form({ confirmar: '1', token: otro.token })), depsX())).toMatchObject({
      resultado: 'cancelado',
    });
  });

  it('sin confirmar, token falso, de otro pedido o número inválido: no cancela nada', async () => {
    const pedido = await pedidoNuevo();
    const otro = await pedidoNuevo();
    expect(await procesarCancelacion(entradaC(pedido.numero, form({}), pedido.token), depsX())).toEqual({
      resultado: 'sin_confirmar',
    });
    expect(await procesarCancelacion(entradaC(pedido.numero, { ok: false, status: 413 }, pedido.token), depsX())).toEqual({
      resultado: 'sin_confirmar',
    });
    for (const token of [generarToken(), otro.token, 'corto']) {
      expect(await procesarCancelacion(entradaC(pedido.numero, form({ confirmar: '1', token }), token), depsX())).toEqual({
        resultado: 'no_encontrado',
      });
    }
    const invalido = entradaC('SG-ABC', form({ confirmar: '1' }), pedido.token);
    expect(await procesarCancelacion(invalido, depsX())).toEqual({ resultado: 'no_encontrado' });
    expect(invalido.lecturas.n).toBe(0);
    for (const p of [pedido, otro]) {
      expect(await obtenerPedidoCliente(p.numero, p.token, repo)).toMatchObject({ estado: 'pendiente_pago' });
    }
  });

  it('pagado: no disponible; rate limit por IP antes de leer el formulario', async () => {
    const pedido = await pedidoNuevo();
    const { rows } = await base.db.query<{ id: string }>(`select id from public.orders where numero = $1`, [
      Number(pedido.numero.slice(3)),
    ]);
    await base.como({ tipo: 'service_role' }, () => base.db.query(`select public.marcar_pagado($1, 'admin')`, [rows[0]!.id]));
    expect(await procesarCancelacion(entradaC(pedido.numero, form({ confirmar: '1' }), pedido.token), depsX())).toMatchObject({
      resultado: 'no_disponible',
    });

    const ip = '198.51.100.99';
    for (let i = 0; i < LIMITES_IP.cancelar.max['v4-32']; i++) await procesarCancelacion(entradaC('SG-1', form({})), depsX({ ip }));
    const e = entradaC('SG-1', form({ confirmar: '1' }));
    expect(await procesarCancelacion(e, depsX({ ip }))).toMatchObject({ resultado: 'limite' });
    expect(e.lecturas.n).toBe(0);
  });

  it('si la base falla: error, sin el token en el log', async () => {
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const token = generarToken();
    const consultaRota: RepositorioPedidos = { ...repo, pedidoCliente: () => Promise.reject(new Error('caída')) };
    expect(await procesarCancelacion(entradaC('SG-5', form({ confirmar: '1' }), token), depsX({ repo: consultaRota }))).toEqual({
      resultado: 'error',
      numero: 5,
    });
    const pedido = await pedidoNuevo();
    const cancelarRoto: RepositorioPedidos = { ...repo, cancelarPedidoCliente: () => Promise.reject(new Error('caída')) };
    expect(await procesarCancelacion(entradaC(pedido.numero, form({ confirmar: '1' }), pedido.token), depsX({ repo: cancelarRoto }))).toMatchObject({
      resultado: 'error',
    });
    const log = errores.mock.calls.flat().join(' ');
    expect(log).not.toContain(token);
    expect(log).not.toContain(pedido.token);
  });
});

describe('M1 (a) / B6: sesión, cancelar y comprobante: solo cuenta la conexión individual (con o sin token válido)', () => {
  const PDF = new TextEncoder().encode('%PDF-1.7\n%%EOF');
  const formularioCon = (campos: Record<string, string | File>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(campos)) f.set(k, v);
    return () => Promise.resolve({ ok: true as const, formulario: f });
  };
  async function pedidoTransferencia() {
    const calza = await variante('calza-scrunch', { stock: 5 });
    const { cuerpo } = await procesarCheckout(
      solicitud([{ varianteId: calza, cantidad: 1 }], 1341, { envio: { metodo: 'retiro_salinas' } }),
      deps(),
    );
    esOk(cuerpo);
    return cuerpo.pedido;
  }
  type Pedido = Awaited<ReturnType<typeof pedidoTransferencia>>;
  /** 200 / 404 / 429… (cancelar devuelve un resultado: se traduce). */
  const estado = (r: { status?: number; resultado?: string }) =>
    r.status ?? ({ limite: 429, cancelado: 200, no_encontrado: 404 } as Record<string, number>)[r.resultado ?? ''] ?? 0;
  const ENDPOINTS = {
    sesion: {
      prefijo: 'sesion-pedido',
      limite: LIMITES_IP.sesion,
      basura: (ip: string) => procesarSesion({ numero: 'SG-1', cuerpo: { token: generarToken() } }, { repo, secreto: SECRETO_TEST, ip }),
      valida: (ip: string, p: Pedido) => procesarSesion({ numero: p.numero, cuerpo: { token: p.token } }, { repo, secreto: SECRETO_TEST, ip }),
    },
    cancelar: {
      prefijo: 'cancelar-pedido',
      limite: LIMITES_IP.cancelar,
      basura: (ip: string) =>
        procesarCancelacion({ numero: 'SG-1', leerFormulario: formularioCon({ confirmar: '1' }) }, { repo, secreto: SECRETO_TEST, ip }),
      valida: (ip: string, p: Pedido) =>
        procesarCancelacion({ numero: p.numero, tokenCookie: p.token, leerFormulario: formularioCon({ confirmar: '1' }) }, { repo, secreto: SECRETO_TEST, ip }),
    },
    comprobante: {
      prefijo: 'comprobante',
      limite: LIMITES_IP.comprobante,
      basura: (ip: string) => procesarComprobante({ numero: 'SG-1', leerFormulario: formularioCon({}) }, { repo, secreto: SECRETO_TEST, ip }),
      valida: (ip: string, p: Pedido) =>
        procesarComprobante(
          { numero: p.numero, tokenCookie: p.token, leerFormulario: formularioCon({ archivo: new File([PDF], 'c.pdf') }) },
          { repo, secreto: SECRETO_TEST, ip },
        ),
    },
  } as const;
  type Endpoint = keyof typeof ENDPOINTS;

  it.each(Object.keys(ENDPOINTS) as Endpoint[])('B6 / %s: sin token y con token válido, SOLO la conexión individual (nunca los amplios)', async (nombre) => {
    const e = ENDPOINTS[nombre];
    const pedido = await pedidoTransferencia();
    const tasas = vi.spyOn(repo, 'limitarTasas');
    const ip = ipNueva();
    const servidor = await clavesServidor(SECRETO_TEST);
    const individual = [
      { clave: await claveTasa(servidor, `${e.prefijo}-v6-64`, normalizarIp(ip)), max: e.limite.max['v6-64'], ventanaSegundos: 600, amplio: false },
    ];
    await e.basura(ip);
    expect(tasas.mock.calls.map((c) => c[0])).toEqual([individual]);
    tasas.mockClear();
    expect(estado(await e.valida(ip, pedido))).toBe(200);
    expect(tasas.mock.calls.map((c) => c[0])).toEqual([individual]);
  });

  it.each(
    (Object.keys(ENDPOINTS) as Endpoint[]).flatMap((nombre, i) => [
      [nombre, 'IPv4 /24', (n: number) => `198.18.${String(40 + i)}.${String(n)}`, `198.18.${String(40 + i)}.250`] as const,
      [nombre, 'IPv6 /48 (y el mismo /56)', (n: number) => `2001:db8:e${String(3 + i)}:${n.toString(16)}::1`, `2001:db8:e${String(3 + i)}:ff::1`] as const,
    ]),
  )('%s: muchas conexiones de un %s con POST sin token NO bloquean a una clienta con su token del pedido', async (nombre, _red, conexion, clienta) => {
    const e = ENDPOINTS[nombre];
    const pedido = await pedidoTransferencia();
    const v6 = conexion(1).includes(':');
    const individual = v6 ? e.limite.max['v6-64'] : e.limite.max['v4-32'];
    // Como el experimento del revisor (15 IPs × 11 POST): cada conexión se bloquea solo a sí misma.
    const conexiones = 15;
    for (let c = 1; c <= conexiones; c++) {
      for (let i = 0; i < individual; i++) expect(estado(await e.basura(conexion(c)))).toBe(404);
      const r = await e.basura(conexion(c));
      expect(estado(r)).toBe(429);
      // M1 (c): con la salida de WhatsApp (cancelar la pone el endpoint, en su página de 429).
      if ('cuerpo' in r) expect(r.cuerpo).toMatchObject({ whatsapp: WHATSAPP_RESPALDO, motivo: expect.stringMatching(/escribinos por WhatsApp/) });
    }
    expect(estado(await e.valida(clienta, pedido))).toBe(200);
  });
});

describe('vista previa de cupón', () => {
  const depsCupon = (ip = ipNueva()) => ({ repo, ip, secreto: SECRETO_TEST });

  it('válido, que no se puede usar y mal formado', async () => {
    expect(await validarCuponPreview({ codigo: 'bienvenida10' }, depsCupon())).toEqual({
      status: 200,
      cuerpo: {
        ok: true,
        cupon: {
          codigo: 'BIENVENIDA10',
          tipo: 'porcentaje',
          valor: 10,
          minimo_compra: 2000,
          combinable_con_promos: false,
        },
      },
    });
    expect(await validarCuponPreview({ codigo: 'NOEXISTE' }, depsCupon())).toEqual({
      status: 200,
      cuerpo: { ok: false, motivo: MENSAJE_CUPON_NO_DISPONIBLE },
    });
    expect((await validarCuponPreview({ codigo: 'a b' }, depsCupon())).status).toBe(400);
    expect((await validarCuponPreview('BIENVENIDA10', depsCupon())).status).toBe(400);
  });

  it(`rate limit: ${String(LIMITES_IP.cupon.max['v4-32'])} intentos por IPv4 (los mal formados no cuentan)`, async () => {
    const ip = '192.0.2.44';
    for (let i = 0; i < 30; i++) expect((await validarCuponPreview({ codigo: '??' }, depsCupon(ip))).status).toBe(400);
    for (let i = 0; i < LIMITES_IP.cupon.max['v4-32']; i++) await validarCuponPreview({ codigo: `PRUEBA${String(i)}` }, depsCupon(ip));
    const r = await validarCuponPreview({ codigo: 'BIENVENIDA10' }, depsCupon(ip));
    expect(r.status).toBe(429);
    expect(r.cuerpo).toMatchObject({ ok: false, error: 'limite', whatsapp: WHATSAPP_RESPALDO });
    // 5d: con el WhatsApp de settings (lo que pasan los endpoints en deps.whatsapp), el 429 trae ESE.
    const conSettings = await validarCuponPreview({ codigo: 'BIENVENIDA10' }, { ...depsCupon(ip), whatsapp: 'https://wa.me/59899123456' });
    expect(conSettings.cuerpo).toMatchObject({ ok: false, error: 'limite', whatsapp: 'https://wa.me/59899123456' });
  });

  it(`M3: jerárquico: ${String(LIMITES_IP.cupon.max['v6-64'])} por /64 y ${String(LIMITES_IP.cupon.max['v6-56'])} por /56 (rotar el /64 dentro del propio bloque no sirve)`, async () => {
    const max = LIMITES_IP.cupon.max;
    let n = 0;
    const probar = (ip: string) => validarCuponPreview({ codigo: `ROTA${String(++n)}` }, depsCupon(ip));
    for (let i = 0; i < max['v6-64']; i++) expect((await probar(`2001:db8:c0:100::${(i + 1).toString(16)}`)).status).toBe(200);
    expect((await probar('2001:db8:c0:100::ffff')).status).toBe(429);
    // Otros /64 del mismo /56 (2001:db8:c0:100::/56) hasta completar el /56.
    for (let i = max['v6-64']; i < max['v6-56']; i++) {
      expect((await probar(`2001:db8:c0:1${(i % 250).toString(16).padStart(2, '0')}::1`)).status).toBe(200);
    }
    expect((await probar('2001:db8:c0:1ff::1')).status).toBe(429);
    expect((await probar('2001:db8:c0:200::1')).status).toBe(200); // otro /56
  });

  it('M3 / N2: contador GLOBAL de fallidas: al pasarlo, 429 limite_global a todas (también las válidas), un ERROR y un email a la admin', async () => {
    const errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await limpiarAvisos();
    const { rows } = await base.db.query<{ n: number }>(
      `select coalesce(sum(contador), 0)::int as n from public.rate_limits where clave = 'cupon-fallidos:global'`,
    );
    const maxFallidosHora = rows[0]!.n + 2;
    const enviador = enviadorFalso();
    const validar = (codigo: string) => validarCuponPreview({ codigo }, { ...depsCupon(), maxFallidosHora, email: enviador, origen: 'https://sheglam.uy' });
    expect(await validar('BIENVENIDA10')).toMatchObject({ status: 200, cuerpo: { ok: true } });
    expect(await validar('NOEXISTE1')).toEqual({ status: 200, cuerpo: { ok: false, motivo: MENSAJE_CUPON_NO_DISPONIBLE } });
    expect(await validar('NOEXISTE2')).toEqual({ status: 200, cuerpo: { ok: false, motivo: MENSAJE_CUPON_NO_DISPONIBLE } });
    // N2: distinto del 429 por conexión ('limite'): el carrito lo guarda como "se valida al confirmar".
    const bloqueado = {
      status: 429,
      cuerpo: { ok: false, error: 'limite_global', reintentarEnSegundos: ESPERA_CUPONES_GLOBAL_SEGUNDOS, whatsapp: WHATSAPP_RESPALDO },
    };
    await conSetting('email_avisos_admin', EMAIL_ADMIN, async () => {
      expect(await validar('NOEXISTE3')).toEqual(bloqueado);
      // También el válido: si solo cortaran las fallidas, el 429 diría "ese código no existe".
      expect(await validar('BIENVENIDA10')).toEqual(bloqueado);
    });
    expect(await validar('NOEXISTE4')).toEqual(bloqueado); // sin el setting: sin email
    expect(errores.mock.calls.flat().join(' ')).toMatch(/ALERTA demasiadas validaciones de cupón fallidas/);
    // Una sola alerta por hora (aunque haya muchas validaciones cortadas).
    expect(enviador.enviados).toHaveLength(1);
    expect(enviador.enviados[0]).toMatchObject({ para: EMAIL_ADMIN, asunto: 'ALERTA: posible fuerza bruta de cupones' });
    // El checkout sigue aplicando el cupón (lo valida datos_checkout, con Turnstile en producción): con el
    // total SIN el cupón (lo que manda el navegador cuando la vista previa no lo pudo validar), 409 con el
    // total nuevo y las condiciones del cupón; con ese total, se crea con el descuento.
    const calza = await variante('calza-scrunch', { stock: 5 });
    const sinCupon = await procesarCheckout(solicitud([{ varianteId: calza, cantidad: 2 }], 0), deps());
    const totalSinCupon = (sinCupon.cuerpo as { totales: { total: number } }).totales.total;
    const s = solicitud([{ varianteId: calza, cantidad: 2 }], totalSinCupon, { cupon: 'BIENVENIDA10' });
    const conCupon = await procesarCheckout(s, deps());
    expect(conCupon.cuerpo).toMatchObject({
      error: 'precio_cambio',
      totales: { cupon: { codigo: 'BIENVENIDA10', aplicado: true } },
      cupon: { codigo: 'BIENVENIDA10', tipo: 'porcentaje', valor: 10, minimo_compra: 2000 },
    });
    const conDescuento = (conCupon.cuerpo as { totales: { total: number; descuentoCupon: number } }).totales;
    expect(conDescuento.descuentoCupon).toBeGreaterThan(0);
    expect(conDescuento.total).toBeLessThan(totalSinCupon);
    const creado = await procesarCheckout({ ...s, totalEsperado: conDescuento.total, claveIdempotencia: randomUUID() }, deps());
    expect(creado.status).toBe(201);
    esOk(creado.cuerpo);
    const { rows: guardado } = await base.db.query<{ descuento_cupon: number }>(`select descuento_cupon from public.orders where numero = $1`, [
      Number(creado.cuerpo.pedido.numero.slice(3)),
    ]);
    expect(guardado[0]!.descuento_cupon).toBe(conDescuento.descuentoCupon);
    // Sin cupón aplicado, el 409 no trae `cupon`.
    expect(sinCupon.cuerpo).not.toHaveProperty('cupon');
  });

  it('si la base falla: 500', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const roto: RepositorioPedidos = { ...repo, limitarTasas: () => Promise.reject(new Error('caída')) };
    expect((await validarCuponPreview({ codigo: 'XYZ' }, { repo: roto, ip: '1.1.1.1', secreto: SECRETO_TEST })).status).toBe(
      500,
    );
  });
});

describe('helpers HTTP de los endpoints', () => {
  const ORIGEN = 'https://sheglam.uy';
  const pedir = (headers: Record<string, string>) =>
    new Request(`${ORIGEN}/api/checkout`, { method: 'POST', headers, body: '{}' });

  it('Origin cruzado o ausente: 403', () => {
    expect(
      verificarSolicitud(pedir({ origin: 'https://malo.com', 'content-type': 'application/json' }), ORIGEN, {
        tipo: 'json',
        maxBytes: 100,
      }),
    ).toEqual({
      status: 403,
      motivo: 'Origen no permitido',
    });
    expect(
      verificarSolicitud(pedir({ 'content-type': 'application/json' }), ORIGEN, { tipo: 'json', maxBytes: 100 })
        ?.status,
    ).toBe(403);
  });

  it('mismo origen con el tipo correcto: pasa; otro tipo: 415; Content-Length grande: 413', () => {
    const opciones = { tipo: 'json', maxBytes: 100 } as const;
    expect(
      verificarSolicitud(
        pedir({ origin: ORIGEN, 'content-type': 'application/json; charset=utf-8' }),
        ORIGEN,
        opciones,
      ),
    ).toBeNull();
    expect(verificarSolicitud(pedir({ origin: ORIGEN, 'content-type': 'text/plain' }), ORIGEN, opciones)?.status).toBe(
      415,
    );
    expect(verificarSolicitud(pedir({ origin: ORIGEN }), ORIGEN, { tipo: 'multipart', maxBytes: 100 })?.status).toBe(
      415,
    );
    // Formulario común (cancelar): urlencoded o multipart; JSON no.
    const formulario = { tipo: 'formulario', maxBytes: 100 } as const;
    for (const tipo of ['application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      expect(verificarSolicitud(pedir({ origin: ORIGEN, 'content-type': tipo }), ORIGEN, formulario)).toBeNull();
    }
    expect(verificarSolicitud(pedir({ origin: ORIGEN, 'content-type': 'application/json' }), ORIGEN, formulario)?.status).toBe(415);
    expect(verificarSolicitud(pedir({ origin: 'null', 'content-type': 'application/x-www-form-urlencoded' }), ORIGEN, formulario)?.status).toBe(
      403,
    );
    expect(
      verificarSolicitud(
        pedir({ origin: ORIGEN, 'content-type': 'application/json', 'content-length': '101' }),
        ORIGEN,
        opciones,
      )?.status,
    ).toBe(413);
  });

  it('respuestas JSON sin cache, IP de Cloudflare y lectura de JSON con tope', async () => {
    const r = respuestaJson(201, { ok: true });
    expect(r.status).toBe(201);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(await r.json()).toEqual({ ok: true });

    expect(ipDe(pedir({ 'cf-connecting-ip': ' 190.64.1.2 ' }))).toBe('190.64.1.2');
    expect(ipDe(pedir({}))).toBe('0.0.0.0');
    // B8: con "Pseudo IPv4" de Cloudflare (cf-connecting-ip en 240.0.0.0/4), la IP real viene en cf-connecting-ipv6.
    expect(ipDe(pedir({ 'cf-connecting-ip': '240.16.0.1', 'cf-connecting-ipv6': ' 2001:db8:5::1 ' }))).toBe('2001:db8:5::1');
    expect(ipDe(pedir({ 'cf-connecting-ip': '190.64.1.2', 'cf-connecting-ipv6': ' ' }))).toBe('190.64.1.2');
    // N3: con una IP real, un cf-connecting-ipv6 que mandó la clienta se ignora (tests/unit/seguridad.test.ts).
    expect(ipDe(pedir({ 'cf-connecting-ip': '190.64.1.2', 'cf-connecting-ipv6': '2001:db8:5::1' }))).toBe('190.64.1.2');

    const conCuerpo = (body: BodyInit) => new Request(ORIGEN, { method: 'POST', body });
    expect(await leerJson(conCuerpo('{"a":1}'), 100)).toEqual({ ok: true, valor: { a: 1 } });
    expect(await leerJson(conCuerpo('{no'), 100)).toEqual({ ok: false, status: 400 });
    expect(await leerJson(conCuerpo(new Uint8Array([0x7b, 0xff, 0x7d])), 100)).toEqual({ ok: false, status: 400 });
    expect(await leerJson(conCuerpo(JSON.stringify({ a: 'x'.repeat(200) })), 100)).toEqual({ ok: false, status: 413 });
    expect(await leerJson(new Request(ORIGEN, { method: 'POST' }), 100)).toEqual({ ok: false, status: 400 });
  });

  it('M5: corta en streaming sin confiar en Content-Length (y cancela el resto del cuerpo)', async () => {
    let entregados = 0;
    let cancelado = false;
    const cuerpo = new ReadableStream<Uint8Array>({
      pull(controlador) {
        entregados += 1;
        if (entregados > 1000) controlador.close();
        else controlador.enqueue(new Uint8Array(1024));
      },
      cancel() {
        cancelado = true;
      },
    });
    // Sin Content-Length (chunked): igual se corta al pasar el tope, sin leer el resto.
    const request = new Request(ORIGEN, { method: 'POST', body: cuerpo, duplex: 'half' } as RequestInit);
    expect(await leerCuerpoAcotado(request, 4 * 1024)).toEqual({ ok: false, status: 413 });
    expect(entregados).toBeLessThan(10);
    expect(cancelado).toBe(true);
    const exacto = await leerCuerpoAcotado(new Request(ORIGEN, { method: 'POST', body: new Uint8Array(4096) }), 4096);
    expect(exacto.ok && exacto.bytes.byteLength).toBe(4096);
    const roto = new ReadableStream<Uint8Array>({
      pull(c) {
        c.error(new Error('se cortó'));
      },
    });
    expect(
      await leerCuerpoAcotado(new Request(ORIGEN, { method: 'POST', body: roto, duplex: 'half' } as RequestInit), 100),
    ).toEqual({ ok: false, status: 400 });
  });

  it('M5: leerFormulario lee el multipart acotado y después lo parsea', async () => {
    const f = new FormData();
    f.set('token', 'abc');
    f.set('archivo', new File([new Uint8Array(2000)], 'x.pdf', { type: 'application/pdf' }));
    const multipart = new Request(ORIGEN, { method: 'POST', body: f });
    const leido = await leerFormulario(multipart, 10_000);
    expect(leido.ok).toBe(true);
    if (leido.ok) {
      expect(leido.formulario.get('token')).toBe('abc');
      expect((leido.formulario.get('archivo') as File).size).toBe(2000);
    }
    // (Con los bytes ya armados: el stream que arma undici para un FormData no tolera que lo cancelen.)
    const armado = new Response(f);
    const grande = new Request(ORIGEN, {
      method: 'POST',
      body: await armado.arrayBuffer(),
      headers: { 'content-type': armado.headers.get('content-type') ?? '' },
    });
    expect(await leerFormulario(grande, 1000)).toEqual({ ok: false, status: 413 });
    const basura = new Request(ORIGEN, {
      method: 'POST',
      body: 'no es multipart',
      headers: { 'content-type': 'multipart/form-data; boundary=xyz' },
    });
    expect(await leerFormulario(basura, 1000)).toEqual({ ok: false, status: 400 });
  });

  it('waitUntil desde locals.cfContext', () => {
    const recibidas: Promise<unknown>[] = [];
    const cfContext = {
      waitUntil(this: unknown, p: Promise<unknown>) {
        expect(this).toBe(cfContext);
        recibidas.push(p);
      },
    };
    const programar = enSegundoPlanoDe({ cfContext });
    const tarea = Promise.resolve();
    programar?.(tarea);
    expect(recibidas).toEqual([tarea]);
    expect(enSegundoPlanoDe({})).toBeUndefined();
    expect(enSegundoPlanoDe(undefined)).toBeUndefined();
  });
});
