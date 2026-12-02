/**
 * Fotos del producto: arrastrar y soltar o elegir (en el celular, también la cámara). Cada foto se valida
 * (tipo y tamaño) ANTES de procesarla, se comprime en el navegador a WebP en 480/960/1600 px recortada a
 * 4:5 y se sube con la sesión de la admin. Se reordenan arrastrando o con ↑ ↓; texto alternativo
 * obligatorio, color opcional, borrar con confirmación.
 */
import { useRef, useState, type DragEvent } from 'react';
import { comprimirFoto, validarArchivoFoto } from '../../../lib/admin/imagenes';
import type { FotoForm } from '../../../lib/admin/formulario-producto';
import { mostrarToast } from '../../../lib/admin/toast';
import { CLASE_CAMPO, CLASE_ETIQUETA, Dialogo, llamarApi, urlMiniatura } from './comun';

interface Props {
  productoId: string;
  fotos: FotoForm[];
  colores: string[];
  supabaseUrl: string | undefined;
  onCambiar: (fotos: FotoForm[]) => void;
}

interface Subida {
  clave: string;
  nombre: string;
}

export default function Fotos({ productoId, fotos, colores, supabaseUrl, onCambiar }: Props) {
  const [subiendo, setSubiendo] = useState<Subida[]>([]);
  const [arrastrando, setArrastrando] = useState(false);
  const [aBorrar, setABorrar] = useState<FotoForm | null>(null);
  const [borrando, setBorrando] = useState(false);
  const desde = useRef<number | null>(null);
  // Siempre la lista más nueva (las subidas terminan de a una, con la lista ya cambiada).
  const fotosRef = useRef(fotos);
  fotosRef.current = fotos;

  async function procesar(archivos: File[]) {
    for (const archivo of archivos) {
      const motivo = validarArchivoFoto(archivo);
      if (motivo) {
        mostrarToast({ tipo: 'error', texto: motivo });
        continue;
      }
      const clave = crypto.randomUUID();
      setSubiendo((s) => [...s, { clave, nombre: archivo.name }]);
      try {
        const foto = await comprimirFoto(archivo);
        const formulario = new FormData();
        formulario.append('producto', productoId);
        for (const { ancho, blob } of foto.archivos) formulario.append(`f${String(ancho)}`, blob, `${String(ancho)}.webp`);
        const r = await llamarApi<{ path: string; ancho: number; alto: number }>('/api/admin/productos/fotos', 'POST', formulario);
        if (!r.ok) {
          mostrarToast({ tipo: 'error', texto: `${archivo.name}: ${r.mensaje}` });
          continue;
        }
        onCambiar([...fotosRef.current, { clave, id: null, path: r.datos.path, alt: '', color: null, ancho: r.datos.ancho, alto: r.datos.alto }]);
        if (foto.chica) mostrarToast({ tipo: 'info', texto: `${archivo.name} es chica: en la tienda se puede ver un poco borrosa.` });
      } catch (error) {
        mostrarToast({ tipo: 'error', texto: error instanceof Error ? error.message : 'No pudimos procesar la foto.' });
      } finally {
        setSubiendo((s) => s.filter((x) => x.clave !== clave));
      }
    }
  }

  function elegir(lista: FileList | null) {
    if (lista && lista.length > 0) void procesar([...lista]);
  }

  function mover(i: number, j: number) {
    if (j < 0 || j >= fotos.length || i === j) return;
    const nuevas = [...fotos];
    const [foto] = nuevas.splice(i, 1);
    if (!foto) return;
    nuevas.splice(j, 0, foto);
    onCambiar(nuevas);
  }

  function cambiar(i: number, cambios: Partial<FotoForm>) {
    onCambiar(fotos.map((f, k) => (k === i ? { ...f, ...cambios } : f)));
  }

  async function borrar() {
    if (!aBorrar) return;
    setBorrando(true);
    const r = await llamarApi('/api/admin/productos/fotos', 'DELETE', aBorrar.id ? { id: aBorrar.id } : { path: aBorrar.path });
    setBorrando(false);
    // "Esa foto ya no existe" también la saca del formulario.
    if (r.ok || r.status === 422) {
      onCambiar(fotosRef.current.filter((f) => f.clave !== aBorrar.clave));
      mostrarToast({ tipo: 'exito', texto: 'Borraste la foto.' });
    } else {
      mostrarToast({ tipo: 'error', texto: r.mensaje });
    }
    setABorrar(null);
  }

  const soltar = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setArrastrando(false);
    if (e.dataTransfer.files.length > 0) elegir(e.dataTransfer.files);
  };

  return (
    <div className="space-y-4" data-fotos>
      <div
        className={`rounded-lg border-2 border-dashed p-5 text-center ${arrastrando ? 'border-chocolate bg-cream' : 'border-sand bg-cream-claro'}`}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
            setArrastrando(true);
          }
        }}
        onDragLeave={() => setArrastrando(false)}
        onDrop={soltar}
      >
        <p className="font-medium">Arrastrá las fotos acá</p>
        <p className="mt-1 text-sm text-gris">JPG, PNG, WebP o HEIC, hasta 25 MB. Se recortan a 4:5 (centradas) y se achican solas.</p>
        <div className="mt-4 flex flex-col justify-center gap-2 sm:flex-row">
          <label className="btn btn-secundario cursor-pointer focus-within:outline-3 focus-within:outline-blush-ink">
            <input type="file" accept="image/*" multiple className="solo-lectores" data-elegir-fotos onChange={(e) => {
              elegir(e.currentTarget.files);
              e.currentTarget.value = '';
            }} />
            Elegir fotos
          </label>
          <label className="btn btn-secundario cursor-pointer focus-within:outline-3 focus-within:outline-blush-ink md:hidden">
            <input type="file" accept="image/*" capture="environment" className="solo-lectores" onChange={(e) => {
              elegir(e.currentTarget.files);
              e.currentTarget.value = '';
            }} />
            Sacar una foto
          </label>
        </div>
      </div>

      {subiendo.length > 0 && (
        <ul className="space-y-1 text-sm" aria-live="polite">
          {subiendo.map((s) => (
            <li key={s.clave} data-subiendo>
              Procesando y subiendo «{s.nombre}»…
            </li>
          ))}
        </ul>
      )}

      {fotos.length === 0 ? (
        <p className="text-sm text-gris">Todavía no hay fotos. La primera es la que se ve en la card.</p>
      ) : (
        <ol className="space-y-3" aria-label="Fotos del producto, en orden">
          {fotos.map((f, i) => (
            <li
              key={f.clave}
              className="flex flex-wrap gap-3 rounded-lg border border-sand bg-white p-3 sm:flex-nowrap"
              draggable
              onDragStart={(e) => {
                desde.current = i;
                e.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={(e) => {
                if (desde.current !== null) e.preventDefault();
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (desde.current !== null) mover(desde.current, i);
                desde.current = null;
              }}
              data-foto={i + 1}
            >
              <img src={urlMiniatura(f.path, supabaseUrl)} alt="" width={80} height={100} className="h-25 w-20 shrink-0 rounded object-cover" />
              {/* En el celular los campos van abajo, a todo el ancho; en pantallas más grandes, al lado de la foto. */}
              <div className="order-last min-w-0 basis-full space-y-2 sm:order-none sm:flex-1 sm:basis-auto">
                <p className="text-sm font-semibold">
                  Foto {i + 1}
                  {i === 0 && <span className="ml-2 rounded-sm bg-cream px-2 py-0.5 text-xs">Principal</span>}
                </p>
                <div>
                  <label className={CLASE_ETIQUETA} htmlFor={`alt-${f.clave}`}>
                    Describí la foto (obligatorio)
                  </label>
                  <input
                    id={`alt-${f.clave}`}
                    className={CLASE_CAMPO}
                    value={f.alt}
                    maxLength={200}
                    required
                    aria-invalid={!f.alt.trim()}
                    aria-describedby={`ayuda-alt-${f.clave}`}
                    placeholder="Ej.: Calza negra de frente, tiro alto"
                    onChange={(e) => cambiar(i, { alt: e.currentTarget.value })}
                  />
                  <p id={`ayuda-alt-${f.clave}`} className="mt-1 text-xs text-gris">
                    Contá qué se ve. Lo leen quienes no pueden ver la imagen, y ayuda a que te encuentren en Google.
                  </p>
                </div>
                <div>
                  <label className={CLASE_ETIQUETA} htmlFor={`color-${f.clave}`}>
                    Color (opcional)
                  </label>
                  <select
                    id={`color-${f.clave}`}
                    className={CLASE_CAMPO}
                    value={f.color ?? ''}
                    onChange={(e) => cambiar(i, { color: e.currentTarget.value || null })}
                  >
                    <option value="">Todos los colores</option>
                    {colores.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              <div className="ml-auto flex shrink-0 flex-col gap-1">
                <button type="button" className="min-h-11 min-w-11 rounded-md border border-sand disabled:opacity-40" aria-label={`Subir la foto ${String(i + 1)}`} disabled={i === 0} onClick={() => mover(i, i - 1)}>
                  ↑
                </button>
                <button
                  type="button"
                  className="min-h-11 min-w-11 rounded-md border border-sand disabled:opacity-40"
                  aria-label={`Bajar la foto ${String(i + 1)}`}
                  disabled={i === fotos.length - 1}
                  onClick={() => mover(i, i + 1)}
                >
                  ↓
                </button>
                <button type="button" className="min-h-11 min-w-11 rounded-md border border-blush-ink text-blush-ink" aria-label={`Borrar la foto ${String(i + 1)}`} onClick={() => setABorrar(f)}>
                  ×
                </button>
              </div>
            </li>
          ))}
        </ol>
      )}

      <Dialogo
        abierto={aBorrar !== null}
        titulo="¿Borrar esta foto?"
        confirmar="Sí, borrar"
        peligro
        ocupado={borrando}
        onConfirmar={() => void borrar()}
        onCancelar={() => setABorrar(null)}
      >
        <p>Ojo: la foto se borra en el momento, aunque después no guardes el producto. No se puede deshacer.</p>
      </Dialogo>
    </div>
  );
}
