/**
 * POST /api/checkout (transferencia y efectivo). Nunca se confía en el cliente: precios, promos,
 * cupón, envío y stock se leen FRESCOS de la base y los totales se recalculan acá con
 * calcularTotales. Si el total recalculado no es el que vio la clienta → 409 'precio_cambio'
 * (nunca se cobra distinto sin avisar). La reserva de stock la hace crear_pedido en una transacción.
 *
 * Orden (lo barato y lo que no toca la base, primero):
 *   1. Zod + validaciones de Uruguay → 400 (no consumen cupo de rate limit). Con Turnstile configurado y
 *      SIN token → 400 { error: 'turnstile' } acá, sin tocar la base (el navegador siempre manda uno).
 *   2. Idempotencia: si la clave ya creó un pedido → ese mismo pedido (201, SIN verificar el token de
 *      Turnstile: no crea nada nuevo) o 409 si cambió la solicitud. Así un reintento cuyo token ya se usó
 *      (o venció) no termina en otro pedido.
 *   3. Turnstile (obligatorio en producción): antes de llamar a siteverify, un contador barato SOLO de la
 *      conexión individual (/64 o /32: una request con un token basura todavía no costó nada y no puede
 *      bloquear a su red) → 429 'limite', y un contador GLOBAL de llamadas a siteverify por minuto que es
 *      SOLO una alerta (nunca un 429: no deja a toda la tienda sin checkout); después, siteverify con
 *      hostname y action → 400 { error: 'turnstile' }
 *   4. Rate limit por IP, en todos sus niveles (IPv6 /64, /56, /48; IPv4 /32, /24) → 429 'limite'. Recién
 *      acá, con el captcha ya verificado, se alimentan los niveles amplios.
 *   5. Cupón (B3): si la conexión ya probó muchos cupones que no sirven, 422 'cupon' genérico SIN validar el
 *      código; si el que trae no sirve, suma en esa conexión y en el contador global de fallidas.
 *      Datos frescos + totales → 409 / 422
 *   6. crear_pedido (bloquea, revalida, pendientes por conexión, tope por variante, reserva)
 *      → 201 / 409 / 422 / 429 'pendientes'
 * Todo 429 trae `whatsapp` (el link de la tienda): nadie queda sin salida.
 * Ante 'stock', 'cupon' o 'precio_cambio' se vuelve a consultar la idempotencia: un reintento que
 * perdió la carrera contra su propio primer intento (que reservó la última unidad o el último cupón)
 * recibe ese pedido (201) y no un error.
 *
 * El email y el teléfono no son motivo de rechazo (cualquiera puede escribir los de otra persona y
 * bloquearla): solo la conexión individual (/64 o /32) y Turnstile. Con muchos pendientes del mismo
 * contacto o de la misma red amplia el pedido sale igual, marcado para revisar y con reserva corta.
 *
 * Logs: sin datos personales (ni email, ni teléfono, ni IP). Solo número de pedido y tipo de error.
 */
import type { z } from 'zod';
import {
  CheckoutSolicitudSchema,
  METODOS_PAGO_MANUALES,
  MENSAJE_CUPON_NO_DISPONIBLE,
  MENSAJE_TOTAL_SIN_TARJETA,
  MENSAJE_NOMBRE,
  MENSAJE_PENDIENTES_CONEXION,
  MENSAJE_TALLE_RESERVADO,
  type CheckoutRespuesta,
  type LineaTotales,
  type MetodoPago,
  type MetodoPagoManual,
  type Totales,
} from '../checkout/contrato';
import {
  CLAVE_SITEVERIFY_GLOBAL,
  INTERVALO_EMAIL_PEDIDO_SEGUNDOS,
  LIMITE_CUPONES_FALLIDOS_CHECKOUT,
  LIMITES_IP,
  MAX_CUPONES_FALLIDOS_HORA,
  MAX_EMAILS_GLOBAL_HORA,
  MAX_EMAILS_POR_DESTINATARIO_DIA,
  MAX_EMAILS_POR_IP_HORA,
  MAX_SITEVERIFY_POR_MINUTO,
  VENTANA_SITEVERIFY_SEGUNDOS,
} from '../checkout/limites';
import { emailPedidoRecibido } from '../email/plantillas';
import type { EnviadorEmail } from '../email/resend';
import { formatearNumeroPedido } from '../formato/numeroPedido';
import { calcularTotales } from '../precios/totales';
import { normalizarCedula, normalizarTelefonoUY } from '../validacion/uruguay';
import { avisarAlerta, avisarCuotaEmails } from './avisos';
import { rutaPedido, urlPedidoConToken } from './consulta';
import { camposFaltantesEnvio, resolverEnvio, type DatosEnvioPedido } from './envio';
import { WHATSAPP_RESPALDO } from './http';
import type { DatosCheckout, ItemPedidoNuevo, PedidoNuevo, RepositorioPedidos } from './repositorio';
import {
  claveTasaIndividual,
  clavesServidor,
  describirError,
  hashClaveIdempotencia,
  hashIp,
  jsonCanonico,
  limitesPorIp,
  nivelIndividual,
  nivelesIp,
  sha256Hex,
  tokenDePedido,
  type ClavesServidor,
} from './seguridad';
import { MENSAJE_TURNSTILE, verificarTurnstile, type ConfigTurnstile } from './turnstile';

