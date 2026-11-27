/**
 * Vista previa de la card del producto como en la tienda: el mismo markup que TarjetaProducto.astro +
 * BloquePrecios.astro y las MISMAS funciones (calcularPrecios, badgesDe, coloresDe, imagenesDeColor), con
 * los datos del formulario sin guardar. Sin links (es una vista previa).
 */
import { badgesDe, coloresDe, estaAgotado, imagenesDeColor } from '../../../lib/catalogo/consultas';
import { fuenteImagen } from '../../../lib/catalogo/imagenes';
import type { Producto } from '../../../lib/catalogo/tipos';
import { formatearPorcentaje, formatearPrecio } from '../../../lib/formato/moneda';
import { calcularPrecios } from '../../../lib/precios/calcularPrecios';
import type { ConfigPrecios } from '../../../lib/precios/tipos';

const ESTILO_BADGE = {
  agotado: 'bg-chocolate text-cream',
  nuevo: 'bg-blanco text-chocolate border border-sand',
  descuento: 'bg-blush-ink text-blanco',
  promo: 'bg-blush-ink text-blanco',
  ultimas: 'bg-cream text-chocolate',
} as const;
const MAX_SWATCHES = 5;
const CERO = '00000000-0000-4000-8000-000000000000';

export interface DatosVistaPrevia {
  nombre: string;
  precioLista: number | null;
  precioAnterior: number | null;
  esNuevo: boolean;
  fotos: { path: string; alt: string; color: string | null }[];
  variantes: { talle: string; color: string; color_hex: string | null; disponible: number }[];
}

export function PreciosCard({ precioLista, precioAnterior, config }: { precioLista: number; precioAnterior: number | null; config: ConfigPrecios }) {
  const p = calcularPrecios(precioLista, config);
  const mismoDescuento = p.efectivo === p.transferencia;
  return (
    <div className="space-y-0.5 leading-snug" data-precios>
      <p className="flex flex-wrap items-baseline gap-x-2">
        <span className="text-lg font-semibold">
          <span className="solo-lectores">Precio: </span>
          {formatearPrecio(p.lista)}
        </span>
        {precioAnterior !== null && precioAnterior > p.lista && (
          <s className="text-sm text-gris">
            <span className="solo-lectores">Antes: </span>
            {formatearPrecio(precioAnterior)}
          </s>
        )}
      </p>
      {p.cuotas > 1 && (
        <p className="text-sm text-gris">
          {p.cuotas} cuotas sin interés de {formatearPrecio(p.valorCuota)}
        </p>
      )}
      {p.ahorro > 0 && (
        <p className="text-sm font-semibold">
          {formatearPrecio(p.transferencia)} con transferencia{mismoDescuento && ' o efectivo'}{' '}
          <span className="font-normal text-gris">(−{formatearPorcentaje(p.ahorroPct, 2)})</span>
        </p>
      )}
      {!mismoDescuento && p.ahorroEfectivo > 0 && (
        <p className="text-sm font-semibold">
          {formatearPrecio(p.efectivo)} en efectivo <span className="font-normal text-gris">(−{formatearPorcentaje(p.ahorroEfectivoPct, 2)})</span>
        </p>
      )}
    </div>
  );
}

export default function VistaPrevia({ datos, config, supabaseUrl }: { datos: DatosVistaPrevia; config: ConfigPrecios; supabaseUrl: string | undefined }) {
  const producto: Producto = {
    id: CERO,
    slug: 'vista-previa',
    nombre: datos.nombre || 'Nombre del producto',
    descripcion_md: '',
    composicion_md: '',
    cuidados_md: '',
    category_id: null,
    etiquetas: [],
    precio_lista: datos.precioLista ?? 1,
    precio_anterior: datos.precioAnterior,
    destacado: false,
    es_nuevo: datos.esNuevo,
    orden: 0,
    ventas_count: 0,
    published_at: null,
    imagenes: datos.fotos.map((f, i) => ({ path: f.path, alt: f.alt, orden: i, color: f.color, ancho: 1600, alto: 2000 })),
    variantes: datos.variantes.map((v, i) => ({ id: CERO, sku: String(i), ...v })),
  };
  const colores = coloresDe(producto);
  const [principal] = imagenesDeColor(producto, colores[0]?.nombre ?? null);
  const badges = datos.variantes.length > 0 ? badgesDe(producto) : [];
  const agotado = datos.variantes.length > 0 && estaAgotado(producto);
  const fuente = principal ? fuenteImagen(principal.path, supabaseUrl) : null;

  return (
    <article className="relative flex w-full max-w-64 flex-col" aria-label="Vista previa de la card en la tienda" data-vista-previa>
      <div className="relative block overflow-hidden rounded-lg bg-cream-claro">
        <div className="aspect-4/5">
          {fuente ? (
            <img
              src={fuente.src}
              srcSet={fuente.srcset}
              sizes="256px"
              alt=""
              className={`size-full object-cover ${agotado ? 'opacity-60' : ''}`}
            />
          ) : (
            <div className="flex size-full items-center justify-center p-4 text-center text-sm text-gris">Acá va la primera foto</div>
          )}
        </div>
      </div>
      {badges.length > 0 && (
        <ul className="pointer-events-none absolute left-2 top-2 flex flex-col items-start gap-1" aria-label="Etiquetas">
          {badges.slice(0, 3).map((b) => (
            <li key={b.tipo} className={`rounded-sm px-2 py-0.5 text-[11px] font-bold tracking-wide ${ESTILO_BADGE[b.tipo]}`}>
              {b.texto}
            </li>
          ))}
        </ul>
      )}
      <div className="mt-3 flex flex-1 flex-col gap-2">
        <p className="font-sans text-base font-medium leading-snug">{producto.nombre}</p>
        {datos.precioLista !== null ? (
          <PreciosCard precioLista={datos.precioLista} precioAnterior={datos.precioAnterior} config={config} />
        ) : (
          <p className="text-sm text-gris">Cargá el precio para verlo.</p>
        )}
        {colores.length > 1 && (
          <div className="flex items-center gap-1.5">
            <span className="solo-lectores">Colores: {colores.map((c) => c.nombre).join(', ')}</span>
            {colores.slice(0, MAX_SWATCHES).map((c) => (
              <span key={c.slug} className="block size-6 rounded-full border border-sand p-0.5" title={c.nombre} aria-hidden="true">
                <span className="block size-full rounded-full" style={{ background: c.hex ?? '#ccc' }} />
              </span>
            ))}
          </div>
        )}
        <div className="mt-auto pt-1">
          {agotado ? (
            <span className="inline-flex min-h-10 items-center text-sm text-gris">Sin stock por ahora</span>
          ) : (
            <span className="btn btn-secundario min-h-10 w-full px-3 py-2 text-sm" aria-hidden="true">
              Elegir talle
            </span>
          )}
        </div>
      </div>
    </article>
  );
}
