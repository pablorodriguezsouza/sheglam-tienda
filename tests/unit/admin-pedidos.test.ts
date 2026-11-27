/**
 * Fase 5c: lógica de pedidos del panel sin Astro ni Supabase — filtros desde la URL, botones según el estado,
 * entradas de las APIs, avisos, WhatsApp, vencimiento de la reserva, limpieza de comprobantes (con un Storage
 * falso) y el email de estado.
 */
import { describe, expect, it, vi } from 'vitest';
import { limpiarComprobantesViejos, type AlmacenComprobantes, type RpcComprobantes } from '../../src/lib/admin/comprobantes';
import { enviarEmailEstado } from '../../src/lib/admin/emails-pedido';
import { AVISOS } from '../../src/lib/admin/formularios';
import {
  CambioEstadoEntradaSchema,
  ComprobanteEntradaSchema,
  NotaEntradaSchema,
  accionesDisponibles,
  argumentosListado,
  avisoDeCambio,
  avisoDeErrorRpc,
  estadoReserva,
  filtrosDesdeUrl,
  hayFiltros,
  mensajeWhatsApp,
  primerNombre,
  textoFaltan,
  urlComprobante,
  urlDetalle,
  urlListado,
  urlWhatsAppClienta,
  type Detalle,
  type PedidoDetalle,
} from '../../src/lib/admin/pedidos';
import { emailEstadoPedido } from '../../src/lib/email/plantillas';
import type { MensajeEmail } from '../../src/lib/email/resend';

const params = (q: string) => new URLSearchParams(q);

describe('filtros del listado desde la URL', () => {
  it('por defecto: pendientes, sin filtros, página 1', () => {
    const f = filtrosDesdeUrl(params(''));
    expect(f).toEqual({ vista: 'pendientes', estado: null, metodo: null, comprobante: null, q: '', desde: null, hasta: null, pagina: 1 });
    expect(hayFiltros(f)).toBe(false);
    expect(argumentosListado(f)).toEqual({
      p_vista: 'pendientes',
      p_estado: null,
      p_metodo: null,
      p_comprobante: null,
      p_busqueda: null,
      p_desde: null,
      p_hasta: null,
      p_pagina: 1,
      p_por_pagina: 20,
    });
  });

  it('links viejos del resumen (?estado=…, ?revisar=1) caen en la pestaña que corresponde', () => {
    expect(filtrosDesdeUrl(params('estado=pendiente_pago')).vista).toBe('pendientes');
    expect(filtrosDesdeUrl(params('estado=pagado')).vista).toBe('preparar');
    expect(filtrosDesdeUrl(params('estado=preparando')).vista).toBe('preparar');
    expect(filtrosDesdeUrl(params('estado=enviado')).vista).toBe('enviados');
    expect(filtrosDesdeUrl(params('estado=cancelado'))).toMatchObject({ vista: 'todos', estado: 'cancelado' });
    expect(filtrosDesdeUrl(params('revisar=1')).vista).toBe('revisar');
    expect(filtrosDesdeUrl(params('vista=enviados&revisar=1')).vista).toBe('enviados');
  });

  it('lo inválido se ignora; las fechas al revés se dan vuelta; la búsqueda se recorta', () => {
    const f = filtrosDesdeUrl(params(`vista=nada&estado=x&metodo=bitcoin&comprobante=2&desde=2026-12-01&hasta=2026-11-01&pagina=-3&q=${'a'.repeat(150)}`));
    expect(f).toMatchObject({ vista: 'pendientes', estado: null, metodo: null, comprobante: null, desde: '2026-11-01', hasta: '2026-12-01', pagina: 1 });
    expect(f.q).toHaveLength(100);
    expect(filtrosDesdeUrl(params('desde=2026-13-45')).desde).toBeNull();
    expect(filtrosDesdeUrl(params('comprobante=0&metodo=efectivo&pagina=3'))).toMatchObject({ comprobante: false, metodo: 'efectivo', pagina: 3 });
  });

  it('urlListado arma la URL (sin los valores por defecto) y vuelve a dar los mismos filtros', () => {
    const f = filtrosDesdeUrl(params('vista=todos&estado=cancelado&metodo=transferencia&comprobante=1&q=Ana&desde=2026-11-01&hasta=2026-11-30&pagina=2'));
    const url = urlListado(f);
    expect(url).toBe('/admin/pedidos?vista=todos&estado=cancelado&metodo=transferencia&comprobante=1&q=Ana&desde=2026-11-01&hasta=2026-11-30&pagina=2');
    expect(filtrosDesdeUrl(new URL(url, 'http://x').searchParams)).toEqual(f);
    expect(urlListado(f, { vista: 'revisar', pagina: 1, estado: null, q: '' })).toBe(
      '/admin/pedidos?vista=revisar&metodo=transferencia&comprobante=1&desde=2026-11-01&hasta=2026-11-30',
    );
  });
});

