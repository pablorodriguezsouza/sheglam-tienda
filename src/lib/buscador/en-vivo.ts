/**
 * Resultados mientras se escribe: espera a que haya una pausa (debounce), cancela el pedido anterior y nunca
 * pinta una respuesta vieja. Recuerda lo ya pedido hasta que se cierra el panel (borrar letras no vuelve a
 * pedir). Sin DOM (tests/unit/buscador.test.ts).
 */
import { MIN_CONSULTA, limpiarConsulta } from './consulta';

export const ESPERA_MS = 220;

export type EstadoBusqueda =
  | { tipo: 'inicio' }
  | { tipo: 'buscando'; consulta: string }
  | { tipo: 'resultados'; consulta: string; html: string }
  | { tipo: 'error'; consulta: string };

export interface OpcionesBusqueda {
  pedir: (consulta: string, senal: AbortSignal) => Promise<string>;
  mostrar: (estado: EstadoBusqueda) => void;
  espera?: number;
}

export function crearBusquedaEnVivo({ pedir, mostrar, espera = ESPERA_MS }: OpcionesBusqueda) {
  const vistas = new Map<string, string>();
  let actual = '';
  let reloj: ReturnType<typeof setTimeout> | undefined;
  let control: AbortController | null = null;

  function cancelar() {
    clearTimeout(reloj);
    control?.abort();
    control = null;
  }

  async function buscar(consulta: string) {
    const propio = new AbortController();
    control = propio;
    try {
      const html = await pedir(consulta, propio.signal);
      if (propio.signal.aborted) return;
      vistas.set(consulta, html);
      mostrar({ tipo: 'resultados', consulta, html });
    } catch {
      if (propio.signal.aborted) return;
      actual = ''; // la misma consulta se puede volver a intentar
      mostrar({ tipo: 'error', consulta });
    }
  }

  return {
    escribir(texto: string) {
      const consulta = limpiarConsulta(texto);
      if (consulta === actual) return;
      actual = consulta;
      cancelar();
      if (consulta.length < MIN_CONSULTA) return mostrar({ tipo: 'inicio' });
      const guardada = vistas.get(consulta);
      if (guardada !== undefined) return mostrar({ tipo: 'resultados', consulta, html: guardada });
      mostrar({ tipo: 'buscando', consulta });
      reloj = setTimeout(() => void buscar(consulta), espera);
    },
    reiniciar() {
      cancelar();
      vistas.clear();
      actual = '';
      mostrar({ tipo: 'inicio' });
    },
  };
}
