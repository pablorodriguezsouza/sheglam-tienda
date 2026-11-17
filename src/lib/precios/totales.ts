/**
 * Motor de totales del carrito y del checkout de SHE GLAM.
 *
 * Función pura: la usan el carrito (vista previa) y el servidor (que recalcula SIEMPRE con datos de
 * la base). Montos en pesos enteros. Los % se aplican con la aritmética exacta de calcularPrecios.
 *
 * Orden de aplicación:
 *   1. Promos (por prioridad DESC, empate por id). Cada unidad entra en UNA sola promo.
 *      - n_por_precio ("2 x $ 1.250"): las unidades elegibles se ordenan por precio DESC (empate por
 *        varianteId) y se arman grupos de `cantidad`. Un grupo completo paga `precio` solo si es más
 *        barato que la suma de sus unidades (la promo nunca encarece). Las sobrantes, a precio de lista.
 *      - porcentaje: se aplica unidad por unidad (precio con descuento redondeado al peso hacia abajo,
 *        igual que en la ficha) a las elegibles que no usó otra promo.
 *   2. Cupón. Si no es combinable con promos, su base son solo las unidades sin promo.
 *      La compra mínima se mide sobre (subtotal − promos).
 *   3. Descuento por método de pago (transferencia / efectivo) sobre lo que queda de productos,
 *      excluyendo las unidades de promos con `aplica_descuento_metodo = false`. Nunca sobre el envío.
 *   4. Envío: gratis si (subtotal − promos − cupón) ≥ umbral o si hay un cupón de envío gratis.
 *
 * Prorrateo del cupón (solo importa si hay promos con aplica_descuento_metodo = false y el cupón es
 * combinable): la parte del cupón que corresponde a las unidades CON descuento por método es
 *   piso(descuentoCupon × importeDeEsasUnidades / baseDelCupon)
 * y el resto se le asigna a las excluidas. Redondear hacia abajo esa parte deja la base del
 * descuento por método 1 peso más alta en el peor caso: el redondeo favorece a la clienta, como en
 * calcularPrecios.
 */
import type {
  CuponTotales,
  EntradaTotales,
  LineaTotales,
  MetodoPago,
  PromoTotales,
  Totales,
} from '../checkout/contrato';
import { formatearPrecio } from '../formato/moneda';
import { aplicarDescuento, descuentoEfectivoPct, descuentoTransferenciaPct } from './calcularPrecios';
import type { ConfigPrecios } from './tipos';

/** Mismo orden que METODOS_PAGO del contrato (se repite acá para no arrastrar Zod al bundle del carrito). */
const METODOS: readonly MetodoPago[] = ['mercadopago', 'transferencia', 'efectivo'];

/** Tope de unidades por cálculo: el checkout admite 30 ítems × 10; esto solo frena entradas absurdas. */
export const MAX_UNIDADES = 10_000;

export const MOTIVO_CUPON_CARRITO_VACIO = 'Agregá productos al carrito para usar este cupón';
export const MOTIVO_CUPON_NO_COMBINABLE =
  'Este cupón no se combina con promos y todos los productos de tu carrito ya tienen una promo';
export const MOTIVO_CUPON_SIN_BASE = 'Este cupón no tiene sobre qué aplicarse en tu carrito';

interface Unidad {
  /** Posición en la lista expandida (desempate final, para que el orden sea total). */
  indice: number;
  linea: LineaTotales;
  precio: number;
}

/** Resultado de aplicar una promo sobre las unidades libres. */
interface Aplicacion {
  usadas: Unidad[];
  ahorro: number;
  /** Lo que pagan esas unidades con la promo. */
  importe: number;
}

// ---------------------------------------------------------------------------------------------
// Validación
// ---------------------------------------------------------------------------------------------

function exigirEntero(valor: number | null, nombre: string, minimo: number): void {
  if (valor === null || !Number.isSafeInteger(valor) || valor < minimo) {
    throw new RangeError(`${nombre} tiene que ser un entero ≥ ${String(minimo)} (recibido: ${String(valor)})`);
  }
}

function validarPromo(promo: PromoTotales): void {
  if (promo.tipo === 'n_por_precio') {
    exigirEntero(promo.cantidad, `promo ${promo.id}: cantidad`, 2);
    exigirEntero(promo.precio, `promo ${promo.id}: precio`, 1);
    return;
  }
  const pct = promo.porcentaje;
  if (pct === null || !Number.isFinite(pct) || pct <= 0 || pct >= 100) {
    throw new RangeError(`promo ${promo.id}: porcentaje tiene que estar entre 0 y 100 (recibido: ${String(pct)})`);
  }
}

