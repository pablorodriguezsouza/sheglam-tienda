/**
 * Acceso a la base para el checkout: un método por cada función SQL de
 * supabase/migrations/20261116000001_pedidos.sql (más subir y borrar comprobantes en Storage).
 *
 * Lo que vuelve de la base también se valida con Zod: si la base y el código se desincronizan,
 * falla rápido y claro en lugar de calcular con datos raros.
 */
import { z } from 'zod';
import {
  ConfigEnviosSchema,
  METODOS_ENVIO,
  METODOS_PAGO,
  type CuponTotales,
  type MetodoEnvio,
  type MetodoPago,
  type PedidoCliente,
} from '../checkout/contrato';
import type { ResumenOrderMp } from '../mercadopago/api';

// ---------------------------------------------------------------------------
// Formas que devuelven las funciones SQL
// ---------------------------------------------------------------------------
const uuid = z.uuid();

export const VarianteCheckoutSchema = z.object({
  varianteId: uuid,
  productoId: uuid,
  nombre: z.string(),
  talle: z.string(),
  color: z.string(),
  sku: z.string(),
  precioLista: z.number().int().positive(),
  disponible: z.number().int().nonnegative(),
  publicado: z.boolean(),
  /** Categoría del producto y sus ancestras activas. */
  categoriaIds: z.array(uuid),
  coleccionIds: z.array(uuid),
});
export type VarianteCheckout = z.infer<typeof VarianteCheckoutSchema>;

export const PromoTotalesSchema = z.object({
  id: uuid,
  nombre: z.string(),
  tipo: z.enum(['n_por_precio', 'porcentaje']),
  cantidad: z.number().int().nullable(),
  precio: z.number().int().nullable(),
  porcentaje: z.number().nullable(),
  prioridad: z.number().int(),
  aplica_descuento_metodo: z.boolean(),
  productos: z.array(uuid),
  categorias: z.array(uuid),
  colecciones: z.array(uuid),
});

export const CuponTotalesSchema = z.object({
  codigo: z.string(),
  tipo: z.enum(['porcentaje', 'monto_fijo', 'envio_gratis']),
  valor: z.number().int(),
  minimo_compra: z.number().int().nonnegative(),
  combinable_con_promos: z.boolean(),
});

export const ConfigPreciosSchema = z.object({
  mp_comision_pct: z.number(),
  mp_cuotas_sin_interes_pct: z.number(),
  iva_pct: z.number(),
  cuotas_sin_interes_max: z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(9), z.literal(12)]),
  descuento_transferencia_pct_override: z.number().nullable(),
  descuento_efectivo_pct: z.number().nullable(),
});

export const DatosCheckoutSchema = z.object({
  /** Solo las variantes que existen (las que no, directamente no vienen). */
  variantes: z.array(VarianteCheckoutSchema),
  promos: z.array(PromoTotalesSchema),
  cupon: CuponTotalesSchema.nullable(),
  /** Por qué el cupón pedido no se puede usar (null si no se pidió o si es válido). */
  cupon_motivo: z.string().nullable(),
  config: ConfigPreciosSchema,
  envios: ConfigEnviosSchema,
  envio_gratis_umbral: z.number().int().nullable(),
  horas_reserva_transferencia_inicial: z.number().int().positive(),
  horas_reserva_con_comprobante: z.number().int().positive(),
  horas_reserva_efectivo: z.number().int().positive(),
  efectivo_metodos_envio: z.array(z.enum(METODOS_ENVIO)),
  whatsapp: z.string().nullable(),
});
export type DatosCheckout = z.infer<typeof DatosCheckoutSchema>;

