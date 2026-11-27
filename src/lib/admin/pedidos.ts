/**
 * Pedidos en el panel (fase 5c): filtros del listado (desde la URL), forma de lo que devuelven las funciones
 * admin_* de pedidos (Zod: si la base cambia y esto no, falla claro), entradas de las APIs
 * /api/admin/pedidos/*, qué botones se ofrecen según el estado, el mensaje de WhatsApp para la clienta y el
 * aviso de vencimiento de la reserva. Sin dependencias de Astro ni de Supabase (tests/unit/admin-pedidos.test.ts).
 */
import { z } from 'zod';
import { brand } from '../../config/brand';
import { formatearNumeroPedido, parsearNumeroPedido } from '../formato/numeroPedido';
import { formatearPrecio } from '../formato/moneda';

export const ESTADOS_PEDIDO = ['pendiente_pago', 'pagado', 'preparando', 'enviado', 'entregado', 'cancelado'] as const;
export type EstadoPedido = (typeof ESTADOS_PEDIDO)[number];
export const METODOS_PAGO = ['mercadopago', 'transferencia', 'efectivo'] as const;
export type MetodoPago = (typeof METODOS_PAGO)[number];
export const METODOS_ENVIO = ['retiro_salinas', 'entrega_montevideo', 'agencia_interior'] as const;
export type MetodoEnvio = (typeof METODOS_ENVIO)[number];

export const ETIQUETA_METODO_ENVIO: Readonly<Record<MetodoEnvio, string>> = {
  retiro_salinas: 'Retiro en Salinas',
  entrega_montevideo: 'Entrega en Montevideo',
  agencia_interior: 'Envío por agencia',
};

// ---------------------------------------------------------------------------
// Listado: pestañas y filtros (por GET: el link se puede guardar)
// ---------------------------------------------------------------------------
export const VISTAS = ['pendientes', 'preparar', 'enviados', 'todos', 'revisar'] as const;
export type Vista = (typeof VISTAS)[number];
export const ETIQUETA_VISTA: Readonly<Record<Vista, string>> = {
  pendientes: 'Pendientes de pago',
  preparar: 'Para preparar',
  enviados: 'Enviados',
  todos: 'Todos',
  revisar: 'Para revisar',
};

export const POR_PAGINA_PEDIDOS = 20;

export interface FiltrosPedidos {
  vista: Vista;
  estado: EstadoPedido | null;
  metodo: MetodoPago | null;
  /** true: con comprobante; false: sin; null: todos. */
  comprobante: boolean | null;
  q: string;
  desde: string | null;
  hasta: string | null;
  pagina: number;
}

const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const esFecha = (v: string | null): v is string => v !== null && FECHA.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
const incluye = <T extends string>(lista: readonly T[], valor: string | null): valor is T => valor !== null && (lista as readonly string[]).includes(valor);

/**
 * Filtros desde la URL, siempre válidos (lo que no sirve se ignora). Sin ?vista: con ?revisar=1 → revisar;
 * con ?estado=… (links viejos) → la pestaña de ese estado; si no, pendientes.
 */
export function filtrosDesdeUrl(params: URLSearchParams): FiltrosPedidos {
  const estadoParam = params.get('estado');
  const estado = incluye(ESTADOS_PEDIDO, estadoParam) ? estadoParam : null;
  const vistaParam = params.get('vista');
  let vista: Vista;
  if (incluye(VISTAS, vistaParam)) vista = vistaParam;
  else if (params.get('revisar') === '1') vista = 'revisar';
  else if (estado === 'pendiente_pago') vista = 'pendientes';
  else if (estado === 'pagado' || estado === 'preparando') vista = 'preparar';
  else if (estado === 'enviado') vista = 'enviados';
  else if (estado) vista = 'todos';
  else vista = 'pendientes';
  const metodoParam = params.get('metodo');
  const comprobante = params.get('comprobante');
  let desde = esFecha(params.get('desde')) ? params.get('desde') : null;
  let hasta = esFecha(params.get('hasta')) ? params.get('hasta') : null;
  if (desde && hasta && desde > hasta) [desde, hasta] = [hasta, desde];
  const paginaPedida = Number(params.get('pagina') ?? '1');
  return {
    vista,
    estado,
    metodo: incluye(METODOS_PAGO, metodoParam) ? metodoParam : null,
    comprobante: comprobante === '1' ? true : comprobante === '0' ? false : null,
    q: (params.get('q') ?? '').trim().slice(0, 100),
    desde,
    hasta,
    pagina: Number.isInteger(paginaPedida) && paginaPedida >= 1 && paginaPedida <= 10_000 ? paginaPedida : 1,
  };
}