function validarCupon(cupon: CuponTotales): void {
  exigirEntero(cupon.minimo_compra, `cupón ${cupon.codigo}: minimo_compra`, 0);
  if (cupon.tipo === 'porcentaje') {
    exigirEntero(cupon.valor, `cupón ${cupon.codigo}: valor`, 1);
    if (cupon.valor > 100) throw new RangeError(`cupón ${cupon.codigo}: un porcentaje no puede pasar de 100`);
  } else if (cupon.tipo === 'monto_fijo') {
    exigirEntero(cupon.valor, `cupón ${cupon.codigo}: valor`, 1);
  }
}

function validarEntrada(e: EntradaTotales): void {
  let unidades = 0;
  for (const linea of e.lineas) {
    exigirEntero(linea.precioLista, `precioLista de ${linea.varianteId}`, 1);
    exigirEntero(linea.cantidad, `cantidad de ${linea.varianteId}`, 1);
    unidades += linea.cantidad;
  }
  if (unidades > MAX_UNIDADES) {
    throw new RangeError(`El carrito tiene ${String(unidades)} unidades: el máximo es ${String(MAX_UNIDADES)}`);
  }
  for (const promo of e.promos) validarPromo(promo);
  if (e.cupon) validarCupon(e.cupon);
  if (e.envio) exigirEntero(e.envio.costo, 'costo de envío', 0);
  if (e.envioGratisUmbral !== null) exigirEntero(e.envioGratisUmbral, 'envioGratisUmbral', 0);
}

// ---------------------------------------------------------------------------------------------
// Promos
// ---------------------------------------------------------------------------------------------

