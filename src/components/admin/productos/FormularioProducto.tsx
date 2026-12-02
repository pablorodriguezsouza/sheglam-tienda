/**
 * Formulario de producto del panel (/admin/productos/nuevo y /admin/productos/[id]). Una columna en el
 * celular, botones grandes. Datos, precio en dos modos (lista ↔ neto, siempre los dos valores lado a lado),
 * fotos, talles × colores con stock, vista previa de la card, guardar como borrador / publicar, duplicar y
 * archivar. Autoguarda el borrador en este navegador (localStorage) y ofrece recuperarlo.
 * Todo lo que se manda lo vuelven a validar el servidor (Zod) y la base (admin_guardar_producto).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { MODELOS, slugTexto } from '../../../lib/catalogo/consultas';
import { formatearPorcentaje, formatearPrecio } from '../../../lib/formato/moneda';
import { markdownAHtml } from '../../../lib/markdown';
import { resolverPrecio, textoAlCambiarModo, validarPrecioAnterior, type ModoPrecio } from '../../../lib/precios/formulario';
import {
  borradorDesde,
  celda,
  claveBorrador,
  entradaDesde,
  etiquetasDesdeTexto,
  leerBorradorGuardado,
  mismoBorrador,
  type Borrador,
  type BorradorGuardado,
  type Existentes,
} from '../../../lib/admin/formulario-producto';
import { ETIQUETA_ESTADO_PRODUCTO, parsearStock, type DatosFormulario, type EstadoProducto, type Guardado, type ProductoAdmin } from '../../../lib/admin/productos';
import { mostrarToast } from '../../../lib/admin/toast';
import { CLASE_CAMPO, CLASE_ETIQUETA, Dialogo, llamarApi } from './comun';
import Fotos from './Fotos';
import Variantes from './Variantes';
import VistaPrevia from './VistaPrevia';

interface Props {
  datos: DatosFormulario;
  /** Id para un producto nuevo (lo genera el servidor al abrir la página). */
  idNuevo: string;
  supabaseUrl: string | undefined;
}

function leerLocal(clave: string): string | null {
  try {
    return window.localStorage.getItem(clave);
  } catch {
    return null;
  }
}
function escribirLocal(clave: string, valor: string | null): void {
  try {
    if (valor === null) window.localStorage.removeItem(clave);
    else window.localStorage.setItem(clave, valor);
  } catch {
    /* modo privado o sin espacio: el autoguardado es una ayuda, no imprescindible */
  }
}

