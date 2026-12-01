/**
 * Analítica de e-commerce: ver_producto, agregar_al_carrito, iniciar_checkout y compra.
 *
 * Hoy NO se envía nada a terceros: cada evento se emite solo dentro de la página (CustomEvent
 * 'sheglam:analitica', útil para probar). Está preparada para Meta Pixel y GA4, que se cargan SOLO si:
 *   1. están activados por variable (PUBLIC_META_PIXEL_ID / PUBLIC_GA4_ID, leídas en el servidor y puestas en
 *      <html data-meta-pixel / data-ga4>), y
 *   2. la clienta tocó "Aceptar" en el aviso (consentimientoOtorgado(), src/lib/consentimiento.ts). Con alguna
 *      activada, el aviso pide el consentimiento solo.
 * Cloudflare Web Analytics (sin cookies, sin consentimiento) es aparte: un beacon en el layout.
 *
 * Los eventos llevan ids, nombres de producto, cantidades y montos. NUNCA datos personales: los tipos no los
 * tienen y sanearItem descarta cualquier otro campo.
 */
import { almacenLocal, consentimientoOtorgado } from './consentimiento';

export const MONEDA = 'UYU';

export interface ItemAnalitica {
  /** Id del producto (uuid). En la compra puede faltar (la vista pública del pedido no trae ids). */
  id?: string | undefined;
  nombre: string;
  /** Precio unitario de lista, en pesos. */
  precio: number;
  cantidad: number;
  /** "M / Negro". */
  variante?: string | undefined;
  categoria?: string | undefined;
}

export type EventoAnalitica =
  | { tipo: 'ver_producto'; item: ItemAnalitica }
  | { tipo: 'agregar_al_carrito'; items: ItemAnalitica[] }
  | { tipo: 'iniciar_checkout'; items: ItemAnalitica[]; valor: number }
  | { tipo: 'compra'; pedido: string; items: ItemAnalitica[]; valor: number; envio?: number | undefined };

export interface ConfigAnalitica {
  /** Token del beacon de Cloudflare Web Analytics. */
  cfToken: string | null;
  metaPixelId: string | null;
  ga4Id: string | null;
}

const FORMATOS = {
  cfToken: /^[a-f0-9]{32}$/i,
  metaPixelId: /^\d{6,20}$/,
  ga4Id: /^G-[A-Z0-9]{4,20}$/,
} as const;

/** Solo valores con el formato esperado (nunca se mete cualquier cosa en la URL de un script). */
export function validarConfigAnalitica(crudo: { [K in keyof ConfigAnalitica]?: string | null | undefined }): ConfigAnalitica {
  const valor = (clave: keyof ConfigAnalitica) => {
    const v = crudo[clave]?.trim() ?? '';
    return FORMATOS[clave].test(v) ? v : null;
  };
  return { cfToken: valor('cfToken'), metaPixelId: valor('metaPixelId'), ga4Id: valor('ga4Id') };
}

const texto = (v: unknown, max = 120) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const monto = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v * 100) / 100 : 0);
const cantidad = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? Math.min(v, 99) : 1);

/** Copia solo los campos conocidos, con tipos y largos acotados. */
export function sanearItem(item: ItemAnalitica): ItemAnalitica {
  const id = texto(item.id, 64);
  const variante = texto(item.variante, 60);
  const categoria = texto(item.categoria, 60);
  return {
    ...(id ? { id } : {}),
    nombre: texto(item.nombre),
    precio: monto(item.precio),
    cantidad: cantidad(item.cantidad),
    ...(variante ? { variante } : {}),
    ...(categoria ? { categoria } : {}),
  };
}

const itemsDe = (e: EventoAnalitica) => (e.tipo === 'ver_producto' ? [e.item] : e.items).map(sanearItem);
const valorDe = (e: EventoAnalitica, items: ItemAnalitica[]) =>
  e.tipo === 'iniciar_checkout' || e.tipo === 'compra' ? monto(e.valor) : monto(items.reduce((s, i) => s + i.precio * i.cantidad, 0));

/** Evento estándar de Meta Pixel: [nombre, parámetros, opciones (eventID para no duplicar la compra)]. */
export function cargaMeta(e: EventoAnalitica): [string, Record<string, unknown>, Record<string, string>?] {
  const items = itemsDe(e);
  const comun = {
    content_type: 'product',
    content_ids: items.flatMap((i) => (i.id ? [i.id] : [])),
    contents: items.map((i) => ({ id: i.id ?? i.nombre, quantity: i.cantidad, item_price: i.precio })),
    value: valorDe(e, items),
    currency: MONEDA,
  };
  switch (e.tipo) {
    case 'ver_producto':
      return ['ViewContent', { ...comun, content_name: items[0]?.nombre ?? '' }];
    case 'agregar_al_carrito':
      return ['AddToCart', comun];
    case 'iniciar_checkout':
      return ['InitiateCheckout', { ...comun, num_items: items.reduce((s, i) => s + i.cantidad, 0) }];
    case 'compra':
      return ['Purchase', { ...comun, num_items: items.reduce((s, i) => s + i.cantidad, 0) }, { eventID: texto(e.pedido, 32) }];
  }
}

/** Evento recomendado de GA4: [nombre, parámetros]. */
export function cargaGa4(e: EventoAnalitica): [string, Record<string, unknown>] {
  const items = itemsDe(e);
  const comun = {
    currency: MONEDA,
    value: valorDe(e, items),
    items: items.map((i) => ({
      ...(i.id ? { item_id: i.id } : {}),
      item_name: i.nombre,
      price: i.precio,
      quantity: i.cantidad,
      ...(i.variante ? { item_variant: i.variante } : {}),
      ...(i.categoria ? { item_category: i.categoria } : {}),
    })),
  };
  switch (e.tipo) {
    case 'ver_producto':
      return ['view_item', comun];
    case 'agregar_al_carrito':
      return ['add_to_cart', comun];
    case 'iniciar_checkout':
      return ['begin_checkout', comun];
    case 'compra':
      return ['purchase', { ...comun, transaction_id: texto(e.pedido, 32), ...(e.envio !== undefined ? { shipping: monto(e.envio) } : {}) }];
  }
}