const base = {
  estado: 'pendiente_pago',
  metodo_pago: 'transferencia',
  metodo_envio: 'agencia_interior',
  mp_pago_tardio: false,
  reactivable: false,
  total: 1501,
  agencia: 'DAC',
} as const satisfies Partial<PedidoDetalle>;

describe('botones según el estado', () => {
  const acciones = (cambios: Partial<PedidoDetalle> = {}) => accionesDisponibles({ ...base, ...cambios }).map((a) => a.accion);

  it('la cadena pendiente → pagado → preparando → enviado → entregado, con cancelar mientras no salió', () => {
    expect(acciones()).toEqual(['pagado', 'cancelar']);
    expect(acciones({ estado: 'pagado' })).toEqual(['preparando', 'cancelar']);
    expect(acciones({ estado: 'preparando' })).toEqual(['enviado', 'cancelar']);
    expect(acciones({ estado: 'enviado' })).toEqual(['entregado']);
    expect(acciones({ estado: 'entregado' })).toEqual([]);
    expect(acciones({ estado: 'cancelado' })).toEqual([]);
    expect(acciones({ estado: 'cancelado', reactivable: true })).toEqual(['reactivar']);
  });

  it('Mercado Pago no se marca pagado a mano, salvo el pago tardío (que se resuelve con Reactivar)', () => {
    expect(acciones({ metodo_pago: 'mercadopago' })).toEqual(['cancelar']);
    expect(acciones({ metodo_pago: 'mercadopago', mp_pago_tardio: true })).toEqual(['pagado', 'cancelar']);
    const reactivar = accionesDisponibles({ ...base, metodo_pago: 'mercadopago', estado: 'cancelado', reactivable: true, mp_pago_tardio: true })[0]!;
    expect(reactivar.confirmar).toBe('Sí, reactivar y marcar pagado');
    expect(reactivar.explicacion).toContain('$ 1.501');
  });

  it('cancelar uno pagado exige motivo y recuerda devolver la plata (desde Mercado Pago si fue con tarjeta)', () => {
    const cancelar = accionesDisponibles({ ...base, estado: 'pagado' }).find((a) => a.accion === 'cancelar')!;
    expect(cancelar).toMatchObject({ nota: 'obligatoria', peligro: true });
    expect(cancelar.explicacion).toContain('devolvésela vos');
    expect(accionesDisponibles({ ...base, estado: 'preparando', metodo_pago: 'mercadopago' }).find((a) => a.accion === 'cancelar')!.explicacion).toContain('desde Mercado Pago');
    expect(accionesDisponibles(base).find((a) => a.accion === 'cancelar')!.nota).toBe('opcional');
  });

  it('enviado: con agencia pide el seguimiento; el retiro en Salinas es "Listo para retirar"', () => {
    const agencia = accionesDisponibles({ ...base, estado: 'preparando' })[0]!;
    expect(agencia).toMatchObject({ accion: 'enviado', etiqueta: 'Enviado', seguimiento: true });
    expect(agencia.explicacion).toContain('por DAC');
    expect(accionesDisponibles({ ...base, estado: 'preparando', metodo_envio: 'retiro_salinas' })[0]).toMatchObject({ etiqueta: 'Listo para retirar', seguimiento: false });
    expect(accionesDisponibles({ ...base, estado: 'preparando', metodo_envio: 'entrega_montevideo' })[0]).toMatchObject({ etiqueta: 'Enviado', seguimiento: false });
  });
});