const otrasEtiquetas = (etiquetas: readonly string[]) => etiquetas.filter((e) => !(e in MODELOS)).join(', ');
const fechaCorta = (ms: number) =>
  new Intl.DateTimeFormat('es-UY', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(new Date(ms));

export default function FormularioProducto({ datos, idNuevo, supabaseUrl }: Props) {
  const inicial = useMemo(() => borradorDesde(datos.producto, datos.producto?.id ?? idNuevo), [datos, idNuevo]);
  const [producto, setProducto] = useState<ProductoAdmin | null>(datos.producto);
  const [borrador, setBorrador] = useState<Borrador>(inicial.borrador);
  const [base, setBase] = useState<Borrador>(inicial.borrador);
  const [existentes, setExistentes] = useState<Existentes>(inicial.existentes);
  const [recuperable, setRecuperable] = useState<BorradorGuardado | null>(null);
  const [revisado, setRevisado] = useState(false);
  const [otras, setOtras] = useState(otrasEtiquetas(inicial.borrador.etiquetas));
  const [errores, setErrores] = useState<string[]>([]);
  const [guardando, setGuardando] = useState(false);
  const [dialogo, setDialogo] = useState<'archivar' | 'duplicar' | null>(null);
  const [ocupado, setOcupado] = useState(false);
  const erroresRef = useRef<HTMLDivElement>(null);
  const masAccionesRef = useRef<HTMLDetailsElement>(null);
  // Al irse a propósito (archivar, duplicar) no se pregunta "¿salir sin guardar?".
  const saliendo = useRef(false);

  const config = datos.config;
  const existe = producto !== null;
  const clave = claveBorrador(existe, borrador.id);
  const sucio = !mismoBorrador(borrador, base);
  const cambiar = (cambios: Partial<Borrador>) => setBorrador((b) => ({ ...b, ...cambios }));

  // Al abrir: ¿hay un borrador de este producto guardado en el navegador, distinto de lo de la base?
  useEffect(() => {
    const guardado = leerBorradorGuardado(leerLocal(claveBorrador(datos.producto !== null, datos.producto?.id ?? idNuevo)));
    if (guardado && !mismoBorrador(guardado.borrador, inicial.borrador)) setRecuperable(guardado);
    setRevisado(true);
  }, [datos, idNuevo, inicial]);

  // Autoguardado (no mientras se decide si recuperar el anterior, para no pisarlo).
  useEffect(() => {
    if (!revisado || recuperable) return;
    const t = window.setTimeout(() => {
      if (sucio) {
        const guardado: BorradorGuardado = { v: 1, guardadoEn: Date.now(), base: producto?.updated_at ?? null, borrador };
        escribirLocal(clave, JSON.stringify(guardado));
      } else {
        escribirLocal(clave, null);
      }
    }, 400);
    return () => window.clearTimeout(t);
  }, [borrador, sucio, clave, producto, revisado, recuperable]);

  useEffect(() => {
    if (!sucio) return;
    const avisar = (e: BeforeUnloadEvent) => {
      if (!saliendo.current) e.preventDefault();
    };
    window.addEventListener('beforeunload', avisar);
    return () => window.removeEventListener('beforeunload', avisar);
  }, [sucio]);

  const precio = resolverPrecio(borrador.modoPrecio, borrador.precioTexto, config);
  const anterior = validarPrecioAnterior(borrador.anteriorTexto, precio.ok ? precio.lista : null);
  const colores = borrador.colores.map((c) => c.nombre.trim()).filter(Boolean);
  const archivadas = (producto?.variantes ?? []).filter((v) => v.archivada);

  const variantesVista = borrador.colores.flatMap((c) =>
    borrador.talles.map((t) => {
      const k = celda(t, c.clave);
      const n = parsearStock(borrador.stock[k] ?? '') ?? 0;
      const ex = existentes[k];
      return { talle: t, color: c.nombre.trim(), color_hex: c.hex, disponible: Math.max(0, ex ? n - ex.stock + ex.disponible : n) };
    }),
  );

  function cambiarModo(modo: ModoPrecio) {
    cambiar({ modoPrecio: modo, precioTexto: textoAlCambiarModo(modo, precio, borrador.precioTexto) });
  }

  function cambiarModelo(modelo: string, elegido: boolean) {
    const modelos = Object.keys(MODELOS).filter((m) => (m === modelo ? elegido : borrador.etiquetas.includes(m)));
    cambiar({ etiquetas: [...modelos, ...etiquetasDesdeTexto(otras)] });
  }

  async function guardar(estado: EstadoProducto) {
    const { errores: lista, entrada } = entradaDesde(borrador, existentes, estado, config);
    if (!entrada) {
      setErrores(lista);
      mostrarToast({ tipo: 'error', texto: 'Revisá los datos marcados antes de guardar.' });
      window.requestAnimationFrame(() => erroresRef.current?.focus());
      return;
    }
    setGuardando(true);
    const r = await llamarApi<Omit<Guardado, 'archivos_borrar'>>('/api/admin/productos/guardar', 'POST', { producto: entrada });
    setGuardando(false);
    if (!r.ok) {
      setErrores([r.mensaje]);
      mostrarToast({ tipo: 'error', texto: r.mensaje });
      window.requestAnimationFrame(() => erroresRef.current?.focus());
      return;
    }
    const nuevo = borradorDesde(r.datos.producto, r.datos.producto.id);
    // Se conserva el modo de precio que estaba usando (y lo que escribió, si era el neto).
    const siguiente: Borrador = {
      ...nuevo.borrador,
      modoPrecio: borrador.modoPrecio,
      precioTexto: borrador.modoPrecio === 'neto' ? borrador.precioTexto : nuevo.borrador.precioTexto,
    };
    escribirLocal(clave, null);
    escribirLocal(claveBorrador(true, siguiente.id), null);
    if (!existe) window.history.replaceState(window.history.state, '', `/admin/productos/${siguiente.id}`);
    mostrarNombreEnTitulo(r.datos.producto.nombre);
    setProducto(r.datos.producto);
    setBorrador(siguiente);
    setBase(siguiente);
    setExistentes(nuevo.existentes);
    setOtras(otrasEtiquetas(siguiente.etiquetas));
    setErrores([]);
    mostrarToast({
      tipo: 'exito',
      texto: r.datos.producto.estado === 'publicado' ? 'Guardado y publicado: ya se ve en la tienda.' : 'Guardado como borrador (no se ve en la tienda).',
    });
    for (const a of r.datos.ajustes_stock) {
      mostrarToast({ tipo: 'info', texto: `${a.color} ${a.talle}: se vendieron o reservaron unidades mientras editabas; el stock quedó en ${String(a.quedo)}.` });
    }
    const archivadasAhora = r.datos.variantes_quitadas.filter((q) => q.resultado === 'archivada');
    if (archivadasAhora.length > 0) {
      mostrarToast({ tipo: 'info', texto: `Archivadas (tenían pedidos): ${archivadasAhora.map((q) => `${q.color} ${q.talle}`).join(', ')}.` });
    }
  }

  async function archivar() {
    setOcupado(true);
    const r = await llamarApi('/api/admin/productos/masivo', 'POST', { ids: [borrador.id], accion: 'archivar' });
    setOcupado(false);
    setDialogo(null);
    if (!r.ok) {
      mostrarToast({ tipo: 'error', texto: r.mensaje });
      return;
    }
    escribirLocal(clave, null);
    saliendo.current = true;
    window.location.assign(`/admin/productos/${borrador.id}?aviso=producto-archivado`);
  }

  async function duplicar() {
    setOcupado(true);
    const r = await llamarApi<{ id: string }>('/api/admin/productos/duplicar', 'POST', { id: borrador.id });
    setOcupado(false);
    setDialogo(null);
    if (!r.ok) {
      mostrarToast({ tipo: 'error', texto: r.mensaje });
      return;
    }
    saliendo.current = true;
    window.location.assign(`/admin/productos/${r.datos.id}?aviso=producto-duplicado`);
  }

  function recuperar() {
    if (!recuperable) return;
    setBorrador(recuperable.borrador);
    setOtras(otrasEtiquetas(recuperable.borrador.etiquetas));
    setRecuperable(null);
    mostrarToast({ tipo: 'info', texto: 'Recuperamos tus cambios. Todavía no están guardados.' });
  }

  function descartar() {
    escribirLocal(clave, null);
    setRecuperable(null);
  }

  const publicado = producto?.estado === 'publicado';
  const estadoTexto = producto ? ETIQUETA_ESTADO_PRODUCTO[producto.estado] : 'Nuevo (sin guardar)';

  return (
    <div className="lg:grid lg:grid-cols-[minmax(0,1fr)_17rem] lg:items-start lg:gap-8" data-formulario-producto>
      <form
        className="space-y-6"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void guardar(publicado ? 'publicado' : 'borrador');
        }}
      >
        <p className="flex flex-wrap items-center gap-2 text-sm">
          <span className="rounded-sm bg-cream px-2 py-0.5 font-semibold" data-estado-producto>
            {estadoTexto}
          </span>
          {publicado && producto && (
            <a className="inline-flex min-h-11 items-center font-medium underline" href={`/producto/${producto.slug}`} target="_blank" rel="noopener">
              Ver en la tienda
            </a>
          )}
        </p>

        {recuperable && (
          <div className="rounded-lg border-2 border-chocolate bg-white p-4" data-recuperar>
            <p className="font-semibold">Tenés cambios sin guardar del {fechaCorta(recuperable.guardadoEn)}.</p>
            <p className="mt-1 text-sm">Quedaron guardados en este navegador. ¿Los recuperás?</p>
            <div className="mt-3 flex flex-col gap-2 sm:flex-row">
              <button type="button" className="btn btn-primario" onClick={recuperar}>
                Recuperar cambios
              </button>
              <button type="button" className="btn btn-secundario" onClick={descartar}>
                Descartarlos
              </button>
            </div>
          </div>
        )}

        <section className="space-y-4 rounded-lg bg-white p-4 shadow-suave md:p-6" aria-labelledby="titulo-datos">
          <h2 id="titulo-datos" className="text-xl">
            Datos
          </h2>
          <div>
            <label className={CLASE_ETIQUETA} htmlFor="nombre">
              Nombre
            </label>
            <input id="nombre" className={CLASE_CAMPO} value={borrador.nombre} maxLength={120} required onChange={(e) => cambiar({ nombre: e.currentTarget.value })} />
          </div>
          <div>
            <label className={CLASE_ETIQUETA} htmlFor="categoria">
              Categoría
            </label>
            <select id="categoria" className={CLASE_CAMPO} value={borrador.categoriaId} onChange={(e) => cambiar({ categoriaId: e.currentTarget.value })}>
              <option value="">Sin categoría</option>
              {datos.categorias
                .filter((c) => c.activa || c.id === borrador.categoriaId)
                .map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.nombre}
                  </option>
                ))}
            </select>
          </div>
          <div>
            <label className={CLASE_ETIQUETA} htmlFor="descripcion">
              Descripción
            </label>
            <textarea
              id="descripcion"
              className={`${CLASE_CAMPO} min-h-32 py-2`}
              value={borrador.descripcion}
              maxLength={5000}
              aria-describedby="ayuda-md"
              onChange={(e) => cambiar({ descripcion: e.currentTarget.value })}
            />
            <p id="ayuda-md" className="mt-1 text-xs text-gris">
              Podés usar **negrita**, *itálica*, listas empezando la línea con «- » y links [texto](https://…).
            </p>
            {borrador.descripcion.trim() && (
              <details className="mt-2 text-sm">
                <summary className="min-h-11 cursor-pointer py-2 font-medium">Ver cómo queda</summary>
                <div className="prosa rounded-md bg-cream-claro p-3" dangerouslySetInnerHTML={{ __html: markdownAHtml(borrador.descripcion) }} />
              </details>
            )}
          </div>
          <div className="grid gap-4 md:grid-cols-2">
            <div>
              <label className={CLASE_ETIQUETA} htmlFor="composicion">
                Composición
              </label>
              <textarea id="composicion" className={`${CLASE_CAMPO} min-h-20 py-2`} value={borrador.composicion} maxLength={5000} onChange={(e) => cambiar({ composicion: e.currentTarget.value })} />
            </div>
            <div>
              <label className={CLASE_ETIQUETA} htmlFor="cuidados">
                Cuidados
              </label>
              <textarea id="cuidados" className={`${CLASE_CAMPO} min-h-20 py-2`} value={borrador.cuidados} maxLength={5000} onChange={(e) => cambiar({ cuidados: e.currentTarget.value })} />
            </div>
          </div>
          <fieldset>
            <legend className="text-sm font-semibold">Modelo</legend>
            <div className="mt-1 grid grid-cols-2 gap-2 sm:grid-cols-4">
              {Object.entries(MODELOS).map(([valor, texto]) => (
                <label key={valor} className="flex min-h-11 items-center gap-2">
                  <input type="checkbox" className="size-5" checked={borrador.etiquetas.includes(valor)} onChange={(e) => cambiarModelo(valor, e.currentTarget.checked)} />
                  {texto}
                </label>
              ))}
            </div>
          </fieldset>
          <div>
            <label className={CLASE_ETIQUETA} htmlFor="etiquetas">
              Otras etiquetas (separadas por comas)
            </label>
            <input
              id="etiquetas"
              className={CLASE_CAMPO}
              value={otras}
              placeholder="Ej.: sin costuras, push up"
              onChange={(e) => {
                const texto = e.currentTarget.value;
                setOtras(texto);
                cambiar({ etiquetas: [...borrador.etiquetas.filter((x) => x in MODELOS), ...etiquetasDesdeTexto(texto)] });
              }}
            />
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            <label className="flex min-h-11 items-center gap-2">
              <input type="checkbox" className="size-5" checked={borrador.destacado} onChange={(e) => cambiar({ destacado: e.currentTarget.checked })} />
              Destacado
            </label>
            <label className="flex min-h-11 items-center gap-2">
              <input type="checkbox" className="size-5" checked={borrador.esNuevo} onChange={(e) => cambiar({ esNuevo: e.currentTarget.checked })} />
              Nuevo
            </label>
            <div className="col-span-2 sm:col-span-1">
              <label className={CLASE_ETIQUETA} htmlFor="orden">
                Orden (menor = primero)
              </label>
              <input id="orden" className={CLASE_CAMPO} inputMode="numeric" value={borrador.orden} onChange={(e) => cambiar({ orden: e.currentTarget.value.replace(/[^\d-]/g, '').slice(0, 7) })} />
            </div>
          </div>
          <details>
            <summary className="min-h-11 cursor-pointer py-2 text-sm font-medium">Dirección en la tienda</summary>
            <label className={CLASE_ETIQUETA} htmlFor="slug">
              /producto/…
            </label>
            <input
              id="slug"
              className={CLASE_CAMPO}
              value={borrador.slug}
              maxLength={120}
              placeholder={slugTexto(borrador.nombre) || 'se-arma-con-el-nombre'}
              aria-describedby="ayuda-slug"
              onChange={(e) => cambiar({ slug: e.currentTarget.value.toLowerCase().replace(/\s+/g, '-') })}
            />
            <p id="ayuda-slug" className="mt-1 text-xs text-gris">
              Vacío: se arma sola con el nombre. Cambiarla rompe los links que ya compartiste.
            </p>
          </details>
        </section>

        <section className="space-y-4 rounded-lg bg-white p-4 shadow-suave md:p-6" aria-labelledby="titulo-precio">
          <h2 id="titulo-precio" className="text-xl">
            Precio
          </h2>
          <fieldset>
            <legend className="text-sm font-semibold">¿Cómo lo cargás?</legend>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              {(
                [
                  ['lista', 'Cargo el precio de lista'],
                  ['neto', 'Cargo lo que quiero cobrar (neto)'],
                ] as const
              ).map(([modo, texto]) => (
                <label key={modo} className={`flex min-h-12 items-center gap-2 rounded-md border p-3 ${borrador.modoPrecio === modo ? 'border-chocolate bg-cream-claro' : 'border-sand'}`}>
                  <input type="radio" name="modo-precio" className="size-5" checked={borrador.modoPrecio === modo} onChange={() => cambiarModo(modo)} />
                  {texto}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label className={CLASE_ETIQUETA} htmlFor="precio">
                {borrador.modoPrecio === 'lista' ? 'Precio de lista (con tarjeta), en pesos' : 'Lo que querés cobrar (con transferencia), en pesos'}
              </label>
              <input
                id="precio"
                className={CLASE_CAMPO}
                inputMode="numeric"
                value={borrador.precioTexto}
                aria-invalid={!precio.ok && borrador.precioTexto.trim() !== ''}
                aria-describedby="error-precio"
                onChange={(e) => cambiar({ precioTexto: e.currentTarget.value })}
              />
              <p id="error-precio" className="mt-1 text-sm text-blush-ink">
                {!precio.ok && borrador.precioTexto.trim() !== '' ? precio.error : ''}
              </p>
            </div>
            <div>
              <label className={CLASE_ETIQUETA} htmlFor="precio-anterior">
                Precio anterior, tachado (opcional)
              </label>
              <input
                id="precio-anterior"
                className={CLASE_CAMPO}
                inputMode="numeric"
                value={borrador.anteriorTexto}
                aria-invalid={!anterior.ok}
                aria-describedby="error-anterior"
                onChange={(e) => cambiar({ anteriorTexto: e.currentTarget.value })}
              />
              <p id="error-anterior" className="mt-1 text-sm text-blush-ink">
                {!anterior.ok ? anterior.error : ''}
              </p>
            </div>
          </div>
          {precio.ok ? (
            <>
              <dl className="grid grid-cols-2 gap-3" data-precios-formulario aria-live="polite">
                <div className="rounded-md bg-cream-claro p-3">
                  <dt className="text-sm font-medium">Precio de lista (tarjeta)</dt>
                  <dd className="text-2xl font-bold" data-precio-lista>
                    {formatearPrecio(precio.lista)}
                  </dd>
                  {precio.precios.cuotas > 1 && (
                    <dd className="text-xs text-gris">
                      {precio.precios.cuotas} cuotas sin interés de {formatearPrecio(precio.precios.valorCuota)}
                    </dd>
                  )}
                </div>
                <div className="rounded-md bg-cream-claro p-3">
                  <dt className="text-sm font-medium">Con transferencia{precio.precios.efectivo === precio.precios.transferencia ? ' o efectivo' : ''}</dt>
                  <dd className="text-2xl font-bold" data-precio-transferencia>
                    {formatearPrecio(precio.precios.transferencia)}
                  </dd>
                  <dd className="text-xs text-gris">−{formatearPorcentaje(precio.precios.ahorroPct, 2)}</dd>
                  {precio.precios.efectivo !== precio.precios.transferencia && (
                    <dd className="text-xs text-gris">
                      En efectivo: {formatearPrecio(precio.precios.efectivo)} (−{formatearPorcentaje(precio.precios.ahorroEfectivoPct, 2)})
                    </dd>
                  )}
                </div>
              </dl>
              {borrador.modoPrecio === 'neto' && (
                <p className="text-sm text-gris">
                  El precio de lista se redondea hacia arriba a …90. Con transferencia cobrás {formatearPrecio(precio.precios.transferencia)} (al menos los{' '}
                  {formatearPrecio(precio.ingresado)} que querés).
                </p>
              )}
            </>
          ) : (
            <p className="text-sm text-gris">Cargá el precio para ver lo que paga cada clienta.</p>
          )}
        </section>

        <section className="space-y-4 rounded-lg bg-white p-4 shadow-suave md:p-6" aria-labelledby="titulo-fotos">
          <h2 id="titulo-fotos" className="text-xl">
            Fotos
          </h2>
          <Fotos productoId={borrador.id} fotos={borrador.fotos} colores={colores} supabaseUrl={supabaseUrl} onCambiar={(fotos) => cambiar({ fotos })} />
        </section>

        <section className="space-y-4 rounded-lg bg-white p-4 shadow-suave md:p-6" aria-labelledby="titulo-variantes">
          <h2 id="titulo-variantes" className="text-xl">
            Talles, colores y stock
          </h2>
          <Variantes
            talles={borrador.talles}
            colores={borrador.colores}
            stock={borrador.stock}
            existentes={existentes}
            archivadas={archivadas}
            umbral={datos.umbral_stock_bajo}
            onCambiar={(cambios) =>
              setBorrador((b) => {
                const siguiente = { ...b, ...cambios };
                // Una foto asociada a un color que se sacó o se renombró queda para todos los colores.
                const nombres = new Set(siguiente.colores.map((c) => c.nombre.trim()));
                return { ...siguiente, fotos: siguiente.fotos.map((f) => (f.color && !nombres.has(f.color) ? { ...f, color: null } : f)) };
              })
            }
          />
        </section>

        <section className="rounded-lg bg-white p-4 shadow-suave lg:hidden" aria-labelledby="titulo-vista-movil">
          <h2 id="titulo-vista-movil" className="text-xl">
            Así se ve en la tienda
          </h2>
          <div className="mt-4 flex justify-center">
            <VistaPrevia
              datos={{
                nombre: borrador.nombre.trim(),
                precioLista: precio.ok ? precio.lista : null,
                precioAnterior: anterior.ok ? anterior.valor : null,
                esNuevo: borrador.esNuevo,
                fotos: borrador.fotos,
                variantes: variantesVista,
              }}
              config={config}
              supabaseUrl={supabaseUrl}
            />
          </div>
        </section>

        {errores.length > 0 && (
          <div ref={erroresRef} tabIndex={-1} role="alert" className="rounded-lg border-2 border-blush-ink bg-white p-4" data-errores>
            <p className="font-semibold text-blush-ink">No se guardó:</p>
            <ul className="mt-1 list-disc space-y-1 pl-5 text-sm">
              {errores.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          </div>
        )}

        <div className="sticky bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-20 -mx-4 border-t border-sand bg-white px-4 py-3 md:bottom-0 md:mx-0 md:rounded-lg md:border md:shadow-suave">
          {sucio && (
            <p className="mb-2 text-sm font-medium" data-sin-guardar>
              Tenés cambios sin guardar (quedan guardados en este navegador).
            </p>
          )}
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            {publicado ? (
              <>
                <button type="button" className="btn btn-primario" disabled={guardando} onClick={() => void guardar('publicado')}>
                  {guardando ? 'Guardando…' : 'Guardar cambios'}
                </button>
                <button type="button" className="btn btn-secundario" disabled={guardando} onClick={() => void guardar('borrador')}>
                  Pasar a borrador
                </button>
              </>
            ) : (
              <>
                <button type="button" className="btn btn-primario" disabled={guardando} onClick={() => void guardar('publicado')}>
                  {guardando ? 'Guardando…' : 'Publicar'}
                </button>
                <button type="button" className="btn btn-secundario" disabled={guardando} onClick={() => void guardar('borrador')}>
                  Guardar borrador
                </button>
              </>
            )}
            {existe && (
              // Duplicar y Archivar van juntos en un menú para que la barra ocupe menos alto en el celular.
              <details ref={masAccionesRef} className="relative" data-mas-acciones>
                <summary className="btn btn-secundario w-full cursor-pointer list-none sm:w-auto [&::-webkit-details-marker]:hidden">
                  Más acciones <span aria-hidden="true">▾</span>
                </summary>
                <div className="absolute bottom-full left-0 z-30 mb-2 flex w-full flex-col gap-2 rounded-lg border border-sand bg-white p-2 shadow-suave sm:w-56">
                  <button
                    type="button"
                    className="btn btn-secundario"
                    disabled={guardando}
                    onClick={() => {
                      if (masAccionesRef.current) masAccionesRef.current.open = false;
                      setDialogo('duplicar');
                    }}
                  >
                    Duplicar
                  </button>
                  {producto.estado !== 'archivado' && (
                    <button
                      type="button"
                      className="btn border-[1.5px] border-blush-ink text-blush-ink"
                      disabled={guardando}
                      onClick={() => {
                        if (masAccionesRef.current) masAccionesRef.current.open = false;
                        setDialogo('archivar');
                      }}
                    >
                      Archivar
                    </button>
                  )}
                </div>
              </details>
            )}
          </div>
        </div>
      </form>

      <aside className="hidden lg:sticky lg:top-6 lg:block" aria-labelledby="titulo-vista">
        <h2 id="titulo-vista" className="text-xl">
          Así se ve en la tienda
        </h2>
        <div className="mt-4">
          <VistaPrevia
            datos={{
              nombre: borrador.nombre.trim(),
              precioLista: precio.ok ? precio.lista : null,
              precioAnterior: anterior.ok ? anterior.valor : null,
              esNuevo: borrador.esNuevo,
              fotos: borrador.fotos,
              variantes: variantesVista,
            }}
            config={config}
            supabaseUrl={supabaseUrl}
          />
        </div>
      </aside>

      <Dialogo
        abierto={dialogo === 'archivar'}
        titulo="¿Archivar este producto?"
        confirmar="Sí, archivar"
        peligro
        ocupado={ocupado}
        onConfirmar={() => void archivar()}
        onCancelar={() => setDialogo(null)}
      >
        <p>Deja de verse en la tienda. Los pedidos que ya lo tienen no cambian. Lo podés volver a publicar cuando quieras.</p>
        {sucio && <p className="mt-2 font-medium">Tus cambios sin guardar no se guardan.</p>}
      </Dialogo>
      <Dialogo
        abierto={dialogo === 'duplicar'}
        titulo="¿Duplicar este producto?"
        confirmar="Sí, duplicar"
        ocupado={ocupado}
        onConfirmar={() => void duplicar()}
        onCancelar={() => setDialogo(null)}
      >
        <p>Se crea una copia en borrador, con los mismos datos y fotos, los mismos talles y colores con stock 0.</p>
        {sucio && <p className="mt-2 font-medium">Se copia lo último guardado: tus cambios sin guardar no van en la copia.</p>}
      </Dialogo>
    </div>
  );
}

/** Después de guardar, el título de la página (y el de la pestaña) pasa a ser el nombre del producto. */
function mostrarNombreEnTitulo(nombre: string) {
  const h1 = document.querySelector('#contenido h1');
  if (h1) h1.textContent = nombre;
  const corte = document.title.lastIndexOf(' · ');
  document.title = corte >= 0 ? `${nombre}${document.title.slice(corte)}` : nombre;
}
