/** Número legible de pedido: 123 → `SG-000123`. */
export function formatearNumeroPedido(numero: number): string {
  if (!Number.isSafeInteger(numero) || numero <= 0) throw new RangeError(`Número de pedido inválido: ${numero}`);
  return `SG-${numero.toString().padStart(6, '0')}`;
}

/** `SG-000123` / `sg-123` / `123` → 123. Devuelve null si no es válido. */
export function parsearNumeroPedido(texto: string): number | null {
  const limpio = texto.trim().toUpperCase().replace(/^SG-?/, '');
  if (!/^\d{1,12}$/.test(limpio)) return null;
  const numero = Number(limpio);
  return numero > 0 ? numero : null;
}
