/**
 * Listado de productos del panel (la búsqueda y los filtros los hace la página con un formulario GET):
 * cards en el celular, filas en la computadora, con foto, nombre, estado, precio y stock (agotados y stock
 * bajo resaltados). Selección múltiple y acciones masivas con confirmación: publicar, pasar a borrador,
 * archivar y cambiar el precio por % (con vista previa calculada por la base antes de confirmar).
 */
import { useState } from 'react';
import { ETIQUETA_ESTADO_PRODUCTO, type AccionMasiva, type FilaListado, type FilaPreciosMasivo } from '../../../lib/admin/productos';
import { formatearPrecio } from '../../../lib/formato/moneda';
import { calcularPrecios } from '../../../lib/precios/calcularPrecios';
import type { ConfigPrecios } from '../../../lib/precios/tipos';
import { mostrarToast } from '../../../lib/admin/toast';
import { CLASE_CAMPO, CLASE_ETIQUETA, Dialogo, llamarApi, urlMiniatura } from './comun';

interface Props {
  productos: FilaListado[];
  config: ConfigPrecios;
  supabaseUrl: string | undefined;
}

const ACCIONES: Record<AccionMasiva, string> = {
  publicar: 'Publicar',
  borrador: 'Pasar a borrador',
  archivar: 'Archivar',
  precio: 'Cambiar precio (%)',
};

const ESTILO_ESTADO = {
  publicado: 'bg-chocolate text-cream',
  borrador: 'bg-cream text-chocolate',
  archivado: 'border border-sand text-gris',
} as const;

function transferencia(lista: number, config: ConfigPrecios): number | null {
  try {
    return calcularPrecios(lista, config).transferencia;
  } catch {
    return null;
  }
}

