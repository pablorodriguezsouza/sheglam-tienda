import { describe, expect, it } from 'vitest';
import {
  CLAVE_AVISO,
  almacenLocal,
  consentimientoOtorgado,
  debeMostrarAviso,
  guardarEstadoAviso,
  leerEstadoAviso,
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