type Funcion = (...args: unknown[]) => void;
export interface VentanaAnalitica {
  fbq?: Funcion & { queue?: unknown[]; callMethod?: Funcion; push?: Funcion; loaded?: boolean; version?: string };
  _fbq?: unknown;
  gtag?: Funcion;
  dataLayer?: unknown[];
}

export interface EntornoAnalitica {
  config: Pick<ConfigAnalitica, 'metaPixelId' | 'ga4Id'>;
  consentimiento: () => boolean;
  cargarScript: (src: string) => void;
  ventana: VentanaAnalitica;
  /** Aviso local de cada evento (CustomEvent en el navegador); no sale de la página. */
  notificar?: ((e: EventoAnalitica) => void) | undefined;
}

export function crearAnalitica(entorno: EntornoAnalitica) {
  const { config, ventana } = entorno;
  let activa = false;

  /** Carga Meta Pixel / GA4 si están activados Y hay consentimiento. Devuelve si quedaron cargados. */
  function activar(): boolean {
    if (activa) return true;
    if (!config.metaPixelId && !config.ga4Id) return false;
    if (!entorno.consentimiento()) return false;
    activa = true;
    if (config.metaPixelId) {
      // Cola de Meta (el snippet oficial, sin el script en línea): los llamados quedan en espera hasta que carga.
      const fbq: NonNullable<VentanaAnalitica['fbq']> = Object.assign(
        (...args: unknown[]) => (fbq.callMethod ? fbq.callMethod(...args) : fbq.queue?.push(args)),
        { queue: [] as unknown[], loaded: true, version: '2.0' },
      );
      fbq.push = fbq;
      ventana.fbq = fbq;
      ventana._fbq ??= fbq;
      entorno.cargarScript('https://connect.facebook.net/en_US/fbevents.js');
      fbq('init', config.metaPixelId);
      fbq('track', 'PageView');
    }
    if (config.ga4Id) {
      const dataLayer = (ventana.dataLayer ??= []);
      // gtag.js espera el objeto `arguments`, no un array.
      ventana.gtag = function gtag() {
        // eslint-disable-next-line prefer-rest-params
        dataLayer.push(arguments);
      };
      entorno.cargarScript(`https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(config.ga4Id)}`);
      ventana.gtag('js', new Date());
      ventana.gtag('config', config.ga4Id);
    }
    return true;
  }

  function registrar(evento: EventoAnalitica) {
    entorno.notificar?.(evento);
    if (!activar()) return;
    if (config.metaPixelId) {
      const [nombre, datos, opciones] = cargaMeta(evento);
      ventana.fbq?.('track', nombre, datos, ...(opciones ? [opciones] : []));
    }
    if (config.ga4Id) ventana.gtag?.('event', ...cargaGa4(evento));
  }

  return { activar, registrar };
}

// ---------------------------------------------------------------------------------------------------------
// En el navegador

let instancia: ReturnType<typeof crearAnalitica> | null = null;

function delNavegador() {
  if (instancia) return instancia;
  const raiz = document.documentElement;
  const { metaPixelId, ga4Id } = validarConfigAnalitica({ metaPixelId: raiz.dataset['metaPixel'], ga4Id: raiz.dataset['ga4'] });
  instancia = crearAnalitica({
    config: { metaPixelId, ga4Id },
    consentimiento: () => consentimientoOtorgado(),
    cargarScript: (src) => {
      const script = document.createElement('script');
      script.async = true;
      script.src = src;
      document.head.append(script);
    },
    ventana: window as unknown as VentanaAnalitica,
    notificar: (detail) => document.dispatchEvent(new CustomEvent('sheglam:analitica', { detail })),
  });
  return instancia;
}

/** Registra un evento. Nunca rompe la página (la analítica es secundaria). */
export function registrarEvento(evento: EventoAnalitica): void {
  try {
    delNavegador().registrar(evento);
  } catch (error) {
    console.error('analítica:', error);
  }
}

/** Después de "Aceptar" en el aviso: carga las herramientas activadas en esta misma página. */
export function activarAnalitica(): void {
  try {
    delNavegador().activar();
  } catch (error) {
    console.error('analítica:', error);
  }
}

const CLAVE_COMPRAS = 'sg-analitica-compras';
type Almacen = Pick<Storage, 'getItem' | 'setItem'>;

/**
 * La compra se registra UNA vez por pedido en este navegador (la confirmación y el resultado del pago se pueden
 * recargar o abrir desde el email). Devuelve si la registró.
 */
export function registrarCompraUnaVez(
  evento: Extract<EventoAnalitica, { tipo: 'compra' }>,
  almacen: Almacen | null = almacenLocal(),
  registrar: (e: EventoAnalitica) => void = registrarEvento,
): boolean {
  let vistos: string[] = [];
  try {
    const crudo: unknown = JSON.parse(almacen?.getItem(CLAVE_COMPRAS) ?? '[]');
    vistos = Array.isArray(crudo) ? crudo.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    /* storage bloqueado o corrupto: se registra igual */
  }
  if (vistos.includes(evento.pedido)) return false;
  registrar(evento);
  try {
    almacen?.setItem(CLAVE_COMPRAS, JSON.stringify([...vistos, evento.pedido].slice(-20)));
  } catch {
    /* sin storage */
  }
  return true;
}
