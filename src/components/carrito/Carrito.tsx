/**
 * Carrito en drawer lateral. Se abre al agregar un producto o desde el ícono del header.
 * <dialog> nativo: foco atrapado, Escape cierra, el resto de la página queda inerte.
 * Se monta recién cuando hace falta (cargarCarrito.ts); `alMontar` avisa que ya escucha 'sheglam:agregado'.
 */
import { useEffect, useRef, useState } from 'react';
import { useStore } from '@nanostores/react';
import {
  $carritoAbierto,
  MAX_POR_LINEA,
  MAX_UNIDADES,
  cambiarCantidad,
  cerrarCarrito,
  quitar,
  reemplazarVariante,
} from '../../stores/carrito';
import { urlWhatsApp } from '../../lib/whatsapp';
import { MENSAJE_MAX_UNIDADES } from '../../lib/checkout/limites';
import { formatearPrecio } from '../../lib/formato/moneda';
import { totalesVistaPrevia, useCupon, useDatosCarrito, type LineaConCantidad } from './useDatosCarrito';

export default function Carrito({ whatsapp = null, alMontar }: { whatsapp?: string | null; alMontar?: () => void }) {
  const abierto = useStore($carritoAbierto);
  const dialogo = useRef<HTMLDialogElement>(null);
  const { datos, lineas, items, cargando, error } = useDatosCarrito();
  const { cupon, sinValidar, alConfirmar, error: errorCupon, motivo, validando, aplicar, quitar: quitarCupon, reintentar } = useCupon();
  const unidades = items.reduce((s, i) => s + i.cantidad, 0);
  const [anuncio, setAnuncio] = useState('');
  const [textoCupon, setTextoCupon] = useState('');

  // Abrir/cerrar el <dialog> según el store
  useEffect(() => {
    const d = dialogo.current;
    if (!d) return;
    if (abierto && !d.open) d.showModal();
    if (!abierto && d.open) d.close();
  }, [abierto]);

  // Anuncio para lectores de pantalla al abrirse por un producto agregado
  // (el evento 'sheglam:agregar' lo procesa el header, que carga antes que esta isla).
  useEffect(() => {
    const alAgregar = () => setAnuncio('Agregaste un producto al carrito');
    document.addEventListener('sheglam:agregado', alAgregar);
    return () => document.removeEventListener('sheglam:agregado', alAgregar);
  }, []);

  // Después del efecto de arriba: el que montó la isla ya puede mandar 'sheglam:agregado'.
  useEffect(() => {
    alMontar?.();
  }, [alMontar]);

  const totales = totalesVistaPrevia(datos, lineas, cupon);
  const hayProblemas = lineas.some((l) => l.disponible < l.cantidad);
  const umbral = datos?.envioGratisUmbral ?? null;
  const progreso = umbral && totales ? Math.min(100, Math.round(((umbral - (totales.faltaParaEnvioGratis ?? 0)) / umbral) * 100)) : 0;

  return (
    <dialog
      ref={dialogo}
      aria-labelledby="titulo-carrito"
      onClose={() => cerrarCarrito()}
      onClick={(e) => {
        if (e.target === dialogo.current) cerrarCarrito();
      }}
      className="carrito-drawer m-0 ml-auto h-dvh max-h-none w-[min(26rem,100vw)] max-w-none bg-blanco p-0 text-chocolate backdrop:bg-chocolate/40"
      data-carrito
    >
      <div className="flex h-full flex-col">
        <header className="flex items-center justify-between border-b border-sand/60 px-4 py-3">
          <h2 id="titulo-carrito" className="text-2xl">
            Tu carrito {items.length > 0 && <span className="font-sans text-base not-italic text-gris">({unidades})</span>}
          </h2>
          <button type="button" className="grid size-11 place-items-center rounded-full hover:bg-cream" onClick={() => cerrarCarrito()}>
            <span aria-hidden="true" className="text-2xl leading-none">×</span>
            <span className="solo-lectores">Cerrar carrito</span>
          </button>
        </header>
        <p className="solo-lectores" aria-live="polite">
          {anuncio}
        </p>

        {items.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-center">
            <p className="font-serif text-2xl font-bold italic">Tu carrito está vacío</p>
            <p className="text-gris">Mirá lo nuevo y armá tu look 🤎</p>
            <a href="/categoria/conjuntos" className="btn btn-primario" onClick={() => cerrarCarrito()}>
              Ver conjuntos
            </a>
          </div>
        ) : (
          <>
            {umbral && totales && (
              <div className="border-b border-sand/60 px-4 py-3 text-sm">
                <p className="mb-2">
                  {totales.faltaParaEnvioGratis ? (
                    <>
                      Te faltan <strong>{formatearPrecio(totales.faltaParaEnvioGratis)}</strong> para envío gratis
                    </>
                  ) : (
                    <strong>¡Tenés envío gratis! 🤎</strong>
                  )}
                </p>
                <div
                  className="h-2 overflow-hidden rounded-full bg-cream"
                  role="progressbar"
                  aria-label="Progreso hacia el envío gratis"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progreso}
                >
                  <div className="h-full rounded-full bg-chocolate transition-[width] duration-250" style={{ width: `${progreso}%` }} />
                </div>
              </div>
            )}

            <ul className="flex-1 divide-y divide-sand/50 overflow-y-auto px-4" aria-busy={cargando}>
              {lineas.map((l) => (
                <Linea key={l.varianteId} linea={l} puedeSumar={unidades < MAX_UNIDADES} />
              ))}
              {cargando && lineas.length === 0 && (
                <li className="py-4" aria-hidden="true">
                  <div className="flex gap-3">
                    <div className="h-25 w-20 animate-pulse rounded-md bg-cream" />
                    <div className="flex-1 space-y-2">
                      <div className="h-4 w-3/4 animate-pulse rounded bg-cream" />
                      <div className="h-4 w-1/2 animate-pulse rounded bg-cream" />
                    </div>
                  </div>
                </li>
              )}
            </ul>

            <footer className="space-y-3 border-t border-sand/60 px-4 py-4">
              {error && <p className="text-sm text-blush-ink">{error}</p>}
              {unidades >= MAX_UNIDADES && (
                <p className="text-sm text-gris" data-tope-unidades>
                  {MENSAJE_MAX_UNIDADES}
                </p>
              )}

              {/* Cupón */}
              {cupon ? (
                <p className="flex items-center justify-between text-sm">
                  <span>
                    Cupón <strong>{cupon.codigo}</strong>
                    {totales?.cupon && !totales.cupon.aplicado && <span className="block text-blush-ink">{totales.cupon.motivo}</span>}
                  </span>
                  <button type="button" className="underline" onClick={quitarCupon}>
                    Quitar
                  </button>
                </p>
              ) : sinValidar ? (
                <div className="space-y-1 text-sm" data-cupon-sin-validar>
                  <p className="flex items-center justify-between gap-3">
                    <span>
                      Cupón <strong>{sinValidar}</strong> <span className="text-gris">(sin validar)</span>
                    </span>
                    <span className="flex shrink-0 gap-3">
                      <button type="button" className="underline" onClick={() => void reintentar()} disabled={validando}>
                        {validando ? 'Validando…' : 'Reintentar'}
                      </button>
                      <button type="button" className="underline" onClick={quitarCupon}>
                        Quitar
                      </button>
                    </span>
                  </p>
                  <p className="text-blush-ink">{errorCupon} Lo dejamos guardado para que lo vuelvas a intentar.</p>
                </div>
              ) : alConfirmar ? (
                <div className="space-y-1 text-sm" data-cupon-al-confirmar>
                  <p className="flex items-center justify-between gap-3">
                    <span>
                      Cupón <strong>{alConfirmar}</strong> <span className="text-gris">(se valida al confirmar)</span>
                    </span>
                    <button type="button" className="shrink-0 underline" onClick={quitarCupon}>
                      Quitar
                    </button>
                  </p>
                  <p className="text-gris">
                    {errorCupon}{' '}
                    {/* La vista previa respondió 429: igual hay salida (se valida al confirmar, o por WhatsApp). */}
                    <a href={whatsapp ? urlWhatsApp(whatsapp) : '/'} target="_blank" rel="noopener" className="underline" data-whatsapp-cupon>
                      ¿Dudas? Escribinos por WhatsApp<span className="solo-lectores"> (abre en una pestaña nueva)</span>
                    </a>
                  </p>
                </div>
              ) : (
                <form
                  className="flex gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void aplicar(textoCupon);
                  }}
                >
                  <label htmlFor="cupon-carrito" className="solo-lectores">
                    Cupón de descuento
                  </label>
                  <input
                    id="cupon-carrito"
                    value={textoCupon}
                    onChange={(e) => setTextoCupon(e.target.value)}
                    placeholder="¿Tenés un cupón?"
                    maxLength={30}
                    autoComplete="off"
                    aria-invalid={motivo ? true : undefined}
                    aria-describedby={motivo ? 'cupon-error' : undefined}
                    className="min-h-11 flex-1 rounded-md border border-sand px-3 text-sm uppercase placeholder:normal-case"
                  />
                  <button type="submit" className="btn btn-secundario min-h-11 px-4 py-2 text-sm" disabled={validando || !textoCupon.trim()}>
                    {validando ? '…' : 'Aplicar'}
                  </button>
                </form>
              )}
              {motivo && (
                <p id="cupon-error" className="text-sm text-blush-ink">
                  {motivo}
                </p>
              )}

              {totales && (
                <div className="space-y-1">
                <dl className="space-y-1 text-sm">
                  <div className="flex justify-between">
                    <dt>Subtotal</dt>
                    <dd>{formatearPrecio(totales.subtotal)}</dd>
                  </div>
                  {totales.promosAplicadas.map((p) => (
                    <div key={p.id} className="flex justify-between text-blush-ink">
                      <dt>Promo {p.nombre}</dt>
                      <dd>−{formatearPrecio(p.ahorro)}</dd>
                    </div>
                  ))}
                  {totales.descuentoCupon > 0 && (
                    <div className="flex justify-between text-blush-ink">
                      <dt>Cupón</dt>
                      <dd>−{formatearPrecio(totales.descuentoCupon)}</dd>
                    </div>
                  )}
                  <div className="flex justify-between border-t border-sand/50 pt-2 text-base font-semibold">
                    <dt>Total con tarjeta</dt>
                    <dd>{formatearPrecio(totales.totalPorMetodo.mercadopago)}</dd>
                  </div>
                  {totales.totalPorMetodo.transferencia < totales.totalPorMetodo.mercadopago && (
                    <div className="flex justify-between font-semibold">
                      <dt>Con transferencia</dt>
                      <dd>{formatearPrecio(totales.totalPorMetodo.transferencia)}</dd>
                    </div>
                  )}
                </dl>
                {/* Fuera del <dl>: un <dl> solo puede tener grupos dt/dd (axe: definition-list). */}
                <p className="text-xs text-gris">El envío se calcula en el próximo paso.</p>
                </div>
              )}

              <a
                href="/checkout"
                className="btn btn-primario w-full aria-disabled:pointer-events-none aria-disabled:opacity-55"
                aria-disabled={hayProblemas || lineas.length === 0 ? 'true' : undefined}
                data-iniciar-compra
              >
                Iniciar compra
              </a>
              {hayProblemas && <p className="text-center text-sm text-blush-ink">Hay productos sin stock suficiente: ajustalos para seguir.</p>}
              <button type="button" className="w-full text-center text-sm underline" onClick={() => cerrarCarrito()}>
                Seguir comprando
              </button>
            </footer>
          </>
        )}
      </div>
    </dialog>
  );
}