describe('entradas de las APIs', () => {
  it('cambio de estado: número en cualquier formato, acción y estado conocidos, textos acotados', () => {
    expect(CambioEstadoEntradaSchema.parse({ numero: 'SG-000123', accion: 'pagado', desde: 'pendiente_pago', nota: '  ok  ' })).toEqual({
      numero: 123,
      accion: 'pagado',
      desde: 'pendiente_pago',
      nota: 'ok',
      seguimiento: '',
    });
    expect(CambioEstadoEntradaSchema.safeParse({ numero: 'SG-0', accion: 'pagado', desde: 'pendiente_pago' }).success).toBe(false);
    expect(CambioEstadoEntradaSchema.safeParse({ numero: '1', accion: 'borrar', desde: 'pendiente_pago' }).success).toBe(false);
    expect(CambioEstadoEntradaSchema.safeParse({ numero: '1', accion: 'pagado', desde: 'x' }).success).toBe(false);
    expect(CambioEstadoEntradaSchema.safeParse({ numero: '1', accion: 'pagado', desde: 'pagado', nota: 'x'.repeat(301) }).success).toBe(false);
    expect(CambioEstadoEntradaSchema.safeParse({ numero: '1', accion: 'enviado', desde: 'preparando', seguimiento: 'x'.repeat(61) }).success).toBe(false);
    expect(NotaEntradaSchema.parse({ numero: '7', nota: undefined })).toEqual({ numero: 7, nota: '' });
    expect(ComprobanteEntradaSchema.parse({ numero: 'sg-12', n: '2' })).toEqual({ numero: 12, n: 2 });
    expect(ComprobanteEntradaSchema.safeParse({ numero: '12', n: '0' }).success).toBe(false);
  });

  it('cada resultado tiene su aviso (y todos los avisos existen)', () => {
    const ok = (estado: PedidoDetalle['estado'], cambiado = true) => ({ ok: true as const, cambiado, numero: 1, estado, email: null });
    const codigos = [
      avisoDeCambio('pagado', ok('pagado'), 'pendiente_pago'),
      avisoDeCambio('preparando', ok('preparando'), 'pagado'),
      avisoDeCambio('enviado', ok('enviado'), 'preparando'),
      avisoDeCambio('entregado', ok('entregado'), 'enviado'),
      avisoDeCambio('cancelar', ok('cancelado'), 'pendiente_pago'),
      avisoDeCambio('cancelar', ok('cancelado'), 'pagado'),
      avisoDeCambio('reactivar', ok('pendiente_pago'), 'cancelado'),
      avisoDeCambio('reactivar', ok('pagado'), 'cancelado'),
      avisoDeCambio('pagado', ok('pagado', false), 'pendiente_pago'),
      ...(['no_encontrado', 'cambio', 'transicion', 'mercadopago', 'falta_nota', 'no_reactivable', 'sin_stock'] as const).map((error) =>
        avisoDeCambio('pagado', { ok: false, error, mensaje: '' }, 'pendiente_pago'),
      ),
      avisoDeErrorRpc({ code: '22023' }).aviso,
      avisoDeErrorRpc({ code: 'XX000' }).aviso,
    ];
    expect(codigos.slice(0, 9)).toEqual([
      'pedido-pagado',
      'pedido-preparando',
      'pedido-enviado',
      'pedido-entregado',
      'pedido-cancelado',
      'pedido-cancelado-reembolsar',
      'pedido-reactivado',
      'pedido-reactivado-pagado',
      'pedido-sin-cambios',
    ]);
    for (const c of codigos) expect(AVISOS[c], c).toBeDefined();
    for (const c of ['nota-guardada', 'pedido-revisado', 'comprobantes-limpiados', 'comprobantes-nada', 'comprobantes-pendientes', 'comprobante-no-encontrado']) {
      expect(AVISOS[c], c).toBeDefined();
    }
    expect(avisoDeErrorRpc({ code: '42501' })).toEqual({ status: 403, aviso: 'prohibido' });
    expect(urlDetalle(5, 'pedido-pagado')).toBe('/admin/pedidos/SG-000005?aviso=pedido-pagado');
    expect(urlComprobante(5, 2)).toBe('/api/admin/pedidos/comprobante?numero=SG-000005&n=2');
  });
});

