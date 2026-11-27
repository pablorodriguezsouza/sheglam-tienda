/**
 * Toasts del panel (navegador). La región la pone src/components/admin/Toasts.astro (una por página, en el
 * layout Admin). Desde cualquier script o isla:   mostrarToast({ tipo: 'exito', texto: 'Guardado' })
 * El texto se pone con textContent (nunca como HTML).
 */
import type { Aviso } from './formularios';

export const EVENTO_TOAST = 'sg:toast';
const DURACION_MS = 6000;

export function mostrarToast(aviso: Aviso): void {
  window.dispatchEvent(new CustomEvent<Aviso>(EVENTO_TOAST, { detail: aviso }));
}

const CLASES: Record<Aviso['tipo'], string> = {
  exito: 'bg-chocolate text-cream',
  info: 'bg-white text-chocolate border border-sand',
  error: 'bg-blush-ink text-white',
};

function pintar(region: HTMLElement, aviso: Aviso): void {
  const toast = document.createElement('div');
  toast.className = `pointer-events-auto flex w-full max-w-md items-start gap-3 rounded-md px-4 py-3 shadow-suave ${CLASES[aviso.tipo]}`;
  toast.dataset['toast'] = aviso.tipo;
  // Los errores se anuncian enseguida; el resto, cuando el lector de pantalla termina lo que está leyendo.
  toast.setAttribute('role', aviso.tipo === 'error' ? 'alert' : 'status');
  const texto = document.createElement('p');
  texto.className = 'flex-1 text-sm font-medium';
  texto.textContent = aviso.texto;
  const cerrar = document.createElement('button');
  cerrar.type = 'button';
  cerrar.className = 'min-h-11 min-w-11 -my-2 -mr-2 rounded-sm text-lg leading-none';
  cerrar.setAttribute('aria-label', 'Cerrar aviso');
  cerrar.textContent = '×';
  cerrar.addEventListener('click', () => toast.remove());
  toast.append(texto, cerrar);
  region.append(toast);
  window.setTimeout(() => toast.remove(), DURACION_MS);
}

/** Engancha la región: muestra el aviso inicial (data-inicial, del servidor) y los que lleguen por evento. */
export function montarToasts(region: HTMLElement | null = document.getElementById('sg-toasts')): void {
  if (!region || region.dataset['montada']) return;
  region.dataset['montada'] = '1';
  window.addEventListener(EVENTO_TOAST, (evento) => {
    const aviso = (evento as CustomEvent<Aviso>).detail;
    if (aviso && typeof aviso.texto === 'string') pintar(region, aviso);
  });
  const inicial = region.dataset['inicial'];
  if (inicial) {
    try {
      pintar(region, JSON.parse(inicial) as Aviso);
    } catch {
      /* aviso inválido: no se muestra */
    }
    // Que recargar la página no lo vuelva a mostrar.
    const url = new URL(window.location.href);
    if (url.searchParams.has('aviso')) {
      url.searchParams.delete('aviso');
      window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
    }
  }
}