export interface DepsCheckout {
  repo: RepositorioPedidos;
  /** IP de la clienta (ipDe: cf-connecting-ip, o cf-connecting-ipv6 con Pseudo IPv4). Solo agrupada por bloques y con HMAC. */
  ip: string;
  /** Secreto del servidor (PEDIDOS_HMAC_SECRET): de acá salen, con HKDF, las claves HMAC. */
  secreto: string;
  /** Link de WhatsApp de la tienda (settings) para los 429; si falta, el respaldo de desarrollo. */
  whatsapp?: string | undefined;
  /** Si está, se exige un token de Turnstile válido antes de tocar el stock. */
  turnstile?: ConfigTurnstile | null | undefined;
  /** Host de la request ('sheglam.uy'): Turnstile exige que el token sea de este sitio. */
  hostname?: string | undefined;
  ahora?: Date | undefined;
  /** Si está, se manda el email "Recibimos tu pedido". Un error de email nunca hace fallar la compra. */
  email?: EnviadorEmail | null;
  /** Origen absoluto del sitio (https://sheglam.uy) para los links del email. */
  origen?: string | undefined;
  /** Registra una tarea que sigue después de responder (ctx.waitUntil). Si no está, se espera. */
  enSegundoPlano?: ((tarea: Promise<unknown>) => void) | undefined;
  /** Para tests: tope global de llamadas a siteverify por minuto (de fábrica MAX_SITEVERIFY_POR_MINUTO). */
  maxSiteverifyMinuto?: number | undefined;
  /** Para tests: tope global de cupones fallidos por hora (de fábrica MAX_CUPONES_FALLIDOS_HORA). */
  maxCuponesFallidosHora?: number | undefined;
}

export interface RespuestaCheckout {
  status: number;
  cuerpo: CheckoutRespuesta;
}

type Solicitud = z.output<typeof CheckoutSolicitudSchema>;

// ---------------------------------------------------------------------------
// Errores de validación → { 'contacto.email': 'mensaje' }
// ---------------------------------------------------------------------------
const MENSAJE_RECARGAR = 'No pudimos leer tu pedido. Recargá la página y probá de nuevo.';
export const MENSAJE_IDEMPOTENCIA =
  'Ya recibimos un pedido desde esta compra con otros datos. Revisá tu email antes de volver a confirmar, o escribinos por WhatsApp 🤎';

const MENSAJES: Readonly<Record<string, string>> = {
  solicitud: MENSAJE_RECARGAR,
  items: 'Revisá los productos de tu carrito',
  contacto: 'Completá tus datos de contacto',
  'contacto.nombre': MENSAJE_NOMBRE,
  'contacto.email': 'Revisá el email',
  'contacto.telefono': 'Revisá el teléfono',
  'contacto.cedula': 'Revisá la cédula',
  envio: 'Elegí cómo querés recibir tu pedido',
  'envio.metodo': 'Elegí cómo querés recibir tu pedido',
  'envio.departamento': 'Elegí tu departamento',
  'envio.localidad': 'Revisá la localidad',
  'envio.direccion': 'Revisá la dirección',
  'envio.agencia': 'Revisá la agencia',
  'envio.notas': 'Revisá las notas',
  metodoPago: 'Elegí cómo vas a pagar',
  cupon: 'Revisá el cupón',
  aceptaTerminos: 'Tenés que aceptar los términos y condiciones',
  totalEsperado: 'No pudimos leer el total. Recargá la página y probá de nuevo.',
  claveIdempotencia: MENSAJE_RECARGAR,
  turnstile: MENSAJE_TURNSTILE,
};