export const ResultadoCrearPedidoSchema = z.union([
  z.object({
    ok: z.literal(true),
    id: uuid,
    numero: z.number().int().positive(),
    total: z.number().int().nonnegative(),
    /** true: la clave de idempotencia ya tenía este mismo pedido (no se creó nada). */
    repetido: z.boolean(),
    /** true: el email o el teléfono ya tenían muchos pendientes (queda para revisar, con reserva corta). */
    revisar: z.boolean(),
    /** true: muchos pendientes desde la misma red amplia (/56, /48, /24): reserva corta y para revisar. */
    red_compartida: z.boolean(),
  }),
  z.object({ ok: z.literal(false), error: z.literal('idempotencia') }),
  /**
   * nivel: índice en ip_niveles del bloque que se pasó del tope (0 = el más específico).
   * motivo 'ip': pendientes sin comprobante; 'ip_total': todos los pendientes (con o sin comprobante).
   */
  z.object({
    ok: z.literal(false),
    error: z.literal('pendientes'),
    motivo: z.enum(['ip', 'ip_total']),
    nivel: z.number().int(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.literal('stock'),
    variantes: z.array(z.object({ varianteId: uuid, disponible: z.number().int().nonnegative() })),
    /** Solo si el talle está retenido por pedidos pendientes (settings.tope_reserva_pendientes_pct). */
    motivo: z.literal('reservado_pendientes').optional(),
  }),
  z.object({
    ok: z.literal(false),
    error: z.literal('precio'),
    variantes: z.array(z.object({ varianteId: uuid, precioLista: z.number().int() })),
  }),
  z.object({ ok: z.literal(false), error: z.literal('cupon'), motivo: z.string() }),
]);
export type ResultadoCrearPedido = z.infer<typeof ResultadoCrearPedidoSchema>;

/** Pedido ya creado con una clave de idempotencia (pedido_idempotente). */
export const PedidoIdempotenteSchema = z.object({
  id: uuid,
  numero: z.number().int().positive(),
  solicitud_hash: z.string().nullable(),
  total: z.number().int().nonnegative(),
  metodo_pago: z.enum(METODOS_PAGO),
});
export type PedidoIdempotente = z.infer<typeof PedidoIdempotenteSchema>;

export const ResultadoRegistrarComprobanteSchema = z.union([
  /**
   * cantidad: comprobantes guardados (los anteriores se conservan; el vigente es el último).
   * reservaVenceAt: el vencimiento de la reserva después de la subida (solo la PRIMERA la extiende:
   * settings.horas_reserva_con_comprobante desde la subida, con techo; `extendida` dice si fue esta).
   * total y revisar (orders.para_revisar): para el aviso a la admin.
   */
  z.object({
    ok: z.literal(true),
    cantidad: z.number().int().positive(),
    reservaVenceAt: z.string().nullable(),
    extendida: z.boolean(),
    total: z.number().int().nonnegative(),
    revisar: z.boolean(),
  }),
  /** 'bytes': el archivo no entra en el presupuesto del día de la conexión (no se registró ni se descontó). */
  z.object({ ok: z.literal(false), error: z.enum(['invalido', 'no_encontrado', 'estado', 'limite', 'bytes']) }),
]);
export type ResultadoRegistrarComprobante = z.infer<typeof ResultadoRegistrarComprobanteSchema>;

/** Presupuesto de bytes que registrar_comprobante descuenta (atómico) si el comprobante queda registrado. */
export interface BytesComprobante {
  /** HMAC de la conexión individual (/64 o /32). */
  clave: string;
  bytes: number;
  maxBytes: number;
}

export const ResultadoCancelarPedidoSchema = z.union([
  z.object({ ok: z.literal(true) }),
  z.object({ ok: z.literal(false), error: z.literal('no_encontrado') }),
  /** Ya no está pendiente de pago (o es de Mercado Pago): no se puede cancelar desde el link. */
  z.object({ ok: z.literal(false), error: z.literal('estado'), estado: z.string() }),
]);
export type ResultadoCancelarPedido = z.infer<typeof ResultadoCancelarPedidoSchema>;

export const ESTADOS_PEDIDO = ['pendiente_pago', 'pagado', 'preparando', 'enviado', 'entregado', 'cancelado'] as const;
/** Estados en los que el pedido ya está pago. */
export const ESTADOS_PAGADOS: ReadonlySet<string> = new Set(['pagado', 'preparando', 'enviado', 'entregado']);

export const PedidoClienteSchema = z.object({
  numero: z.string(),
  estado: z.enum(ESTADOS_PEDIDO),
  creadoAt: z.string(),
  reservaVenceAt: z.string().nullable(),
  metodoPago: z.enum(METODOS_PAGO),
  metodoEnvio: z.enum(METODOS_ENVIO),
  nombre: z.string(),
  items: z.array(
    z.object({
      nombre: z.string(),
      talle: z.string(),
      color: z.string(),
      cantidad: z.number().int(),
      precioUnitario: z.number().int(),
      subtotal: z.number().int(),
    }),
  ),
  subtotal: z.number().int(),
  descuentoPromos: z.number().int(),
  descuentoCupon: z.number().int(),
  descuentoMetodoPago: z.number().int(),
  costoEnvio: z.number().int(),
  total: z.number().int(),
  datosBancarios: z
    .object({ banco: z.string(), titular: z.string(), tipo_cuenta: z.string(), numero: z.string(), moneda: z.string() })
    .nullable(),
  comprobanteCargado: z.boolean(),
  comprobantesRestantes: z.number().int().nonnegative(),
  horasReservaConComprobante: z.number().int().positive(),
  whatsapp: z.string().nullable(),
}) satisfies z.ZodType<PedidoCliente>;

export const ResultadoValidarCuponSchema = z.union([
  z.object({ ok: z.literal(true), cupon: CuponTotalesSchema }),
  z.object({ ok: z.literal(false), motivo: z.string() }),
  /** El contador global de validaciones fallidas pasó su tope: se corta todo (alerta). */
  z.object({ ok: z.literal(false), error: z.literal('limite_global') }),
]);
export type ResultadoValidarCupon = z.infer<typeof ResultadoValidarCuponSchema>;

export const ResultadoRegistrarEmailSchema = z.union([
  /** alerta_cuota: este email llegó al 80 % de la cuota diaria (settings.max_emails_dia): una vez por día. */
  z.object({ ok: z.literal(true), alerta_cuota: z.boolean() }),
  z.object({
    ok: z.literal(false),
    /** 'cuota_dia': se llegó a settings.max_emails_dia (la confirmación no es crítica: se omite). */
    motivo: z.enum(['no_encontrado', 'ya_enviado', 'destinatario', 'destinatario_dia', 'ip', 'global', 'cuota_dia']),
  }),
]);
export type ResultadoRegistrarEmail = z.infer<typeof ResultadoRegistrarEmailSchema>;

/** Presupuestos del email de confirmación (src/lib/checkout/limites.ts). */
export interface TopesEmail {
  intervaloSegundos: number;
  maxPorDestinatarioDia: number;
  maxPorIpHora: number;
  maxGlobalHora: number;
}

/**
 * registrar_aviso_admin: a quién avisar (y qué avisos se omitieron desde el último: cuántos y, de los que
 * tenían pedido, sus números, hasta 50), o por qué no.
 */
export const ResultadoAvisoAdminSchema = z.union([
  z.object({
    ok: z.literal(true),
    email: z.string().min(3),
    omitidos: z.number().int().nonnegative(),
    omitidos_numeros: z.array(z.number().int().positive()),
    /** Este aviso llegó al 80 % de la cuota diaria de emails (una vez por día). */
    alerta_cuota: z.boolean(),
  }),
  z.object({ ok: z.literal(false), motivo: z.enum(['sin_email', 'presupuesto', 'cuota_dia']) }),
]);
export type ResultadoAvisoAdmin = z.infer<typeof ResultadoAvisoAdminSchema>;

/** consultar_bytes_comprobante (solo mira): ok si entra en el presupuesto del día (o, con 0 bytes, si queda algo). */
export const ResultadoBytesComprobanteSchema = z.object({ ok: z.boolean(), usados: z.number().int().nonnegative() });
export type ResultadoBytesComprobante = z.infer<typeof ResultadoBytesComprobanteSchema>;

// ---------------------------------------------------------------------------
// Mercado Pago (20261117000001_mercadopago.sql)
// ---------------------------------------------------------------------------
const estadoPedido = z.enum(ESTADOS_PEDIDO);
const idOrderMp = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** pedido_mp: lo que hace falta para crear (o devolver) la order de un pedido. */
export const PedidoMpSchema = z.object({
  id: uuid,
  numero: z.number().int().positive(),
  estado: estadoPedido,
  metodo_pago: z.enum(METODOS_PAGO),
  total: z.number().int().nonnegative(),
  reserva_vence_at: z.string().nullable(),
  /** reserva_vence_at − created_at, en minutos (la order vence a la par). */
  vigencia_minutos: z.number().int().nonnegative(),
  cuotas_max: z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(9), z.literal(12)]),
  mp_order_id: idOrderMp.nullable(),
  mp_checkout_url: z.string().nullable(),
  mp_estado: z.string().nullable(),
});
export type PedidoMp = z.infer<typeof PedidoMpSchema>;

