/**
 * Formulario de un ítem de contenido (banner, anuncio, look, cupón, promo…), armado con los campos de
 * src/lib/admin/contenido.ts. Imágenes: se comprimen en el navegador (WebP 480/960/1600, recortadas a la
 * proporción del campo) y se suben a /api/admin/contenido/imagen; el servidor las vuelve a validar. Guardar
 * manda todo junto a /api/admin/contenido/guardar (la base valida otra vez) y vuelve a la lista.
 */
import { useEffect, useId, useRef, useState, type MouseEvent } from 'react';
import {
  FORMATOS_IMAGEN,
  SECCIONES,
  fechaLocalAIso,
  isoAFechaLocal,
  type Campo,
  type DefSeccion,
  type OpcionesContenido,
  type SeccionContenido,
} from '../../../lib/admin/contenido';
import { comprimirFoto, validarArchivoFoto } from '../../../lib/admin/imagenes';
import { mostrarToast } from '../../../lib/admin/toast';
import { fuenteImagen } from '../../../lib/catalogo/imagenes';
import { CLASE_CAMPO, CLASE_ETIQUETA, llamarApi } from '../productos/comun';

interface Hotspot {
  product_id: string;
  x_pct: number;
  y_pct: number;
}
interface Tabla {
  columnas: string[];
  filas: string[][];
}
type Valor = string | boolean | string[] | Hotspot[] | Tabla | null;
type Valores = Record<string, Valor>;

interface Props {
  seccion: SeccionContenido;
  item: Record<string, unknown> | null;
  idNuevo: string;
  opciones: OpcionesContenido;
  supabaseUrl: string | undefined;
}

const TABLA_INICIAL: Tabla = {
  columnas: ['Talle', 'Busto (cm)', 'Cintura (cm)', 'Cadera (cm)'],
  filas: [
    ['S', '', '', ''],
    ['M', '', '', ''],
    ['L', '', '', ''],
  ],
};

function valoresIniciales(def: DefSeccion, item: Record<string, unknown> | null): Valores {
  const v: Valores = {};
  for (const campo of def.campos) {
    if (campo.clave in v) continue;
    const actual = item?.[campo.clave];
    switch (campo.tipo) {
      case 'fecha':
        v[campo.clave] = isoAFechaLocal(typeof actual === 'string' ? actual : null);
        break;
      case 'si_no':
        v[campo.clave] = typeof actual === 'boolean' ? actual : campo.defecto;
        break;
      case 'opciones':
        v[campo.clave] = typeof actual === 'string' ? actual : campo.defecto;
        break;
      case 'imagen':
        v[campo.clave] = typeof actual === 'string' ? actual : null;
        break;
      case 'productos':
      case 'categorias':
      case 'colecciones':
        v[campo.clave] = Array.isArray(actual) ? actual.map(String) : [];
        break;
      case 'hotspots':
        v[campo.clave] = Array.isArray(actual) ? (actual as Hotspot[]).map((h) => ({ product_id: h.product_id, x_pct: Number(h.x_pct), y_pct: Number(h.y_pct) })) : [];
        break;
      case 'tabla':
        v[campo.clave] = actual && typeof actual === 'object' ? (actual as Tabla) : TABLA_INICIAL;
        break;
      default:
        v[campo.clave] = actual === null || actual === undefined ? '' : String(actual);
    }
  }
  return v;
}

const visible = (campo: Campo, v: Valores) => !campo.si || campo.si.valores.includes(String(v[campo.si.clave]));

