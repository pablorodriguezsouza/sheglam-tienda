/**
 * WhatsApp de la tienda: UNO solo, el de settings.whatsapp (lo carga la dueña en el panel → Configuración).
 * Lo usan el botón flotante, el footer, la ficha, el carrito, el checkout, la página del pedido y todos los
 * 429 de pedidos. site.whatsapp (src/config/site.ts) queda solo como respaldo de DESARROLLO: en producción,
 * si settings no tiene un número uruguayo válido, no se ofrece ningún WhatsApp falso (los pedidos responden
 * 503 hasta cargarlo: errorWhatsappTienda).
 *
 * Funciones puras (sin astro:env): tests/unit/whatsapp.test.ts. El servidor las usa desde
 * src/lib/catalogo/whatsapp-tienda.ts.
 */
import { normalizarTelefonoUY } from './validacion/uruguay';

/** El número de ejemplo de src/config/site.ts y del seed: nunca es "el de la tienda" en producción. */
export const WHATSAPP_PLACEHOLDER = '59800000000';

/** ¿Es un WhatsApp uruguayo válido ya normalizado (E.164 sin "+", p. ej. 59899123456)? */
export function esWhatsappValido(numero: string | null | undefined): numero is string {
  return typeof numero === 'string' && numero !== WHATSAPP_PLACEHOLDER && normalizarTelefonoUY(numero) === numero;
}

/**
 * El número a usar: el de settings si es válido; si no, en desarrollo el respaldo (site.whatsapp) y en
 * producción null (no hay WhatsApp de la tienda configurado).
 */
export function numeroWhatsappTienda(entrada: { settings: string | null | undefined; produccion: boolean; respaldo: string }): string | null {
  if (esWhatsappValido(entrada.settings)) return entrada.settings;
  return entrada.produccion ? null : entrada.respaldo;
}

/** Mensaje ya escrito del bloque "¿No sabés qué talle sos?" del inicio. */
export const MENSAJE_CONSULTA_TALLE = '¡Hola SHEGLAM! No sé qué talle soy, ¿me ayudan a elegir? 🤎';

/**
 * Ayuda de talle de la ficha: el mensaje nombra la prenda y lo que ya eligió (color y talle). Con la prenda
 * agotada entera la consulta no es de talle.
 */
export function mensajeTalleProducto(
  nombre: string,
  { color = null, talle = null, agotado = false }: { color?: string | null; talle?: string | null; agotado?: boolean } = {},
): string {
  const elegido = [talle ? `talle ${talle}` : null, color ? `color ${color.toLowerCase()}` : null].filter(Boolean).join(', ');
  const prenda = elegido ? `${nombre} (${elegido})` : nombre;
  if (agotado) return `¡Hola SHEGLAM! Quería consultar por ${prenda}, ¿vuelve a entrar? 🤎`;
  if (talle) return `¡Hola SHEGLAM! Tengo una duda con el talle de ${prenda}, ¿me ayudan? 🤎`;
  return `¡Hola SHEGLAM! No sé qué talle soy para ${prenda}, ¿me ayudan a elegir? 🤎`;
}

/** Link de WhatsApp (con el mensaje ya escrito, si hay). */
export function urlWhatsApp(numero: string, mensaje?: string): string {
  const base = `https://wa.me/${numero}`;
  return mensaje ? `${base}?text=${encodeURIComponent(mensaje)}` : base;
}

/**
 * B7: todo 429 de pedidos le ofrece a la clienta el WhatsApp de la tienda. En producción, sin un número
 * real en settings, los endpoints de pedidos fallan CERRADO (503 + error en el log) en lugar de mandar a la
 * clienta a un WhatsApp que no existe. null si está bien.
 */
export function errorWhatsappTienda(entrada: { produccion: boolean; whatsapp: string | null }): string | null {
  if (!entrada.produccion || esWhatsappValido(entrada.whatsapp)) return null;
  return 'el WhatsApp de la tienda (settings.whatsapp) no está cargado o no es un número uruguayo válido: los 429 mandarían a la clienta a un WhatsApp que no existe; los pedidos quedan deshabilitados (503) hasta cargarlo en el panel → Configuración';
}
