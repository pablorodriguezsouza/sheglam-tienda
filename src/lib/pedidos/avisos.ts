/**
 * Avisos por email a la admin, mientras no existe el panel (fase 5): cada comprobante subido y las alertas
 * (fuerza bruta de cupones, presupuestos de emails, siteverify). Solo si están settings.email_avisos_admin
 * (NULL = no se avisa) y RESEND_API_KEY.
 *
 * Presupuestos (registrar_aviso_admin, en la base):
 *   - MAX_AVISOS_COMPROBANTE_HORA avisos de comprobante y MAX_ALERTAS_ADMIN_HORA alertas de cada tipo por hora
 *     (y como mucho MAX_ALERTAS_ADMIN_DIA de cada tipo en 24 h);
 *   - la cuota diaria de emails de la tienda (settings.max_emails_dia): las alertas son críticas (van por su
 *     propio cupo, RESERVA_EMAILS_CRITICOS_DIA, sin gastar la cuota); los avisos de comprobante, no.
 * Lo que no entra se omite con un aviso en el log y se cuenta, con su número de pedido (hasta
 * MAX_AVISOS_OMITIDOS_LISTADOS): el próximo email que sale los LISTA (un aviso real tapado por muchos
 * falsos no se pierde).
 *
 * Al llegar al 80 % de la cuota diaria (lo dice la base, una vez por día, en cualquier email que se
 * registre), sale UNA alerta 'alerta-cuota-emails'.
 *
 * Nunca llevan texto de la clienta (solo número de pedido, total y cantidades) y nunca hacen fallar la
 * request: van en segundo plano si se puede (ctx.waitUntil) y cualquier error queda en el log.
 */
import { MAX_COMPROBANTES } from '../checkout/contrato';
import {
  MAX_ALERTAS_ADMIN_DIA,
  MAX_ALERTAS_ADMIN_HORA,
  MAX_ALERTAS_MP_HORA,
  MAX_AVISOS_COMPROBANTE_HORA,
  MAX_CUPONES_FALLIDOS_HORA,
  MAX_EMAILS_GLOBAL_HORA,
  MAX_SITEVERIFY_POR_MINUTO,
  RESERVA_EMAILS_CRITICOS_DIA,
  UMBRAL_ALERTA_EMAILS_DIA_PCT,
} from '../checkout/limites';
import { emailAlertaAdmin, emailAvisoComprobante, type Email } from '../email/plantillas';
import type { EnviadorEmail } from '../email/resend';
import { formatearNumeroPedido } from '../formato/numeroPedido';
import type { RepositorioPedidos } from './repositorio';
import { describirError } from './seguridad';

export interface DepsAviso {
  repo: RepositorioPedidos;
  /** Sin enviador (falta RESEND_API_KEY) no se avisa ni se consume el presupuesto. */
  email?: EnviadorEmail | null | undefined;
  /** Origen absoluto del sitio (https://sheglam.uy) para el link al panel. */
  origen?: string | undefined;
  /** ctx.waitUntil: si está, el aviso sigue después de responder; si no, se espera. */
  enSegundoPlano?: ((tarea: Promise<unknown>) => void) | undefined;
}

export type TipoAlertaAdmin = 'alerta-cupones' | 'alerta-emails' | 'alerta-cuota-emails' | 'alerta-turnstile';
export type TipoAvisoAdmin = 'comprobante' | 'alerta-mercadopago' | TipoAlertaAdmin;

/** Lo que se omitió desde el último aviso del mismo tipo (para listarlo en este). */
export interface Omitidos {
  cantidad: number;
  /** 'SG-000123', … (hasta MAX_AVISOS_OMITIDOS_LISTADOS; el resto solo está en `cantidad`). */
  numeros: string[];
}

/**
 * La base dijo que este email llegó al 80 % de la cuota diaria (una vez por día): ERROR en el log y UNA
 * alerta a la admin. Se espera adentro de la tarea que la llama (que ya va en segundo plano o se espera).
 */
export async function avisarCuotaEmails(deps: DepsAviso): Promise<void> {
  console.error(
    `ALERTA emails: se llegó al ${String(UMBRAL_ALERTA_EMAILS_DIA_PCT)} % de la cuota diaria (settings.max_emails_dia); al llegar al 100 % solo salen las alertas a la admin`,
  );
  await avisarAlerta({ ...deps, enSegundoPlano: undefined }, 'alerta-cuota-emails');
}

