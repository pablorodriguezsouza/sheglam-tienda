/**
 * Pedido visto por la clienta (/pedido/SG-000123). Sin login: la llave es el token del pedido, que tiene
 * 256 bits. En la base solo está su hash, así que un volcado de la base no da acceso.
 *
 * El token nunca viaja en una URL que llegue al servidor:
 *   - Al confirmar la compra, POST /api/checkout deja la cookie HttpOnly del pedido (Path=/pedido/<numero>)
 *     y el navegador va a /pedido/SG-000123 sin token.
 *   - El link del email lo lleva en el FRAGMENTO (/pedido/SG-000123#t=…), que no se manda en la request,
 *     no queda en logs ni en Referer. Sin cookie, la página muestra "Abriendo tu pedido…" y un script lo
 *     canjea por la cookie (POST /pedido/SG-000123/sesion) y recarga la URL limpia.
 *   - Los links viejos con ?t=… siguen andando: la página lo valida, deja la cookie y redirige (303).
 */
import type { PedidoCliente } from '../checkout/contrato';
import { formatearNumeroPedido, parsearNumeroPedido } from '../formato/numeroPedido';
import type { RepositorioPedidos } from './repositorio';
import { TOKEN_VALIDO, sha256Hex } from './seguridad';

/** null si el número o el token no son válidos o no coinciden (no distingue los casos a propósito). */
export async function obtenerPedidoCliente(
  numeroTexto: string,
  token: string | null | undefined,
  repo: RepositorioPedidos,
): Promise<PedidoCliente | null> {
  const numero = parsearNumeroPedido(numeroTexto);
  if (numero === null || !token || !TOKEN_VALIDO.test(token)) return null;
  return repo.pedidoCliente(numero, await sha256Hex(token));
}

/** 'sg_pedido_123' (una cookie por pedido). */
export function nombreCookiePedido(numero: number): string {
  return `sg_pedido_${String(numero)}`;
}

/** '/pedido/SG-000123': la URL canónica del pedido y el Path de su cookie. */
export function rutaPedido(numero: number): string {
  return `/pedido/${formatearNumeroPedido(numero)}`;
}

/**
 * Link del email: '/pedido/SG-000123#t=<token>' (con `cancelar`: '…#t=<token>&cancelar=1', que abre la
 * confirmación para cancelar). El token va en el fragmento: el navegador no lo manda al servidor.
 */
export function urlPedidoConToken(numero: number, token: string, { cancelar = false } = {}): string {
  const fragmento = new URLSearchParams({ t: token });
  if (cancelar) fragmento.set('cancelar', '1');
  return `${rutaPedido(numero)}#${fragmento.toString()}`;
}

/** "¿No hiciste este pedido? Cancelalo": solo pendientes de pago por transferencia o efectivo. */
export function puedeCancelarCliente(pedido: Pick<PedidoCliente, 'estado' | 'metodoPago'>): boolean {
  return pedido.estado === 'pendiente_pago' && pedido.metodoPago !== 'mercadopago';
}

export const DURACION_COOKIE_PEDIDO = 30 * 24 * 60 * 60;

const HOSTS_LOCALES = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface OpcionesCookiePedido {
  httpOnly: true;
  secure: boolean;
  sameSite: 'lax';
  path: string;
  maxAge: number;
}

/** HttpOnly, SameSite=Lax, 30 días, solo para este pedido; Secure salvo en http://localhost (desarrollo). */
export function opcionesCookiePedido(url: URL, numero: number): OpcionesCookiePedido {
  const local = url.protocol === 'http:' && HOSTS_LOCALES.has(url.hostname);
  return { httpOnly: true, secure: !local, sameSite: 'lax', path: rutaPedido(numero), maxAge: DURACION_COOKIE_PEDIDO };
}

// ---------------------------------------------------------------------------
// Vuelta de Mercado Pago (/pago/resultado?pedido=SG-000123). La cookie del pedido tiene Path=/pedido/<numero>
// y no llega a esa ruta: POST /api/checkout/mercadopago deja OTRA con el mismo token, con otro nombre
// (sg_pago_<numero>: dos cookies con el mismo nombre se pisarían en Astro) y Path=/pago/resultado.
// SameSite=Lax: la vuelta desde mercadopago.com es una navegación GET de primer nivel, así que viaja.
// ---------------------------------------------------------------------------
export const RUTA_RESULTADO_PAGO = '/pago/resultado';

/** 'sg_pago_123'. */
export function nombreCookiePago(numero: number): string {
  return `sg_pago_${String(numero)}`;
}

/** '/pago/resultado?pedido=SG-000123' (las back URLs de la order). */
export function rutaResultadoPago(numero: number): string {
  return `${RUTA_RESULTADO_PAGO}?pedido=${formatearNumeroPedido(numero)}`;
}

export function opcionesCookiePago(url: URL): OpcionesCookiePedido {
  const local = url.protocol === 'http:' && HOSTS_LOCALES.has(url.hostname);
  return { httpOnly: true, secure: !local, sameSite: 'lax', path: RUTA_RESULTADO_PAGO, maxAge: DURACION_COOKIE_PEDIDO };
}