/** Valores del formulario → datos para la API (o el error para mostrar). */
function aDatos(def: DefSeccion, v: Valores, id: string): { ok: true; datos: Record<string, unknown> } | { ok: false; mensaje: string } {
  const datos: Record<string, unknown> = def.id === 'relacionados' ? {} : { id };
  for (const campo of def.campos) {
    if (!visible(campo, v)) {
      if (!(campo.clave in datos)) datos[campo.clave] = null;
      continue;
    }
    const valor = v[campo.clave];
    switch (campo.tipo) {
      case 'entero':
      case 'decimal': {
        const texto = String(valor ?? '').trim().replace(',', '.');
        if (texto === '') {
          if (campo.requerido) return { ok: false, mensaje: `Completá «${campo.etiqueta}».` };
          datos[campo.clave] = null;
          break;
        }
        const ok = campo.tipo === 'entero' ? /^-?\d+$/.test(texto) : /^-?\d+(\.\d{1,2})?$/.test(texto);
        if (!ok) return { ok: false, mensaje: `«${campo.etiqueta}» tiene que ser un número${campo.tipo === 'entero' ? ' entero' : ' (hasta 2 decimales)'}.` };
        const n = Number(texto);
        if (n < campo.min || n > campo.max) return { ok: false, mensaje: `«${campo.etiqueta}» tiene que estar entre ${String(campo.min)} y ${String(campo.max)}.` };
        datos[campo.clave] = n;
        break;
      }
      case 'fecha':
        datos[campo.clave] = fechaLocalAIso(String(valor ?? ''));
        break;
      case 'producto':
      case 'categoria':
        datos[campo.clave] = valor ? String(valor) : null;
        break;
      case 'imagen':
        if (campo.requerido && !valor) return { ok: false, mensaje: `Subí «${campo.etiqueta}».` };
        datos[campo.clave] = valor ?? null;
        break;
      default:
        datos[campo.clave] = valor;
    }
  }
  return { ok: true, datos };
}

function urlImagen(path: string, supabaseUrl: string | undefined, bucket = 'contenido'): string {
  return fuenteImagen(path, supabaseUrl, bucket).src;
}

export default function EditorContenido({ seccion, item, idNuevo, opciones, supabaseUrl }: Props) {
  const def = SECCIONES[seccion];
  const [valores, setValores] = useState<Valores>(() => valoresIniciales(def, item));
  const [guardando, setGuardando] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const idBase = useId();
  // Marca que la isla ya es interactiva (los tests e2e esperan esto antes de escribir).
  const [listo, setListo] = useState(false);
  useEffect(() => setListo(true), []);
  const cambiar = (clave: string, valor: Valor) => setValores((v) => ({ ...v, [clave]: valor }));

  async function guardar() {
    setError(null);
    const r = aDatos(def, valores, idNuevo);
    if (!r.ok) {
      setError(r.mensaje);
      return;
    }
    setGuardando(true);
    const respuesta = await llamarApi<{ id: string }>('/api/admin/contenido/guardar', 'POST', { seccion, datos: r.datos });
    if (respuesta.ok) {
      window.location.assign(`/admin/contenido/${seccion}?aviso=contenido-guardado`);
      return;
    }
    setGuardando(false);
    setError(respuesta.mensaje);
  }

  const vistos = new Set<string>();
  return (
    <form
      className="space-y-5 rounded-lg bg-white p-4 shadow-suave md:p-6"
      data-editor-contenido={seccion}
      data-listo={listo ? '' : undefined}
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void guardar();
      }}
    >
      {def.campos.map((campo, i) => {
        if (!visible(campo, valores) || vistos.has(campo.clave)) return null;
        vistos.add(campo.clave);
        const id = `${idBase}-${campo.clave}-${String(i)}`;
        return (
          <div key={id} data-campo={campo.clave}>
            <CampoEditor
              campo={campo}
              id={id}
              valor={valores[campo.clave] ?? null}
              valores={valores}
              fijo={campo.clave === 'product_id' && seccion === 'relacionados' && item !== null}
              excluir={seccion === 'categorias' ? idNuevo : null}
              opciones={opciones}
              supabaseUrl={supabaseUrl}
              onCambiar={(valor) => cambiar(campo.clave, valor)}
            />
            {campo.ayuda && campo.tipo !== 'si_no' && (
              <p id={`${id}-ayuda`} className="mt-1 text-sm text-gris">
                {campo.ayuda}
              </p>
            )}
          </div>
        );
      })}
      {seccion === 'cupones' && item && <UsosCupon item={item} />}
      {error && (
        <p role="alert" className="rounded-md border border-blush-ink bg-cream-claro p-3 font-medium text-blush-ink" data-error-editor>
          {error}
        </p>
      )}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <a href={`/admin/contenido/${seccion}`} className="btn btn-secundario">
          Cancelar
        </a>
        <button type="submit" className="btn btn-primario" disabled={guardando} data-guardar-contenido>
          {guardando ? 'Guardando…' : 'Guardar'}
        </button>
      </div>
    </form>
  );
}

