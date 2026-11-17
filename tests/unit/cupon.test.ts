/**
 * M3: validación del cupón guardado en el navegador. Una sola por sesión (cache de 10 min en
 * sessionStorage), compartida entre el carrito y el checkout, y el código solo se borra si el servidor
 * dice que no sirve (no por un 429, un 5xx o la red caída).
 * N2: con un 429 (de la conexión o el GLOBAL de fallidas) queda "se valida al confirmar": el checkout lo
 * manda y el servidor lo valida al confirmar.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  $estadoCupon,
  CLAVE_CACHE_CUPON,
  DURACION_CACHE_CUPON_MS,
  aplicarCupon,
  confirmarCuponDelServidor,
  consultarCupon,
  invalidarCupon,
  quitarCupon,
  reintentarCupon,
  resolverCuponGuardado,
} from '../../src/components/carrito/useDatosCarrito';
import { MENSAJE_CUPON_AL_CONFIRMAR, type CuponTotales } from '../../src/lib/checkout/contrato';
import { $cupon } from '../../src/stores/carrito';

const CUPON: CuponTotales = {
  codigo: 'BIENVENIDA10',
  tipo: 'porcentaje',
  valor: 10,
  minimo_compra: 2000,
  combinable_con_promos: false,
};
const AHORA = Date.UTC(2026, 10, 15, 12, 0, 0);

class AlmacenFalso {
  datos = new Map<string, string>();
  getItem(k: string) {
    return this.datos.get(k) ?? null;
  }
  setItem(k: string, v: string) {
    this.datos.set(k, v);
  }
  removeItem(k: string) {
    this.datos.delete(k);
  }
}

let almacen: AlmacenFalso;
let respuestas: (() => Response | Promise<Response>)[];
const fetchFalso = vi.fn((_url: string, _init?: RequestInit) => {
  const siguiente = respuestas.shift();
  if (!siguiente) throw new Error('fetch inesperado');
  return Promise.resolve(siguiente());
});
const json = (cuerpo: unknown, status = 200) => () => Response.json(cuerpo, { status });

/** Como si se abriera otra página: el estado del módulo arranca de cero, la sessionStorage sigue. */
function otraPagina() {
  $estadoCupon.set({ cupon: null, sinValidar: null, alConfirmar: null, error: null, motivo: null, validando: false });
}

