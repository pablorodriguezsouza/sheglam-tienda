/**
 * Topes de un pedido y límites anti-abuso. Los usan el carrito (navegador), el esquema Zod del checkout,
 * el servidor (src/lib/pedidos/*.ts) y, como defensa en profundidad, crear_pedido en la base
 * (supabase/migrations/20261116000001_pedidos.sql). Módulo sin dependencias para que el carrito no
 * arrastre Zod a todas las páginas.
 */

/** Unidades máximas de una misma variante (talle + color) en un pedido. */
export const MAX_UNIDADES_POR_VARIANTE = 10;
/** Unidades máximas de un pedido (sumando todas las líneas). */
export const MAX_UNIDADES_POR_PEDIDO = 20;
/** Comprobantes de transferencia que se pueden subir por pedido (se conservan todos; el vigente es el último). */
export const MAX_COMPROBANTES = 3;

export const MENSAJE_MAX_UNIDADES = `Podés llevar hasta ${String(MAX_UNIDADES_POR_PEDIDO)} prendas por pedido. Si necesitás más, escribinos por WhatsApp 🤎`;

// ---------------------------------------------------------------------------
// Límites por conexión (IP), jerárquicos
// ---------------------------------------------------------------------------
/**
 * Un mismo usuario controla bloques enteros de direcciones: en IPv6 a una casa o a un celular le dan un
 * /64 (y muchas veces un /56 o un /48); en IPv4 detrás de CGNAT muchas clientas comparten la misma IP.
 * Por eso cada pedido cuenta en TODOS los niveles de su IP, del más específico al menos:
 *
 *   | Nivel     | Pendientes sin comprobante                  | Todos los pendientes             | Intentos / 10 min |
 *   |-----------|---------------------------------------------|----------------------------------|-------------------|
 *   | IPv6 /64  | 4  → RECHAZA (429 'pendientes')             | 8 → RECHAZA                      | 20                |
 *   | IPv6 /56  | 8  → reserva corta + "revisar" (no rechaza) | 16 → reserva corta + "revisar"   | 150               |
 *   | IPv6 /48  | 16 → reserva corta + "revisar" (no rechaza) | 32 → reserva corta + "revisar"   | 300               |
 *   | IPv4 /32  | 10 → RECHAZA (alto por CGNAT)               | 20 → RECHAZA                     | 30                |
 *   | IPv4 /24  | 20 → reserva corta + "revisar" (no rechaza) | 40 → reserva corta + "revisar"   | 300               |
 *
 * La lógica: **solo se rechaza por la conexión individual** (/64 o /32). Los niveles amplios son redes
 * compartidas (CGNAT de un operador, una oficina, una universidad, el pool de /64 de un operador móvil):
 * ahí NO se bloquea a nadie, se DEGRADA. Si se pasan del tope, el pedido se crea igual, con la reserva corta
 * de settings.horas_reserva_red_compartida (6 h) y un evento 'revisar: muchos pendientes desde la misma red'
 * para la admin. Cuentan los pedidos pendientes SIN comprobante y con la reserva vigente; en la
 * conexión individual cuentan también los que la clienta canceló en las últimas 24 h.
 *
 * "Todos los pendientes": los pendientes con la reserva vigente CON o SIN comprobante, con un tope aparte y
 * más generoso (2× el de sin comprobante). Sin esto, subir un PDF cualquiera sacaba al pedido de la cuenta.
 * En la conexión individual (más los cancelados por la clienta en las últimas 24 h) RECHAZA: es un tope
 * TOTAL (no uno más para los que tienen comprobante): con 6 con comprobante y 2 sin, el noveno pedido de un
 * /64 se rechaza. En las redes amplias solo DEGRADA (reserva corta + "revisar"), igual que el otro tope:
 * así un PDF falso tampoco esquiva la marca de red compartida.
 *
 * Los intentos (rate limit) sí cortan en todos los niveles (429 'limite'), pero en los amplios el tope es
 * muy alto: un lanzamiento con cientos de clientas detrás del mismo CGNAT no tiene que chocar nunca. Se
 * evalúan del más específico al menos y se corta en el primero bloqueado. Y los contadores de los niveles
 * amplios SOLO los alimenta algo que ya costó un captcha válido o un token de pedido válido (ver
 * LIMITES_IP): una request basura cuenta solo en su propia conexión, así nadie bloquea a una red entera.
 *
 * El email y el teléfono NO son motivo de rechazo (cualquiera puede escribir el email de otra persona
 * y bloquearla). Solo son una señal: ver UMBRAL_REVISAR_CONTACTO.
 */
