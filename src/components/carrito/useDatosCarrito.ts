import { useEffect, useMemo, useRef, useState } from 'react';
import { atom } from 'nanostores';
import { useStore } from '@nanostores/react';
import { $carrito, $cupon, quitar } from '../../stores/carrito';
import type { DatosCarrito, LineaCarritoVista } from '../../lib/carrito/datos';
import type { CuponTotales, EntradaTotales, MetodoEnvio, MetodoPago, ValidarCuponRespuesta } from '../../lib/checkout/contrato';
// (De limites.ts y no de contrato.ts: el carrito está en todas las páginas y no tiene que arrastrar Zod.)
import { MENSAJE_CUPON_AL_CONFIRMAR } from '../../lib/checkout/limites';
import { calcularTotales } from '../../lib/precios/totales';

export interface LineaConCantidad extends LineaCarritoVista {
  cantidad: number;
}

/** Trae del servidor los datos para mostrar el carrito y calcula la vista previa de totales. */
export function useDatosCarrito() {
  const items = useStore($carrito);
  const [datos, setDatos] = useState<DatosCarrito | null>(null);
  const [cargando, setCargando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clave = items
    .map((i) => i.varianteId)
    .sort()
    .join(',');
  const pedido = useRef(0);

  useEffect(() => {
    if (!clave) {
      setDatos(null);
      return;
    }
    const id = ++pedido.current;
    setCargando(true);
    const t = setTimeout(async () => {
      try {
        const r = await fetch('/api/carrito', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ids: clave.split(',') }),
        });
        if (!r.ok) throw new Error(String(r.status));
        const d = (await r.json()) as DatosCarrito;
        if (id !== pedido.current) return;
        setDatos(d);
        setError(null);
        // Variantes que ya no existen (producto despublicado): se quitan solas.
        const existentes = new Set(d.lineas.map((l) => l.varianteId));
        for (const v of clave.split(',')) if (!existentes.has(v)) quitar(v);
      } catch {
        if (id === pedido.current) setError('No pudimos actualizar el carrito. Revisá tu conexión.');
      } finally {
        if (id === pedido.current) setCargando(false);
      }
    }, 120);
    return () => clearTimeout(t);
  }, [clave]);

  const lineas: LineaConCantidad[] = useMemo(() => {
    if (!datos) return [];
    return items
      .map((i) => {
        const l = datos.lineas.find((x) => x.varianteId === i.varianteId);
        return l ? { ...l, cantidad: i.cantidad } : null;
      })
      .filter((l): l is LineaConCantidad => l !== null);
  }, [items, datos]);

  return { items, datos, lineas, cargando, error };
}

// ---------------------------------------------------------------------------
// Cupón: UNA validación por sesión, compartida entre el carrito y el checkout
// ---------------------------------------------------------------------------
//  - El estado vive en un store del módulo: las dos islas de la página lo comparten y, si montan a la
//    vez, hacen un solo pedido al servidor.
//  - Un cupón válido se cachea en sessionStorage 10 minutos (no se revalida en cada página).
//  - El código guardado SOLO se borra si el servidor dice que no sirve (respuesta de negocio).
//  - Si la vista previa responde 429 (límite de esta conexión o el contador GLOBAL de validaciones fallidas)
//    el código queda "se valida al confirmar" (`alConfirmar`): no entra en la vista previa (el total que se
//    manda como totalEsperado es SIN el cupón), pero el checkout lo manda igual y el servidor lo valida al
//    confirmar (con Turnstile): si sirve, responde 409 'precio_cambio' con el total nuevo y las condiciones
//    del cupón (confirmarCuponDelServidor), y si no, 422 'cupon'. Así la tienda nunca se queda sin cupones.
//  - Si falla la red o el servidor, se conserva (`sinValidar`) y se avisa que el pedido saldría sin él.

export interface EstadoCupon {
  /** Cupón validado por el servidor: el que se usa en la vista previa y se manda al confirmar. */
  cupon: CuponTotales | null;
  /** Código guardado que no se pudo validar (red, 5xx): se conserva para reintentar; NO se manda. */
  sinValidar: string | null;
  /**
   * Código que la vista previa no pudo validar por un 429: se manda al confirmar y lo valida el servidor
   * (no entra en el total de la vista previa).
   */
  alConfirmar: string | null;
  /** Por qué no se pudo validar `sinValidar` o `alConfirmar` (texto para la clienta). */
  error: string | null;
  /** Por qué no se aplicó un cupón (no sirve, o falló al aplicar uno nuevo). */
  motivo: string | null;
  validando: boolean;
}

const INICIAL: EstadoCupon = { cupon: null, sinValidar: null, alConfirmar: null, error: null, motivo: null, validando: false };
export const $estadoCupon = atom<EstadoCupon>(INICIAL);