export function camposDeZod(error: z.ZodError): Record<string, string> {
  const campos: Record<string, string> = {};
  for (const issue of error.issues) {
    const ruta = issue.path.map(String);
    let clave = ruta.join('.');
    if (ruta.length === 0) clave = 'solicitud';
    else if (ruta[0] === 'items') clave = 'items';
    if (clave in campos) continue;
    if (issue.code === 'custom') campos[clave] = issue.message; // refinamientos con mensaje propio
    else if (issue.code === 'too_big' && clave !== 'items') campos[clave] = 'Es demasiado largo';
    else campos[clave] = MENSAJES[clave] ?? 'Revisá este dato';
  }
  return campos;
}

const validacion = (campos: Record<string, string>, status = 400): RespuestaCheckout => ({
  status,
  cuerpo: { ok: false, error: 'validacion', campos },
});

const conflictoIdempotencia = (): RespuestaCheckout => validacion({ solicitud: MENSAJE_IDEMPOTENCIA }, 409);

/** Error propio (no 'validacion'): el navegador conserva la clave de idempotencia y reintenta con ella. */
const errorTurnstile = (): RespuestaCheckout => ({
  status: 400,
  cuerpo: { ok: false, error: 'turnstile', motivo: MENSAJE_TURNSTILE },
});

const limite = (reintentarEnSegundos: number, whatsapp = WHATSAPP_RESPALDO): RespuestaCheckout => ({
  status: 429,
  cuerpo: { ok: false, error: 'limite', reintentarEnSegundos, whatsapp },
});

/** El cupón no sirve (o la conexión ya probó demasiados): el MISMO mensaje, no revela si el código existe. */
const cuponNoDisponible = (): RespuestaCheckout => ({
  status: 422,
  cuerpo: { ok: false, error: 'cupon', motivo: MENSAJE_CUPON_NO_DISPONIBLE },
});

/**
 * Antes de siteverify: contador de la conexión individual (lo que todavía no costó nada no cuenta en las
 * redes amplias). Devuelve SOLO esa espera (0 = se puede llamar). Además cuenta las llamadas a siteverify
 * de toda la tienda (M2): pasar MAX_SITEVERIFY_POR_MINUTO es SOLO una ALERTA (ERROR en el log y email a la
 * admin, uno por hora), nunca un 429: un ataque repartido no deja a toda la tienda sin checkout. La
 * respuesta operativa a un ataque es el "Under Attack Mode" de Cloudflare (README → Pedidos).
 */
async function antesDeSiteverify(deps: DepsCheckout, claves: ClavesServidor): Promise<number> {
  const espera = await deps.repo.limitarTasas(await limitesPorIp(claves, 'turnstile', deps.ip, LIMITES_IP.turnstile, 'individual'));
  if (espera > 0) return espera;
  // No amplio: con el umbral pasado sigue contando (la alerta refleja el tráfico real).
  const global = await deps.repo.limitarTasas([
    {
      clave: CLAVE_SITEVERIFY_GLOBAL,
      max: deps.maxSiteverifyMinuto ?? MAX_SITEVERIFY_POR_MINUTO,
      ventanaSegundos: VENTANA_SITEVERIFY_SEGUNDOS,
      amplio: false,
    },
  ]);
  if (global > 0) {
    console.error(
      `turnstile: ALERTA más de ${String(deps.maxSiteverifyMinuto ?? MAX_SITEVERIFY_POR_MINUTO)} verificaciones por minuto en toda la tienda (posible ataque repartido): el checkout sigue consultando a Cloudflare; si es un ataque, activá "Under Attack Mode" en Cloudflare`,
    );
    await avisarAlerta(deps, 'alerta-turnstile');
  }
  return 0;
}

/**
 * B3: un cupón que no sirve suma en la conexión individual y en el contador GLOBAL de fallidas (sin cortar
 * el checkout); si el global se pasó, ERROR en el log y alerta a la admin (una por hora).
 */
async function registrarCuponFallido(deps: DepsCheckout, claveConexion: string): Promise<void> {
  const r = await deps.repo.registrarCuponFallido(
    claveConexion,
    LIMITE_CUPONES_FALLIDOS_CHECKOUT.max[nivelIndividual(deps.ip).nivel],
    LIMITE_CUPONES_FALLIDOS_CHECKOUT.ventanaSegundos,
    deps.maxCuponesFallidosHora ?? MAX_CUPONES_FALLIDOS_HORA,
  );
  if (r.global_superado) {
    console.error(
      'cupones: ALERTA demasiados cupones fallidos en la última hora (posible fuerza bruta, también desde el checkout): la vista previa responde 429 (el checkout los sigue validando)',
    );
    await avisarAlerta(deps, 'alerta-cupones');
  }
}