/** Ventana del rate limit de intentos de checkout (segundos). */
export const VENTANA_CHECKOUT_SEGUNDOS = 600;

export type FamiliaIp = 'ipv4' | 'ipv6';
export type ClaveNivelIp = 'v6-64' | 'v6-56' | 'v6-48' | 'v4-32' | 'v4-24';
/**
 * La conexión individual (IPv6 /64, IPv4 /32): el único nivel que rechaza y el único que cuenta una
 * request que todavía no costó nada (ni captcha ni token de pedido). El resto son redes compartidas.
 */
export const NIVELES_INDIVIDUALES = ['v6-64', 'v4-32'] as const satisfies readonly ClaveNivelIp[];
export type ClaveNivelIndividual = (typeof NIVELES_INDIVIDUALES)[number];

export function esNivelIndividual(nivel: ClaveNivelIp): nivel is ClaveNivelIndividual {
  return (NIVELES_INDIVIDUALES as readonly string[]).includes(nivel);
}

export interface NivelIp {
  /** Identificador estable (va en la clave del rate limit y en el HMAC de orders.ip_hashes). */
  nivel: ClaveNivelIp;
  prefijo: number;
  /** Pedidos pendiente_pago sin comprobante (reserva vigente) a partir de los cuales actúa el nivel. */
  maxPendientes: number;
  /**
   * true: al llegar a maxPendientes, rechaza (conexión individual). false: el pedido sale con reserva
   * corta y marcado para revisar (red compartida).
   */
  rechazaPendientes: boolean;
  /**
   * Tope de TODOS los pendientes con la reserva vigente (con o sin comprobante; en la conexión individual,
   * más los cancelados por la clienta en las últimas 24 h): 2× maxPendientes. Al llegar, la conexión
   * individual rechaza; una red amplia degrada (reserva corta + "revisar") igual que con maxPendientes.
   */
  maxPendientesTotales: number;
  /** Intentos de checkout (que llegan a la base) cada VENTANA_CHECKOUT_SEGUNDOS. */
  maxIntentos: number;
}

/** Niveles por familia, del más específico al menos (el orden importa: ver limitar_tasas y crear_pedido). */
export const NIVELES_IP: Readonly<Record<FamiliaIp, readonly NivelIp[]>> = {
  ipv6: [
    { nivel: 'v6-64', prefijo: 64, maxPendientes: 4, rechazaPendientes: true, maxPendientesTotales: 8, maxIntentos: 20 },
    { nivel: 'v6-56', prefijo: 56, maxPendientes: 8, rechazaPendientes: false, maxPendientesTotales: 16, maxIntentos: 150 },
    { nivel: 'v6-48', prefijo: 48, maxPendientes: 16, rechazaPendientes: false, maxPendientesTotales: 32, maxIntentos: 300 },
  ],
  ipv4: [
    { nivel: 'v4-32', prefijo: 32, maxPendientes: 10, rechazaPendientes: true, maxPendientesTotales: 20, maxIntentos: 30 },
    { nivel: 'v4-24', prefijo: 24, maxPendientes: 20, rechazaPendientes: false, maxPendientesTotales: 40, maxIntentos: 300 },
  ],
};

/** Tope de un rate limit por nivel de IP (mismos niveles que NIVELES_IP). */
export interface LimitePorNivel {
  ventanaSegundos: number;
  max: Readonly<Record<ClaveNivelIp, number>>;
}

/** Tope que se aplica SOLO a la conexión individual (lo que todavía no costó ni captcha ni token). */
export interface LimiteIndividual {
  ventanaSegundos: number;
  max: Readonly<Record<ClaveNivelIndividual, number>>;
}

const porNivel = (n: readonly NivelIp[], m: readonly NivelIp[]) =>
  Object.fromEntries([...n, ...m].map((x) => [x.nivel, x.maxIntentos])) as Record<ClaveNivelIp, number>;