function Linea({ linea: l, puedeSumar }: { linea: LineaConCantidad; puedeSumar: boolean }) {
  const maximo = Math.min(MAX_POR_LINEA, Math.max(l.disponible, 0));
  const sinStock = l.disponible === 0;
  const insuficiente = !sinStock && l.cantidad > l.disponible;
  return (
    <li className="flex gap-3 py-4" data-linea-carrito={l.varianteId}>
      <a href={`/producto/${l.slug}`} className="shrink-0" tabIndex={-1} aria-hidden="true">
        {l.imagen ? (
          <img src={l.imagen.src} srcSet={l.imagen.srcset} sizes="80px" alt="" width={80} height={100} className="h-25 w-20 rounded-md bg-cream-claro object-cover" />
        ) : (
          <span className="block h-25 w-20 rounded-md bg-cream" />
        )}
      </a>
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex items-start justify-between gap-2">
          <a href={`/producto/${l.slug}`} className="font-medium leading-snug hover:underline">
            {l.nombre}
          </a>
          <button type="button" className="shrink-0 text-xs underline" onClick={() => quitar(l.varianteId)}>
            Quitar<span className="solo-lectores"> {l.nombre} talle {l.talle}</span>
          </button>
        </div>
        <p className="text-sm text-gris">{l.color}</p>
        <div className="flex flex-wrap items-center gap-2">
          <label className="text-sm">
            <span className="solo-lectores">Talle de {l.nombre}</span>
            <select
              value={l.varianteId}
              onChange={(e) => reemplazarVariante(l.varianteId, e.target.value)}
              className="min-h-10 rounded-md border border-sand bg-blanco px-2"
            >
              {l.talles.map((t) => (
                <option key={t.varianteId} value={t.varianteId} disabled={t.disponible === 0 && t.varianteId !== l.varianteId}>
                  Talle {t.talle}
                  {t.disponible === 0 ? ' (sin stock)' : ''}
                </option>
              ))}
            </select>
          </label>
          <div className="flex items-center rounded-md border border-sand" role="group" aria-label={`Cantidad de ${l.nombre}`}>
            <button
              type="button"
              className="grid size-10 place-items-center disabled:opacity-40"
              onClick={() => cambiarCantidad(l.varianteId, l.cantidad - 1)}
              aria-label="Restar uno"
            >
              −
            </button>
            <span className="min-w-8 text-center tabular-nums" aria-live="polite">
              {l.cantidad}
            </span>
            <button
              type="button"
              className="grid size-10 place-items-center disabled:opacity-40"
              onClick={() => cambiarCantidad(l.varianteId, l.cantidad + 1)}
              disabled={l.cantidad >= maximo || !puedeSumar}
              aria-label="Sumar uno"
            >
              +
            </button>
          </div>
        </div>
        <p className="text-sm font-semibold">
          {formatearPrecio(l.precioLista * l.cantidad)}
          {l.cantidad > 1 && <span className="font-normal text-gris"> ({formatearPrecio(l.precioLista)} c/u)</span>}
        </p>
        {sinStock && <p className="text-sm text-blush-ink">Se agotó este talle. Quitalo o elegí otro.</p>}
        {insuficiente && (
          <p className="text-sm text-blush-ink">
            Solo quedan {l.disponible}. <button type="button" className="underline" onClick={() => cambiarCantidad(l.varianteId, l.disponible)}>Ajustar</button>
          </p>
        )}
      </div>
    </li>
  );
}