/** ¿Hay algún filtro además de la pestaña? */
export function hayFiltros(f: FiltrosPedidos): boolean {
  return f.estado !== null || f.metodo !== null || f.comprobante !== null || f.q !== '' || f.desde !== null || f.hasta !== null;
}

/** Argumentos de admin_listar_pedidos. */
export function argumentosListado(f: FiltrosPedidos, porPagina = POR_PAGINA_PEDIDOS): Record<string, unknown> {
  return {
    p_vista: f.vista,
    p_estado: f.estado,
    p_metodo: f.metodo,
    p_comprobante: f.comprobante,
    p_busqueda: f.q || null,
    p_desde: f.desde,
    p_hasta: f.hasta,
    p_pagina: f.pagina,
    p_por_pagina: porPagina,
  };
}

/** URL del listado con estos filtros (y los cambios); sin los valores por defecto. */
export function urlListado(f: FiltrosPedidos, cambios: Partial<FiltrosPedidos> = {}): string {
  const g = { ...f, ...cambios };
  const p = new URLSearchParams();
  p.set('vista', g.vista);
  if (g.estado) p.set('estado', g.estado);
  if (g.metodo) p.set('metodo', g.metodo);
  if (g.comprobante !== null) p.set('comprobante', g.comprobante ? '1' : '0');
  if (g.q) p.set('q', g.q);
  if (g.desde) p.set('desde', g.desde);
  if (g.hasta) p.set('hasta', g.hasta);
  if (g.pagina > 1) p.set('pagina', String(g.pagina));
  return `/admin/pedidos?${p.toString()}`;
}

// ---------------------------------------------------------------------------
// Salida de las funciones admin_* de pedidos
// ---------------------------------------------------------------------------
const Entero = z.number().int();
const Fecha = z.string();

export const TarjetaPedidoSchema = z.object({
  id: z.uuid(),
  numero: Entero,
  nombre: z.string(),
  email: z.string(),
  telefono: z.string(),
  total: Entero,
  estado: z.enum(ESTADOS_PEDIDO),
  metodo_pago: z.enum(METODOS_PAGO),
  metodo_envio: z.enum(METODOS_ENVIO),
  created_at: Fecha,
  reserva_vence_at: Fecha.nullable(),
  con_comprobante: z.boolean(),
  para_revisar: z.boolean(),
  mp_estado: z.string().nullable(),
  unidades: Entero,
});
export type TarjetaPedido = z.infer<typeof TarjetaPedidoSchema>;

export const ContadoresSchema = z.object({ pendientes: Entero, preparar: Entero, enviados: Entero, todos: Entero, revisar: Entero });

export const ListadoPedidosSchema = z.object({
  generado_at: Fecha,
  total: Entero,
  pagina: Entero,
  por_pagina: Entero,
  contadores: ContadoresSchema,
  pedidos: z.array(TarjetaPedidoSchema),
});
export type ListadoPedidos = z.infer<typeof ListadoPedidosSchema>;

export const PedidoDetalleSchema = z.object({
  id: z.uuid(),
  numero: Entero,
  estado: z.enum(ESTADOS_PEDIDO),
  created_at: Fecha,
  updated_at: Fecha,
  paid_at: Fecha.nullable(),
  reserva_vence_at: Fecha.nullable(),
  vencido_at: Fecha.nullable(),
  cancelado_por_cliente_at: Fecha.nullable(),
  email: z.string(),
  nombre: z.string(),
  telefono: z.string(),
  cedula: z.string().nullable(),
  departamento: z.string().nullable(),
  localidad: z.string().nullable(),
  direccion: z.string().nullable(),
  notas_cliente: z.string().nullable(),
  metodo_envio: z.enum(METODOS_ENVIO),
  agencia: z.string().nullable(),
  seguimiento: z.string().nullable(),
  metodo_pago: z.enum(METODOS_PAGO),
  subtotal: Entero,
  descuento_promos: Entero,
  descuento_cupon: Entero,
  cupon: z.string().nullable(),
  descuento_metodo_pago: Entero,
  costo_envio: Entero,
  total: Entero,
  mp_order_id: z.string().nullable(),
  mp_estado: z.string().nullable(),
  mp_estado_detalle: z.string().nullable(),
  mp_sincronizado_at: Fecha.nullable(),
  notas_admin: z.string().nullable(),
  para_revisar: z.boolean(),
  revisado_at: Fecha.nullable(),
  mp_pago_tardio: z.boolean(),
  reactivable: z.boolean(),
  emails_estado: z.array(z.string()),
});
export type PedidoDetalle = z.infer<typeof PedidoDetalleSchema>;