/**
 * Rate limits por IP de los endpoints (cada 10 min), jerárquicos: se evalúan del nivel más específico al
 * menos y se corta en el primero bloqueado (limitar_tasas). La conexión individual (/64 y /32) mantiene los
 * topes de siempre; los niveles amplios frenan a quien rota direcciones dentro de su propio bloque (con un
 * /48 se tienen 65.536 /64) sin chocar con una red compartida.
 *
 * M1: los niveles AMPLIOS solo cuentan requests que ya costaron algo, para que nadie pueda bloquear a una
 * red compartida entera con requests basura (y que ese bloqueo no se sostenga solo):
 *   - checkout: la conexión individual antes de siteverify (LIMITES_IP.turnstile); todos los niveles recién
 *     DESPUÉS de que Turnstile verificó el token (en desarrollo, sin Turnstile, todos de una).
 *   - sesión, cancelar y comprobante: SOLO la conexión individual (B6: un token de pedido es reutilizable,
 *     así que tampoco alimenta las redes amplias); por pedido ya hay topes propios (3 comprobantes, el
 *     presupuesto de bytes, una sola cancelación).
 *   - cupón (vista previa): todos los niveles; su 429 nunca deja a nadie sin comprar (el código se valida
 *     igual al confirmar, con Turnstile).
 * Y si un nivel amplio ya está bloqueado, limitar_tasas no le suma: suma en la conexión individual de quien
 * insiste (que así se bloquea a sí misma) y el bloqueo amplio se libera solo en ≤ 2 ventanas.
 */
export const LIMITES_IP = {
  checkout: { ventanaSegundos: VENTANA_CHECKOUT_SEGUNDOS, max: porNivel(NIVELES_IP.ipv6, NIVELES_IP.ipv4) } satisfies LimitePorNivel,
  /** POST /api/cupones/validar (además del contador global de fallidas: MAX_CUPONES_FALLIDOS_HORA). */
  cupon: {
    ventanaSegundos: 600,
    max: { 'v6-64': 20, 'v6-56': 100, 'v6-48': 300, 'v4-32': 20, 'v4-24': 300 },
  } satisfies LimitePorNivel,
  /** POST /pedido/[numero]/sesion (canje del token del link del email). Solo la conexión individual (B6). */
  sesion: { ventanaSegundos: 600, max: { 'v6-64': 20, 'v4-32': 20 } } satisfies LimiteIndividual,
  /** POST /pedido/[numero]/cancelar. Solo la conexión individual (B6). */
  cancelar: { ventanaSegundos: 600, max: { 'v6-64': 10, 'v4-32': 10 } } satisfies LimiteIndividual,
  /** POST /pedido/[numero]/comprobante. Solo la conexión individual (B6). */
  comprobante: { ventanaSegundos: 600, max: { 'v6-64': 10, 'v4-32': 10 } } satisfies LimiteIndividual,
  /**
   * Intentos de Turnstile ANTES de llamar a siteverify (un contador barato para que nadie use el servidor
   * para martillar la API de Cloudflare): SOLO la conexión individual (todavía no costó nada: si contara en
   * los niveles amplios, diez IPs con tokens basura bloquearían a todo su /24). Más MAX_SITEVERIFY_POR_MINUTO
   * global (solo alerta). Cada intento de checkout pasa primero por acá, así que tiene al menos el tope de checkout (más
   * margen para los tokens vencidos o rechazados, que no llegan al rate limit de checkout).
   */
  turnstile: { ventanaSegundos: 600, max: { 'v6-64': 30, 'v4-32': 40 } } satisfies LimiteIndividual,
  /**
   * Panel de la admin (fase 5a). SOLO la conexión individual: es una sola persona y nada de esto cuesta un
   * captcha, así que una IP que martilla no puede bloquear a su red entera. Cuenta CADA intento (bueno o
   * malo), antes de llamar a Supabase Auth:
   *   - POST /admin/login: 10 cada 10 min → 429 "Hiciste muchos intentos seguidos. Esperá N min".
   *     Fuerza bruta repartida entre muchas IPs: la frena la contraseña de 12+ caracteres (create-admin) y
   *     el rate limit propio de Supabase Auth.
   *   - POST /admin/recuperar (pedir el link): 5 por hora (además, Supabase limita los emails de Auth).
   *   - POST /admin/recuperar/nueva (canjear el link y elegir la contraseña): 10 cada 10 min.
   * Con un IPv4 compartido (CGNAT), alguien en la misma IP podría trabar el login de la admin hasta 10 min:
   * se acepta (se libera solo; desde los datos del celular o el wifi de casa la IP es otra).
   */
  adminLogin: { ventanaSegundos: 600, max: { 'v6-64': 10, 'v4-32': 10 } } satisfies LimiteIndividual,
  adminRecuperar: { ventanaSegundos: 3600, max: { 'v6-64': 5, 'v4-32': 5 } } satisfies LimiteIndividual,
  adminNuevaContrasena: { ventanaSegundos: 600, max: { 'v6-64': 10, 'v4-32': 10 } } satisfies LimiteIndividual,
  /**
   * Fase 6b (clientas). SOLO la conexión individual (lo que todavía no costó nada no bloquea a una red; con
   * Turnstile configurado, cada intento además cuesta un captcha). Cuentan antes de leer la base.
   *   - POST /api/newsletter: además del presupuesto de confirmaciones por buzón (abajo).
   *   - POST /api/avisos-stock: una clienta puede pedir varios talles seguidos.
   *   - POST /seguimiento: anti-enumeración (número + email); el número es correlativo.
   *   - Confirmar / dar de baja (links firmados): no consultan nada sin una firma válida, pero igual tienen tope.
   */
  newsletter: { ventanaSegundos: 600, max: { 'v6-64': 10, 'v4-32': 20 } } satisfies LimiteIndividual,
  avisosStock: { ventanaSegundos: 600, max: { 'v6-64': 20, 'v4-32': 30 } } satisfies LimiteIndividual,
  seguimiento: { ventanaSegundos: 600, max: { 'v6-64': 10, 'v4-32': 20 } } satisfies LimiteIndividual,
  enlacesClientas: { ventanaSegundos: 600, max: { 'v6-64': 20, 'v4-32': 30 } } satisfies LimiteIndividual,
} as const;

