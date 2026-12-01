import { describe, expect, it } from 'vitest';
import {
  CLAVE_AVISO,
  almacenLocal,
  consentimientoOtorgado,
  debeMostrarAviso,
  guardarEstadoAviso,
  leerEstadoAviso,
  requiereConsentimiento,
  scriptAvisoEnLinea,
  type EstadoAviso,
} from '../../src/lib/consentimiento';

function memoria(): Pick<Storage, 'getItem' | 'setItem'> & { datos: Map<string, string> } {
  const datos = new Map<string, string>();
  return { datos, getItem: (k) => datos.get(k) ?? null, setItem: (k, v) => void datos.set(k, v) };
}
const roto: Pick<Storage, 'getItem' | 'setItem'> = {
  getItem: () => {
    throw new Error('bloqueado');
  },
  setItem: () => {
    throw new Error('bloqueado');
  },
};

describe('aviso de privacidad', () => {
  it('se muestra hasta que se cierra y se recuerda', () => {
    const m = memoria();
    expect(debeMostrarAviso(leerEstadoAviso(m))).toBe(true);
    expect(guardarEstadoAviso(m, 'visto')).toBe(true);
    expect(m.datos.get(CLAVE_AVISO)).toBe('visto');
    expect(debeMostrarAviso(leerEstadoAviso(m))).toBe(false);
  });

  it('valores desconocidos o almacenamiento bloqueado: se muestra y no rompe', () => {
    const m = memoria();
    m.datos.set(CLAVE_AVISO, 'cualquiera');
    expect(leerEstadoAviso(m)).toBeNull();
    expect(leerEstadoAviso(roto)).toBeNull();
    expect(leerEstadoAviso(null)).toBeNull();
    expect(guardarEstadoAviso(roto, 'visto')).toBe(false);
    expect(guardarEstadoAviso(null, 'visto')).toBe(false);
    expect(almacenLocal()).toBeNull(); // en Node no hay window
  });

  it('modo consentimiento (fase 7): "visto" no alcanza y solo "aceptado" habilita', () => {
    expect(debeMostrarAviso('visto', true)).toBe(true);
    expect(debeMostrarAviso('rechazado', true)).toBe(false);
    const m = memoria();
    guardarEstadoAviso(m, 'rechazado');
    expect(consentimientoOtorgado(m)).toBe(false);
    guardarEstadoAviso(m, 'aceptado');
    expect(consentimientoOtorgado(m)).toBe(true);
    expect(consentimientoOtorgado()).toBe(false);
  });
});

describe('script en línea del aviso (<head>)', () => {
  /** Corre el script con un localStorage, un document y un <html> de mentira. */
  function correr(codigo: string, valor: string | null, bloqueado = false) {
    const atributos = new Set<string>();
    const guardado = new Map<string, string>();
    const avisos: unknown[] = [];
    let alClick: ((e: { target: unknown }) => void) | null = null;
    const localStorage = {
      getItem: () => {
        if (bloqueado) throw new Error('bloqueado');
        return valor;
      },
      setItem: (k: string, v: string) => {
        if (bloqueado) throw new Error('bloqueado');
        guardado.set(k, v);
      },
    };
    const document = {
      documentElement: { setAttribute: (nombre: string) => void atributos.add(nombre) },
      addEventListener: (_tipo: string, f: typeof alClick) => void (alClick = f),
      dispatchEvent: (e: CustomEvent) => void avisos.push(e.detail),
    };
    new Function('localStorage', 'document', codigo)(localStorage, document);
    /** Click en un elemento; `respuesta` = data-aviso-respuesta del botón más cercano (null: no es del aviso). */
    const click = (respuesta: string | null) =>
      alClick?.({ target: { closest: () => (respuesta === null ? null : { getAttribute: () => respuesta }) } });
    return { cerrado: () => atributos.has('data-aviso-cerrado'), guardado, avisos, click };
  }
  const cierra = (codigo: string, valor: string | null, bloqueado = false) => correr(codigo, valor, bloqueado).cerrado();

  it('los botones andan desde el primer pintado: guarda, cierra y avisa (aunque el storage esté bloqueado)', () => {
    const codigo = scriptAvisoEnLinea(true);
    const a = correr(codigo, null);
    a.click(null);
    a.click('otra-cosa');
    expect(a.cerrado()).toBe(false);
    expect(a.avisos).toEqual([]);
    a.click('aceptado');
    expect(a.cerrado()).toBe(true);
    expect(a.guardado.get(CLAVE_AVISO)).toBe('aceptado');
    expect(a.avisos).toEqual(['aceptado']);

    const b = correr(codigo, null, true);
    b.click('rechazado');
    expect(b.cerrado()).toBe(true);
    expect(b.avisos).toEqual(['rechazado']);
  });

  it('aplica la misma regla que debeMostrarAviso, con y sin pedido de consentimiento', () => {
    const estados: (EstadoAviso | null)[] = [null, 'visto', 'aceptado', 'rechazado'];
    for (const pedir of [false, true]) {
      const codigo = scriptAvisoEnLinea(pedir);
      for (const estado of estados) expect(cierra(codigo, estado), `${String(estado)} pedir=${String(pedir)}`).toBe(!debeMostrarAviso(estado, pedir));
      expect(cierra(codigo, 'cualquiera')).toBe(false);
      expect(cierra(codigo, 'visto', true)).toBe(false); // storage bloqueado: se muestra y no rompe
    }
    expect(scriptAvisoEnLinea(false)).toContain(JSON.stringify(CLAVE_AVISO));
  });

  it('se pide consentimiento solo con Meta Pixel o GA4 activados', () => {
    expect(requiereConsentimiento({ metaPixelId: null, ga4Id: null })).toBe(false);
    expect(requiereConsentimiento({ metaPixelId: '123456', ga4Id: null })).toBe(true);
    expect(requiereConsentimiento({ metaPixelId: null, ga4Id: 'G-ABC123' })).toBe(true);
  });
});