export const ItemDetalleSchema = z.object({
  id: z.uuid(),
  nombre: z.string(),
  talle: z.string(),
  color: z.string(),
  sku: z.string(),
  precio_unitario: Entero,
  cantidad: Entero,
  subtotal: Entero,
  variant_id: z.uuid().nullable(),
  product_id: z.uuid().nullable(),
  disponible: Entero.nullable(),
  archivada: z.boolean(),
});
export type ItemDetalle = z.infer<typeof ItemDetalleSchema>;

export const EventoPedidoSchema = z.object({
  id: Entero,
  estado: z.enum(ESTADOS_PEDIDO),
  nota: z.string().nullable(),
  actor: z.enum(['sistema', 'admin', 'mp', 'cliente']),
  created_at: Fecha,
});
export type EventoPedido = z.infer<typeof EventoPedidoSchema>;

export const DetalleSchema = z.object({
  generado_at: Fecha,
  pedido: PedidoDetalleSchema,
  items: z.array(ItemDetalleSchema),
  eventos: z.array(EventoPedidoSchema),
  comprobantes: z.array(z.object({ indice: Entero, extension: z.string().nullable(), vigente: z.boolean() })),
  alertas: z.array(z.object({ nota: z.string(), created_at: Fecha, vigente: z.boolean() })),
});
export type Detalle = z.infer<typeof DetalleSchema>;

export const ETIQUETA_ACTOR: Readonly<Record<EventoPedido['actor'], string>> = {
  sistema: 'Automático',
  admin: 'Vos',
  mp: 'Mercado Pago',
  cliente: 'La clienta',
};

// ---------------------------------------------------------------------------
// Acciones (botones del detalle)
// ---------------------------------------------------------------------------
export const ACCIONES_PEDIDO = ['pagado', 'preparando', 'enviado', 'entregado', 'cancelar', 'reactivar'] as const;
export type AccionPedido = (typeof ACCIONES_PEDIDO)[number];

export interface OpcionAccion {
  accion: AccionPedido;
  /** Texto del botón. */
  etiqueta: string;
  /** Qué va a pasar (se muestra en la confirmación). */
  explicacion: string;
  /** Texto del botón que confirma. */
  confirmar: string;
  peligro: boolean;
  nota: 'opcional' | 'obligatoria';
  /** Pide el número de seguimiento (envío por agencia). */
  seguimiento: boolean;
}

type DatosAcciones = Pick<PedidoDetalle, 'estado' | 'metodo_pago' | 'metodo_envio' | 'mp_pago_tardio' | 'reactivable' | 'total' | 'agencia'>;

/**
 * Los botones según el estado (la base vuelve a validar cada transición):
 *   pendiente_pago → Marcar como pagado (transferencia / efectivo; Mercado Pago solo con pago tardío) · Cancelar
 *   pagado → Preparando · Cancelar (con explicación: la plata se devuelve a mano)
 *   preparando → Enviado (o "Listo para retirar") · Cancelar (con explicación)
 *   enviado → Entregado
 *   cancelado → Reactivar (vencido o pago tardío de Mercado Pago)
 */