/** pedido_pago_cliente: la página de vuelta (/pago/resultado), solo con el token del pedido. */
export const PedidoPagoClienteSchema = PedidoMpSchema.omit({ vigencia_minutos: true, cuotas_max: true }).extend({
  mp_estado_detalle: z.string().nullable(),
  mp_sincronizado_at: z.string().nullable(),
});
export type PedidoPagoCliente = z.infer<typeof PedidoPagoClienteSchema>;

export const ResultadoRegistrarOrderMpSchema = z.union([
  z.object({ ok: z.literal(true), mp_order_id: idOrderMp, checkout_url: z.string() }),
  z.object({ ok: z.literal(false), error: z.enum(['no_encontrado', 'metodo']) }),
  z.object({ ok: z.literal(false), error: z.literal('estado'), estado: estadoPedido }),
  z.object({ ok: z.literal(false), error: z.literal('distinta'), mp_order_id: idOrderMp, checkout_url: z.string().nullable() }),
]);
export type ResultadoRegistrarOrderMp = z.infer<typeof ResultadoRegistrarOrderMpSchema>;

export const ACCIONES_ORDER_MP = [
  'pagado',
  'pagado_tardio',
  'ya_pagado',
  'monto_no_coincide',
  'pago_sin_stock',
  'pago_cancelado',
  'reembolso',
  'contracargo',
  'revisar',
  'cancelado',
  'vencido',
  'en_proceso',
  'sin_cambios',
] as const;
export type AccionOrderMp = (typeof ACCIONES_ORDER_MP)[number];