describe('WhatsApp a la clienta', () => {
  const pedido = {
    nombre: 'Ana  Pérez',
    telefono: '59899123456',
    numero: 123,
    estado: 'pagado',
    metodo_envio: 'agencia_interior',
    agencia: 'DAC',
    seguimiento: null,
    paid_at: '2026-11-27T12:00:00Z',
  } as const satisfies Partial<PedidoDetalle>;

  it('un mensaje por estado, con el primer nombre y el número del pedido (nada de otros pedidos)', () => {
    expect(primerNombre(' Ana  Pérez ')).toBe('Ana');
    expect(mensajeWhatsApp(pedido)).toBe('¡Hola, Ana! Recibimos tu pago del pedido SG-000123 🤎 En breve lo empezamos a preparar.');
    expect(mensajeWhatsApp({ ...pedido, estado: 'preparando' })).toContain('Estamos preparando tu pedido SG-000123');
    expect(mensajeWhatsApp({ ...pedido, estado: 'enviado' })).toBe('¡Hola, Ana! Ya enviamos tu pedido SG-000123 por DAC 🤎');
    expect(mensajeWhatsApp({ ...pedido, estado: 'enviado', seguimiento: 'DAC-9' })).toBe('¡Hola, Ana! Ya enviamos tu pedido SG-000123 por DAC 🤎 El número de seguimiento es DAC-9.');
    expect(mensajeWhatsApp({ ...pedido, estado: 'enviado', metodo_envio: 'retiro_salinas' })).toContain('listo para retirar en Salinas');
    expect(mensajeWhatsApp({ ...pedido, estado: 'enviado', metodo_envio: 'entrega_montevideo' })).toContain('entregártelo en Montevideo');
    expect(mensajeWhatsApp({ ...pedido, estado: 'entregado' })).toContain('Gracias por tu compra');
    expect(mensajeWhatsApp({ ...pedido, estado: 'pendiente_pago' })).toContain('esperando el pago');
    expect(mensajeWhatsApp({ ...pedido, estado: 'cancelado' })).toContain('devolución del dinero');
    expect(mensajeWhatsApp({ ...pedido, estado: 'cancelado', paid_at: null })).not.toContain('devolución');
    expect(mensajeWhatsApp({ ...pedido, nombre: '' })).toMatch(/^¡Hola! /);
  });

  it('wa.me/<E.164> con el texto codificado; sin teléfono válido, no hay link', () => {
    const url = new URL(urlWhatsAppClienta(pedido)!);
    expect(`${url.origin}${url.pathname}`).toBe('https://wa.me/59899123456');
    expect(url.searchParams.get('text')).toBe(mensajeWhatsApp(pedido));
    expect(urlWhatsAppClienta({ ...pedido, telefono: '123' })).toBeNull();
  });
});

describe('vencimiento de la reserva', () => {
  const ahora = new Date('2026-11-27T12:00:00Z');
  it('vencida, por vencer (menos de 6 h) o vigente', () => {
    expect(estadoReserva(null, ahora)).toBeNull();
    expect(estadoReserva('no-es-fecha', ahora)).toBeNull();
    expect(estadoReserva('2026-11-27T11:59:00Z', ahora)).toEqual({ tipo: 'vencida' });
    expect(estadoReserva('2026-11-27T14:30:00Z', ahora)).toEqual({ tipo: 'por_vencer', minutos: 150 });
    expect(estadoReserva('2026-11-27T19:00:00Z', ahora)).toEqual({ tipo: 'vigente', minutos: 420 });
    expect([textoFaltan(0), textoFaltan(45), textoFaltan(150), textoFaltan(60 * 72)]).toEqual(['en 1 min', 'en 45 min', 'en 2 h', 'en 3 días']);
  });
});

describe('limpieza de comprobantes viejos', () => {
  function falsos(paths: string[], { borra, existen, falla }: { borra: string[]; existen: string[]; falla?: 'borrar' | 'existentes' }) {
    const confirmados: string[][] = [];
    const rpc: RpcComprobantes = {
      limpiar: vi.fn(async () => ({ paths, pendientes: paths.length })),
      confirmar: vi.fn(async (p: string[]) => {
        confirmados.push(p);
        return { confirmados: p.length, pendientes: paths.length - p.length };
      }),
    };
    const almacen: AlmacenComprobantes = {
      firmar: vi.fn(async () => null),
      borrar: vi.fn(async (p: string[]) => (falla === 'borrar' ? null : p.filter((x) => borra.includes(x)))),
      existentes: vi.fn(async () => (falla === 'existentes' ? null : new Set(existen))),
    };
    return { rpc, almacen, confirmados };
  }

  it('confirma lo que Storage borró y lo que ya no existía; lo que sigue ahí queda en la cola', async () => {
    const { rpc, almacen, confirmados } = falsos(['a', 'b', 'c'], { borra: ['a'], existen: ['c'] });
    expect(await limpiarComprobantesViejos(rpc, almacen)).toEqual({ borrados: 2, pendientes: 1 });
    expect(rpc.limpiar).toHaveBeenCalledWith(30);
    expect(confirmados).toEqual([['a', 'b']]);
  });

  it('si Storage falla no confirma nada (y sin nada para borrar no llama a Storage)', async () => {
    const f = falsos(['a'], { borra: [], existen: [], falla: 'borrar' });
    expect(await limpiarComprobantesViejos(f.rpc, f.almacen)).toEqual({ borrados: 0, pendientes: 1 });
    expect(f.confirmados).toEqual([]);
    const g = falsos(['a', 'b'], { borra: ['a'], existen: [], falla: 'existentes' });
    expect(await limpiarComprobantesViejos(g.rpc, g.almacen)).toEqual({ borrados: 1, pendientes: 1 });
    expect(g.confirmados).toEqual([['a']]);
    const h = falsos([], { borra: [], existen: [] });
    expect(await limpiarComprobantesViejos(h.rpc, h.almacen)).toEqual({ borrados: 0, pendientes: 0 });
    expect(h.almacen.borrar).not.toHaveBeenCalled();
    const i = falsos(['a'], { borra: [], existen: ['a'] });
    expect(await limpiarComprobantesViejos(i.rpc, i.almacen)).toEqual({ borrados: 0, pendientes: 1 });
    expect(i.confirmados).toEqual([]);
  });
});