export function accionesDisponibles(p: DatosAcciones): OpcionAccion[] {
  const total = formatearPrecio(p.total);
  const retiro = p.metodo_envio === 'retiro_salinas';
  const cancelarPagado: OpcionAccion = {
    accion: 'cancelar',
    etiqueta: 'Cancelar',
    explicacion: `El pedido se cancela y las prendas vuelven al stock. La plata (${total}) NO se devuelve sola: ${
      p.metodo_pago === 'mercadopago' ? 'devolvela desde Mercado Pago' : 'devolvésela vos'
    } y después marcá el pedido como revisado.`,
    confirmar: 'Sí, cancelar el pedido',
    peligro: true,
    nota: 'obligatoria',
    seguimiento: false,
  };
  switch (p.estado) {
    case 'pendiente_pago': {
      const opciones: OpcionAccion[] = [];
      if (p.metodo_pago !== 'mercadopago' || p.mp_pago_tardio) {
        opciones.push({
          accion: 'pagado',
          etiqueta: 'Marcar como pagado',
          explicacion: `Confirmás que recibiste ${total}${p.metodo_pago === 'transferencia' ? ' en la cuenta' : ''}. El stock se descuenta y el pedido pasa a «Para preparar».`,
          confirmar: 'Sí, ya lo cobré',
          peligro: false,
          nota: 'opcional',
          seguimiento: false,
        });
      }
      opciones.push({
        accion: 'cancelar',
        etiqueta: 'Cancelar',
        explicacion:
          p.metodo_pago === 'mercadopago'
            ? 'El pedido se cancela y las prendas vuelven a estar disponibles. Si la clienta igual paga con Mercado Pago, te va a aparecer «para revisar».'
            : 'El pedido se cancela y las prendas vuelven a estar disponibles.',
        confirmar: 'Sí, cancelar el pedido',
        peligro: true,
        nota: 'opcional',
        seguimiento: false,
      });
      return opciones;
    }
    case 'pagado':
      return [
        {
          accion: 'preparando',
          etiqueta: 'Preparando',
          explicacion: 'Lo marcás como «en preparación».',
          confirmar: 'Sí, lo estoy preparando',
          peligro: false,
          nota: 'opcional',
          seguimiento: false,
        },
        cancelarPagado,
      ];
    case 'preparando':
      return [
        retiro
          ? {
              accion: 'enviado',
              etiqueta: 'Listo para retirar',
              explicacion: 'El pedido ya está listo para que lo retire en Salinas.',
              confirmar: 'Sí, está listo',
              peligro: false,
              nota: 'opcional',
              seguimiento: false,
            }
          : {
              accion: 'enviado',
              etiqueta: 'Enviado',
              explicacion:
                p.metodo_envio === 'agencia_interior'
                  ? `Lo despachaste${p.agencia ? ` por ${p.agencia}` : ''}. Si tenés el número de seguimiento, cargalo para pasárselo a la clienta.`
                  : 'Salió para la entrega en Montevideo.',
              confirmar: 'Sí, ya salió',
              peligro: false,
              nota: 'opcional',
              seguimiento: p.metodo_envio === 'agencia_interior',
            },
        cancelarPagado,
      ];
    case 'enviado':
      return [
        {
          accion: 'entregado',
          etiqueta: 'Entregado',
          explicacion: 'La clienta ya lo recibió.',
          confirmar: 'Sí, lo recibió',
          peligro: false,
          nota: 'opcional',
          seguimiento: false,
        },
      ];
    case 'cancelado':
      if (!p.reactivable) return [];
      return [
        p.mp_pago_tardio
          ? {
              accion: 'reactivar',
              etiqueta: 'Reactivar',
              explicacion: `Mercado Pago ya acreditó ${total}. Si hay stock, el pedido se reactiva y queda pagado («Para preparar»).`,
              confirmar: 'Sí, reactivar y marcar pagado',
              peligro: false,
              nota: 'opcional',
              seguimiento: false,
            }
          : {
              accion: 'reactivar',
              etiqueta: 'Reactivar',
              explicacion: 'Se venció la reserva. Si todavía hay stock, el pedido vuelve a «Pendiente de pago» con un plazo nuevo (después lo marcás como pagado).',
              confirmar: 'Sí, reactivar',
              peligro: false,
              nota: 'opcional',
              seguimiento: false,
            },
      ];
    default:
      return [];
  }
}

// ---------------------------------------------------------------------------
// Entradas de las APIs (formularios)
// ---------------------------------------------------------------------------
const NumeroPedido = z
  .string()
  .max(20)
  .transform((t, ctx) => {
    const n = parsearNumeroPedido(t);
    if (n === null) {
      ctx.addIssue({ code: 'custom', message: 'Número de pedido inválido.' });
      return z.NEVER;
    }
    return n;
  });