export const ResultadoAplicarOrderMpSchema = z.union([
  z.object({
    ok: z.literal(true),
    accion: z.enum(ACCIONES_ORDER_MP),
    /** Primera vez que se ve esta order con este estado (las alertas salen solo con nuevo). */
    nuevo: z.boolean(),
    numero: z.number().int().positive(),
    estado: estadoPedido,
    total: z.number().int().nonnegative(),
    variantes: z.array(z.unknown()).optional(),
  }),
  z.object({ ok: z.literal(false), error: z.literal('no_encontrado') }),
  z.object({ ok: z.literal(false), error: z.enum(['metodo', 'referencia']), numero: z.number().int().positive() }),
  z.object({ ok: z.literal(false), error: z.literal('order_distinta'), numero: z.number().int().positive(), alerta: z.boolean() }),
]);
export type ResultadoAplicarOrderMp = z.infer<typeof ResultadoAplicarOrderMpSchema>;

export const ResultadoRegistrarEmailPagoSchema = z.union([
  z.object({ ok: z.literal(true), email: z.string().min(3), alerta_cuota: z.boolean() }),
  z.object({ ok: z.literal(false), motivo: z.enum(['no_encontrado', 'estado', 'ya_enviado', 'cuota_dia']) }),
]);
export type ResultadoRegistrarEmailPago = z.infer<typeof ResultadoRegistrarEmailPagoSchema>;

export const PedidosMpParaReconciliarSchema = z.array(
  z.object({ id: uuid, numero: z.number().int().positive(), mp_order_id: idOrderMp.nullable() }),
);
export type PedidoMpParaReconciliar = z.infer<typeof PedidosMpParaReconciliarSchema>[number];

