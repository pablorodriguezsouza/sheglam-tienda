/**
 * La parte pesada del panel de búsqueda: se baja recién al abrirlo (import() en panel.ts). Pide el fragmento
 * HTML de /buscar/sugerencias (precios ya calculados en el servidor) y lo pone en el panel.
 */
import { urlResultados, urlSugerencias } from './consulta';
import { crearBusquedaEnVivo, type EstadoBusqueda } from './en-vivo';

async function pedir(consulta: string, senal: AbortSignal): Promise<string> {
  const respuesta = await fetch(urlSugerencias(consulta), { signal: senal, headers: { accept: 'text/html' } });
  if (!respuesta.ok) throw new Error(`Sugerencias: ${respuesta.status}`);
  return respuesta.text();
}

export function montarResultados(dialogo: HTMLDialogElement): void {
  const input = dialogo.querySelector<HTMLInputElement>('[data-buscador-input]');
  const formulario = dialogo.querySelector<HTMLFormElement>('[data-buscador-form]');
  const accesos = dialogo.querySelector<HTMLElement>('[data-buscador-accesos]');
  const zona = dialogo.querySelector<HTMLElement>('[data-buscador-resultados]');
  const estado = dialogo.querySelector<HTMLElement>('[data-buscador-estado]');
  if (!input || !formulario || !accesos || !zona || !estado) return;

  function mostrar(e: EstadoBusqueda) {
    accesos!.hidden = e.tipo !== 'inicio';
    zona!.hidden = e.tipo === 'inicio';
    zona!.setAttribute('aria-busy', String(e.tipo === 'buscando'));
    if (e.tipo === 'inicio') {
      zona!.replaceChildren();
      estado!.textContent = '';
    } else if (e.tipo === 'buscando') {
      // Los resultados anteriores quedan a la vista hasta que llegan los nuevos (sin parpadeos).
      if (!zona!.querySelector('[data-sugerencias]')) zona!.replaceChildren(parrafo('Buscando…'));
    } else if (e.tipo === 'resultados') {
      zona!.innerHTML = e.html; // fragmento del propio sitio, escapado por Astro
      estado!.textContent = zona!.querySelector<HTMLElement>('[data-sugerencias]')?.dataset['anuncio'] ?? '';
    } else {
      const link = document.createElement('a');
      link.href = urlResultados(e.consulta);
      link.className = 'mt-2 inline-block py-2 font-bold underline';
      link.textContent = 'Ver los resultados';
      const aviso = 'No pudimos mostrar los resultados acá.';
      zona!.replaceChildren(parrafo(aviso), link);
      estado!.textContent = aviso;
    }
  }

  function parrafo(texto: string) {
    const p = document.createElement('p');
    p.className = 'py-3 text-gris';
    p.textContent = texto;
    return p;
  }

  const busqueda = crearBusquedaEnVivo({ pedir, mostrar });
  input.addEventListener('input', () => busqueda.escribir(input.value));
  dialogo.addEventListener('close', () => {
    formulario.reset();
    busqueda.reiniciar();
  });
  // Lo que se haya escrito mientras bajaba este archivo.
  busqueda.escribir(input.value);
}
