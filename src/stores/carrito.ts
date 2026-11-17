/**
 * Carrito de la clienta: solo { varianteId, cantidad }. Precios, stock y nombres se
 * consultan siempre al servidor (nunca se confía en lo guardado en el navegador).
 * Persistente en localStorage y sincronizado entre pestañas.
 */
import { atom, computed } from 'nanostores';
import { MAX_UNIDADES_POR_PEDIDO, MAX_UNIDADES_POR_VARIANTE } from '../lib/checkout/limites';

/** Mismos topes que el servidor (Zod y crear_pedido): 10 por variante y 20 por pedido. */
export const MAX_POR_LINEA = MAX_UNIDADES_POR_VARIANTE;
export const MAX_UNIDADES = MAX_UNIDADES_POR_PEDIDO;
/** Cada línea tiene al menos 1 unidad, así que nunca hay más líneas que unidades. */
export const MAX_LINEAS = MAX_UNIDADES_POR_PEDIDO;
const CLAVE = 'sg-carrito-v1';
const CLAVE_CUPON = 'sg-cupon-v1';

export interface ItemCarrito {
  varianteId: string;
  cantidad: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Sanea lo que venga del storage (puede estar corrupto o manipulado). */
export function sanear(valor: unknown): ItemCarrito[] {
  if (!Array.isArray(valor)) return [];
  const porVariante = new Map<string, number>();
  for (const item of valor) {
    if (!item || typeof item !== 'object') continue;
    const { varianteId, cantidad } = item as Record<string, unknown>;
    if (typeof varianteId !== 'string' || !UUID.test(varianteId)) continue;
    if (typeof cantidad !== 'number' || !Number.isInteger(cantidad) || cantidad < 1) continue;
    porVariante.set(varianteId, Math.min(MAX_POR_LINEA, (porVariante.get(varianteId) ?? 0) + cantidad));
  }
  // Tope por pedido: las primeras líneas se quedan con lo que tenían; la que se pasa se recorta.
  const items: ItemCarrito[] = [];
  let total = 0;
  for (const [varianteId, cantidad] of porVariante) {
    const entra = Math.min(cantidad, MAX_UNIDADES - total);
    if (entra < 1) break;
    items.push({ varianteId, cantidad: entra });
    total += entra;
  }
  return items.slice(0, MAX_LINEAS);
}

function leer<T>(clave: string, porDefecto: T): unknown {
  try {
    const crudo = globalThis.localStorage?.getItem(clave);
    return crudo ? JSON.parse(crudo) : porDefecto;
  } catch {
    return porDefecto;
  }
}

function guardar(clave: string, valor: unknown) {
  try {
    globalThis.localStorage?.setItem(clave, JSON.stringify(valor));
  } catch {
    /* modo privado o storage lleno: el carrito sigue funcionando en memoria */
  }
}

export const $carrito = atom<ItemCarrito[]>(sanear(leer(CLAVE, [])));
export const $cupon = atom<string | null>(((v) => (typeof v === 'string' && v.length <= 30 ? v : null))(leer(CLAVE_CUPON, null)));
export const $carritoAbierto = atom(false);
export const $cantidadTotal = computed($carrito, (items) => items.reduce((s, i) => s + i.cantidad, 0));

$carrito.listen((items) => guardar(CLAVE, items));
$cupon.listen((c) => guardar(CLAVE_CUPON, c));

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key === CLAVE) $carrito.set(sanear(leer(CLAVE, [])));
    if (e.key === CLAVE_CUPON) $cupon.set(typeof e.newValue === 'string' ? (JSON.parse(e.newValue) as string | null) : null);
  });
}

export function agregar(varianteId: string, cantidad = 1) {
  $carrito.set(sanear([...$carrito.get(), { varianteId, cantidad }]));
}

export function cambiarCantidad(varianteId: string, cantidad: number) {
  if (cantidad < 1) return quitar(varianteId);
  const items = $carrito.get();
  const otras = items.reduce((s, i) => (i.varianteId === varianteId ? s : s + i.cantidad), 0);
  const tope = Math.min(MAX_POR_LINEA, MAX_UNIDADES - otras);
  $carrito.set(
    items.map((i) => (i.varianteId === varianteId ? { ...i, cantidad: Math.max(1, Math.min(tope, Math.floor(cantidad))) } : i)),
  );
}

/** Cambia el talle/color de una línea manteniendo su lugar (si la nueva ya estaba, se suman). */
export function reemplazarVariante(anterior: string, nueva: string) {
  if (anterior === nueva) return;
  const items = $carrito.get();
  const linea = items.find((i) => i.varianteId === anterior);
  if (!linea) return;
  $carrito.set(sanear(items.map((i) => (i.varianteId === anterior ? { ...i, varianteId: nueva } : i))));
}

export function quitar(varianteId: string) {
  $carrito.set($carrito.get().filter((i) => i.varianteId !== varianteId));
}

export function vaciar() {
  $carrito.set([]);
  $cupon.set(null);
}

export function abrirCarrito() {
  $carritoAbierto.set(true);
}

export function cerrarCarrito() {
  $carritoAbierto.set(false);
}