beforeEach(() => {
  almacen = new AlmacenFalso();
  respuestas = [];
  fetchFalso.mockClear();
  vi.stubGlobal('sessionStorage', almacen);
  vi.stubGlobal('fetch', fetchFalso);
  quitarCupon();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('cupón guardado', () => {
  it('se valida UNA vez: el resultado queda en sessionStorage 10 minutos y lo comparten las islas', async () => {
    $cupon.set('BIENVENIDA10');
    respuestas.push(json({ ok: true, cupon: CUPON }));
    // Carrito y checkout montan a la vez: un solo pedido al servidor.
    await Promise.all([
      resolverCuponGuardado('BIENVENIDA10', { ahora: AHORA }),
      resolverCuponGuardado('BIENVENIDA10', { ahora: AHORA }),
    ]);
    expect(fetchFalso).toHaveBeenCalledTimes(1);
    expect(fetchFalso.mock.calls[0]![0]).toBe('/api/cupones/validar');
    expect($estadoCupon.get()).toMatchObject({ cupon: CUPON, sinValidar: null, motivo: null, validando: false });
    expect(JSON.parse(almacen.getItem(CLAVE_CACHE_CUPON)!)).toEqual({ cupon: CUPON, en: AHORA });

    // Otra página dentro de los 10 minutos: no vuelve a preguntar.
    otraPagina();
    await resolverCuponGuardado('bienvenida10', { ahora: AHORA + DURACION_CACHE_CUPON_MS - 1 });
    expect(fetchFalso).toHaveBeenCalledTimes(1);
    expect($estadoCupon.get().cupon).toEqual(CUPON);

    // Pasados los 10 minutos, sí.
    otraPagina();
    respuestas.push(json({ ok: true, cupon: CUPON }));
    await resolverCuponGuardado('BIENVENIDA10', { ahora: AHORA + DURACION_CACHE_CUPON_MS });
    expect(fetchFalso).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['500', json({ ok: false, motivo: 'No pudimos validar el cupón.' }, 500), /Probá de nuevo/],
    ['503 sin JSON', () => new Response('<html>', { status: 503 }), /Probá de nuevo/],
    ['red caída', () => Promise.reject(new TypeError('Failed to fetch')), /conexión/],
    ['200 que no es JSON', () => new Response('no', { status: 200 }), /Probá de nuevo/],
  ])('%s: el cupón se CONSERVA y se avisa', async (_caso, respuesta, aviso) => {
    $cupon.set('BIENVENIDA10');
    respuestas.push(respuesta);
    await resolverCuponGuardado('BIENVENIDA10', { ahora: AHORA });
    expect($cupon.get()).toBe('BIENVENIDA10');
    expect($estadoCupon.get()).toMatchObject({ cupon: null, sinValidar: 'BIENVENIDA10', validando: false });
    expect($estadoCupon.get().error).toMatch(aviso);
    expect(almacen.getItem(CLAVE_CACHE_CUPON)).toBeNull();
    // En esta página no se insiste solo…
    await resolverCuponGuardado('BIENVENIDA10', { ahora: AHORA });
    expect(fetchFalso).toHaveBeenCalledTimes(1);
    // …pero "Reintentar" vuelve a preguntar.
    respuestas.push(json({ ok: true, cupon: CUPON }));
    await reintentarCupon();
    expect($estadoCupon.get()).toMatchObject({ cupon: CUPON, sinValidar: null, error: null });
  });

  it.each([
    ['429 de la conexión (limite)', json({ ok: false, error: 'limite', reintentarEnSegundos: 60 }, 429)],
    ['429 GLOBAL (limite_global)', json({ ok: false, error: 'limite_global', reintentarEnSegundos: 900 }, 429)],
  ])('N2: %s: el cupón guardado queda "se valida al confirmar" (no entra en la vista previa)', async (_caso, respuesta) => {
    $cupon.set('BIENVENIDA10');
    respuestas.push(respuesta);
    await resolverCuponGuardado('BIENVENIDA10', { ahora: AHORA });
    expect($cupon.get()).toBe('BIENVENIDA10');
    expect($estadoCupon.get()).toMatchObject({
      cupon: null,
      sinValidar: null,
      alConfirmar: 'BIENVENIDA10',
      error: MENSAJE_CUPON_AL_CONFIRMAR,
      validando: false,
    });
    expect(MENSAJE_CUPON_AL_CONFIRMAR).toBe('No pudimos verificar el cupón ahora; lo aplicamos al confirmar si es válido');
    // No es un cupón validado: no se cachea.
    expect(almacen.getItem(CLAVE_CACHE_CUPON)).toBeNull();
    // En esta página no se insiste solo…
    await resolverCuponGuardado('BIENVENIDA10', { ahora: AHORA });
    expect(fetchFalso).toHaveBeenCalledTimes(1);
    // …"Reintentar" vuelve a preguntar; y si el servidor lo valida al confirmar, pasa a validado.
    respuestas.push(json({ ok: false, error: 'limite_global', reintentarEnSegundos: 900 }, 429));
    await reintentarCupon();
    expect(fetchFalso).toHaveBeenCalledTimes(2);
    confirmarCuponDelServidor(CUPON, AHORA);
    expect($estadoCupon.get()).toMatchObject({ cupon: CUPON, alConfirmar: null, error: null });
    expect(JSON.parse(almacen.getItem(CLAVE_CACHE_CUPON)!)).toEqual({ cupon: CUPON, en: AHORA });
    // Si al confirmar no servía, se saca (invalidar) como cualquier otro.
    invalidarCupon('Ese cupón no es válido o ya no está disponible');
    expect($cupon.get()).toBeNull();
  });

  it('N2: aplicar uno nuevo con la vista previa cortada (429): se guarda para validarlo al confirmar', async () => {
    respuestas.push(json({ ok: false, error: 'limite_global', reintentarEnSegundos: 900 }, 429));
    await aplicarCupon(' bienvenida10 ', AHORA);
    expect($cupon.get()).toBe('BIENVENIDA10');
    expect($estadoCupon.get()).toMatchObject({ cupon: null, alConfirmar: 'BIENVENIDA10', motivo: null, error: MENSAJE_CUPON_AL_CONFIRMAR });
    // Quitarlo lo borra del todo.
    quitarCupon();
    expect($estadoCupon.get()).toMatchObject({ alConfirmar: null, error: null });
    expect($cupon.get()).toBeNull();
    // Y si se borra el código guardado (otra pestaña), también se limpia.
    respuestas.push(json({ ok: false, error: 'limite', reintentarEnSegundos: 60 }, 429));
    await aplicarCupon('BIENVENIDA10', AHORA);
    await resolverCuponGuardado(null);
    expect($estadoCupon.get().alConfirmar).toBeNull();
  });

  it.each([
    ['200 { ok: false, motivo }', json({ ok: false, motivo: 'Ese cupón no es válido o ya no está disponible' })],
    ['400 (mal escrito)', json({ ok: false, motivo: 'Revisá el código del cupón' }, 400)],
  ])('respuesta de negocio %s: se BORRA el cupón guardado y se muestra el motivo', async (_caso, respuesta) => {
    $cupon.set('VIEJO');
    respuestas.push(respuesta);
    await resolverCuponGuardado('VIEJO', { ahora: AHORA });
    expect($cupon.get()).toBeNull();
    expect($estadoCupon.get()).toMatchObject({ cupon: null, sinValidar: null, validando: false });
    expect($estadoCupon.get().motivo).toMatch(/cupón/);
  });

  it('si la clienta lo quita mientras se valida, la respuesta se ignora', async () => {
    $cupon.set('BIENVENIDA10');
    let soltar: (r: Response) => void = () => undefined;
    respuestas.push(() => new Promise<Response>((r) => (soltar = r)));
    const validando = resolverCuponGuardado('BIENVENIDA10', { ahora: AHORA });
    expect($estadoCupon.get().validando).toBe(true);
    $cupon.set(null);
    soltar(Response.json({ ok: true, cupon: CUPON }));
    await validando;
    expect($estadoCupon.get()).toMatchObject({ cupon: null, validando: false });
    expect($cupon.get()).toBeNull();
  });

  it('sin cupón guardado: limpia el estado y la cache', async () => {
    almacen.setItem(CLAVE_CACHE_CUPON, JSON.stringify({ cupon: CUPON, en: AHORA }));
    await resolverCuponGuardado(null);
    expect(almacen.getItem(CLAVE_CACHE_CUPON)).toBeNull();
    expect(fetchFalso).not.toHaveBeenCalled();
  });

  it('una cache corrupta, de otro código o del futuro se ignora', async () => {
    $cupon.set('BIENVENIDA10');
    for (const crudo of ['{roto', JSON.stringify({ cupon: { ...CUPON, codigo: 'OTRO' }, en: AHORA }), JSON.stringify({ cupon: CUPON, en: AHORA + 1 })]) {
      otraPagina();
      almacen.setItem(CLAVE_CACHE_CUPON, crudo);
      respuestas.push(json({ ok: true, cupon: CUPON }));
      await resolverCuponGuardado('BIENVENIDA10', { ahora: AHORA });
    }
    expect(fetchFalso).toHaveBeenCalledTimes(3);
  });

  it('sin sessionStorage (modo privado) igual funciona', async () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new Error('bloqueado');
      },
      setItem: () => {
        throw new Error('bloqueado');
      },
      removeItem: () => {
        throw new Error('bloqueado');
      },
    });
    $cupon.set('BIENVENIDA10');
    respuestas.push(json({ ok: true, cupon: CUPON }));
    await resolverCuponGuardado('BIENVENIDA10', { ahora: AHORA });
    expect($estadoCupon.get().cupon).toEqual(CUPON);
    quitarCupon();
    expect($cupon.get()).toBeNull();
  });
});

