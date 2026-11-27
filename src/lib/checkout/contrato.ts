/**
 * CONTRATO entre la interfaz (carrito, checkout, confirmación) y el servidor.
 * Lo que está acá no se cambia sin actualizar los dos lados.
 */
import { z } from 'zod';
import type { ConfigPrecios } from '../precios/tipos';
import { DEPARTAMENTOS } from '../validacion/uruguay';
import { MAX_UNIDADES_POR_PEDIDO, MAX_UNIDADES_POR_VARIANTE, MENSAJE_MAX_UNIDADES } from './limites';

export {
  MAX_COMPROBANTES,
  MENSAJE_CUPON_AL_CONFIRMAR,
  MAX_UNIDADES_POR_PEDIDO,
  MAX_UNIDADES_POR_VARIANTE,
  MENSAJE_MAX_UNIDADES,
} from './limites';

export const METODOS_PAGO = ['mercadopago', 'transferencia', 'efectivo'] as const;
export type MetodoPago = (typeof METODOS_PAGO)[number];
/** Métodos que se procesan en /api/checkout (Mercado Pago tiene su endpoint: /api/checkout/mercadopago). */
export const METODOS_PAGO_MANUALES = ['transferencia', 'efectivo'] as const;
export type MetodoPagoManual = (typeof METODOS_PAGO_MANUALES)[number];

export const METODOS_ENVIO = ['retiro_salinas', 'entrega_montevideo', 'agencia_interior'] as const;
export type MetodoEnvio = (typeof METODOS_ENVIO)[number];

// ---------------------------------------------------------------------------
// Configuración de envíos (settings.envios)
// ---------------------------------------------------------------------------
export const ConfigEnviosSchema = z.object({
  retiro_salinas: z
    .object({ habilitado: z.boolean(), direccion: z.string().optional(), horarios: z.string().optional(), precio: z.number().optional() })
    .optional(),
  entrega_montevideo: z
    .object({
      habilitado: z.boolean(),
      precio: z.number().int().nonnegative().nullable().optional(),
      dias: z.string().optional(),
      zonas: z.array(z.unknown()).optional(),
    })
    .optional(),
  agencia_interior: z
    .object({
      habilitado: z.boolean(),
      modo: z.enum(['paga_al_recibir', 'precio_fijo']).optional(),
      agencias: z.array(z.string()).optional(),
      precio: z.number().int().nonnegative().nullable().optional(),
    })
    .optional(),
});
export type ConfigEnvios = z.infer<typeof ConfigEnviosSchema>;

// ---------------------------------------------------------------------------
// Motor de totales (src/lib/precios/totales.ts → calcularTotales)
// ---------------------------------------------------------------------------
export interface LineaTotales {
  varianteId: string;
  productoId: string;
  /** Categoría del producto y TODAS sus ancestras. */
  categoriaIds: string[];
  coleccionIds: string[];
  precioLista: number;
  cantidad: number;
}

/** Misma forma que `Promocion` del catálogo público. */
export interface PromoTotales {
  id: string;
  nombre: string;
  tipo: 'n_por_precio' | 'porcentaje';
  cantidad: number | null;
  precio: number | null;
  porcentaje: number | null;
  prioridad: number;
  aplica_descuento_metodo: boolean;
  productos: string[];
  categorias: string[];
  colecciones: string[];
}

export interface CuponTotales {
  codigo: string;
  tipo: 'porcentaje' | 'monto_fijo' | 'envio_gratis';
  valor: number;
  minimo_compra: number;
  combinable_con_promos: boolean;
}

export interface EntradaTotales {
  lineas: LineaTotales[];
  promos: PromoTotales[];
  cupon: CuponTotales | null;
  /** costo: precio del envío elegido antes de aplicar envío gratis (0 si es retiro o "paga al recibir"). */
  envio: { metodo: MetodoEnvio; costo: number } | null;
  metodoPago: MetodoPago | null;
  config: ConfigPrecios;
  envioGratisUmbral: number | null;
}