interface PropsCampo {
  campo: Campo;
  id: string;
  valor: Valor;
  valores: Valores;
  fijo: boolean;
  excluir: string | null;
  opciones: OpcionesContenido;
  supabaseUrl: string | undefined;
  onCambiar: (valor: Valor) => void;
}

function CampoEditor({ campo, id, valor, valores, fijo, excluir, opciones, supabaseUrl, onCambiar }: PropsCampo) {
  const describe = campo.ayuda && campo.tipo !== 'si_no' ? `${id}-ayuda` : undefined;
  const etiqueta = (
    <label htmlFor={id} className={CLASE_ETIQUETA}>
      {campo.etiqueta}
    </label>
  );
  switch (campo.tipo) {
    case 'texto':
    case 'url':
      return (
        <>
          {etiqueta}
          <input
            id={id}
            type="text"
            inputMode={campo.tipo === 'url' ? 'url' : undefined}
            value={String(valor ?? '')}
            maxLength={campo.tipo === 'texto' ? campo.max : 300}
            placeholder={campo.tipo === 'texto' ? campo.placeholder : '/categoria/conjuntos'}
            required={campo.tipo === 'texto' && campo.requerido}
            aria-describedby={describe}
            className={CLASE_CAMPO}
            onChange={(e) => onCambiar(e.target.value)}
          />
        </>
      );
    case 'parrafo':
      return (
        <>
          {etiqueta}
          <textarea
            id={id}
            value={String(valor ?? '')}
            maxLength={campo.max}
            rows={campo.filas ?? 3}
            aria-describedby={describe}
            className={`${CLASE_CAMPO} py-2`}
            onChange={(e) => onCambiar(e.target.value)}
          />
        </>
      );
    case 'fecha':
      return (
        <>
          {etiqueta}
          <input id={id} type="datetime-local" value={String(valor ?? '')} aria-describedby={describe} className={CLASE_CAMPO} onChange={(e) => onCambiar(e.target.value)} />
        </>
      );
    case 'si_no':
      return (
        <label className="flex min-h-11 items-start gap-3">
          <input id={id} type="checkbox" checked={valor === true} className="mt-1 size-5 shrink-0" onChange={(e) => onCambiar(e.target.checked)} />
          <span>
            <span className="font-semibold">{campo.etiqueta}</span>
            {campo.ayuda && <span className="block text-sm text-gris">{campo.ayuda}</span>}
          </span>
        </label>
      );
    case 'entero':
    case 'decimal':
      return (
        <>
          {etiqueta}
          <div className="flex items-center gap-2">
            {campo.tipo === 'entero' && campo.prefijo && <span aria-hidden="true">{campo.prefijo}</span>}
            <input
              id={id}
              type="text"
              inputMode={campo.tipo === 'entero' ? 'numeric' : 'decimal'}
              value={String(valor ?? '')}
              aria-describedby={describe}
              className={CLASE_CAMPO}
              onChange={(e) => onCambiar(e.target.value)}
            />
            {campo.tipo === 'decimal' && campo.sufijo && <span aria-hidden="true">{campo.sufijo}</span>}
          </div>
        </>
      );
    case 'opciones':
      return (
        <>
          {etiqueta}
          <select id={id} value={String(valor ?? campo.defecto)} aria-describedby={describe} className={CLASE_CAMPO} onChange={(e) => onCambiar(e.target.value)}>
            {campo.opciones.map(([v, texto]) => (
              <option key={v} value={v}>
                {texto}
              </option>
            ))}
          </select>
        </>
      );
    case 'producto':
      return (
        <>
          {etiqueta}
          <select id={id} value={String(valor ?? '')} disabled={fijo} aria-describedby={describe} className={CLASE_CAMPO} onChange={(e) => onCambiar(e.target.value)}>
            <option value="">{campo.requerido ? 'Elegí un producto' : 'Ninguno'}</option>
            {opciones.productos.map((p) => (
              <option key={p.id} value={p.id}>
                {p.nombre}
                {p.estado === 'borrador' ? ' (borrador)' : ''}
              </option>
            ))}
          </select>
        </>
      );
    case 'categoria':
      return (
        <>
          {etiqueta}
          <select id={id} value={String(valor ?? '')} aria-describedby={describe} className={CLASE_CAMPO} onChange={(e) => onCambiar(e.target.value)}>
            <option value="">{campo.vacio ?? 'Elegí una categoría'}</option>
            {opciones.categorias
              .filter((c) => (!campo.soloPrincipales || c.parent_id === null) && c.id !== excluir)
              .map((c) => (
                <option key={c.id} value={c.id}>
                  {c.nombre}
                  {c.activa ? '' : ' (inactiva)'}
                </option>
              ))}
          </select>
        </>
      );
    case 'productos':
    case 'categorias':
    case 'colecciones': {
      const lista =
        campo.tipo === 'productos'
          ? opciones.productos.map((p) => ({ id: p.id, nombre: p.nombre + (p.estado === 'borrador' ? ' (borrador)' : '') }))
          : campo.tipo === 'categorias'
            ? opciones.categorias
            : opciones.colecciones;
      return <ListaElegidos id={id} etiqueta={campo.etiqueta} max={campo.max} elegidos={Array.isArray(valor) ? (valor as string[]) : []} lista={lista} onCambiar={onCambiar} />;
    }
    case 'imagen':
      return <CampoImagen campo={campo} id={id} valor={typeof valor === 'string' ? valor : null} supabaseUrl={supabaseUrl} onCambiar={onCambiar} />;
    case 'hotspots': {
      const imagen = valores[campo.imagen];
      return (
        <Hotspots
          id={id}
          etiqueta={campo.etiqueta}
          puntos={Array.isArray(valor) ? (valor as Hotspot[]) : []}
          imagen={typeof imagen === 'string' ? urlImagen(imagen, supabaseUrl) : null}
          productos={opciones.productos}
          onCambiar={onCambiar}
        />
      );
    }
    case 'tabla':
      return <TablaTalles id={id} etiqueta={campo.etiqueta} tabla={valor as Tabla} onCambiar={onCambiar} />;
  }
}

