/**
 * Favoritos en el navegador (lo monta el script del Header, que está en todas las páginas de la tienda):
 *   - botones [data-favorito="<id de producto>"] (cards, ficha, /favoritos): aria-pressed según lo guardado;
 *     se muestran recién acá (sin JavaScript no hacen nada, así que quedan ocultos);
 *   - contador del header [data-favoritos-cantidad] / [data-favoritos-cantidad-texto];
 *   - evento 'sheglam:favoritos' (detail: ids) en cada cambio, también si cambia en otra pestaña.
 * Un solo listener por documento (delegación): sirve para las cards que /favoritos inserta después.
 */
import { CLAVE_FAVORITOS, alternarFavorito, guardarFavoritos, leerFavoritos } from './favoritos';
import { almacenLocal } from './consentimiento';

export const EVENTO_FAVORITOS = 'sheglam:favoritos';

export function favoritosActuales(): string[] {
  return leerFavoritos(almacenLocal());
}

/** Pone aria-pressed en los botones de `raiz` y actualiza el contador del header. */
export function sincronizarFavoritos(raiz: ParentNode = document): void {
  const ids = new Set(favoritosActuales());
  raiz.querySelectorAll<HTMLButtonElement>('button[data-favorito]').forEach((boton) => {
    boton.setAttribute('aria-pressed', String(ids.has(boton.dataset['favorito'] ?? '')));
    boton.hidden = false;
  });
  document.querySelectorAll<HTMLElement>('[data-favoritos-cantidad]').forEach((contador) => {
    contador.textContent = String(ids.size);
    contador.hidden = ids.size === 0;
  });
  document.querySelectorAll<HTMLElement>('[data-favoritos-cantidad-texto]').forEach((texto) => {
    texto.textContent = String(ids.size);
  });
}

function avisar(ids: string[]): void {
  sincronizarFavoritos();
  document.dispatchEvent(new CustomEvent(EVENTO_FAVORITOS, { detail: ids }));
}

/** Guarda la lista entera (p. ej. /favoritos descarta los productos que ya no existen). */
export function reemplazarFavoritos(ids: readonly string[]): void {
  guardarFavoritos(almacenLocal(), ids);
  avisar(favoritosActuales());
}

export function quitarFavorito(id: string): void {
  reemplazarFavoritos(favoritosActuales().filter((x) => x !== id));
}

let montado = false;

export function montarFavoritos(): void {
  sincronizarFavoritos();
  if (montado) return;
  montado = true;
  document.addEventListener('click', (e) => {
    const boton = (e.target as Element | null)?.closest<HTMLButtonElement>('button[data-favorito]');
    if (!boton) return;
    e.preventDefault();
    const { ids } = alternarFavorito(favoritosActuales(), boton.dataset['favorito'] ?? '');
    guardarFavoritos(almacenLocal(), ids);
    avisar(favoritosActuales());
  });
  // Otra pestaña cambió los favoritos.
  window.addEventListener('storage', (e) => {
    if (e.key === CLAVE_FAVORITOS || e.key === null) avisar(favoritosActuales());
  });
  // Volver con el botón "atrás" (bfcache): lo guardado pudo cambiar en otra página.
  window.addEventListener('pageshow', () => sincronizarFavoritos());
}