export interface Totales {
  /** Σ precioLista × cantidad. */
  subtotal: number;
  descuentoPromos: number;
  promosAplicadas: { id: string; nombre: string; ahorro: number; unidades: number }[];
  descuentoCupon: number;
  cupon: { codigo: string; aplicado: boolean; motivo: string | null } | null;
  descuentoMetodoPago: number;
  descuentoMetodoPagoPct: number;
  costoEnvio: number;
  envioGratis: boolean;
  /** Cuánto falta para envío gratis (null si no hay umbral o ya se alcanzó). */
  faltaParaEnvioGratis: number | null;
  /** = subtotal − descuentoPromos − descuentoCupon − descuentoMetodoPago + costoEnvio */
  total: number;
  ahorroTotal: number;
  /** Total que pagaría con cada método (para "Ahorrás $ X pagando con transferencia"). */
  totalPorMetodo: Record<MetodoPago, number>;
}

// ---------------------------------------------------------------------------
// POST /api/checkout
// ---------------------------------------------------------------------------
const textoOpcional = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((v) => (v ? v : undefined));

export const MENSAJE_ITEMS_REPETIDOS = 'Hay productos repetidos en tu carrito. Recargá la página y probá de nuevo.';

// ---------------------------------------------------------------------------
// Nombre de la clienta: se muestra en la página del pedido y lo lee la tienda, así que solo letras.
// ---------------------------------------------------------------------------
export const LARGO_MIN_NOMBRE = 2;
export const LARGO_MAX_NOMBRE = 60;
export const MENSAJE_NOMBRE = 'Escribí tu nombre y apellido';
export const MENSAJE_NOMBRE_CARACTERES = 'Escribí tu nombre y apellido solo con letras (sin números, links ni símbolos)';

/**
 * Letras Unicode (\p{L}), marcas (\p{M}: tildes combinadas), espacio ASCII, apóstrofo (' o el ’ que
 * pone el teclado del celular), guion y punto. Nada más: ni números, ni espacios raros (NBSP, tabs,
 * saltos), ni símbolos para armar links o HTML.
 */