function ListaElegidos({
  id,
  etiqueta,
  max,
  elegidos,
  lista,
  onCambiar,
}: {
  id: string;
  etiqueta: string;
  max: number;
  elegidos: string[];
  lista: { id: string; nombre: string }[];
  onCambiar: (v: Valor) => void;
}) {
  const [nuevo, setNuevo] = useState('');
  const nombre = (x: string) => lista.find((l) => l.id === x)?.nombre ?? 'Ya no existe';
  const mover = (i: number, j: number) => {
    const copia = [...elegidos];
    const [x] = copia.splice(i, 1);
    if (x === undefined) return;
    copia.splice(j, 0, x);
    onCambiar(copia);
  };
  return (
    <fieldset className="min-w-0" data-lista-elegidos>
      <legend className={CLASE_ETIQUETA}>{etiqueta}</legend>
      {elegidos.length > 0 ? (
        <ol className="mt-2 divide-y divide-cream rounded-md border border-sand">
          {elegidos.map((x, i) => (
            <li key={x} className="flex items-center gap-2 px-3 py-1">
              <span className="min-w-0 flex-1 truncate">{nombre(x)}</span>
              <button type="button" className="min-h-11 min-w-11 rounded-sm" disabled={i === 0} aria-label={`Subir ${nombre(x)}`} onClick={() => mover(i, i - 1)}>
                ↑
              </button>
              <button type="button" className="min-h-11 min-w-11 rounded-sm" disabled={i === elegidos.length - 1} aria-label={`Bajar ${nombre(x)}`} onClick={() => mover(i, i + 1)}>
                ↓
              </button>
              <button type="button" className="min-h-11 min-w-11 rounded-sm text-blush-ink" aria-label={`Sacar ${nombre(x)}`} onClick={() => onCambiar(elegidos.filter((y) => y !== x))}>
                ✕
              </button>
            </li>
          ))}
        </ol>
      ) : (
        <p className="mt-1 text-sm text-gris">Ninguno todavía.</p>
      )}
      {elegidos.length < max && (
        <div className="mt-2 flex gap-2">
          <label htmlFor={id} className="solo-lectores">
            Agregar a {etiqueta}
          </label>
          <select id={id} value={nuevo} className={CLASE_CAMPO} onChange={(e) => setNuevo(e.target.value)}>
            <option value="">Elegí para agregar…</option>
            {lista
              .filter((l) => !elegidos.includes(l.id))
              .map((l) => (
                <option key={l.id} value={l.id}>
                  {l.nombre}
                </option>
              ))}
          </select>
          <button
            type="button"
            className="btn btn-secundario mt-1"
            disabled={!nuevo}
            data-agregar-elegido
            onClick={() => {
              onCambiar([...elegidos, nuevo]);
              setNuevo('');
            }}
          >
            Agregar
          </button>
        </div>
      )}
    </fieldset>
  );
}

