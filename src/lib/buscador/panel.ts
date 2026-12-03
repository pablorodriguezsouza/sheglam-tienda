/**
 * Abrir y cerrar el panel de búsqueda (<dialog> modal: foco atrapado y fondo inerte). La lupa es un link a
 * /buscar: sin JavaScript (o sin <dialog>) funciona como siempre. Abrir y enfocar el campo va en el mismo
 * toque (si no, el teclado del iPhone no aparece); los resultados se bajan recién ahí (resultados.ts).
 */
import { limpiarConsulta } from './consulta';

let carga: Promise<void> | null = null;

function cargarResultados(dialogo: HTMLDialogElement): void {
  carga ??= import('./resultados')
    .then(({ montarResultados }) => montarResultados(dialogo))
    .catch((error: unknown) => {
      carga = null; // se reintenta la próxima vez; Enter igual va a /buscar
      console.error('No se pudo cargar el buscador', error);
    });
}

export function montarBuscador(): void {
  const lupa = document.querySelector<HTMLAnchorElement>('[data-abrir-buscador]');
  const dialogo = document.querySelector<HTMLDialogElement>('[data-buscador]');
  const header = document.querySelector<HTMLElement>('[data-header]');
  const panel = dialogo?.querySelector<HTMLElement>('[data-buscador-panel]');
  const input = dialogo?.querySelector<HTMLInputElement>('[data-buscador-input]');
  if (!lupa || !dialogo || !header || !panel || !input || typeof dialogo.showModal !== 'function') return;

  lupa.setAttribute('aria-haspopup', 'dialog');
  let reloj: ReturnType<typeof setTimeout> | undefined;

  // El panel arranca justo debajo del menú (que cambia de alto y de lugar según el scroll).
  const ubicar = () => dialogo.style.setProperty('--buscador-arriba', `${Math.max(0, header.getBoundingClientRect().bottom)}px`);

  function cerrarYa() {
    clearTimeout(reloj);
    if (dialogo!.open) dialogo!.close();
  }
  function cerrar() {
    if (!dialogo!.open || dialogo!.hasAttribute('data-cerrando')) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return cerrarYa();
    dialogo!.setAttribute('data-cerrando', '');
    reloj = setTimeout(cerrarYa, 180); // lo que dura la animación de salida (global.css)
  }

  lupa.addEventListener('click', (e) => {
    // Con Ctrl, Cmd, etc. se respeta el link (abrir /buscar en otra pestaña).
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    ubicar();
    dialogo.removeAttribute('data-cerrando');
    dialogo.showModal();
    input.focus();
    cargarResultados(dialogo);
  });

  dialogo.querySelector('[data-cerrar-buscador]')?.addEventListener('click', cerrar);
  // Clic afuera del panel (el fondo oscurecido o el menú). Solo si el toque también empezó afuera.
  let empezoAfuera = false;
  dialogo.addEventListener('pointerdown', (e) => (empezoAfuera = e.target === dialogo));
  dialogo.addEventListener('click', (e) => {
    if (e.target === dialogo && empezoAfuera) cerrar();
  });
  // Escape a mano: en un campo de búsqueda con texto, el navegador solo lo borraría.
  dialogo.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    cerrar();
  });
  dialogo.addEventListener('cancel', (e) => {
    e.preventDefault();
    cerrar();
  });
  dialogo.addEventListener('close', () => {
    dialogo.removeAttribute('data-cerrando');
    lupa.focus({ preventScroll: true });
  });
  dialogo.querySelector('[data-buscador-form]')?.addEventListener('submit', (e) => {
    if (!limpiarConsulta(input.value)) e.preventDefault();
  });
  window.addEventListener('resize', () => {
    if (dialogo.open) ubicar();
  });
  // Volver con "atrás" (bfcache) no tiene que mostrar el panel abierto.
  window.addEventListener('pagehide', cerrarYa);
}