const CARACTERES_NOMBRE = /^[\p{L}\p{M} '’.-]*$/u;
const NOMBRE_NORMALIZADO = /^[\p{L}\p{M} '.-]*$/u;
/**
 * "Letras" que no se ven: los rellenos de Hangul (U+115F, U+1160, U+3164, U+FFA0, que Unicode clasifica
 * como letras) y todo lo Default_Ignorable_Code_Point (selectores de variación, CGJ, vocales inherentes
 * del jemer…). Con eso se arma un nombre "vacío" que pasa como letras ("¡Gracias, ㅤ!").
 */
const INVISIBLES = /[\p{Default_Ignorable_Code_Point}ᅟᅠㅤﾠ]/u;
const INVISIBLES_GLOBAL = new RegExp(INVISIBLES.source, 'gu');
/** Más de 2 marcas combinantes seguidas (texto "zalgo" que se desborda arriba y abajo de la línea). */
const MARCAS_DE_MAS = /\p{M}{3,}/u;
const LETRA = /\p{L}/gu;

const nombreValido = (s: string, caracteres: RegExp) => caracteres.test(s) && !INVISIBLES.test(s) && !MARCAS_DE_MAS.test(s);

/**
 * NFKC (letras de ancho completo → normales, ligaduras → letras), ’ → ', espacios colapsados y recortado.
 * null si tiene caracteres no permitidos o invisibles, más de 2 marcas combinantes seguidas (antes o
 * después de normalizar), no empieza con una letra o tiene menos de 2 letras visibles. Así el saludo
 * ("¡Gracias, Ana!") siempre tiene un nombre que se ve. No corta por largo: eso lo valida el esquema
 * (para dar "Es demasiado largo").
 */
export function normalizarNombre(texto: string): string | null {
  if (!nombreValido(texto, CARACTERES_NOMBRE)) return null;
  const normalizado = texto.normalize('NFKC').replaceAll('’', "'").replace(/ {2,}/g, ' ').trim();
  if (!nombreValido(normalizado, NOMBRE_NORMALIZADO)) return null;
  if (!/^\p{L}/u.test(normalizado)) return null;
  if ((normalizado.match(LETRA) ?? []).length < 2) return null;
  return normalizado;
}

/** Largo en caracteres (code points, no unidades UTF-16: un emoji o una letra astral cuentan uno). */
const largo = (s: string) => Array.from(s).length;

export const NombreSchema = z
  .string(MENSAJE_NOMBRE)
  // Tope del texto crudo antes de normalizar (los espacios de más se colapsan después).
  .max(LARGO_MAX_NOMBRE * 2)
  .refine((s) => s.trim().length >= LARGO_MIN_NOMBRE, { message: MENSAJE_NOMBRE })
  .refine((s) => normalizarNombre(s) !== null, { message: MENSAJE_NOMBRE_CARACTERES })
  .transform((s) => normalizarNombre(s) ?? '')
  .pipe(
    z
      .string()
      .refine((s) => largo(s) >= LARGO_MIN_NOMBRE, { message: MENSAJE_NOMBRE })
      .refine((s) => largo(s) <= LARGO_MAX_NOMBRE, { message: 'Es demasiado largo' }),
  );

/**
 * Primer nombre para el saludo ("¡Gracias, Ana!"), recortado a 20 caracteres: la primera palabra que
 * tenga alguna letra visible ('' si no hay ninguna, p. ej. un dato viejo o cargado a mano).
 */
export function primerNombre(nombre: string, max = 20): string {
  const primero = nombre
    .trim()
    .split(' ')
    .find((palabra) => (palabra.replace(INVISIBLES_GLOBAL, '').match(LETRA) ?? []).length > 0);
  return Array.from(primero ?? '')
    .slice(0, max)
    .join('');
}

/** "¡Gracias, Ana!" o, si no hay un nombre que se vea, "¡Gracias!" (nunca "¡Gracias, !"). */
export function saludoGracias(nombre: string): string {
  const pila = primerNombre(nombre);
  return pila ? `¡Gracias, ${pila}!` : '¡Gracias!';
}

export const CheckoutSolicitudSchema = z.object({
  items: z
    .array(z.object({ varianteId: z.uuid(), cantidad: z.number().int().min(1).max(MAX_UNIDADES_POR_VARIANTE) }))
    .min(1)
    .max(MAX_UNIDADES_POR_PEDIDO)
    // Cada variante una sola vez (el carrito ya las junta): repetirla es una forma de saltarse el tope.
    .refine((items) => new Set(items.map((i) => i.varianteId.toLowerCase())).size === items.length, {
      message: MENSAJE_ITEMS_REPETIDOS,
    })
    .refine((items) => items.reduce((s, i) => s + i.cantidad, 0) <= MAX_UNIDADES_POR_PEDIDO, {
      message: MENSAJE_MAX_UNIDADES,
    }),
  contacto: z.object({
    nombre: NombreSchema,
    email: z.email('Revisá el email').max(120),
    telefono: z.string().trim().min(8, 'Revisá el teléfono').max(20),
    cedula: textoOpcional(14),
  }),
  envio: z.object({
    metodo: z.enum(METODOS_ENVIO),
    departamento: z.enum(DEPARTAMENTOS).optional(),
    localidad: textoOpcional(80),
    direccion: textoOpcional(160),
    agencia: textoOpcional(40),
    notas: textoOpcional(300),
  }),
  /**
   * /api/checkout acepta transferencia y efectivo; /api/checkout/mercadopago, solo 'mercadopago' (el mismo
   * cuerpo). Otro método → 400 validacion { metodoPago }.
   */
  metodoPago: z.enum(METODOS_PAGO),
  /**
   * Código del cupón. Puede ir uno que la vista previa no pudo validar (429 'limite' o 'limite_global'):
   * el servidor lo valida igual en datos_checkout (con Turnstile). En ese caso totalEsperado se calcula SIN
   * el cupón, así que si sirve la respuesta normal es 409 'precio_cambio' con el total nuevo (y `cupon`).
   */
  cupon: textoOpcional(30),
  aceptaTerminos: z.literal(true, 'Tenés que aceptar los términos y condiciones'),
  /** Total que vio la clienta. Si el recalculado difiere → 409 'precio_cambio' (nunca se cobra distinto sin avisar). */
  totalEsperado: z.number().int().nonnegative(),
  /**
   * UUID v4 que genera el navegador por intento de compra (crypto.randomUUID) y reusa en los reintentos
   * hasta tener una respuesta definitiva. Misma clave + misma solicitud → el MISMO pedido (201, no crea
   * otro); misma clave + otra solicitud → 409 validacion { solicitud }.
   */
  claveIdempotencia: z.uuidv4(),
  /** Token de Cloudflare Turnstile (obligatorio en producción y siempre que exista TURNSTILE_SECRET_KEY). */
  turnstile: z.string().min(1).max(2048).optional(),
});
export type CheckoutSolicitud = z.input<typeof CheckoutSolicitudSchema>;

/**
 * 201: además de este JSON, la respuesta trae `Set-Cookie: sg_pedido_<numero>=<token>` (HttpOnly,
 * SameSite=Lax, Secure salvo en localhost, Path=/pedido/SG-…), así `urlConfirmacion` NO lleva el token
 * y el primer GET de la página del pedido no lo deja en logs, historial ni Referer.
 */
export type CheckoutRespuesta =
  | {
      ok: true;
      pedido: {
        numero: string;
        /** Token del link del pedido (para clientes de la API; el navegador ya lo tiene en la cookie). */
        token: string;
        total: number;
        metodoPago: MetodoPagoManual;
        /** '/pedido/SG-000123' (sin token). */
        urlConfirmacion: string;
      };
    }
  | { ok: false; error: 'validacion'; campos: Record<string, string> }
  /**
   * 400: Turnstile no verificó. El navegador CONSERVA la claveIdempotencia (no se sabe si un intento
   * anterior con esa clave llegó a crear el pedido), reinicia el widget y reintenta con la misma clave.
   */
  | { ok: false; error: 'turnstile'; motivo: string }
  /**
   * 409. `motivo` (para la clienta) solo cuando el talle está retenido por otros pedidos sin pagar
   * (settings.tope_reserva_pendientes_pct): MENSAJE_TALLE_RESERVADO.
   */
  | { ok: false; error: 'stock'; variantes: { varianteId: string; disponible: number }[]; motivo?: string }
  /**
   * 409: el total recalculado no es el que vio la clienta. `cupon`: las condiciones del cupón que se aplicó
   * (si hay uno), para que el navegador lo dé por validado y muestre el total nuevo CON el descuento (p. ej.
   * un cupón que la vista previa no pudo validar y se aplicó al confirmar).
   */
  | { ok: false; error: 'precio_cambio'; totales: Totales; cupon?: CuponTotales }
  | { ok: false; error: 'cupon'; motivo: string }
  | { ok: false; error: 'envio'; motivo: string }
  /** 429. `whatsapp`: link de WhatsApp de la tienda (todo 429 lo trae: nadie queda sin salida). */
  | { ok: false; error: 'limite'; reintentarEnSegundos: number; whatsapp: string }
  /**
   * 429: demasiados pedidos esperando el pago desde esa conexión (solo la conexión individual, IPv6 /64 o
   * IPv4 /32: las redes amplias nunca rechazan; ver NIVELES_IP en limites.ts). El email y el teléfono
   * nunca son motivo de rechazo. `motivo` es para la clienta; `whatsapp`, el link de la tienda.
   */
  | { ok: false; error: 'pendientes'; motivo: string; whatsapp: string }
  /** 503 si en producción falta la configuración de seguridad (Turnstile, PEDIDOS_HMAC_SECRET). */
  | { ok: false; error: 'interno' };

// ---------------------------------------------------------------------------
// POST /api/checkout/mercadopago — misma solicitud que /api/checkout, con metodoPago 'mercadopago'.
// El servidor recalcula todo (precio de lista: calcularTotales con 'mercadopago'), crea el pedido (reserva de
// settings.horas_reserva_mercadopago) y la order de Mercado Pago (Checkout Pro, API de Orders), y devuelve
// el link de pago. Un reintento con la misma claveIdempotencia recibe la MISMA checkoutUrl.
// 201: además, Set-Cookie del pedido (como /api/checkout) y sg_pago_<numero> con el mismo token y
// Path=/pago/resultado (la página de vuelta de Mercado Pago, que muestra el estado REAL del pago).
// El navegador NO vacía el carrito al ir a Mercado Pago: si el pago no sale, la clienta vuelve y puede pagar
// con transferencia. Lo vacía /pago/resultado cuando el pago está aprobado.
// ---------------------------------------------------------------------------
export type CheckoutMercadoPagoRespuesta =
  | {
      ok: true;
      pedido: { numero: string; token: string; total: number; metodoPago: 'mercadopago'; urlConfirmacion: string };
      /** A dónde mandar a la clienta: el checkout de Mercado Pago (o /pago/resultado si el pedido ya está pago). */
      checkoutUrl: string;
    }
  | Exclude<CheckoutRespuesta, { ok: true }>
  /**
   * 502: no se pudo crear el pago en Mercado Pago (caído, timeout): el pedido se canceló y la reserva se liberó.
   * Es una respuesta definitiva: el próximo intento lleva otra claveIdempotencia. 503 'interno' si Mercado Pago
   * no está configurado (MP_ACCESS_TOKEN).
   */
  | { ok: false; error: 'mercadopago'; motivo: string };

export const MENSAJE_MP_NO_DISPONIBLE = 'No pudimos conectar con Mercado Pago. Probá de nuevo o pagá con transferencia';
/** 422 metodoPago: Mercado Pago no cobra $ 0 (p. ej. un cupón que cubre todo el pedido). */
export const MENSAJE_TOTAL_SIN_TARJETA = 'Con este total no hace falta pagar con tarjeta: elegí transferencia o efectivo';

export const MENSAJE_PENDIENTES_CONEXION =
  'Hay varios pedidos esperando el pago desde tu conexión. Escribinos por WhatsApp si necesitás ayuda 🤎';

/** 409 'stock' por el tope de reservas de pedidos pendientes por variante (settings.tope_reserva_pendientes_pct). */
export const MENSAJE_TALLE_RESERVADO =
  'Ese talle está reservado por otras compras. Probá en unas horas o escribinos por WhatsApp 🤎';

/** /checkout cuando en producción falta la configuración de seguridad (el servidor responde 503). */
export const MENSAJE_CHECKOUT_NO_DISPONIBLE = 'Estamos con un problema técnico, escribinos por WhatsApp';

/** 429 'limite' del checkout (la página lo muestra con el link de WhatsApp). */
export const MENSAJE_LIMITE_CHECKOUT = 'Hiciste muchos intentos seguidos. Esperá unos minutos y probá de nuevo, o escribinos por WhatsApp 🤎';

// ---------------------------------------------------------------------------
// POST /api/cupones/validar  → vista previa en el carrito (el servidor revalida al confirmar)
// ---------------------------------------------------------------------------
export const ValidarCuponSchema = z.object({ codigo: z.string().trim().min(3).max(30) });
/**
 * Mismo mensaje para un cupón inexistente, inactivo, todavía no vigente, vencido o agotado (no revela si
 * el código existe). El único distinto es el de compra mínima, y solo con un cupón vigente.
 */
export const MENSAJE_CUPON_NO_DISPONIBLE = 'Ese cupón no es válido o ya no está disponible';
/**
 * 429: 'limite' = demasiados intentos desde esa conexión; 'limite_global' = demasiadas validaciones fallidas
 * en toda la tienda (fuerza bruta repartida: la vista previa corta para todas). En los dos casos el carrito
 * guarda el código como "se valida al confirmar" y el checkout lo manda igual (MENSAJE_CUPON_AL_CONFIRMAR).
 */
export type ValidarCuponRespuesta =
  | { ok: true; cupon: CuponTotales }
  | { ok: false; motivo: string }
  /** `whatsapp`: link de WhatsApp de la tienda (todo 429 lo trae). */
  | { ok: false; error: 'limite' | 'limite_global'; reintentarEnSegundos: number; whatsapp: string };

// ---------------------------------------------------------------------------
// Pedido visto por la clienta (página /pedido/[numero]). Se entra con la cookie HttpOnly
// sg_pedido_<numero> (Path=/pedido/<numero>), que deja el checkout o POST /pedido/[numero]/sesion.
// El link del email trae el token en el FRAGMENTO (/pedido/SG-000123#t=…), que el navegador nunca manda
// al servidor: sin cookie, la página muestra "Abriendo tu pedido…" y un script lo canjea por la cookie.
// Los links viejos con ?t=… siguen andando (303 + cookie).
// ---------------------------------------------------------------------------
export interface PedidoCliente {
  numero: string; // 'SG-000123'
  estado: 'pendiente_pago' | 'pagado' | 'preparando' | 'enviado' | 'entregado' | 'cancelado';
  creadoAt: string;
  reservaVenceAt: string | null;
  metodoPago: MetodoPago;
  metodoEnvio: MetodoEnvio;
  nombre: string;
  items: { nombre: string; talle: string; color: string; cantidad: number; precioUnitario: number; subtotal: number }[];
  subtotal: number;
  descuentoPromos: number;
  descuentoCupon: number;
  descuentoMetodoPago: number;
  costoEnvio: number;
  total: number;
  /** Solo si es transferencia y está pendiente de pago. */
  datosBancarios: { banco: string; titular: string; tipo_cuenta: string; numero: string; moneda: string } | null;
  comprobanteCargado: boolean;
  /** Cuántos comprobantes más se pueden subir (máx. MAX_COMPROBANTES por pedido). */
  comprobantesRestantes: number;
  /**
   * settings.horas_reserva_con_comprobante: al subir el comprobante la reserva pasa a vencer esas horas
   * después de la subida (para "Cuando lo subas, te guardamos el pedido 48 h más").
   */
  horasReservaConComprobante: number;
  /** Número de WhatsApp de la tienda (E.164 sin "+"). */
  whatsapp: string | null;
}

// POST /pedido/[numero]/comprobante  (multipart: campo "archivo"). El token va en la cookie sg_pedido_<numero>
// o, si no está, en el campo "token". Vive bajo /pedido/<numero> para que el navegador mande la cookie.
// Se conservan hasta MAX_COMPROBANTES por pedido; el vigente es el último. Solo la PRIMERA subida extiende
// la reserva (reservaVenceAt: el vencimiento después de la subida, ISO; en los reemplazos, el mismo de antes).
// 429 con MENSAJE_PRESUPUESTO_BYTES si la conexión ya subió MAX_BYTES_COMPROBANTES_DIA hoy. Todo 429 trae
// `whatsapp` (el link de la tienda): la página lo muestra con el mensaje.
export type ComprobanteRespuesta = { ok: true; reservaVenceAt: string | null } | { ok: false; motivo: string; whatsapp?: string };

// POST /pedido/[numero]/sesion  { token } (JSON, mismo Origin) → valida el token del link del email y deja
// la cookie del pedido. 200 { ok: true } | 404 / 429 { ok: false, motivo } (el 429, con `whatsapp`).
export type SesionPedidoRespuesta = { ok: true } | { ok: false; motivo: string; whatsapp?: string };

// POST /pedido/[numero]/cancelar  (formulario, mismo Origin; token en la cookie o en el campo "token")
// → "¿No hiciste este pedido? Cancelalo". Solo pedidos pendiente_pago por transferencia o efectivo.
// Responde 303 a la página del pedido (?cancelacion=ok | ?cancelacion=no-disponible), 404 o 429 (una página
// mínima con el link "Escribinos por WhatsApp").