// ---------------------------------------------------------------------------
// Newsletter y avisos de stock (fase 6b)
// ---------------------------------------------------------------------------
/** Entre dos emails de confirmación al mismo buzón (email normalizado). */
export const INTERVALO_CONFIRMACION_NEWSLETTER_SEGUNDOS = 600;
/** Confirmaciones por buzón (sumando sus variantes "+etiqueta" / con puntos de Gmail) en 24 h. */
export const MAX_CONFIRMACIONES_NEWSLETTER_DIA = 3;
/** El link de confirmación vence a los 7 días (después, hay que volver a suscribirse). */
export const VIGENCIA_CONFIRMACION_NEWSLETTER_SEGUNDOS = 7 * 24 * 60 * 60;
/** Avisos de stock por corrida del envío (POST /api/avisos-stock/enviar); el resto queda para la próxima. */
export const MAX_AVISOS_STOCK_POR_CORRIDA = 50;
/**
 * Seguimiento de pedido: la respuesta tarda al menos esto (ms), encuentre o no el pedido, para que el tiempo
 * de respuesta no diga si existe (anti-enumeración).
 */
export const TIEMPO_MINIMO_SEGUIMIENTO_MS = 600;
/** Lo mismo para el alta de la newsletter y de los avisos de stock (no revela si el email ya estaba). */
export const TIEMPO_MINIMO_ALTA_MS = 300;
/** Defaults de settings (un test verifica que coincidan con la migración). */
export const MAX_EMAILS_SUSCRIPCIONES_DIA_POR_DEFECTO = 30;
export const MAX_AVISOS_STOCK_POR_EMAIL_POR_DEFECTO = 10;

/**
 * Llamadas a siteverify por minuto en toda la tienda (cuentan solo las que pasaron el tope de su conexión).
 * Es SOLO una alerta (M2): al pasarlo, el checkout sigue normal (nunca 429: no deja a toda la tienda sin
 * checkout), queda un ERROR en el log y, si está settings.email_avisos_admin, un email a la admin (una por
 * hora). Ante un ataque, la respuesta es el "Under Attack Mode" de Cloudflare (README → Pedidos).
 */
export const MAX_SITEVERIFY_POR_MINUTO = 120;
export const VENTANA_SITEVERIFY_SEGUNDOS = 60;
/** Clave (global, sin IP) del contador de siteverify en rate_limits. */
export const CLAVE_SITEVERIFY_GLOBAL = 'turnstile-global:siteverify';

/**
 * Cupones FALLIDOS en el checkout por conexión individual (B3: el checkout no puede ser un oráculo de
 * códigos). Al pasarse, el checkout responde 422 'cupon' con el mensaje genérico SIN validar más códigos.
 * Cada fallido suma además al contador global (MAX_CUPONES_FALLIDOS_HORA), sin cortar el checkout.
 */
