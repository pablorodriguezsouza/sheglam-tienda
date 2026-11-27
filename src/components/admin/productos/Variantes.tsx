/**
 * Generador de variantes: se eligen talles (XS–XXL o numéricos) y colores (nombre + color) y se arma la
 * matriz talle × color para cargar el stock de cada celda. Si la variante ya existe muestra lo reservado y
 * lo disponible. Sacar un talle o un color con variantes guardadas pide confirmación (al guardar, las que
 * tienen pedidos o reservas se archivan en lugar de borrarse).
 */
import { useState } from 'react';
import { COLOR_POR_DEFECTO, celda, type ColorForm, type Existentes } from '../../../lib/admin/formulario-producto';
import { TALLES_LETRAS, normalizarTalle, ordenarTalles } from '../../../lib/admin/productos';
import { CLASE_CAMPO, CLASE_ETIQUETA, Dialogo } from './comun';

interface Props {
  talles: string[];
  colores: ColorForm[];
  stock: Record<string, string>;
  existentes: Existentes;
  /** Variantes archivadas del producto (para explicarlas). */
  archivadas: { talle: string; color: string }[];
  umbral: number;
  onCambiar: (cambios: { talles?: string[]; colores?: ColorForm[]; stock?: Record<string, string> }) => void;
}

type Quitar = { tipo: 'talle'; talle: string; afectadas: string[] } | { tipo: 'color'; clave: string; afectadas: string[] };