/** Resumen de la order (src/lib/mercadopago/api.ts → resumirOrder) que se le pasa a aplicar_order_mp. */
export type ResumenOrderParaBase = ResumenOrderMp;

/** registrar_cupon_fallido: si la conexión o el contador global de cupones fallidos se pasaron. */
export const ResultadoCuponFallidoSchema = z.object({ conexion_superada: z.boolean(), global_superado: z.boolean() });
export type ResultadoCuponFallido = z.infer<typeof ResultadoCuponFallidoSchema>;

// ---------------------------------------------------------------------------
// Lo que se manda a crear_pedido (claves = columnas de orders, por eso snake_case)
// ---------------------------------------------------------------------------
export interface PedidoNuevo {
  email: string;
  nombre: string;
  /** E.164 sin "+" (59899123456). */
  telefono: string;
  /** Solo dígitos, o null. */
  cedula: string | null;
  departamento: string | null;
  localidad: string | null;
  direccion: string | null;
  notas_cliente: string | null;
  metodo_envio: MetodoEnvio;
  agencia: string | null;
  metodo_pago: MetodoPago;
  subtotal: number;
  descuento_promos: number;
  descuento_cupon: number;
  descuento_metodo_pago: number;
  costo_envio: number;
  total: number;
  /** Código del cupón aplicado (null si no hay o no se aplicó). */
  cupon_codigo: string | null;
  /** Condiciones del cupón con las que se calculó: si cambiaron, crear_pedido pide recalcular. */
  cupon: CuponTotales | null;
  /** Auditoría: config, promos, cupón y totales usados. */
  precios_snapshot: Record<string, unknown>;
  /** SHA-256 (hex) del token de consulta. El token en sí nunca se guarda. */
  token_consulta_hash: string;
  /** HMAC (hex) de la clave de idempotencia que mandó el navegador. */
  clave_idempotencia_hash: string;
  /** SHA-256 (hex) de la solicitud normalizada (misma clave con otro contenido → conflicto). */
  solicitud_hash: string;
  /**
   * Límite de pedidos pendientes por conexión: un HMAC (hex) por nivel de la IP (IPv6 /64, /56, /48;
   * IPv4 /32, /24), del más específico al menos, con su tope y si rechaza (la conexión individual) o
   * solo acorta la reserva (redes amplias): NIVELES_IP. Al menos uno. `max_total`: tope de TODOS los
   * pendientes de ese nivel, con o sin comprobante (la conexión individual rechaza; una red amplia degrada).
   */
  ip_niveles: { hash: string; max: number; rechaza: boolean; max_total: number }[];
}

export interface ItemPedidoNuevo {
  variante_id: string;
  cantidad: number;
  /** precio_lista con el que calculó el servidor (crear_pedido verifica que siga igual). */
  precio_unitario: number;
}

// ---------------------------------------------------------------------------
// Interfaz
// ---------------------------------------------------------------------------
export interface LimiteTasa {
  clave: string;
  max: number;
  ventanaSegundos: number;
  /**
   * Red compartida (IPv6 /56, /48; IPv4 /24) o contador global: si ya está bloqueado, limitar_tasas no le
   * suma (suma en la conexión individual de quien insiste). Sin esto (o false): la conexión individual.
   */
  amplio?: boolean;
}