async function avisar(
  deps: DepsAviso,
  tipo: TipoAvisoAdmin,
  maxHora: number,
  descripcion: string,
  armar: (omitidos: Omitidos) => Email & { idempotencia?: string },
  numero?: number,
): Promise<void> {
  const enviador = deps.email;
  if (!enviador) return;
  const tarea = (async () => {
    const registro = await deps.repo.registrarAvisoAdmin(tipo, maxHora, numero ?? null);
    if (!registro.ok) {
      if (registro.motivo === 'presupuesto') {
        console.warn(
          `aviso admin: se omite ${descripcion} (se pasó el presupuesto de avisos "${tipo}": ${String(maxHora)} por hora${tipo === 'comprobante' ? '' : ` y ${String(MAX_ALERTAS_ADMIN_DIA)} por día`}; va listado en el próximo)`,
        );
      } else if (registro.motivo === 'cuota_dia') {
        console.error(`aviso admin: se omite ${descripcion} (se llegó a la cuota diaria de emails: settings.max_emails_dia; va listado en el próximo)`);
      }
      return;
    }
    await enviador.enviar({
      para: registro.email,
      ...armar({ cantidad: registro.omitidos, numeros: registro.omitidos_numeros.map(formatearNumeroPedido) }),
    });
    if (registro.alerta_cuota) await avisarCuotaEmails(deps);
  })().catch((error: unknown) => {
    console.error(`aviso admin: no se pudo mandar ${descripcion} (${describirError(error)})`);
  });
  if (deps.enSegundoPlano) deps.enSegundoPlano(tarea);
  else await tarea;
}

export interface ComprobanteSubido {
  numero: number;
  total: number;
  cantidad: number;
  reservaVenceAt: string | null;
  extendida: boolean;
  revisar: boolean;
}

/** "Se subió un comprobante" (MAX_AVISOS_COMPROBANTE_HORA por hora). */
export function avisarComprobanteSubido(deps: DepsAviso, c: ComprobanteSubido): Promise<void> {
  const numero = formatearNumeroPedido(c.numero);
  return avisar(
    deps,
    'comprobante',
    MAX_AVISOS_COMPROBANTE_HORA,
    `el comprobante de ${numero}`,
    (omitidos) => ({
      ...emailAvisoComprobante({
        numero,
        carpeta: `pedidos/${String(c.numero)}/`,
        total: c.total,
        cantidad: Math.min(c.cantidad, MAX_COMPROBANTES),
        reservaVenceAt: c.reservaVenceAt,
        extendida: c.extendida,
        revisar: c.revisar,
        omitidos: omitidos.cantidad,
        omitidosNumeros: omitidos.numeros,
        urlPanel: `${deps.origen ?? ''}/admin/pedidos/${numero}`,
      }),
      idempotencia: `aviso-comprobante/${numero}/${String(c.cantidad)}`,
    }),
    c.numero,
  );
}

const ALERTAS = {
  'alerta-cupones': {
    titulo: 'posible fuerza bruta de cupones',
    detalle: [
      `Hubo más de ${String(MAX_CUPONES_FALLIDOS_HORA)} cupones fallidos en la última hora (en la vista previa del carrito o al confirmar: alguien puede estar probando códigos desde muchas conexiones).`,
      'Mientras siga así, la vista previa del carrito no valida cupones: las clientas los ven como "se valida al confirmar" y el checkout los aplica al confirmar (con Turnstile).',
      'Revisá los logs del Worker y la regla de rate limiting del WAF de Cloudflare (README → Pedidos). Los códigos privados tienen que ser largos y aleatorios.',
    ],
  },
  'alerta-emails': {
    titulo: 'se pasó el presupuesto de emails de confirmación',
    detalle: [
      `Se mandaron más de ${String(MAX_EMAILS_GLOBAL_HORA)} emails de "Recibimos tu pedido" en la última hora. Los pedidos nuevos se siguen creando, pero sin email, hasta que baje.`,
      'Puede ser alguien usando el checkout para mandarle emails a otras personas: revisá los pedidos recientes y los logs del Worker.',
    ],
  },
  'alerta-cuota-emails': {
    titulo: `se llegó al ${String(UMBRAL_ALERTA_EMAILS_DIA_PCT)} % de la cuota diaria de emails`,
    detalle: [
      `La tienda ya mandó hoy el ${String(UMBRAL_ALERTA_EMAILS_DIA_PCT)} % de los emails del día (settings.max_emails_dia: de fábrica 90, porque el plan gratis de Resend manda 100 por día). Cuentan las confirmaciones y los avisos de comprobante (las alertas van aparte).`,
      `Al llegar al 100 %, hasta mañana (día UTC) no salen más confirmaciones ni avisos de comprobante (los pedidos se crean igual y los avisos omitidos van listados en el próximo); las alertas siguen saliendo por su propio cupo (${String(RESERVA_EMAILS_CRITICOS_DIA)} por día).`,
      'Si fue un día de muchas ventas, conviene contratar un plan mayor de Resend y subir max_emails_dia (lo vas a poder editar desde el panel en la fase 5). Si no, puede ser abuso: revisá los pedidos recientes y los logs del Worker.',
    ],
  },
  'alerta-turnstile': {
    titulo: 'demasiadas verificaciones de Turnstile',
    detalle: [
      `Hubo más de ${String(MAX_SITEVERIFY_POR_MINUTO)} verificaciones de Turnstile (el "no soy un robot" del checkout) en un minuto, desde muchas conexiones distintas.`,
      'Es solo una alerta: el checkout sigue funcionando (cada conexión tiene su propio tope). Puede ser un ataque repartido: revisá los logs del Worker y la regla de rate limiting del WAF de Cloudflare y, si lo es, activá "Under Attack Mode" en Cloudflare (Security → Settings) mientras dure (README → Pedidos).',
    ],
  },
} as const satisfies Record<TipoAlertaAdmin, { titulo: string; detalle: readonly string[] }>;