function CampoImagen({
  campo,
  id,
  valor,
  supabaseUrl,
  onCambiar,
}: {
  campo: Extract<Campo, { tipo: 'imagen' }>;
  id: string;
  valor: string | null;
  supabaseUrl: string | undefined;
  onCambiar: (v: Valor) => void;
}) {
  const [subiendo, setSubiendo] = useState(false);
  const proporcion = FORMATOS_IMAGEN[campo.formato];
  async function subir(archivo: File) {
    const motivo = validarArchivoFoto(archivo);
    if (motivo) {
      mostrarToast({ tipo: 'error', texto: motivo });
      return;
    }
    setSubiendo(true);
    try {
      const foto = await comprimirFoto(archivo, proporcion);
      const formulario = new FormData();
      formulario.append('carpeta', campo.carpeta);
      formulario.append('formato', campo.formato);
      for (const { ancho, blob } of foto.archivos) formulario.append(`f${String(ancho)}`, blob, `${String(ancho)}.webp`);
      const r = await llamarApi<{ path: string }>('/api/admin/contenido/imagen', 'POST', formulario);
      if (r.ok) {
        onCambiar(r.datos.path);
        if (foto.chica) mostrarToast({ tipo: 'info', texto: 'La imagen es chica: en la tienda se puede ver un poco borrosa.' });
      } else mostrarToast({ tipo: 'error', texto: r.mensaje });
    } catch (error) {
      mostrarToast({ tipo: 'error', texto: error instanceof Error ? error.message : 'No pudimos procesar la imagen.' });
    } finally {
      setSubiendo(false);
    }
  }
  const forma = campo.formato === 'horizontal' ? 'aspect-video' : campo.formato === 'cuadrada' ? 'aspect-square' : 'aspect-4/5';
  return (
    <div data-campo-imagen={campo.clave}>
      <p className={CLASE_ETIQUETA} id={`${id}-titulo`}>
        {campo.etiqueta}
      </p>
      <p className="text-sm text-gris">
        {campo.formato === 'horizontal' ? 'Horizontal (16:9).' : campo.formato === 'cuadrada' ? 'Cuadrada.' : 'Vertical (4:5).'} Se recorta centrada y se achica sola.
      </p>
      {valor ? (
        <img src={urlImagen(valor, supabaseUrl)} alt="" className={`mt-2 w-full max-w-xs rounded-md bg-cream object-cover ${forma}`} data-vista-imagen />
      ) : (
        <p className="mt-2 text-sm">Sin imagen.</p>
      )}
      <div className="mt-2 flex flex-wrap gap-2">
        <label className="btn btn-secundario cursor-pointer focus-within:outline-3 focus-within:outline-blush-ink">
          <input
            id={id}
            type="file"
            accept="image/*"
            className="solo-lectores"
            aria-describedby={`${id}-titulo`}
            data-elegir-imagen={campo.clave}
            disabled={subiendo}
            onChange={(e) => {
              const archivo = e.target.files?.[0];
              e.target.value = '';
              if (archivo) void subir(archivo);
            }}
          />
          {subiendo ? 'Subiendo…' : valor ? 'Cambiar imagen' : 'Subir imagen'}
        </label>
        {valor && !campo.requerido && (
          <button type="button" className="btn" onClick={() => onCambiar(null)}>
            Quitar
          </button>
        )}
      </div>
    </div>
  );
}

