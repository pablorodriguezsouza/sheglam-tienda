/** Monta la isla del carrito en <div data-carrito-raiz> (Tienda.astro). Lo llama cargarCarrito(). */
import { createRoot } from 'react-dom/client';
import Carrito from './Carrito';

export function montarCarrito(): Promise<void> {
  const raiz = document.querySelector<HTMLElement>('[data-carrito-raiz]');
  if (!raiz) return Promise.resolve();
  const whatsapp = raiz.dataset['whatsapp'] || null;
  return new Promise((listo) => {
    createRoot(raiz).render(<Carrito whatsapp={whatsapp} alMontar={listo} />);
  });
}