export interface RepositorioPedidos {
  datosCheckout(variantes: readonly string[], cupon: string | null): Promise<DatosCheckout>;
  /** El pedido creado con esa clave de idempotencia (HMAC hex), o null. */
  pedidoIdempotente(claveHash: string): Promise<PedidoIdempotente | null>;
  crearPedido(pedido: PedidoNuevo, items: readonly ItemPedidoNuevo[]): Promise<ResultadoCrearPedido>;
  pedidoCliente(numero: number, tokenHash: string): Promise<PedidoCliente | null>;
  /**
   * Registra el comprobante (ya subido) y, si viene `bytes`, descuenta su tamaño del presupuesto del día de la
   * conexión en la MISMA transacción (bajo el lock del pedido): si no entra, ok:false 'bytes' sin registrar.
   */
  registrarComprobante(
    numero: number,
    tokenHash: string,
    path: string,
    bytes?: BytesComprobante | null,
  ): Promise<ResultadoRegistrarComprobante>;
  /** "¿No hiciste este pedido?": libera la reserva (actor 'cliente') si sigue pendiente de pago. */
  cancelarPedidoCliente(numero: number, tokenHash: string): Promise<ResultadoCancelarPedido>;
  /**
   * ¿Se puede mandar el email de confirmación de este pedido? (si sí, lo deja registrado): no se mandó
   * antes, el último a ese destinatario (normalizado) fue hace más de `intervaloSegundos` y no se pasaron
   * los presupuestos de la última hora por conexión y global.
   */
  registrarEmailPedido(orderId: string, topes: TopesEmail): Promise<ResultadoRegistrarEmail>;
  /** 0 si está permitido; si no, segundos para reintentar (ventana deslizante). Cuenta siempre. */
  limitarTasa(clave: string, max: number, ventanaSegundos: number): Promise<number>;
  /**
   * Varios límites en un solo viaje, EN ORDEN (del nivel más específico al menos): corta en el primero
   * que esté bloqueado, sin contar ni crear los siguientes (y si es `amplio`, sin sumarle: suma en la
   * conexión individual). 0 = permitido; si no, segundos para reintentar.
   */
  limitarTasas(limites: readonly LimiteTasa[]): Promise<number>;
  /** Como limitarTasa pero SIN contar: 0 si una llamada más entraría; si no, segundos para reintentar. */
  consultarTasa(clave: string, max: number, ventanaSegundos: number): Promise<number>;
  /**
   * El checkout recibió un cupón que no sirve: suma en el contador de la conexión (`clave`) y en el global de
   * fallidas (`maxGlobalHora` por hora), sin cortar nada; dice si alguno se pasó.
   */
  registrarCuponFallido(
    clave: string,
    max: number,
    ventanaSegundos: number,
    maxGlobalHora: number,
  ): Promise<ResultadoCuponFallido>;
  /** Vista previa; `maxFallidosHora`: tope global de validaciones fallidas por hora. */
  validarCupon(codigo: string, maxFallidosHora: number): Promise<ResultadoValidarCupon>;
  /**
   * ¿Se puede mandar ya un aviso de este tipo a la admin? (settings.email_avisos_admin, un presupuesto de
   * `maxHora` por hora y la cuota diaria de emails; los que no entran se cuentan, con el número de pedido si
   * viene, y se listan en el próximo).
   */
  registrarAvisoAdmin(tipo: string, maxHora: number, numero?: number | null): Promise<ResultadoAvisoAdmin>;
  /**
   * Presupuesto diario de bytes de comprobantes de una conexión (`clave`: HMAC). SOLO MIRA: con 0 bytes, si
   * queda algo; si no, si el archivo entra. Lo descuenta registrarComprobante.
   */
  consultarBytesComprobante(clave: string, bytes: number, maxBytes: number): Promise<ResultadoBytesComprobante>;
  /** Sube al bucket privado `comprobantes`. Falla si el path ya existe. */
  subirComprobante(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** Borra un comprobante del bucket privado (no falla si ya no existe). */
  borrarComprobante(path: string): Promise<void>;

  // --- Mercado Pago ---
  pedidoMp(orderId: string): Promise<PedidoMp | null>;
  /** Con el hash del token del pedido (el del checkout o el del email de pago); null si no coincide. */
  pedidoPagoCliente(numero: number, tokenHash: string): Promise<PedidoPagoCliente | null>;
  /** Guarda la order creada (una por pedido: si ya tenía otra, devuelve la guardada). */
  registrarOrderMp(orderId: string, mpOrderId: string, checkoutUrl: string): Promise<ResultadoRegistrarOrderMp>;
  /** Aplica el estado REAL de la order (leído con GET /v1/orders/{id}). Atómica e idempotente. */
  aplicarOrderMp(
    orderId: string,
    resumen: ResumenOrderParaBase,
    opciones?: { cancelarCreadaVencida?: boolean; graciaMinutos?: number },
  ): Promise<ResultadoAplicarOrderMp>;
  /** No se pudo crear la order: libera la reserva si el pedido sigue pendiente y SIN order guardada. */
  cancelarPedidoMpSinOrder(orderId: string): Promise<boolean>;
  /** Pedido de Mercado Pago sin order con la reserva vencida hace más de `graciaMinutos`: lo cancela. */
  expirarReservaMp(orderId: string, graciaMinutos: number): Promise<boolean>;
  pedidosMpParaReconciliar(limite: number, graciaMinutos: number): Promise<PedidoMpParaReconciliar[]>;
  /** ¿Se manda "Recibimos tu pago"? (una vez, solo pagados de Mercado Pago); guarda el hash del token del link. */
  registrarEmailPago(orderId: string, tokenHash: string): Promise<ResultadoRegistrarEmailPago>;
}

/** Error de infraestructura (base o storage). El mensaje nunca incluye datos de la clienta. */
export class ErrorRepositorio extends Error {
  constructor(
    readonly operacion: string,
    readonly codigo: string,
    mensaje: string,
  ) {
    super(`${operacion} falló (${codigo}): ${mensaje}`);
    this.name = 'ErrorRepositorio';
  }
}

export type LlamarRpc = (fn: string, args: Record<string, unknown>) => Promise<unknown>;
export interface AlmacenComprobantes {
  subir: RepositorioPedidos['subirComprobante'];
  borrar: RepositorioPedidos['borrarComprobante'];
}

const espera = z.number().int().nonnegative();

/** Arma el repositorio sobre cualquier forma de llamar a las funciones SQL (Supabase o PGlite). */
export function repositorioDesdeRpc(rpc: LlamarRpc, almacen: AlmacenComprobantes): RepositorioPedidos {
  return {
    async datosCheckout(variantes, cupon) {
      return DatosCheckoutSchema.parse(await rpc('datos_checkout', { p_variantes: [...variantes], p_cupon: cupon }));
    },
    async pedidoIdempotente(claveHash) {
      const datos = await rpc('pedido_idempotente', { p_clave_hash: claveHash });
      return datos === null ? null : PedidoIdempotenteSchema.parse(datos);
    },
    async crearPedido(pedido, items) {
      return ResultadoCrearPedidoSchema.parse(await rpc('crear_pedido', { p_pedido: pedido, p_items: [...items] }));
    },
    async pedidoCliente(numero, tokenHash) {
      const datos = await rpc('pedido_cliente', { p_numero: numero, p_token_hash: tokenHash });
      return datos === null ? null : PedidoClienteSchema.parse(datos);
    },
    async registrarComprobante(numero, tokenHash, path, bytes) {
      return ResultadoRegistrarComprobanteSchema.parse(
        await rpc('registrar_comprobante', {
          p_numero: numero,
          p_token_hash: tokenHash,
          p_path: path,
          ...(bytes ? { p_clave_bytes: bytes.clave, p_bytes: bytes.bytes, p_max_bytes: bytes.maxBytes } : {}),
        }),
      );
    },
    async cancelarPedidoCliente(numero, tokenHash) {
      return ResultadoCancelarPedidoSchema.parse(
        await rpc('cancelar_pedido_cliente', { p_numero: numero, p_token_hash: tokenHash }),
      );
    },
    async registrarEmailPedido(orderId, topes) {
      return ResultadoRegistrarEmailSchema.parse(
        await rpc('registrar_email_pedido', {
          p_order_id: orderId,
          p_intervalo_segundos: topes.intervaloSegundos,
          p_max_por_destinatario_dia: topes.maxPorDestinatarioDia,
          p_max_por_ip_hora: topes.maxPorIpHora,
          p_max_global_hora: topes.maxGlobalHora,
        }),
      );
    },
    async limitarTasa(clave, max, ventanaSegundos) {
      return espera.parse(
        await rpc('limitar_tasa', { p_clave: clave, p_max: max, p_ventana_segundos: ventanaSegundos }),
      );
    },
    async limitarTasas(limites) {
      const p_limites = limites.map((l) => ({
        clave: l.clave,
        max: l.max,
        ventana_segundos: l.ventanaSegundos,
        ...(l.amplio ? { amplio: true } : {}),
      }));
      return espera.parse(await rpc('limitar_tasas', { p_limites }));
    },
    async consultarTasa(clave, max, ventanaSegundos) {
      return espera.parse(await rpc('consultar_tasa', { p_clave: clave, p_max: max, p_ventana_segundos: ventanaSegundos }));
    },
    async registrarCuponFallido(clave, max, ventanaSegundos, maxGlobalHora) {
      return ResultadoCuponFallidoSchema.parse(
        await rpc('registrar_cupon_fallido', {
          p_clave: clave,
          p_max: max,
          p_ventana_segundos: ventanaSegundos,
          p_max_global_hora: maxGlobalHora,
        }),
      );
    },
    async validarCupon(codigo, maxFallidosHora) {
      return ResultadoValidarCuponSchema.parse(
        await rpc('validar_cupon', { p_codigo: codigo, p_max_fallidos_hora: maxFallidosHora }),
      );
    },
    async registrarAvisoAdmin(tipo, maxHora, numero) {
      return ResultadoAvisoAdminSchema.parse(
        await rpc('registrar_aviso_admin', { p_tipo: tipo, p_max_hora: maxHora, ...(numero ? { p_numero: numero } : {}) }),
      );
    },
    async consultarBytesComprobante(clave, bytes, maxBytes) {
      return ResultadoBytesComprobanteSchema.parse(
        await rpc('consultar_bytes_comprobante', { p_clave: clave, p_bytes: bytes, p_max_bytes: maxBytes }),
      );
    },
    subirComprobante: almacen.subir,
    borrarComprobante: almacen.borrar,
    async pedidoMp(orderId) {
      const datos = await rpc('pedido_mp', { p_order_id: orderId });
      return datos === null ? null : PedidoMpSchema.parse(datos);
    },
    async pedidoPagoCliente(numero, tokenHash) {
      const datos = await rpc('pedido_pago_cliente', { p_numero: numero, p_token_hash: tokenHash });
      return datos === null ? null : PedidoPagoClienteSchema.parse(datos);
    },
    async registrarOrderMp(orderId, mpOrderId, checkoutUrl) {
      return ResultadoRegistrarOrderMpSchema.parse(
        await rpc('registrar_order_mp', { p_order_id: orderId, p_mp_order_id: mpOrderId, p_checkout_url: checkoutUrl }),
      );
    },
    async aplicarOrderMp(orderId, resumen, opciones = {}) {
      return ResultadoAplicarOrderMpSchema.parse(
        await rpc('aplicar_order_mp', {
          p_order_id: orderId,
          p_mp: resumen,
          p_cancelar_creada_vencida: opciones.cancelarCreadaVencida ?? false,
          ...(opciones.graciaMinutos === undefined ? {} : { p_gracia_minutos: opciones.graciaMinutos }),
        }),
      );
    },
    async cancelarPedidoMpSinOrder(orderId) {
      return z.boolean().parse(await rpc('cancelar_pedido_mp_sin_order', { p_order_id: orderId }));
    },
    async expirarReservaMp(orderId, graciaMinutos) {
      return z.boolean().parse(await rpc('expirar_reserva_mp', { p_order_id: orderId, p_gracia_minutos: graciaMinutos }));
    },
    async pedidosMpParaReconciliar(limite, graciaMinutos) {
      return PedidosMpParaReconciliarSchema.parse(
        await rpc('pedidos_mp_para_reconciliar', { p_limite: limite, p_gracia_minutos: graciaMinutos }),
      );
    },
    async registrarEmailPago(orderId, tokenHash) {
      return ResultadoRegistrarEmailPagoSchema.parse(await rpc('registrar_email_pago', { p_order_id: orderId, p_token_hash: tokenHash }));
    },
  };
}