describe('email de estado a la clienta', () => {
  const items = [{ nombre: 'Calza <b>Scrunch</b>', talle: 'M', color: 'Negro', cantidad: 2 }];

  it('pagado / enviado por agencia (con seguimiento) / listo para retirar / Montevideo; todo escapado', () => {
    const pagado = emailEstadoPedido({ tipo: 'pagado', numero: 'SG-000009', items, total: 2780, metodoEnvio: 'agencia_interior', agencia: 'DAC', seguimiento: null });
    expect(pagado.asunto).toBe('Recibimos tu pago: pedido SG-000009 🤎');
    expect(pagado.texto).toContain('Calza <b>Scrunch</b> — M / Negro × 2');
    expect(pagado.texto).toContain('Total: $ 2.780');
    expect(pagado.html).toContain('Calza &lt;b&gt;Scrunch&lt;/b&gt;');
    expect(pagado.html).not.toContain('<b>Scrunch');
    const enviado = emailEstadoPedido({ tipo: 'enviado', numero: 'SG-000009', items, total: 2780, metodoEnvio: 'agencia_interior', agencia: 'DAC', seguimiento: 'X1' });
    expect(enviado.asunto).toBe('Ya enviamos tu pedido SG-000009 🤎');
    expect(enviado.texto).toContain('Ya enviamos tu pedido SG-000009 por DAC.');
    expect(enviado.texto).toContain('Número de seguimiento: X1');
    expect(emailEstadoPedido({ tipo: 'enviado', numero: 'SG-1', items, total: 1, metodoEnvio: 'retiro_salinas', agencia: null, seguimiento: null }).asunto).toBe('Tu pedido SG-1 está listo para retirar 🤎');
    const mvd = emailEstadoPedido({ tipo: 'enviado', numero: 'SG-1', items, total: 1, metodoEnvio: 'entrega_montevideo', agencia: null, seguimiento: 'M-2' });
    expect(mvd.texto).toContain('salió para la entrega en Montevideo');
    expect(mvd.texto).toContain('Número de seguimiento: M-2');
  });

  const detalle = {
    generado_at: '2026-11-27T12:00:00Z',
    pedido: { numero: 9, total: 2780, metodo_envio: 'agencia_interior', agencia: 'DAC', seguimiento: 'X1' },
    items,
    eventos: [],
    comprobantes: [],
    alertas: [],
  } as unknown as Detalle;

  it('manda con idempotencia por pedido y tipo; la alerta de cuota va primero; un error no se propaga', async () => {
    const enviados: MensajeEmail[] = [];
    const alertaCuota = vi.fn(async () => undefined);
    const ok = await enviarEmailEstado(
      { enviador: { enviar: async (m) => void enviados.push(m) }, detalle: async () => detalle, alertaCuota },
      { para: 'ana@test.uy', tipo: 'enviado', alerta_cuota: true },
    );
    expect(ok).toBe(true);
    expect(alertaCuota).toHaveBeenCalledOnce();
    expect(enviados).toEqual([expect.objectContaining({ para: 'ana@test.uy', asunto: 'Ya enviamos tu pedido SG-000009 🤎', idempotencia: 'estado-enviado/SG-000009' })]);

    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(
      await enviarEmailEstado(
        { enviador: { enviar: async () => Promise.reject(new Error('Resend caído')) }, detalle: async () => detalle },
        { para: 'ana@test.uy', tipo: 'pagado', alerta_cuota: false },
      ),
    ).toBe(false);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('Resend caído'));
    expect(await enviarEmailEstado({ enviador: { enviar: async () => undefined }, detalle: async () => null }, { para: 'a@b.uy', tipo: 'pagado', alerta_cuota: false })).toBe(false);
    error.mockRestore();
  });
});