/**
 * Hash de la solicitud NORMALIZADA (sin la clave de idempotencia ni el token de Turnstile, que cambia en
 * cada intento): un reintento con el mismo pedido escrito igual o con otro formato (099 123 456 /
 * 099123456, ítems en otro orden, espacios de más en el nombre) da el mismo hash.
 */
export function hashSolicitud(s: Solicitud, telefono: string, cedula: string | null): Promise<string> {
  return sha256Hex(
    jsonCanonico({
      items: [...s.items]
        .map((i) => ({ varianteId: i.varianteId.toLowerCase(), cantidad: i.cantidad }))
        .sort((a, b) => (a.varianteId < b.varianteId ? -1 : 1)),
      contacto: { nombre: s.contacto.nombre, email: s.contacto.email.trim().toLowerCase(), telefono, cedula },
      envio: s.envio,
      metodoPago: s.metodoPago,
      cupon: s.cupon?.toUpperCase() ?? null,
      totalEsperado: s.totalEsperado,
    }),
  );
}

// ---------------------------------------------------------------------------
// Cálculo con datos de la base
// ---------------------------------------------------------------------------
type Calculo =
  | { ok: true; datos: DatosCheckout; envio: DatosEnvioPedido; lineas: LineaTotales[]; totales: Totales }
  /** cuponFallido: la solicitud trae un cupón que no se puede usar (inexistente, vencido, agotado…). */
  | { ok: false; respuesta: RespuestaCheckout; cuponFallido?: true };

async function calcular(s: Solicitud, repo: RepositorioPedidos): Promise<Calculo> {
  const datos = await repo.datosCheckout(
    s.items.map((i) => i.varianteId),
    s.cupon ?? null,
  );

  const envio = resolverEnvio(s.envio, s.metodoPago, {
    envios: datos.envios,
    efectivoMetodosEnvio: datos.efectivo_metodos_envio,
  });
  if (!envio.ok) {
    return {
      ok: false,
      respuesta:
        envio.error === 'validacion'
          ? validacion(envio.campos)
          : { status: 422, cuerpo: { ok: false, error: 'envio', motivo: envio.motivo } },
    };
  }

  const porId = new Map(datos.variantes.map((v) => [v.varianteId.toLowerCase(), v]));
  const sinStock: { varianteId: string; disponible: number }[] = [];
  const lineas: LineaTotales[] = [];
  for (const item of s.items) {
    const v = porId.get(item.varianteId.toLowerCase());
    if (!v || !v.publicado) {
      sinStock.push({ varianteId: item.varianteId, disponible: 0 });
      continue;
    }
    if (v.disponible < item.cantidad) sinStock.push({ varianteId: item.varianteId, disponible: v.disponible });
    lineas.push({
      varianteId: v.varianteId,
      productoId: v.productoId,
      categoriaIds: v.categoriaIds,
      coleccionIds: v.coleccionIds,
      precioLista: v.precioLista,
      cantidad: item.cantidad,
    });
  }
  if (sinStock.length > 0) {
    return { ok: false, respuesta: { status: 409, cuerpo: { ok: false, error: 'stock', variantes: sinStock } } };
  }

  if (s.cupon && !datos.cupon) {
    const motivo = datos.cupon_motivo ?? MENSAJE_CUPON_NO_DISPONIBLE;
    return { ok: false, respuesta: { status: 422, cuerpo: { ok: false, error: 'cupon', motivo } }, cuponFallido: true };
  }

  const totales = calcularTotales({
    lineas,
    promos: datos.promos,
    cupon: datos.cupon,
    envio: { metodo: envio.datos.metodo, costo: envio.costo },
    metodoPago: s.metodoPago,
    config: datos.config,
    envioGratisUmbral: datos.envio_gratis_umbral,
  });
  if (totales.cupon && !totales.cupon.aplicado) {
    const motivo = totales.cupon.motivo ?? 'Este cupón no se puede usar en esta compra';
    return { ok: false, respuesta: { status: 422, cuerpo: { ok: false, error: 'cupon', motivo } } };
  }
  return { ok: true, datos, envio: envio.datos, lineas, totales };
}

/**
 * 409 'precio_cambio' con los totales recalculados y, si se aplicó un cupón, sus condiciones: así el
 * navegador lo da por validado (p. ej. uno que la vista previa no pudo validar por un 429) y muestra el total
 * nuevo con el descuento.
 */