export default function ListaProductos({ productos, config, supabaseUrl }: Props) {
  const [elegidos, setElegidos] = useState<Set<string>>(new Set());
  const [accion, setAccion] = useState<AccionMasiva>('publicar');
  const [porcentaje, setPorcentaje] = useState('');
  const [previa, setPrevia] = useState<FilaPreciosMasivo[] | null>(null);
  const [confirmando, setConfirmando] = useState(false);
  const [ocupado, setOcupado] = useState(false);

  const todos = productos.length > 0 && productos.every((p) => elegidos.has(p.id));
  const elegir = (id: string, si: boolean) =>
    setElegidos((s) => {
      const n = new Set(s);
      if (si) n.add(id);
      else n.delete(id);
      return n;
    });
  const ids = productos.filter((p) => elegidos.has(p.id)).map((p) => p.id);
  const pct = Number(porcentaje.replace(',', '.'));

  async function pedir() {
    if (ids.length === 0) return;
    if (accion !== 'precio') {
      setConfirmando(true);
      return;
    }
    if (!Number.isFinite(pct) || pct === 0 || pct < -90 || pct > 300) {
      mostrarToast({ tipo: 'error', texto: 'Escribí un porcentaje entre −90 y 300 (por ejemplo 10 para subir un 10%).' });
      return;
    }
    setOcupado(true);
    const r = await llamarApi<{ productos: FilaPreciosMasivo[] }>('/api/admin/productos/masivo', 'POST', { ids, accion, porcentaje: pct });
    setOcupado(false);
    if (!r.ok) {
      mostrarToast({ tipo: 'error', texto: r.mensaje });
      return;
    }
    setPrevia(r.datos.productos);
    setConfirmando(true);
  }

  async function confirmar() {
    setOcupado(true);
    const cuerpo =
      accion === 'precio'
        ? { ids, accion, porcentaje: pct, aplicar: true, esperados: Object.fromEntries((previa ?? []).map((f) => [f.id, f.antes])) }
        : { ids, accion };
    const r = await llamarApi('/api/admin/productos/masivo', 'POST', cuerpo);
    setOcupado(false);
    if (!r.ok) {
      setConfirmando(false);
      setPrevia(null);
      mostrarToast({ tipo: 'error', texto: r.mensaje });
      return;
    }
    const url = new URL(window.location.href);
    url.searchParams.set('aviso', 'productos-actualizados');
    window.location.assign(url.pathname + url.search);
  }

  const nombres = productos.filter((p) => elegidos.has(p.id)).map((p) => p.nombre);

  return (
    <div className="mt-6">
      {productos.length > 0 && (
        <label className="flex min-h-11 items-center gap-3 px-1 text-sm font-medium">
          <input type="checkbox" className="size-5" checked={todos} onChange={(e) => setElegidos(e.currentTarget.checked ? new Set(productos.map((p) => p.id)) : new Set())} />
          Elegir todos los de esta página
        </label>
      )}
      <ul className="mt-2 divide-y divide-sand overflow-hidden rounded-lg bg-white shadow-suave" data-lista-productos>
        {productos.map((p) => {
          const transf = transferencia(p.precio_lista, config);
          return (
            <li key={p.id} className="flex items-center gap-3 p-3 md:gap-4" data-producto-admin={p.slug}>
              <input type="checkbox" className="size-5 shrink-0" aria-label={`Elegir ${p.nombre}`} checked={elegidos.has(p.id)} onChange={(e) => elegir(p.id, e.currentTarget.checked)} />
              {p.foto ? (
                <img src={urlMiniatura(p.foto.path, supabaseUrl)} alt="" width={52} height={65} loading="lazy" className="h-16 w-13 shrink-0 rounded object-cover" />
              ) : (
                <span className="flex h-16 w-13 shrink-0 items-center justify-center rounded bg-cream-claro text-[10px] text-gris">Sin foto</span>
              )}
              <div className="min-w-0 flex-1 md:grid md:grid-cols-[minmax(0,1fr)_7rem_8rem_9rem] md:items-center md:gap-4">
                <div className="min-w-0">
                  <a href={`/admin/productos/${p.id}`} className="block truncate font-semibold hover:underline">
                    {p.nombre}
                  </a>
                  <p className="truncate text-xs text-gris">{p.categoria ?? 'Sin categoría'}</p>
                </div>
                <p className="mt-1 md:mt-0">
                  <span className={`inline-block rounded-sm px-2 py-0.5 text-xs font-semibold ${ESTILO_ESTADO[p.estado]}`} data-estado={p.estado}>
                    {ETIQUETA_ESTADO_PRODUCTO[p.estado]}
                  </span>
                </p>
                <p className="mt-1 text-sm md:mt-0" data-precio-admin>
                  <span className="font-semibold">{formatearPrecio(p.precio_lista)}</span>
                  {transf !== null && <span className="block text-xs text-gris">{formatearPrecio(transf)} transf.</span>}
                </p>
                <p className="mt-1 text-sm md:mt-0" data-stock-admin>
                  {p.variantes === 0 ? (
                    <span className="text-gris">Sin talles</span>
                  ) : p.agotado ? (
                    <span className="rounded-sm bg-blush-ink px-2 py-0.5 text-xs font-bold text-white">AGOTADO</span>
                  ) : (
                    <>
                      <span className="font-semibold">{p.disponible_total}</span> disponibles
                      {p.stock_bajo && (
                        <span className="mt-0.5 block text-xs font-semibold text-blush-ink">
                          Stock bajo en {p.agotadas + p.bajas} {p.agotadas + p.bajas === 1 ? 'talle' : 'talles'}
                        </span>
                      )}
                    </>
                  )}
                </p>
              </div>
            </li>
          );
        })}
      </ul>

      {ids.length > 0 && (
        <div className="sticky bottom-[calc(3.5rem+env(safe-area-inset-bottom))] z-20 -mx-4 mt-4 border-t border-sand bg-white px-4 py-3 md:bottom-0 md:mx-0 md:rounded-lg md:border md:shadow-suave" data-acciones-masivas>
          <p className="text-sm font-semibold">
            {ids.length} {ids.length === 1 ? 'producto elegido' : 'productos elegidos'}
          </p>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-end">
            <div className="sm:w-56">
              <label className={CLASE_ETIQUETA} htmlFor="accion-masiva">
                Acción
              </label>
              <select id="accion-masiva" className={CLASE_CAMPO} value={accion} onChange={(e) => setAccion(e.currentTarget.value as AccionMasiva)}>
                {Object.entries(ACCIONES).map(([valor, texto]) => (
                  <option key={valor} value={valor}>
                    {texto}
                  </option>
                ))}
              </select>
            </div>
            {accion === 'precio' && (
              <div className="sm:w-40">
                <label className={CLASE_ETIQUETA} htmlFor="porcentaje">
                  Porcentaje (−15 baja)
                </label>
                <input id="porcentaje" className={CLASE_CAMPO} inputMode="decimal" value={porcentaje} placeholder="10" onChange={(e) => setPorcentaje(e.currentTarget.value)} />
              </div>
            )}
            <button type="button" className="btn btn-primario" disabled={ocupado} onClick={() => void pedir()}>
              {accion === 'precio' ? 'Ver vista previa' : 'Aplicar'}
            </button>
          </div>
        </div>
      )}

      <Dialogo
        abierto={confirmando}
        titulo={accion === 'precio' ? `Precios con ${pct > 0 ? '+' : ''}${String(pct)}%` : `¿${ACCIONES[accion]} ${String(ids.length)} ${ids.length === 1 ? 'producto' : 'productos'}?`}
        confirmar={accion === 'precio' ? 'Confirmar precios' : `Sí, ${ACCIONES[accion].toLowerCase()}`}
        peligro={accion === 'archivar'}
        ocupado={ocupado}
        onConfirmar={() => void confirmar()}
        onCancelar={() => {
          setConfirmando(false);
          setPrevia(null);
        }}
      >
        {accion === 'precio' && previa ? (
          <>
            <p>Redondeados hacia arriba a …90. Revisalos antes de confirmar:</p>
            <table className="mt-3 w-full text-left" data-vista-previa-precios>
              <thead>
                <tr className="border-b border-sand">
                  <th scope="col" className="py-1 pr-2">
                    Producto
                  </th>
                  <th scope="col" className="py-1 pr-2 text-right">
                    Antes
                  </th>
                  <th scope="col" className="py-1 text-right">
                    Después
                  </th>
                </tr>
              </thead>
              <tbody>
                {previa.map((f) => (
                  <tr key={f.id} className="border-b border-sand/60 align-top">
                    <td className="py-1 pr-2">
                      {f.nombre}
                      {f.precio_anterior !== null && f.precio_anterior_despues === null && (
                        <span className="block text-xs text-gris">Se quita el tachado ({formatearPrecio(f.precio_anterior)})</span>
                      )}
                    </td>
                    <td className="py-1 pr-2 text-right">{formatearPrecio(f.antes)}</td>
                    <td className="py-1 text-right font-semibold">{formatearPrecio(f.despues)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : (
          <>
            <p>{nombres.slice(0, 8).join(', ')}{nombres.length > 8 ? ` y ${String(nombres.length - 8)} más` : ''}.</p>
            {accion === 'publicar' && <p className="mt-2">Se ven en la tienda en menos de un minuto.</p>}
            {accion === 'archivar' && <p className="mt-2">Dejan de verse en la tienda. Los pedidos que ya los tienen no cambian.</p>}
          </>
        )}
      </Dialogo>
    </div>
  );
}