export const LIMITE_CUPONES_FALLIDOS_CHECKOUT = {
  ventanaSegundos: 600,
  max: { 'v6-64': 10, 'v4-32': 10 },
} as const satisfies LimiteIndividual;

/** 429 de comprobante, sesión y cancelar: siempre con la salida de WhatsApp (nadie queda sin salida). */
export function mensajeMuchosIntentos(reintentarEnSegundos: number): string {
  return `Hiciste muchos intentos. Probá de nuevo en ${String(Math.max(1, Math.ceil(reintentarEnSegundos / 60)))} min o escribinos por WhatsApp 🤎`;
}

/**
 * Validaciones de cupón FALLIDAS por hora en toda la tienda (fuerza bruta repartida entre muchas IPs).
 * Al pasarlo, la vista previa de cupones responde 429 a todo hasta que baje y queda un ERROR en el log
 * (alerta). Ver validar_cupon en la migración.
 */
export const MAX_CUPONES_FALLIDOS_HORA = 500;
/**
 * La vista previa del cupón respondió 429 (esta conexión o el contador global): el carrito lo guarda como
 * "se valida al confirmar", el checkout lo manda y el servidor lo valida al confirmar (con Turnstile).
 */
export const MENSAJE_CUPON_AL_CONFIRMAR = 'No pudimos verificar el cupón ahora; lo aplicamos al confirmar si es válido';

// ---------------------------------------------------------------------------
// Señal por contacto (no rechaza)
// ---------------------------------------------------------------------------
/**
 * Si el email (normalizado: sin "+etiqueta", Gmail sin puntos) o el teléfono ya tienen esta cantidad de
 * pedidos esperando el pago (reserva vigente), el pedido nuevo se crea igual, pero queda marcado para
 * revisar (evento NOTA_REVISAR_CONTACTO) y con la reserva corta de settings.horas_reserva_revisar_contacto.
 * Lo aplica crear_pedido (mismas constantes en SQL; un test verifica que coincidan).
 */
export const UMBRAL_REVISAR_CONTACTO = 3;
export const NOTA_REVISAR_CONTACTO = 'revisar: muchos pendientes con este contacto';
/** Evento de un pedido creado desde una red amplia que pasó su tope de pendientes (no se rechaza). */
export const NOTA_REVISAR_RED = 'revisar: muchos pendientes desde la misma red';

// ---------------------------------------------------------------------------
// Plazos de reserva: viven en settings (los edita el panel de la fase 5). Estos son los de fábrica
// (un test verifica que coincidan con los DEFAULT de la migración).
// ---------------------------------------------------------------------------
export const PLAZOS_RESERVA_POR_DEFECTO = {
  /** settings.horas_reserva_transferencia_inicial: al crear un pedido por transferencia. */
  transferenciaInicial: 12,
  /** settings.horas_reserva_con_comprobante: al subir el comprobante, contadas desde la subida. */
  conComprobante: 48,
  /** settings.horas_reserva_efectivo. */
  efectivo: 72,
  /** settings.horas_reserva_red_compartida: muchos pendientes desde la misma red amplia. */
  redCompartida: 6,
  /** settings.horas_reserva_revisar_contacto: muchos pendientes con el mismo email o teléfono. */
  revisarContacto: 12,
  /** settings.horas_reserva_mercadopago: pago con Mercado Pago (la order vence a la par). */
  mercadoPago: 2,
} as const;

// ---------------------------------------------------------------------------
// Mercado Pago: reconciliación de pedidos vencidos (POST /api/mercadopago/reconciliar, por cron)
// ---------------------------------------------------------------------------
/**
 * Un pedido de Mercado Pago con la reserva vencida hace más que esto se consulta a Mercado Pago y, si nadie
 * pagó, se cancela (la order vence a la par de la reserva: el margen cubre un pago que se está procesando).
 */
export const GRACIA_RECONCILIACION_MP_MINUTOS = 15;
/** Pedidos por corrida (el resto queda para la siguiente). */
export const MAX_RECONCILIAR_MP_POR_CORRIDA = 25;
/**
 * Si a la reserva le quedan menos minutos que esto, no se crea la order (la clienta no llegaría a pagar):
 * solo pasa en un reintento muy tardío de un intento que no terminó.
 */