/** Comparación de textos por código de carácter (determinística, sin depender del locale). */
function compararTexto(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function ordenarPromos(promos: readonly PromoTotales[]): PromoTotales[] {
  return [...promos].sort((a, b) => b.prioridad - a.prioridad || compararTexto(a.id, b.id));
}

function esElegible(linea: LineaTotales, promo: PromoTotales): boolean {
  return (
    promo.productos.includes(linea.productoId) ||
    linea.categoriaIds.some((id) => promo.categorias.includes(id)) ||
    linea.coleccionIds.some((id) => promo.colecciones.includes(id))
  );
}

function aplicarNPorPrecio(elegibles: Unidad[], cantidad: number, precio: number): Aplicacion {
  const ordenadas = [...elegibles].sort(
    (a, b) => b.precio - a.precio || compararTexto(a.linea.varianteId, b.linea.varianteId) || a.indice - b.indice,
  );
  const resultado: Aplicacion = { usadas: [], ahorro: 0, importe: 0 };
  for (let inicio = 0; inicio + cantidad <= ordenadas.length; inicio += cantidad) {
    const grupo = ordenadas.slice(inicio, inicio + cantidad);
    const suma = grupo.reduce((total, u) => total + u.precio, 0);
    // Ordenadas de mayor a menor: si este grupo no conviene, los siguientes (más baratos) tampoco.
    if (precio >= suma) break;
    resultado.usadas.push(...grupo);
    resultado.ahorro += suma - precio;
    resultado.importe += precio;
  }
  return resultado;
}

function aplicarPorcentaje(elegibles: Unidad[], pct: number): Aplicacion {
  const resultado: Aplicacion = { usadas: elegibles, ahorro: 0, importe: 0 };
  for (const unidad of elegibles) {
    const conDescuento = aplicarDescuento(unidad.precio, pct);
    resultado.ahorro += unidad.precio - conDescuento;
    resultado.importe += conDescuento;
  }
  return resultado;
}

// ---------------------------------------------------------------------------------------------
// Método de pago
// ---------------------------------------------------------------------------------------------

function pctMetodo(metodo: MetodoPago | null, config: ConfigPrecios): number {
  if (metodo === 'transferencia') return descuentoTransferenciaPct(config);
  if (metodo === 'efectivo') return descuentoEfectivoPct(config);
  return 0;
}

/** piso(monto × parte / total) con enteros exactos. total > 0. */
function prorratear(monto: number, parte: number, total: number): number {
  return Number((BigInt(monto) * BigInt(parte)) / BigInt(total));
}

// ---------------------------------------------------------------------------------------------
// API pública
// ---------------------------------------------------------------------------------------------

/**
 * Calcula todos los totales de un carrito.
 * @throws RangeError si hay cantidades, precios, promos, cupón, envío o config inválidos.
 */
export function calcularTotales(e: EntradaTotales): Totales {
  validarEntrada(e);

  // Unidades expandidas (cada una se puede usar en una sola promo).
  const unidades: Unidad[] = [];
  for (const linea of e.lineas) {
    for (let i = 0; i < linea.cantidad; i++)
      unidades.push({ indice: unidades.length, linea, precio: linea.precioLista });
  }
  const subtotal = unidades.reduce((total, u) => total + u.precio, 0);
  if (!Number.isSafeInteger(subtotal)) throw new RangeError('El subtotal no entra en un entero seguro');

  // 1) Promos
  const usadas = new Set<Unidad>();
  const promosAplicadas: Totales['promosAplicadas'] = [];
  let importePromoConMetodo = 0;
  let importePromoSinMetodo = 0;
  for (const promo of ordenarPromos(e.promos)) {
    const elegibles = unidades.filter((u) => !usadas.has(u) && esElegible(u.linea, promo));
    const aplicacion =
      promo.tipo === 'n_por_precio'
        ? aplicarNPorPrecio(elegibles, promo.cantidad as number, promo.precio as number)
        : aplicarPorcentaje(elegibles, promo.porcentaje as number);
    if (aplicacion.usadas.length === 0) continue;
    for (const u of aplicacion.usadas) usadas.add(u);
    if (promo.aplica_descuento_metodo) importePromoConMetodo += aplicacion.importe;
    else importePromoSinMetodo += aplicacion.importe;
    promosAplicadas.push({
      id: promo.id,
      nombre: promo.nombre,
      ahorro: aplicacion.ahorro,
      unidades: aplicacion.usadas.length,
    });
  }
  const importeSinPromo = unidades.reduce((total, u) => (usadas.has(u) ? total : total + u.precio), 0);
  const netoPromos = importeSinPromo + importePromoConMetodo + importePromoSinMetodo;
  const descuentoPromos = subtotal - netoPromos;
  /** Importe (después de promos) de las unidades que reciben descuento por método de pago. */
  const importeConMetodo = importeSinPromo + importePromoConMetodo;

  // 2) Cupón
  let descuentoCupon = 0;
  let cuponConMetodo = 0;
  let envioGratisPorCupon = false;
  let cupon: Totales['cupon'] = null;
  if (e.cupon) {
    const c = e.cupon;
    const base = c.combinable_con_promos ? netoPromos : importeSinPromo;
    if (netoPromos < c.minimo_compra) {
      cupon = {
        codigo: c.codigo,
        aplicado: false,
        motivo: `La compra mínima para este cupón es ${formatearPrecio(c.minimo_compra)}`,
      };
    } else if (base === 0) {
      let motivo = MOTIVO_CUPON_SIN_BASE;
      if (subtotal === 0) motivo = MOTIVO_CUPON_CARRITO_VACIO;
      else if (!c.combinable_con_promos) motivo = MOTIVO_CUPON_NO_COMBINABLE;
      cupon = { codigo: c.codigo, aplicado: false, motivo };
    } else {
      if (c.tipo === 'porcentaje') descuentoCupon = c.valor === 100 ? base : base - aplicarDescuento(base, c.valor);
      else if (c.tipo === 'monto_fijo') descuentoCupon = Math.min(c.valor, base);
      else envioGratisPorCupon = true;
      // Parte de la base del cupón que también recibe descuento por método de pago.
      const baseConMetodo = c.combinable_con_promos ? importeConMetodo : importeSinPromo;
      cuponConMetodo = prorratear(descuentoCupon, baseConMetodo, base);
      cupon = { codigo: c.codigo, aplicado: true, motivo: null };
    }
  }
  const netoProductos = netoPromos - descuentoCupon;

  // 3) Envío
  const umbral = e.envioGratisUmbral;
  const envioGratis = (umbral !== null && netoProductos >= umbral) || envioGratisPorCupon;
  const costoAntesDeGratis = e.envio === null || e.envio.metodo === 'retiro_salinas' ? 0 : e.envio.costo;
  const costoEnvio = envioGratis ? 0 : costoAntesDeGratis;
  const faltaParaEnvioGratis = umbral === null || envioGratis ? null : umbral - netoProductos;

  // 4) Descuento por método de pago (nunca sobre el envío)
  const baseMetodo = importeConMetodo - cuponConMetodo;
  const descuentoCon = (metodo: MetodoPago | null) => {
    const pct = pctMetodo(metodo, e.config);
    return { pct, descuento: baseMetodo - aplicarDescuento(baseMetodo, pct) };
  };
  const totalPorMetodo = {} as Record<MetodoPago, number>;
  for (const metodo of METODOS) totalPorMetodo[metodo] = netoProductos - descuentoCon(metodo).descuento + costoEnvio;

  const { pct: descuentoMetodoPagoPct, descuento: descuentoMetodoPago } = descuentoCon(e.metodoPago);
  const total = subtotal - descuentoPromos - descuentoCupon - descuentoMetodoPago + costoEnvio;

  return {
    subtotal,
    descuentoPromos,
    promosAplicadas,
    descuentoCupon,
    cupon,
    descuentoMetodoPago,
    descuentoMetodoPagoPct,
    costoEnvio,
    envioGratis,
    faltaParaEnvioGratis,
    total,
    ahorroTotal: descuentoPromos + descuentoCupon + descuentoMetodoPago + (costoAntesDeGratis - costoEnvio),
    totalPorMetodo,
  };
}