export const CLAVE_CACHE_CUPON = 'sg-cupon-validado-v1';
export const DURACION_CACHE_CUPON_MS = 10 * 60 * 1000;

export type ResultadoCupon =
  | { tipo: 'valido'; cupon: CuponTotales }
  /** Respuesta de negocio: el cupón no sirve (o está mal escrito). */
  | { tipo: 'invalido'; motivo: string }
  /** 429 (límite de esta conexión o global): se valida al confirmar. */
  | { tipo: 'al_confirmar'; motivo: string }
  /** No se pudo saber (red caída, error del servidor). */
  | { tipo: 'error'; motivo: string };

const ERROR_SERVIDOR = 'No pudimos validar el cupón. Probá de nuevo en un rato.';
const ERROR_RED = 'No pudimos validar el cupón. Revisá tu conexión.';

/** Pregunta al servidor y clasifica la respuesta (solo 200/400 con `motivo` son "de negocio"). */
export async function consultarCupon(codigo: string): Promise<ResultadoCupon> {
  let r: Response;
  try {
    r = await fetch('/api/cupones/validar', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ codigo }),
    });
  } catch {
    return { tipo: 'error', motivo: ERROR_RED };
  }
  // 'limite' (esta conexión) o 'limite_global' (fuerza bruta en toda la tienda): el servidor lo valida al confirmar.
  if (r.status === 429) return { tipo: 'al_confirmar', motivo: MENSAJE_CUPON_AL_CONFIRMAR };
  if (r.status !== 200 && r.status !== 400) return { tipo: 'error', motivo: ERROR_SERVIDOR };
  let cuerpo: ValidarCuponRespuesta;
  try {
    cuerpo = (await r.json()) as ValidarCuponRespuesta;
  } catch {
    return { tipo: 'error', motivo: ERROR_SERVIDOR };
  }
  if (cuerpo.ok && r.status === 200) return { tipo: 'valido', cupon: cuerpo.cupon };
  if (!cuerpo.ok && !('error' in cuerpo) && typeof cuerpo.motivo === 'string') {
    return { tipo: 'invalido', motivo: cuerpo.motivo };
  }
  return { tipo: 'error', motivo: ERROR_SERVIDOR };
}

const mismoCodigo = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && !!b && a.toUpperCase() === b.toUpperCase();

function leerCache(codigo: string, ahora: number): CuponTotales | null {
  try {
    const crudo = globalThis.sessionStorage?.getItem(CLAVE_CACHE_CUPON);
    if (!crudo) return null;
    const { cupon, en } = JSON.parse(crudo) as { cupon?: CuponTotales; en?: number };
    if (!cupon || typeof en !== 'number' || !mismoCodigo(cupon.codigo, codigo)) return null;
    return ahora - en >= 0 && ahora - en < DURACION_CACHE_CUPON_MS ? cupon : null;
  } catch {
    return null;
  }
}

function guardarCache(cupon: CuponTotales, ahora: number) {
  try {
    globalThis.sessionStorage?.setItem(CLAVE_CACHE_CUPON, JSON.stringify({ cupon, en: ahora }));
  } catch {
    /* sin storage: se revalida en la próxima página */
  }
}

function borrarCache() {
  try {
    globalThis.sessionStorage?.removeItem(CLAVE_CACHE_CUPON);
  } catch {
    /* sin storage */
  }
}

let enCurso: { codigo: string; promesa: Promise<void> } | null = null;

function aplicarResultado(resultado: ResultadoCupon, codigo: string, { guardado }: { guardado: boolean }, ahora: number) {
  if (resultado.tipo === 'valido') {
    guardarCache(resultado.cupon, ahora);
    $estadoCupon.set({ ...INICIAL, cupon: resultado.cupon });
    $cupon.set(resultado.cupon.codigo);
  } else if (resultado.tipo === 'invalido') {
    if (guardado) {
      borrarCache();
      $cupon.set(null);
    }
    $estadoCupon.set({ ...INICIAL, motivo: resultado.motivo });
  } else if (resultado.tipo === 'al_confirmar') {
    // Nuevo o guardado: se guarda igual (el checkout lo manda y lo valida el servidor).
    $estadoCupon.set({ ...INICIAL, alConfirmar: codigo, error: resultado.motivo });
    $cupon.set(codigo);
  } else if (guardado) {
    $estadoCupon.set({ ...INICIAL, sinValidar: codigo, error: resultado.motivo });
  } else {
    $estadoCupon.set({ ...$estadoCupon.get(), validando: false, motivo: resultado.motivo });
  }
}

