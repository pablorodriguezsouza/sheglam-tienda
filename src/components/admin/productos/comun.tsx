/**
 * Piezas comunes de las islas de productos del panel: llamadas a /api/admin/productos/* (mismo origen, la
 * sesión va en las cookies HttpOnly) y el diálogo de confirmación (<dialog> nativo: foco atrapado y Esc).
 */
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { fuenteImagen } from '../../../lib/catalogo/imagenes';

export type RespuestaApi<T> = { ok: true; datos: T } | { ok: false; status: number; mensaje: string };

const MENSAJE_RED = 'No pudimos conectarnos. Revisá tu conexión y probá de nuevo.';

export async function llamarApi<T>(url: string, metodo: 'POST' | 'DELETE', cuerpo: unknown): Promise<RespuestaApi<T>> {
  let respuesta: Response;
  try {
    const opciones: RequestInit =
      cuerpo instanceof FormData
        ? { method: metodo, body: cuerpo, credentials: 'same-origin' }
        : { method: metodo, body: JSON.stringify(cuerpo), headers: { 'content-type': 'application/json' }, credentials: 'same-origin' };
    respuesta = await fetch(url, opciones);
  } catch {
    return { ok: false, status: 0, mensaje: MENSAJE_RED };
  }
  let datos: unknown = null;
  try {
    datos = await respuesta.json();
  } catch {
    /* sin JSON */
  }
  if (respuesta.ok && datos && typeof datos === 'object' && (datos as { ok?: unknown }).ok === true) return { ok: true, datos: datos as T };
  if (respuesta.status === 401) {
    return { ok: false, status: 401, mensaje: 'Se cerró la sesión. Abrí el panel en otra pestaña, entrá y volvé a guardar (tus cambios quedan en este navegador).' };
  }
  const mensaje = datos && typeof datos === 'object' && typeof (datos as { mensaje?: unknown }).mensaje === 'string' ? (datos as { mensaje: string }).mensaje : null;
  return { ok: false, status: respuesta.status, mensaje: mensaje ?? 'No pudimos hacerlo ahora. Probá de nuevo en un rato.' };
}

/** Miniatura de una foto (480 px) o placeholder tal cual. */
export function urlMiniatura(path: string, supabaseUrl: string | undefined): string {
  const fuente = fuenteImagen(path, supabaseUrl);
  return fuente.srcset ? fuente.src.replace(/-960\.webp$/, '-480.webp') : fuente.src;
}

interface PropsDialogo {
  abierto: boolean;
  titulo: string;
  children?: ReactNode;
  confirmar: string;
  cancelar?: string;
  peligro?: boolean;
  ocupado?: boolean;
  onConfirmar: () => void;
  onCancelar: () => void;
}

export function Dialogo({ abierto, titulo, children, confirmar, cancelar = 'Cancelar', peligro = false, ocupado = false, onConfirmar, onCancelar }: PropsDialogo) {
  const ref = useRef<HTMLDialogElement>(null);
  const idTitulo = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (abierto && !d.open) d.showModal();
    if (!abierto && d.open) d.close();
  }, [abierto]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={idTitulo}
      className="m-auto w-[min(100%-2rem,32rem)] rounded-lg bg-white p-0 text-chocolate shadow-suave backdrop:bg-chocolate/50"
      onCancel={(e) => {
        e.preventDefault();
        if (!ocupado) onCancelar();
      }}
    >
      {abierto && (
        <div className="p-5">
          <h2 id={idTitulo} className="text-xl">
            {titulo}
          </h2>
          <div className="mt-3 max-h-[60dvh] overflow-y-auto text-sm">{children}</div>
          <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <button type="button" className="btn btn-secundario" onClick={onCancelar} disabled={ocupado}>
              {cancelar}
            </button>
            <button
              type="button"
              className={peligro ? 'btn bg-blush-ink text-white hover:bg-chocolate' : 'btn btn-primario'}
              onClick={onConfirmar}
              disabled={ocupado}
            >
              {ocupado ? 'Un momento…' : confirmar}
            </button>
          </div>
        </div>
      )}
    </dialog>
  );
}

export const CLASE_CAMPO = 'mt-1 block min-h-12 w-full rounded-md border border-sand bg-white px-3 text-base';
export const CLASE_ETIQUETA = 'block text-sm font-semibold';
