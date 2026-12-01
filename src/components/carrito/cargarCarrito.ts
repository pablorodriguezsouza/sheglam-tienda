/**
 * El drawer del carrito es una isla React (~70 KB comprimidos con React). No se baja con la página: se monta
 * recién cuando hace falta, para que home, listados y fichas carguen solo el JavaScript que usan.
 *   - Al abrirlo ($carritoAbierto: ícono del header o "Agregar al carrito").
 *   - Antes, ante la INTENCIÓN de abrirlo (apuntar o tocar el ícono, o un botón de agregar), para que el
 *     primer click no espere la descarga.
 * "Agregar" no depende de React (src/stores/carrito.ts, lo procesa el header): se puede agregar antes de que
 * cargue y el drawer se abre al montarse porque lee $carritoAbierto.
 */
let carga: Promise<void> | null = null;

/** Monta el carrito (una sola vez). Resuelve cuando ya escucha los eventos ('sheglam:agregado'). */
export function cargarCarrito(): Promise<void> {
  // En desarrollo, el preámbulo de Fast Refresh (Astro lo pone solo en páginas con islas React y esta no es una
  // isla de Astro); en el build es un módulo vacío.
  carga ??= import('@vitejs/plugin-react/preamble')
    .then(() => import('./montarCarrito'))
    .then(({ montarCarrito }) => montarCarrito())
    .catch((error: unknown) => {
      carga = null; // se reintenta en el próximo click
      console.error('No se pudo cargar el carrito', error);
      throw error;
    });
  return carga;
}

const TIPOS = ['pointerover', 'pointerdown', 'focusin'] as const;

/** Lo que anticipa que se va a usar el carrito: su ícono, elegir talle o color en la ficha, los botones de agregar. */
const INTENCION = '[data-abrir-carrito], [data-selector-variante] label, [data-agregar], [data-comprar-varios] button';

/** Precarga ante la intención (puntero encima, toque o foco con teclado). */
export function precargarCarritoAlInteractuar(): void {
  const alIntentar = (e: Event) => {
    if (!(e.target instanceof Element) || !e.target.closest(INTENCION)) return;
    for (const tipo of TIPOS) document.removeEventListener(tipo, alIntentar, true);
    cargarCarrito().catch(() => {
      for (const tipo of TIPOS) document.addEventListener(tipo, alIntentar, { capture: true, passive: true });
    });
  };
  for (const tipo of TIPOS) document.addEventListener(tipo, alIntentar, { capture: true, passive: true });
}
