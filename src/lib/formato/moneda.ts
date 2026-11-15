/**
 * Formato de precios en pesos uruguayos: `$ 2.490` (punto de miles, sin decimales).
 * Se implementa a mano para no depender de los datos de locale del runtime
 * (algunos locales `es` no agrupan los números de 4 cifras: "2490").
 */
export function formatearPrecio(monto: number): string {
  if (!Number.isFinite(monto)) throw new RangeError(`Monto inválido: ${monto}`);
  const entero = Math.round(monto);
  const signo = entero < 0 ? '−' : '';
  const conPuntos = Math.abs(entero)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  return `${signo}$ ${conPuntos}`;
}

/** Porcentaje para mostrar: `10%`, `10,5%`. */
export function formatearPorcentaje(pct: number, decimales = 0): string {
  if (!Number.isFinite(pct)) throw new RangeError(`Porcentaje inválido: ${pct}`);
  const factor = 10 ** decimales;
  const redondeado = Math.round(pct * factor) / factor;
  return `${redondeado.toString().replace('.', ',')}%`;
}