function precioCambio(calculo: Extract<Calculo, { ok: true }>): RespuestaCheckout {
  const { totales, datos } = calculo;
  return {
    status: 409,
    cuerpo: { ok: false, error: 'precio_cambio', totales, ...(datos.cupon && totales.cupon?.aplicado ? { cupon: datos.cupon } : {}) },
  };
}

function creado(numero: number, token: string, total: number, metodoPago: MetodoPagoManual): RespuestaCheckout {
  return {
    status: 201,
    cuerpo: {
      ok: true,
      // Sin el token en la URL: la respuesta HTTP deja la cookie del pedido (src/pages/api/checkout.ts).
      pedido: { numero: formatearNumeroPedido(numero), token, total, metodoPago, urlConfirmacion: rutaPedido(numero) },
    },
  };
}

/** Errores que pueden ser de un reintento que perdió la carrera contra su propio primer intento. */
const POSIBLE_CARRERA = new Set(['stock', 'cupon', 'precio_cambio']);

const esManual = (m: MetodoPago): m is MetodoPagoManual => (METODOS_PAGO_MANUALES as readonly string[]).includes(m);

/** El pedido que quedó creado (o que ya existía con esa clave de idempotencia). */
export interface PedidoCheckout {
  id: string;
  numero: number;
  total: number;
  metodoPago: MetodoPago;
  /** Token del link del pedido (sale de la clave de idempotencia: un reintento recibe el mismo). */
  token: string;
  tokenHash: string;
  /** true: la clave ya tenía este pedido (no se creó nada nuevo: no se vuelve a mandar el email). */
  repetido: boolean;
  /** Email de la clienta (para el email de confirmación o el payer de Mercado Pago). Nunca al log. */
  email: string;
  /** Clave de idempotencia del navegador, en minúsculas (de acá sale la X-Idempotency-Key de Mercado Pago). */
  claveIdempotencia: string;
  claves: ClavesServidor;
}

export type ResultadoCrearPedidoCheckout = { ok: true; pedido: PedidoCheckout } | { ok: false; respuesta: RespuestaCheckout };

/**
 * Pasos 1 a 6 (validación, idempotencia, Turnstile, rate limits, cupón, totales y crear_pedido) para los
 * métodos `metodos` (otro método → 400 metodoPago). Lo usan /api/checkout (transferencia y efectivo) y
 * /api/checkout/mercadopago. Puede tirar (error de infraestructura): quien llama responde 500.
 */