/** Alerta (MAX_ALERTAS_ADMIN_HORA por hora por tipo), además del ERROR en el log que deja quien la llama. */
export function avisarAlerta(deps: DepsAviso, tipo: TipoAlertaAdmin): Promise<void> {
  const alerta = ALERTAS[tipo];
  return avisar(deps, tipo, MAX_ALERTAS_ADMIN_HORA, `la alerta "${alerta.titulo}"`, (omitidos) =>
    emailAlertaAdmin({ titulo: alerta.titulo, detalle: [...alerta.detalle], omitidos: omitidos.cantidad }),
  );
}

// ---------------------------------------------------------------------------
// Mercado Pago (src/lib/mercadopago/pago.ts): pagos que no se pudieron aplicar solos. Son reales (salen del
// estado que devuelve la API de Mercado Pago, que nadie de afuera puede inventar), así que van por el cupo de
// alertas críticas, con MAX_ALERTAS_MP_HORA por hora; las omitidas quedan listadas en la próxima. Además, el
// pedido queda para revisar y con la nota en su historial (order_events).
// ---------------------------------------------------------------------------
export type AlertaMercadoPago =
  | 'monto_no_coincide'
  | 'pago_sin_stock'
  | 'pago_cancelado'
  | 'reembolso'
  | 'contracargo'
  | 'revisar'
  | 'order_distinta';

const ALERTAS_MP: Readonly<Record<AlertaMercadoPago, { titulo: string; detalle: string; urgente: boolean }>> = {
  monto_no_coincide: {
    titulo: 'un pago de Mercado Pago no coincide con el pedido',
    detalle: 'Mercado Pago dice que la order está pagada, pero la moneda o el monto no coinciden con el total del pedido. NO se marcó como pagado: revisá la order en Mercado Pago.',
    urgente: false,
  },
  pago_sin_stock: {
    titulo: 'URGENTE: se pagó un pedido cancelado y no hay stock',
    detalle: 'Se acreditó el pago de un pedido que ya se había cancelado por vencimiento, y no queda stock para reactivarlo. Reembolsá el pago en Mercado Pago o conseguí el producto y reactivalo a mano.',
    urgente: true,
  },
  pago_cancelado: {
    titulo: 'URGENTE: se pagó un pedido cancelado',
    detalle: 'Se acreditó el pago de un pedido cancelado a mano. Reactivalo y marcalo pagado a mano, o reembolsá el pago en Mercado Pago.',
    urgente: true,
  },
  reembolso: {
    titulo: 'se reembolsó un pago de Mercado Pago',
    detalle: 'Un pedido pagado con Mercado Pago tiene un reembolso. El stock no se tocó: si el pedido no sale, cancelalo y devolvé el stock a mano.',
    urgente: false,
  },
  contracargo: {
    titulo: 'contracargo en Mercado Pago',
    detalle: 'La clienta desconoció un pago con tarjeta (contracargo). El stock no se tocó: revisá el pedido y el caso en Mercado Pago.',
    urgente: true,
  },
  revisar: {
    titulo: 'un pago de Mercado Pago quedó en un estado no previsto',
    detalle: 'La order de Mercado Pago quedó en un estado que la tienda no aplica sola. No se tocó el pedido: revisalo en Mercado Pago.',
    urgente: false,
  },
  order_distinta: {
    titulo: 'URGENTE: un pago de Mercado Pago apunta a un pedido que tiene otra order',
    detalle: 'Hay una order de Mercado Pago pagada con la referencia de un pedido que ya tenía otra order. No se tocó el pedido: revisá la order en Mercado Pago y reembolsala si corresponde.',
    urgente: true,
  },
};

export function avisarAlertaMercadoPago(deps: DepsAviso, alerta: { numero: number; tipo: AlertaMercadoPago }): Promise<void> {
  const a = ALERTAS_MP[alerta.tipo];
  const numero = formatearNumeroPedido(alerta.numero);
  return avisar(
    deps,
    'alerta-mercadopago',
    MAX_ALERTAS_MP_HORA,
    `la alerta de Mercado Pago de ${numero}`,
    (omitidos) => ({
      ...emailAlertaAdmin({
        titulo: `${a.titulo} (${numero})`,
        detalle: [
          `Pedido ${numero}. ${a.detalle}`,
          'El pedido quedó marcado para revisar y el detalle está en su historial.',
          ...(omitidos.numeros.length > 0 ? [`Alertas de Mercado Pago que no te pudimos mandar antes: ${omitidos.numeros.join(', ')}.`] : []),
        ],
        omitidos: omitidos.cantidad,
      }),
      idempotencia: `alerta-mp/${numero}/${alerta.tipo}`,
    }),
    alerta.numero,
  );
}

export const ALERTA_MP_URGENTE = (tipo: AlertaMercadoPago): boolean => ALERTAS_MP[tipo].urgente;