describe('aplicar, quitar e invalidar', () => {
  it('aplicar uno nuevo: si sirve se guarda; si falla la red NO se guarda y se explica', async () => {
    respuestas.push(() => Promise.reject(new TypeError('Failed to fetch')));
    await aplicarCupon(' bienvenida10 ', AHORA);
    expect($cupon.get()).toBeNull();
    expect($estadoCupon.get()).toMatchObject({ cupon: null, sinValidar: null, validando: false });
    expect($estadoCupon.get().motivo).toMatch(/conexión/);

    respuestas.push(json({ ok: true, cupon: CUPON }));
    await aplicarCupon('bienvenida10', AHORA);
    expect(JSON.parse(String(fetchFalso.mock.calls[1]![1]!.body))).toEqual({ codigo: 'BIENVENIDA10' });
    expect($cupon.get()).toBe('BIENVENIDA10');
    expect($estadoCupon.get()).toMatchObject({ cupon: CUPON, motivo: null });

    await aplicarCupon('   ');
    expect(fetchFalso).toHaveBeenCalledTimes(2);
  });

  it('aplicar uno que no sirve: muestra el motivo', async () => {
    respuestas.push(json({ ok: false, motivo: 'Ese cupón no es válido o ya no está disponible' }));
    await aplicarCupon('NOEXISTE', AHORA);
    expect($estadoCupon.get().motivo).toBe('Ese cupón no es válido o ya no está disponible');
    expect($cupon.get()).toBeNull();
  });

  it('invalidar (el checkout lo rechazó al confirmar) y quitar borran todo', async () => {
    $cupon.set('BIENVENIDA10');
    respuestas.push(json({ ok: true, cupon: CUPON }));
    await resolverCuponGuardado('BIENVENIDA10', { ahora: AHORA });
    invalidarCupon('Ese cupón no es válido o ya no está disponible');
    expect($cupon.get()).toBeNull();
    expect(almacen.getItem(CLAVE_CACHE_CUPON)).toBeNull();
    expect($estadoCupon.get()).toMatchObject({ cupon: null, motivo: 'Ese cupón no es válido o ya no está disponible' });
    quitarCupon();
    expect($estadoCupon.get().motivo).toBeNull();
  });

  it('consultarCupon: un 200 con error de límite no es "válido"', async () => {
    respuestas.push(json({ ok: false, error: 'limite', reintentarEnSegundos: 5 }));
    expect(await consultarCupon('X')).toMatchObject({ tipo: 'error' });
  });
});