export async function crearPedidoCheckout(
  entrada: unknown,
  deps: DepsCheckout,
  { metodos }: { metodos: readonly MetodoPago[] },
): Promise<ResultadoCrearPedidoCheckout> {
  const ahora = deps.ahora ?? new Date();
  const no = (respuesta: RespuestaCheckout): ResultadoCrearPedidoCheckout => ({ ok: false, respuesta });

  // 1) Forma de la solicitud (no toca la base: no consume cupo de rate limit).
  const parseo = CheckoutSolicitudSchema.safeParse(entrada);
  if (!parseo.success) return no(validacion(camposDeZod(parseo.error)));
  const s = parseo.data;
  if (!metodos.includes(s.metodoPago)) return no(validacion({ metodoPago: MENSAJES['metodoPago'] ?? '' }));

  // Validaciones de Uruguay y datos obligatorios del envío.
  const campos: Record<string, string> = {};
  const telefono = normalizarTelefonoUY(s.contacto.telefono);
  if (!telefono) campos['contacto.telefono'] = 'Revisá el teléfono: un celular (09X XXX XXX) o un fijo de Uruguay';
  const cedula = s.contacto.cedula ? normalizarCedula(s.contacto.cedula) : null;
  if (s.contacto.cedula && !cedula) campos['contacto.cedula'] = 'Revisá la cédula (con el dígito verificador)';
  Object.assign(campos, camposFaltantesEnvio(s.envio));
  if (!telefono || Object.keys(campos).length > 0) return no(validacion(campos));
  // Con Turnstile, una solicitud sin token no llega a la base (ni a la consulta de idempotencia): el
  // navegador siempre manda uno (también en los reintentos, con un token nuevo).
  if (deps.turnstile && !s.turnstile) return no(errorTurnstile());

  // 2) Idempotencia, ANTES de Turnstile y del rate limit: un reintento de un pedido que ya se creó
  //    recibe ese pedido aunque su token de Turnstile ya se haya usado (no crea nada nuevo). El token
  //    del link sale de la clave (no se guarda), así el reintento recibe el mismo link.
  const claves = await clavesServidor(deps.secreto);
  const niveles = nivelesIp(deps.ip);
  const claveIdempotencia = s.claveIdempotencia.toLowerCase();
  const [claveHash, solicitudHash, token] = await Promise.all([
    hashClaveIdempotencia(claves, claveIdempotencia),
    hashSolicitud(s, telefono, cedula),
    tokenDePedido(claves, claveIdempotencia),
  ]);
  const tokenHash = await sha256Hex(token);
  const pedidoCheckout = (p: { id: string; numero: number; total: number }, repetido: boolean): ResultadoCrearPedidoCheckout => ({
    ok: true,
    pedido: { ...p, metodoPago: s.metodoPago, token, tokenHash, repetido, email: s.contacto.email, claveIdempotencia, claves },
  });
  const yaCreado = async (): Promise<ResultadoCrearPedidoCheckout | null> => {
    const previo = await deps.repo.pedidoIdempotente(claveHash);
    if (!previo) return null;
    if (previo.solicitud_hash !== solicitudHash) return no(conflictoIdempotencia());
    return pedidoCheckout(previo, true);
  };
  /** Un rechazo que pudo ser por la carrera con el primer intento: si ese pedido existe, gana él. */
  const rechazo = async (respuesta: RespuestaCheckout): Promise<ResultadoCrearPedidoCheckout> => {
    const error = respuesta.cuerpo.ok ? null : respuesta.cuerpo.error;
    if (error && POSIBLE_CARRERA.has(error)) return (await yaCreado()) ?? no(respuesta);
    return no(respuesta);
  };

  const previo = await yaCreado();
  if (previo) return previo;

  // 3) Turnstile: antes de siteverify, un contador barato de la conexión individual (nadie usa el servidor
  //    para martillar a Cloudflare; el global solo alerta); después, el token tiene que ser de este sitio y acción.
  //    Los niveles amplios NO cuentan acá: diez IPs de un /24 con tokens basura no bloquean a su red.
  if (deps.turnstile && s.turnstile) {
    const esperaTurnstile = await antesDeSiteverify(deps, claves);
    if (esperaTurnstile > 0) return no(limite(esperaTurnstile, deps.whatsapp));
    const verificado = await verificarTurnstile(s.turnstile, { ip: deps.ip, hostname: deps.hostname ?? '' }, deps.turnstile);
    if (!verificado) return no(errorTurnstile());
  }

  // 4) Rate limit por IP, del nivel más específico al menos (con el captcha ya verificado): limitar_tasas
  //    corta en el primero bloqueado (sin contar los demás; a un nivel amplio bloqueado no le suma). Claves
  //    con HMAC: la IP no queda en claro ni es reversible.
  const espera = await deps.repo.limitarTasas(await limitesPorIp(claves, 'checkout', deps.ip, LIMITES_IP.checkout));
  if (espera > 0) return no(limite(espera, deps.whatsapp));

  // 5) Cupón (B3: el checkout no es un oráculo de códigos). Si esta conexión ya probó demasiados cupones que
  //    no sirven, el 422 genérico SIN validar el código (aunque sea bueno).
  const claveCupon = s.cupon ? await claveTasaIndividual(claves, 'cupon-checkout', deps.ip) : null;
  if (claveCupon) {
    const lim = LIMITE_CUPONES_FALLIDOS_CHECKOUT;
    if ((await deps.repo.consultarTasa(claveCupon, lim.max[nivelIndividual(deps.ip).nivel], lim.ventanaSegundos)) > 0) {
      return await rechazo(cuponNoDisponible());
    }
  }
  /** Datos frescos + totales; un cupón que no sirve suma en la conexión y en el global (sin cortar). */
  const calcularContando = async (): Promise<Calculo> => {
    const c = await calcular(s, deps.repo);
    if (!c.ok && c.cuponFallido && claveCupon) await registrarCuponFallido(deps, claveCupon);
    return c;
  };

  // Datos frescos de la base + totales recalculados.
  const calculo = await calcularContando();
  if (!calculo.ok) return await rechazo(calculo.respuesta);
  const { datos, envio, lineas, totales } = calculo;
  if (totales.total !== s.totalEsperado) {
    return await rechazo(precioCambio(calculo));
  }
  // Mercado Pago no cobra $ 0 (p. ej. un cupón que cubre todo): ese pedido va por otro método.
  if (s.metodoPago === 'mercadopago' && totales.total < 1) {
    return no(validacion({ metodoPago: MENSAJE_TOTAL_SIN_TARJETA }, 422));
  }

  // 6) Crear el pedido (bloquea, revalida stock/precio/cupón y pendientes, y reserva en una transacción).
  const pedido: PedidoNuevo = {
    email: s.contacto.email,
    nombre: s.contacto.nombre,
    telefono,
    cedula,
    departamento: envio.departamento,
    localidad: envio.localidad,
    direccion: envio.direccion,
    notas_cliente: envio.notas,
    metodo_envio: envio.metodo,
    agencia: envio.agencia,
    metodo_pago: s.metodoPago,
    subtotal: totales.subtotal,
    descuento_promos: totales.descuentoPromos,
    descuento_cupon: totales.descuentoCupon,
    descuento_metodo_pago: totales.descuentoMetodoPago,
    costo_envio: totales.costoEnvio,
    total: totales.total,
    cupon_codigo: datos.cupon?.codigo ?? null,
    cupon: datos.cupon,
    precios_snapshot: {
      calculado_at: ahora.toISOString(),
      config: datos.config,
      envio: { metodo: envio.metodo, costo: totales.costoEnvio },
      envio_gratis_umbral: datos.envio_gratis_umbral,
      promos: datos.promos.filter((p) => totales.promosAplicadas.some((a) => a.id === p.id)),
      cupon: datos.cupon,
      totales,
    },
    token_consulta_hash: tokenHash,
    clave_idempotencia_hash: claveHash,
    solicitud_hash: solicitudHash,
    ip_niveles: await Promise.all(
      niveles.map(async (n) => ({
        hash: await hashIp(claves, n.nivel, n.bloque),
        max: n.maxPendientes,
        rechaza: n.rechazaPendientes,
        // TODOS los pendientes del nivel (con o sin comprobante): la conexión individual rechaza; una red
        // amplia degrada (un PDF falso no esquiva la marca de red compartida).
        max_total: n.maxPendientesTotales,
      })),
    ),
  };
  const itemsPedido: ItemPedidoNuevo[] = lineas.map((l) => ({
    variante_id: l.varianteId,
    cantidad: l.cantidad,
    precio_unitario: l.precioLista,
  }));
  const resultado = await deps.repo.crearPedido(pedido, itemsPedido);
  if (!resultado.ok) {
    switch (resultado.error) {
      case 'stock':
        return await rechazo({
          status: 409,
          cuerpo: {
            ok: false,
            error: 'stock',
            variantes: resultado.variantes,
            ...(resultado.motivo === 'reservado_pendientes' ? { motivo: MENSAJE_TALLE_RESERVADO } : {}),
          },
        });
      case 'cupon':
        return await rechazo({ status: 422, cuerpo: { ok: false, error: 'cupon', motivo: resultado.motivo } });
      case 'pendientes':
        return no({
          status: 429,
          cuerpo: { ok: false, error: 'pendientes', motivo: MENSAJE_PENDIENTES_CONEXION, whatsapp: deps.whatsapp ?? WHATSAPP_RESPALDO },
        });
      case 'idempotencia':
        return no(conflictoIdempotencia());
      case 'precio': {
        // Cambió un precio o el cupón entre el cálculo y la reserva → totales nuevos.
        const nuevo = await calcularContando();
        if (!nuevo.ok) return await rechazo(nuevo.respuesta);
        return await rechazo(precioCambio(nuevo));
      }
    }
  }

  if (resultado.revisar) {
    console.warn(`checkout: ${formatearNumeroPedido(resultado.numero)} queda para revisar (muchos pendientes con el mismo contacto)`);
  }
  if (resultado.red_compartida) {
    console.warn(`checkout: ${formatearNumeroPedido(resultado.numero)} queda para revisar (muchos pendientes desde la misma red)`);
  }
  // Un reintento que ganó la carrera dentro de crear_pedido viene con repetido: no se vuelve a mandar el email.
  return pedidoCheckout(resultado, resultado.repetido);
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
export async function procesarCheckout(entrada: unknown, deps: DepsCheckout): Promise<RespuestaCheckout> {
  try {
    const r = await crearPedidoCheckout(entrada, deps, { metodos: METODOS_PAGO_MANUALES });
    if (!r.ok) return r.respuesta;
    const p = r.pedido;
    // 7) Listo. Un reintento (repetido) no vuelve a mandar el email.
    if (!p.repetido) {
      await programarEmail(deps, { id: p.id, numero: p.numero, tokenHash: p.tokenHash, token: p.token, para: p.email });
    }
    return creado(p.numero, p.token, p.total, esManual(p.metodoPago) ? p.metodoPago : 'transferencia');
  } catch (error) {
    console.error(`checkout: error interno (${describirError(error)})`);
    return { status: 500, cuerpo: { ok: false, error: 'interno' } };
  }
}

const MOTIVO_SIN_EMAIL = {
  no_encontrado: 'el pedido no existe',
  ya_enviado: 'ya se mandó',
  destinatario: 'otro email al mismo destinatario hace menos de 10 min',
  destinatario_dia: `ya van ${String(MAX_EMAILS_POR_DESTINATARIO_DIA)} emails al mismo destinatario en las últimas 24 h`,
  ip: `más de ${String(MAX_EMAILS_POR_IP_HORA)} emails desde la misma conexión en la última hora`,
  global: `más de ${String(MAX_EMAILS_GLOBAL_HORA)} emails en la última hora`,
  cuota_dia: 'se llegó a la cuota diaria de emails de la tienda (settings.max_emails_dia): solo salen las alertas a la admin',
} as const;

/**
 * Email "Recibimos tu pedido": en segundo plano si se puede; nunca tira error. Como cualquiera puede
 * escribir cualquier email en el checkout, va SIN texto de la clienta (saludo genérico), con el link
 * "¿No hiciste este pedido? Cancelalo" y con presupuestos (registrar_email_pedido): uno por destinatario
 * (normalizado) cada 10 minutos y MAX_EMAILS_POR_DESTINATARIO_DIA cada 24 h, MAX_EMAILS_POR_IP_HORA por
 * conexión y MAX_EMAILS_GLOBAL_HORA en toda la tienda (al pasar el global queda un ERROR en el log y, si
 * está settings.email_avisos_admin, un email a la admin: alerta). Además cuenta en la cuota diaria de emails
 * de la tienda (settings.max_emails_dia): al 80 %, UNA alerta a la admin; al llegar, la confirmación se omite
 * (ERROR en el log) y quedan las últimas para las alertas. Si no sale, la página del pedido igual ofrece
 * cancelar, y el link del pedido lo tiene quien hizo la compra.
 */
async function programarEmail(
  deps: DepsCheckout,
  pedido: { id: string; numero: number; tokenHash: string; token: string; para: string },
): Promise<void> {
  const enviador = deps.email;
  if (!enviador) return;
  const numero = formatearNumeroPedido(pedido.numero);
  const tarea = (async () => {
    const registro = await deps.repo.registrarEmailPedido(pedido.id, {
      intervaloSegundos: INTERVALO_EMAIL_PEDIDO_SEGUNDOS,
      maxPorDestinatarioDia: MAX_EMAILS_POR_DESTINATARIO_DIA,
      maxPorIpHora: MAX_EMAILS_POR_IP_HORA,
      maxGlobalHora: MAX_EMAILS_GLOBAL_HORA,
    });
    // Esta tarea ya va en segundo plano (o se espera): los avisos a la admin se esperan acá adentro.
    const depsAviso = { repo: deps.repo, email: enviador, origen: deps.origen };
    if (!registro.ok) {
      const texto = `email: no se manda la confirmación de ${numero} (${MOTIVO_SIN_EMAIL[registro.motivo]})`;
      if (registro.motivo === 'global') {
        console.error(`ALERTA ${texto}: posible abuso del checkout para mandar emails`);
        await avisarAlerta(depsAviso, 'alerta-emails');
      } else if (registro.motivo === 'cuota_dia') {
        console.error(texto);
      } else console.warn(texto);
      return;
    }
    if (registro.alerta_cuota) await avisarCuotaEmails(depsAviso);
    const datos = await deps.repo.pedidoCliente(pedido.numero, pedido.tokenHash);
    if (!datos) return;
    const origen = deps.origen ?? '';
    const email = emailPedidoRecibido(datos, {
      urlPedido: `${origen}${urlPedidoConToken(pedido.numero, pedido.token)}`,
      urlCancelar: `${origen}${urlPedidoConToken(pedido.numero, pedido.token, { cancelar: true })}`,
      urlSeguimiento: `${origen}/seguimiento`,
    });
    await enviador.enviar({ para: pedido.para, ...email, idempotencia: `pedido-recibido/${numero}` });
  })().catch((error: unknown) => {
    console.error(`email: no se pudo enviar la confirmación de ${numero} (${describirError(error)})`);
  });
  if (deps.enSegundoPlano) deps.enSegundoPlano(tarea);
  else await tarea;
}