const TextoOpcional = (max: number, mensaje: string) =>
  z
    .string()
    .max(max * 4)
    .optional()
    .transform((t) => (t ?? '').trim())
    .refine((t) => t.length <= max, mensaje);

export const CambioEstadoEntradaSchema = z.object({
  numero: NumeroPedido,
  accion: z.enum(ACCIONES_PEDIDO),
  desde: z.enum(ESTADOS_PEDIDO),
  nota: TextoOpcional(300, 'La nota puede tener hasta 300 caracteres.'),
  seguimiento: TextoOpcional(60, 'El número de seguimiento puede tener hasta 60 caracteres.'),
});
export type CambioEstadoEntrada = z.output<typeof CambioEstadoEntradaSchema>;

export const NotaEntradaSchema = z.object({
  numero: NumeroPedido,
  nota: TextoOpcional(2000, 'La nota puede tener hasta 2000 caracteres.'),
});

export const RevisadoEntradaSchema = z.object({
  numero: NumeroPedido,
  nota: TextoOpcional(300, 'La nota puede tener hasta 300 caracteres.'),
});

export const ComprobanteEntradaSchema = z.object({
  numero: NumeroPedido,
  n: z.coerce.number().int().min(1).max(10),
});

export const CambioEstadoSalidaSchema = z.union([
  z.object({
    ok: z.literal(true),
    cambiado: z.boolean(),
    numero: Entero,
    estado: z.enum(ESTADOS_PEDIDO),
    email: z
      .union([
        z.object({ para: z.string(), tipo: z.enum(['pagado', 'enviado']), alerta_cuota: z.boolean() }),
        z.object({ omitido: z.string() }),
      ])
      .nullable(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.enum(['no_encontrado', 'cambio', 'transicion', 'mercadopago', 'falta_nota', 'no_reactivable', 'sin_stock']),
    mensaje: z.string(),
  }),
]);
export type CambioEstadoSalida = z.infer<typeof CambioEstadoSalidaSchema>;

export const ResultadoSimpleSchema = z.union([
  z.object({ ok: z.literal(true), cambiado: z.boolean() }),
  z.object({ ok: z.literal(false), error: z.literal('no_encontrado'), mensaje: z.string() }),
]);

/** Código de aviso (toast, ?aviso=) después de cambiar el estado. Ver AVISOS en formularios.ts. */
export function avisoDeCambio(accion: AccionPedido, r: CambioEstadoSalida, desde: EstadoPedido): string {
  if (!r.ok) return `pedido-${r.error.replaceAll('_', '-')}`;
  if (!r.cambiado) return 'pedido-sin-cambios';
  if (accion === 'cancelar') return desde === 'pendiente_pago' ? 'pedido-cancelado' : 'pedido-cancelado-reembolsar';
  if (accion === 'reactivar') return r.estado === 'pagado' ? 'pedido-reactivado-pagado' : 'pedido-reactivado';
  return `pedido-${accion}`;
}

/** /admin/pedidos/SG-000123 (con ?aviso= si hay). */
export function urlDetalle(numero: number, aviso?: string): string {
  return `/admin/pedidos/${formatearNumeroPedido(numero)}${aviso ? `?aviso=${encodeURIComponent(aviso)}` : ''}`;
}

/** /api/admin/pedidos/comprobante?numero=SG-000123&n=1 (redirige a la URL firmada). */
export function urlComprobante(numero: number, indice: number): string {
  return `/api/admin/pedidos/comprobante?numero=${formatearNumeroPedido(numero)}&n=${String(indice)}`;
}

// ---------------------------------------------------------------------------
// WhatsApp a la clienta (wa.me con el mensaje precargado; lo manda la admin desde su teléfono)
// ---------------------------------------------------------------------------
type DatosWhatsApp = Pick<PedidoDetalle, 'nombre' | 'telefono' | 'numero' | 'estado' | 'metodo_envio' | 'agencia' | 'seguimiento' | 'paid_at'>;

/** Primer nombre para el saludo ("Ana Pérez" → "Ana"). */
export function primerNombre(nombre: string): string {
  return nombre.trim().split(/\s+/)[0] ?? '';
}

/** Mensaje según el estado. Solo datos de ESTE pedido. */
export function mensajeWhatsApp(p: DatosWhatsApp): string {
  const nombre = primerNombre(p.nombre);
  const hola = nombre ? `¡Hola, ${nombre}!` : '¡Hola!';
  const numero = formatearNumeroPedido(p.numero);
  const corazon = brand.emoji;
  switch (p.estado) {
    case 'pendiente_pago':
      return `${hola} Te escribimos de ${brand.nombre} por tu pedido ${numero}, que está esperando el pago.`;
    case 'pagado':
      return `${hola} Recibimos tu pago del pedido ${numero} ${corazon} En breve lo empezamos a preparar.`;
    case 'preparando':
      return `${hola} Estamos preparando tu pedido ${numero} ${corazon} Te avisamos apenas esté listo.`;
    case 'enviado': {
      if (p.metodo_envio === 'retiro_salinas') {
        return `${hola} Tu pedido ${numero} ya está listo para retirar en Salinas ${corazon} Avisanos qué día y horario te queda bien.`;
      }
      const seguimiento = p.seguimiento ? ` El número de seguimiento es ${p.seguimiento}.` : '';
      if (p.metodo_envio === 'agencia_interior') {
        return `${hola} Ya enviamos tu pedido ${numero}${p.agencia ? ` por ${p.agencia}` : ''} ${corazon}${seguimiento}`;
      }
      return `${hola} Tu pedido ${numero} ya salió para entregártelo en Montevideo ${corazon}${seguimiento}`;
    }
    case 'entregado':
      return `${hola} Gracias por tu compra ${corazon} Esperamos que disfrutes tu pedido ${numero}.`;
    case 'cancelado':
      return `${hola} Te escribimos por tu pedido ${numero}: quedó cancelado.${
        p.paid_at ? ' Ya estamos gestionando la devolución del dinero.' : ''
      } Si tenés dudas, respondé este mensaje.`;
  }
}

/** https://wa.me/<E.164 sin +>?text=… o null si el teléfono no sirve. */
export function urlWhatsAppClienta(p: DatosWhatsApp): string | null {
  const telefono = p.telefono.replace(/\D/g, '');
  if (!/^\d{8,15}$/.test(telefono)) return null;
  return `https://wa.me/${telefono}?text=${encodeURIComponent(mensajeWhatsApp(p))}`;
}

// ---------------------------------------------------------------------------
// Reserva (pedidos pendientes)
// ---------------------------------------------------------------------------
export const HORAS_RESERVA_POR_VENCER = 6;

export type EstadoReserva = { tipo: 'vencida' } | { tipo: 'por_vencer'; minutos: number } | { tipo: 'vigente'; minutos: number };

/** ¿Venció (y el cron todavía no la liberó), está por vencer (menos de 6 h) o sigue vigente? */
export function estadoReserva(venceAt: string | null, ahora: Date, horasAviso = HORAS_RESERVA_POR_VENCER): EstadoReserva | null {
  if (!venceAt) return null;
  const minutos = Math.floor((new Date(venceAt).getTime() - ahora.getTime()) / 60_000);
  if (Number.isNaN(minutos)) return null;
  if (minutos < 0) return { tipo: 'vencida' };
  return minutos < horasAviso * 60 ? { tipo: 'por_vencer', minutos } : { tipo: 'vigente', minutos };
}

/** "en 45 min", "en 3 h", "en 2 días". */
export function textoFaltan(minutos: number): string {
  if (minutos < 60) return `en ${String(Math.max(minutos, 1))} min`;
  const horas = Math.floor(minutos / 60);
  if (horas < 48) return `en ${String(horas)} h`;
  return `en ${String(Math.floor(horas / 24))} días`;
}

// ---------------------------------------------------------------------------
// Errores de la base
// ---------------------------------------------------------------------------
/** 42501 → 'prohibido' (403); 22023 → 'datos-invalidos'; el resto (caída, timeout) → 'pedido-error'. */
export function avisoDeErrorRpc(error: { code?: string | undefined }): { status: 403 | 422 | 503; aviso: string } {
  if (error.code === '42501') return { status: 403, aviso: 'prohibido' };
  if (error.code === '22023') return { status: 422, aviso: 'datos-invalidos' };
  return { status: 503, aviso: 'pedido-error' };
}