function Hotspots({
  id,
  etiqueta,
  puntos,
  imagen,
  productos,
  onCambiar,
}: {
  id: string;
  etiqueta: string;
  puntos: Hotspot[];
  imagen: string | null;
  productos: OpcionesContenido['productos'];
  onCambiar: (v: Valor) => void;
}) {
  const [activo, setActivo] = useState(0);
  const caja = useRef<HTMLDivElement>(null);
  const cambiarPunto = (i: number, cambios: Partial<Hotspot>) => onCambiar(puntos.map((p, k) => (k === i ? { ...p, ...cambios } : p)));
  const nombre = (pid: string) => productos.find((p) => p.id === pid)?.nombre ?? 'Producto';
  function tocar(e: MouseEvent<HTMLDivElement>) {
    const rect = caja.current?.getBoundingClientRect();
    if (!rect || puntos.length === 0) return;
    const x = Math.round(((e.clientX - rect.left) / rect.width) * 10000) / 100;
    const y = Math.round(((e.clientY - rect.top) / rect.height) * 10000) / 100;
    cambiarPunto(Math.min(activo, puntos.length - 1), { x_pct: Math.min(100, Math.max(0, x)), y_pct: Math.min(100, Math.max(0, y)) });
  }
  return (
    <fieldset className="min-w-0" data-hotspots>
      <legend className={CLASE_ETIQUETA}>{etiqueta}</legend>
      {imagen ? (
        // Tocar la foto mueve el punto elegido; los campos de posición de abajo son la alternativa con teclado.
        <div ref={caja} className="relative mt-2 w-full max-w-sm cursor-crosshair overflow-hidden rounded-md bg-cream" onClick={tocar} data-foto-look>
          <img src={imagen} alt="" className="aspect-4/5 w-full object-cover" />
          {puntos.map((p, i) => (
            <span
              key={`${p.product_id}-${String(i)}`}
              aria-hidden="true"
              className={`absolute grid size-8 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-full text-sm font-bold shadow-suave ${i === activo ? 'bg-chocolate text-cream' : 'bg-white text-chocolate'}`}
              style={{ left: `${String(p.x_pct)}%`, top: `${String(p.y_pct)}%` }}
            >
              {i + 1}
            </span>
          ))}
        </div>
      ) : (
        <p className="mt-1 text-sm text-gris">Subí la foto primero para marcar las prendas.</p>
      )}
      <ol className="mt-3 space-y-3">
        {puntos.map((p, i) => (
          <li key={`${String(i)}-fila`} className={`rounded-md border p-3 ${i === activo ? 'border-chocolate' : 'border-sand'}`}>
            <div className="flex items-center justify-between gap-2">
              <button type="button" className="min-h-11 text-left font-semibold underline-offset-2 hover:underline" aria-pressed={i === activo} onClick={() => setActivo(i)}>
                Punto {i + 1}
                {i === activo ? ' (tocá la foto para ubicarlo)' : ' — elegir para ubicarlo'}
              </button>
              <button
                type="button"
                className="min-h-11 min-w-11 text-blush-ink"
                aria-label={`Sacar el punto ${String(i + 1)} (${nombre(p.product_id)})`}
                onClick={() => {
                  onCambiar(puntos.filter((_, k) => k !== i));
                  setActivo(0);
                }}
              >
                ✕
              </button>
            </div>
            <label htmlFor={`${id}-p${String(i)}`} className={CLASE_ETIQUETA}>
              Producto
            </label>
            <select id={`${id}-p${String(i)}`} value={p.product_id} className={CLASE_CAMPO} onChange={(e) => cambiarPunto(i, { product_id: e.target.value })}>
              {productos.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.nombre}
                </option>
              ))}
            </select>
            <div className="mt-2 grid grid-cols-2 gap-2">
              {(['x_pct', 'y_pct'] as const).map((eje) => (
                <div key={eje}>
                  <label htmlFor={`${id}-${eje}${String(i)}`} className={CLASE_ETIQUETA}>
                    {eje === 'x_pct' ? 'Posición horizontal (%)' : 'Posición vertical (%)'}
                  </label>
                  <input
                    id={`${id}-${eje}${String(i)}`}
                    type="number"
                    min={0}
                    max={100}
                    step={0.1}
                    value={p[eje]}
                    className={CLASE_CAMPO}
                    onChange={(e) => cambiarPunto(i, { [eje]: Math.min(100, Math.max(0, Number(e.target.value) || 0)) })}
                  />
                </div>
              ))}
            </div>
          </li>
        ))}
      </ol>
      {puntos.length < 8 && productos.length > 0 && (
        <button
          type="button"
          className="btn btn-secundario mt-3"
          data-agregar-punto
          onClick={() => {
            const libre = productos.find((x) => !puntos.some((p) => p.product_id === x.id)) ?? productos[0];
            if (!libre) return;
            onCambiar([...puntos, { product_id: libre.id, x_pct: 50, y_pct: 50 }]);
            setActivo(puntos.length);
          }}
        >
          Marcar otra prenda
        </button>
      )}
    </fieldset>
  );
}