export const MIN_MINUTOS_ORDER_MP = 10;
/**
 * /pago/resultado consulta la order a Mercado Pago si el pedido sigue pendiente y la última consulta fue hace
 * más que esto (recargar la página no martilla la API).
 */
export const INTERVALO_SINCRONIZAR_RESULTADO_SEGUNDOS = 5;
/** Alertas de Mercado Pago a la admin por hora (pagos que no coinciden, sin stock, reembolsos…). */
export const MAX_ALERTAS_MP_HORA = 3;

// ---------------------------------------------------------------------------
// Emails de confirmación (registrar_email_pedido)
// ---------------------------------------------------------------------------
/** Uno por destinatario (email normalizado) si el anterior se mandó hace menos de esto. */
export const INTERVALO_EMAIL_PEDIDO_SEGUNDOS = 600;
/** Por destinatario (email normalizado) en las últimas 24 h (además del intervalo de 10 minutos). */
export const MAX_EMAILS_POR_DESTINATARIO_DIA = 3;
/** Por conexión individual (/64 o /32) en la última hora. */
export const MAX_EMAILS_POR_IP_HORA = 5;
/** En toda la tienda en la última hora (al pasarlo queda un ERROR en el log: alerta). */
export const MAX_EMAILS_GLOBAL_HORA = 300;

// ---------------------------------------------------------------------------
// Cuota diaria de emails (confirmaciones + avisos de comprobante): settings.max_emails_dia. Las alertas
// críticas van por su propio cupo (RESERVA_EMAILS_CRITICOS_DIA) y no la gastan (B5).
// ---------------------------------------------------------------------------
/**
 * De fábrica 90: el plan gratis de Resend manda 100 por día. Si contratan un plan mayor, se sube
 * settings.max_emails_dia (lo edita el panel de la fase 5). Un test verifica que coincida con el DEFAULT.
 */
export const MAX_EMAILS_DIA_POR_DEFECTO = 90;
/** Al llegar a este % de la cuota del día, UNA alerta a la admin (una vez por día). */
export const UMBRAL_ALERTA_EMAILS_DIA_PCT = 80;
/**
 * Alertas a la admin (críticas) por día, en un contador APARTE (emails_dia.criticos, B5): no suman en la
 * cuota de settings.max_emails_dia, así un día de alertas no le quita cupo a las confirmaciones, y siguen
 * saliendo con la cuota agotada (90 + 10 = los 100 de Resend). Con la cuota agotada, las confirmaciones y
 * los avisos de comprobante se omiten (con un log; los avisos quedan listados en el próximo).
 */
export const RESERVA_EMAILS_CRITICOS_DIA = 10;

// ---------------------------------------------------------------------------
// Comprobantes de transferencia
// ---------------------------------------------------------------------------
/**
 * Bytes de comprobantes por conexión individual (/64 o /32) por día (America/Montevideo). Al pasarse,
 * 429 con MENSAJE_PRESUPUESTO_BYTES. Una clienta real sube 1 a 3 archivos de menos de 5 MB. Se descuentan
 * dentro de registrar_comprobante (solo lo que quedó registrado); antes de subir, solo se mira.
 */
export const MAX_BYTES_COMPROBANTES_DIA = 50 * 1024 * 1024;
export const MENSAJE_PRESUPUESTO_BYTES = 'Ya subiste muchos archivos hoy. Probá de nuevo mañana o mandalo por WhatsApp 🤎';

// ---------------------------------------------------------------------------
// Avisos por email a la admin (settings.email_avisos_admin; NULL = no se manda nada)
// ---------------------------------------------------------------------------
/** "Se subió un comprobante": como mucho estos por hora; los que se omiten van listados en el próximo. */
export const MAX_AVISOS_COMPROBANTE_HORA = 30;
/** Números de pedido omitidos que se guardan para listarlos en el próximo aviso (el resto, solo contados). */
export const MAX_AVISOS_OMITIDOS_LISTADOS = 50;
/** Alertas (fuerza bruta de cupones, presupuestos de emails, siteverify): una por hora por tipo. */
export const MAX_ALERTAS_ADMIN_HORA = 1;
/** …y como mucho estas por tipo en las últimas 24 h (B5; c_max_alertas_dia en registrar_aviso_admin). */
export const MAX_ALERTAS_ADMIN_DIA = 3;