/**
 * Resuelve el cupón guardado: del estado de la página, de la cache de la sesión o (una sola vez) del
 * servidor. `forzar` (botón "Reintentar") ignora el estado y la cache.
 */
export function resolverCuponGuardado(
  codigo: string | null,
  { forzar = false, ahora = Date.now() }: { forzar?: boolean; ahora?: number } = {},
): Promise<void> {
  const estado = $estadoCupon.get();
  if (!codigo) {
    borrarCache();
    if (estado.cupon || estado.sinValidar || estado.alConfirmar) $estadoCupon.set({ ...INICIAL, motivo: estado.motivo });
    return Promise.resolve();
  }
  if (enCurso && mismoCodigo(enCurso.codigo, codigo)) return enCurso.promesa;
  if (!forzar) {
    if (mismoCodigo(estado.cupon?.codigo, codigo) || mismoCodigo(estado.sinValidar, codigo) || mismoCodigo(estado.alConfirmar, codigo)) {
      return Promise.resolve();
    }
    const cacheado = leerCache(codigo, ahora);
    if (cacheado) {
      $estadoCupon.set({ ...INICIAL, cupon: cacheado });
      return Promise.resolve();
    }
  }
  $estadoCupon.set({ ...estado, validando: true });
  const promesa: Promise<void> = consultarCupon(codigo)
    .then((resultado) => {
      // Si mientras tanto la clienta quitó o cambió el cupón, esta respuesta ya no importa.
      if (mismoCodigo($cupon.get(), codigo)) aplicarResultado(resultado, codigo, { guardado: true }, ahora);
      else $estadoCupon.set({ ...$estadoCupon.get(), validando: false });
    })
    .finally(() => {
      if (enCurso?.promesa === promesa) enCurso = null;
    });
  enCurso = { codigo, promesa };
  return promesa;
}

/** Aplicar un cupón nuevo escrito por la clienta. */
export async function aplicarCupon(texto: string, ahora = Date.now()): Promise<void> {
  const codigo = texto.trim().toUpperCase();
  if (!codigo) return;
  $estadoCupon.set({ ...$estadoCupon.get(), validando: true, motivo: null });
  aplicarResultado(await consultarCupon(codigo), codigo, { guardado: false }, ahora);
}

export function quitarCupon() {
  borrarCache();
  $cupon.set(null);
  $estadoCupon.set(INICIAL);
}

/** El checkout rechazó el cupón al confirmar (respuesta de negocio del servidor): se saca. */
export function invalidarCupon(motivo: string) {
  borrarCache();
  $cupon.set(null);
  $estadoCupon.set({ ...INICIAL, motivo });
}

/**
 * El checkout lo validó al confirmar (409 'precio_cambio' con las condiciones del cupón): pasa a validado,
 * así la vista previa muestra el total nuevo CON el descuento (y es el totalEsperado del próximo intento).
 */
export function confirmarCuponDelServidor(cupon: CuponTotales, ahora = Date.now()) {
  guardarCache(cupon, ahora);
  $estadoCupon.set({ ...INICIAL, cupon });
  $cupon.set(cupon.codigo);
}

export function reintentarCupon(): Promise<void> {
  const estado = $estadoCupon.get();
  return resolverCuponGuardado(estado.sinValidar ?? estado.alConfirmar ?? $cupon.get(), { forzar: true });
}

/** Cupón guardado + validación de vista previa (compartida entre islas, cacheada por sesión). */
export function useCupon() {
  const codigo = useStore($cupon);
  const estado = useStore($estadoCupon);
  useEffect(() => {
    void resolverCuponGuardado(codigo);
  }, [codigo]);
  return {
    ...estado,
    aplicar: aplicarCupon,
    quitar: quitarCupon,
    reintentar: reintentarCupon,
    invalidar: invalidarCupon,
    confirmarDelServidor: confirmarCuponDelServidor,
  };
}

export function totalesVistaPrevia(
  datos: DatosCarrito | null,
  lineas: LineaConCantidad[],
  cupon: CuponTotales | null,
  envio: { metodo: MetodoEnvio; costo: number } | null = null,
  metodoPago: MetodoPago | null = null,
) {
  if (!datos || lineas.length === 0) return null;
  const entrada: EntradaTotales = {
    lineas: lineas.map((l) => ({
      varianteId: l.varianteId,
      productoId: l.productoId,
      categoriaIds: l.categoriaIds,
      coleccionIds: l.coleccionIds,
      precioLista: l.precioLista,
      cantidad: l.cantidad,
    })),
    promos: datos.promos,
    cupon,
    envio,
    metodoPago,
    config: datos.config,
    envioGratisUmbral: datos.envioGratisUmbral,
  };
  return calcularTotales(entrada);
}