function TablaTalles({ id, etiqueta, tabla, onCambiar }: { id: string; etiqueta: string; tabla: Tabla; onCambiar: (v: Valor) => void }) {
  const columnas = tabla.columnas;
  const cambiarColumna = (j: number, texto: string) => onCambiar({ ...tabla, columnas: columnas.map((c, k) => (k === j ? texto : c)) });
  const cambiarCelda = (i: number, j: number, texto: string) =>
    onCambiar({ ...tabla, filas: tabla.filas.map((f, k) => (k === i ? f.map((c, l) => (l === j ? texto : c)) : f)) });
  return (
    <fieldset className="min-w-0" data-tabla-talles>
      <legend className={CLASE_ETIQUETA}>{etiqueta}</legend>
      <div className="mt-2 overflow-x-auto">
        <table className="text-sm">
          <thead>
            <tr>
              {columnas.map((c, j) => (
                <th key={`c${String(j)}`} scope="col" className="p-1 align-bottom">
                  <label htmlFor={`${id}-c${String(j)}`} className="solo-lectores">
                    Nombre de la columna {j + 1}
                  </label>
                  <input id={`${id}-c${String(j)}`} value={c} maxLength={30} className="min-h-11 w-28 rounded-md border border-sand px-2 font-semibold" onChange={(e) => cambiarColumna(j, e.target.value)} />
                </th>
              ))}
              <td />
            </tr>
          </thead>
          <tbody>
            {tabla.filas.map((fila, i) => (
              <tr key={`f${String(i)}`}>
                {fila.map((celda, j) => (
                  <td key={`f${String(i)}c${String(j)}`} className="p-1">
                    <label htmlFor={`${id}-f${String(i)}c${String(j)}`} className="solo-lectores">
                      Fila {i + 1}, {columnas[j] || `columna ${String(j + 1)}`}
                    </label>
                    <input id={`${id}-f${String(i)}c${String(j)}`} value={celda} maxLength={30} className="min-h-11 w-28 rounded-md border border-sand px-2" onChange={(e) => cambiarCelda(i, j, e.target.value)} />
                  </td>
                ))}
                <td className="p-1">
                  <button type="button" className="min-h-11 min-w-11 text-blush-ink" aria-label={`Sacar la fila ${String(i + 1)}`} onClick={() => onCambiar({ ...tabla, filas: tabla.filas.filter((_, k) => k !== i) })}>
                    ✕
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className="btn btn-secundario" disabled={tabla.filas.length >= 30} onClick={() => onCambiar({ ...tabla, filas: [...tabla.filas, columnas.map(() => '')] })}>
          Agregar fila
        </button>
        <button
          type="button"
          className="btn btn-secundario"
          disabled={columnas.length >= 8}
          onClick={() => onCambiar({ columnas: [...columnas, `Columna ${String(columnas.length + 1)}`], filas: tabla.filas.map((f) => [...f, '']) })}
        >
          Agregar columna
        </button>
        <button
          type="button"
          className="btn"
          disabled={columnas.length <= 1}
          onClick={() => onCambiar({ columnas: columnas.slice(0, -1), filas: tabla.filas.map((f) => f.slice(0, -1)) })}
        >
          Sacar la última columna
        </button>
      </div>
    </fieldset>
  );
}

function UsosCupon({ item }: { item: Record<string, unknown> }) {
  const usos = item['usos'] as { pagados: number; pendientes: number; pedidos: { numero: number; estado: string; total: number; created_at: string }[] } | undefined;
  if (!usos) return null;
  return (
    <section aria-label="Usos del cupón" className="rounded-md bg-cream-claro p-3 text-sm" data-usos-cupon>
      <p className="font-semibold">
        Usado en {usos.pagados} pedido(s) pagado(s) · {usos.pendientes} esperando el pago
      </p>
      {usos.pedidos.length > 0 && (
        <ul className="mt-2 space-y-1">
          {usos.pedidos.map((p) => {
            const numero = `SG-${String(p.numero).padStart(6, '0')}`;
            return (
              <li key={p.numero}>
                <a href={`/admin/pedidos/${numero}`} className="underline">
                  {numero}
                </a>{' '}
                · {p.estado.replace('_', ' ')}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