export default function Variantes({ talles, colores, stock, existentes, archivadas, umbral, onCambiar }: Props) {
  const [talleNuevo, setTalleNuevo] = useState('');
  const [colorNombre, setColorNombre] = useState('');
  const [colorHex, setColorHex] = useState(COLOR_POR_DEFECTO);
  const [quitar, setQuitar] = useState<Quitar | null>(null);

  const agregarTalle = (talle: string) => {
    const t = normalizarTalle(talle);
    if (!t || t.length > 10 || talles.includes(t)) return;
    onCambiar({ talles: ordenarTalles([...talles, t]) });
  };

  const pedirQuitarTalle = (talle: string) => {
    const afectadas = colores.filter((c) => existentes[celda(talle, c.clave)]).map((c) => `${c.nombre} ${talle}`);
    if (afectadas.length === 0) onCambiar({ talles: talles.filter((t) => t !== talle) });
    else setQuitar({ tipo: 'talle', talle, afectadas });
  };
  const pedirQuitarColor = (clave: string) => {
    const color = colores.find((c) => c.clave === clave);
    const afectadas = talles.filter((t) => existentes[celda(t, clave)]).map((t) => `${color?.nombre ?? ''} ${t}`);
    if (afectadas.length === 0) onCambiar({ colores: colores.filter((c) => c.clave !== clave) });
    else setQuitar({ tipo: 'color', clave, afectadas });
  };
  const confirmarQuitar = () => {
    if (quitar?.tipo === 'talle') onCambiar({ talles: talles.filter((t) => t !== quitar.talle) });
    if (quitar?.tipo === 'color') onCambiar({ colores: colores.filter((c) => c.clave !== quitar.clave) });
    setQuitar(null);
  };

  const agregarColor = () => {
    const nombre = colorNombre.trim();
    if (!nombre || nombre.length > 40 || colores.some((c) => c.nombre.toLowerCase() === nombre.toLowerCase())) return;
    const clave = `c${crypto.randomUUID().slice(0, 8)}`;
    onCambiar({ colores: [...colores, { clave, nombre, hex: colorHex }] });
    setColorNombre('');
  };

  const cambiarColor = (clave: string, cambios: Partial<ColorForm>) =>
    onCambiar({ colores: colores.map((c) => (c.clave === clave ? { ...c, ...cambios } : c)) });

  const personalizados = talles.filter((t) => !(TALLES_LETRAS as readonly string[]).includes(t));

  return (
    <div className="space-y-6" data-variantes>
      <fieldset>
        <legend className="font-semibold">Talles</legend>
        <div className="mt-2 flex flex-wrap gap-2">
          {[...TALLES_LETRAS, ...personalizados].map((t) => {
            const elegido = talles.includes(t);
            return (
              <button
                key={t}
                type="button"
                aria-pressed={elegido}
                className={`min-h-11 min-w-12 rounded-md border px-3 font-semibold ${elegido ? 'border-chocolate bg-chocolate text-cream' : 'border-sand bg-white'}`}
                onClick={() => (elegido ? pedirQuitarTalle(t) : agregarTalle(t))}
              >
                {t}
              </button>
            );
          })}
        </div>
        <div className="mt-3 flex items-end gap-2">
          <div className="flex-1">
            <label className={CLASE_ETIQUETA} htmlFor="talle-nuevo">
              Otro talle (numérico o único)
            </label>
            <input
              id="talle-nuevo"
              className={CLASE_CAMPO}
              value={talleNuevo}
              maxLength={10}
              placeholder="Ej.: 36, 38, Único"
              onChange={(e) => setTalleNuevo(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  agregarTalle(talleNuevo);
                  setTalleNuevo('');
                }
              }}
            />
          </div>
          <button
            type="button"
            className="btn btn-secundario"
            onClick={() => {
              agregarTalle(talleNuevo);
              setTalleNuevo('');
            }}
          >
            Agregar talle
          </button>
        </div>
      </fieldset>

      <fieldset>
        <legend className="font-semibold">Colores</legend>
        {colores.length > 0 && (
          <ul className="mt-2 space-y-2">
            {colores.map((c) => (
              <li key={c.clave} className="flex items-end gap-2">
                <div className="flex-1">
                  <label className={CLASE_ETIQUETA} htmlFor={`color-nombre-${c.clave}`}>
                    Nombre del color
                  </label>
                  <input
                    id={`color-nombre-${c.clave}`}
                    className={CLASE_CAMPO}
                    value={c.nombre}
                    maxLength={40}
                    onChange={(e) => cambiarColor(c.clave, { nombre: e.currentTarget.value })}
                  />
                </div>
                <div>
                  <label className={CLASE_ETIQUETA} htmlFor={`color-hex-${c.clave}`}>
                    Color
                  </label>
                  <input
                    id={`color-hex-${c.clave}`}
                    type="color"
                    className="mt-1 block h-12 w-14 rounded-md border border-sand bg-white p-1"
                    value={c.hex}
                    onChange={(e) => cambiarColor(c.clave, { hex: e.currentTarget.value.toUpperCase() })}
                  />
                </div>
                <button type="button" className="min-h-12 min-w-12 rounded-md border border-blush-ink text-blush-ink" aria-label={`Quitar el color ${c.nombre}`} onClick={() => pedirQuitarColor(c.clave)}>
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-3 flex items-end gap-2">
          <div className="flex-1">
            <label className={CLASE_ETIQUETA} htmlFor="color-nuevo">
              Color nuevo
            </label>
            <input
              id="color-nuevo"
              className={CLASE_CAMPO}
              value={colorNombre}
              maxLength={40}
              placeholder="Ej.: Negro, Bordó"
              onChange={(e) => setColorNombre(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  agregarColor();
                }
              }}
            />
          </div>
          <div>
            <label className={CLASE_ETIQUETA} htmlFor="color-nuevo-hex">
              Color
            </label>
            <input
              id="color-nuevo-hex"
              type="color"
              className="mt-1 block h-12 w-14 rounded-md border border-sand bg-white p-1"
              value={colorHex}
              onChange={(e) => setColorHex(e.currentTarget.value.toUpperCase())}
            />
          </div>
          <button type="button" className="btn btn-secundario" onClick={agregarColor}>
            Agregar color
          </button>
        </div>
      </fieldset>

      {talles.length > 0 && colores.length > 0 ? (
        <div className="space-y-4" data-matriz>
          <p className="text-sm text-gris">Stock de cada talle y color (lo que tenés físicamente, incluidas las reservadas).</p>
          {colores.map((c) => (
            <fieldset key={c.clave} className="rounded-lg border border-sand p-3">
              <legend className="flex items-center gap-2 px-1 font-semibold">
                <span className="block size-4 rounded-full border border-sand" style={{ background: c.hex }} aria-hidden="true" />
                {c.nombre || 'Color sin nombre'}
              </legend>
              <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 lg:grid-cols-6">
                {talles.map((t) => {
                  const k = celda(t, c.clave);
                  const ex = existentes[k];
                  const valor = stock[k] ?? '';
                  const n = Number(valor || '0');
                  const disponible = ex ? n - ex.stock + ex.disponible : n;
                  return (
                    <div key={k}>
                      <label className="block text-sm font-semibold" htmlFor={`stock-${k}`}>
                        {t}
                        <span className="solo-lectores"> {c.nombre}, stock</span>
                      </label>
                      <input
                        id={`stock-${k}`}
                        className={`${CLASE_CAMPO} ${disponible <= 0 ? 'border-blush-ink' : ''}`}
                        inputMode="numeric"
                        pattern="[0-9]*"
                        value={valor}
                        placeholder="0"
                        data-stock={`${c.nombre}|${t}`}
                        onChange={(e) => onCambiar({ stock: { ...stock, [k]: e.currentTarget.value.replace(/[^\d]/g, '').slice(0, 6) } })}
                      />
                      {ex && ex.stock_reservado > 0 ? (
                        <p className="mt-1 text-xs text-gris">
                          {ex.stock_reservado} reserv. · {Math.max(disponible, 0)} disp.
                        </p>
                      ) : (
                        disponible > 0 && disponible <= umbral && <p className="mt-1 text-xs text-gris">Poco stock</p>
                      )}
                    </div>
                  );
                })}
              </div>
            </fieldset>
          ))}
        </div>
      ) : (
        <p className="text-sm text-gris">Elegí al menos un talle y un color para cargar el stock.</p>
      )}

      {archivadas.length > 0 && (
        <p className="rounded-md bg-cream-claro p-3 text-sm">
          Archivadas (tenían pedidos, no se ven en la tienda): {archivadas.map((a) => `${a.color} ${a.talle}`).join(', ')}. Si las volvés a cargar, se
          reactivan.
        </p>
      )}

      <Dialogo
        abierto={quitar !== null}
        titulo={quitar?.tipo === 'talle' ? `¿Sacar el talle ${quitar.talle}?` : '¿Sacar este color?'}
        confirmar="Sí, sacar"
        peligro
        onConfirmar={confirmarQuitar}
        onCancelar={() => setQuitar(null)}
      >
        <p>Al guardar se quitan estas variantes: {quitar?.afectadas.join(', ')}.</p>
        <p className="mt-2">Las que tienen pedidos o unidades reservadas no se borran: se archivan (dejan de verse y venderse en la tienda y los pedidos siguen igual).</p>
      </Dialogo>
    </div>
  );
}
