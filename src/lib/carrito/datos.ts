/**
 * Datos para MOSTRAR el carrito (vista previa). Salen del catálogo cacheado.
 * El servidor recalcula todo desde la base al confirmar el pedido.
 */
import { enviosActivos } from '../envios';
import type { Catalogo } from '../catalogo/tipos';
import { imagenesDeColor, rutaDeCategoria } from '../catalogo/consultas';
import { fuenteImagen, type FuenteImagen } from '../catalogo/imagenes';
import type { LineaTotales, PromoTotales } from '../checkout/contrato';
import type { ConfigPrecios } from '../precios/tipos';

export interface LineaCarritoVista extends Omit<LineaTotales, 'cantidad'> {
  slug: string;
  nombre: string;
  talle: string;
  color: string;
  precioAnterior: number | null;
  disponible: number;
  imagen: (FuenteImagen & { alt: string }) | null;
  /** Otras variantes del mismo color, para cambiar de talle desde el carrito. */
  talles: { varianteId: string; talle: string; disponible: number }[];
}

export interface DatosCarrito {
  lineas: LineaCarritoVista[];
  promos: PromoTotales[];
  config: ConfigPrecios;
  envioGratisUmbral: number | null;
}

export function configPrecios(catalogo: Catalogo): ConfigPrecios {
  const c = catalogo.config;
  return {
    mp_comision_pct: c.mp_comision_pct,
    mp_cuotas_sin_interes_pct: c.mp_cuotas_sin_interes_pct,
    iva_pct: c.iva_pct,
    cuotas_sin_interes_max: c.cuotas_sin_interes_max,
    descuento_transferencia_pct_override: c.descuento_transferencia_pct_override,
    descuento_efectivo_pct: c.descuento_efectivo_pct,
  };
}

export function datosCarrito(catalogo: Catalogo, varianteIds: readonly string[], supabaseUrl?: string): DatosCarrito {
  const lineas: LineaCarritoVista[] = [];
  for (const varianteId of new Set(varianteIds)) {
    const producto = catalogo.productos.find((p) => p.variantes.some((v) => v.id === varianteId));
    const variante = producto?.variantes.find((v) => v.id === varianteId);
    if (!producto || !variante) continue;

    const categoria = catalogo.categorias.find((c) => c.id === producto.category_id);
    const imagen = imagenesDeColor(producto, variante.color)[0];
    lineas.push({
      varianteId,
      productoId: producto.id,
      categoriaIds: categoria ? rutaDeCategoria(catalogo, categoria).map((c) => c.id) : [],
      coleccionIds: catalogo.colecciones.filter((c) => c.productos.includes(producto.id)).map((c) => c.id),
      precioLista: producto.precio_lista,
      precioAnterior: producto.precio_anterior,
      slug: producto.slug,
      nombre: producto.nombre,
      talle: variante.talle,
      color: variante.color,
      disponible: variante.disponible,
      imagen: imagen ? { ...fuenteImagen(imagen.path, supabaseUrl), alt: imagen.alt || producto.nombre } : null,
      talles: producto.variantes
        .filter((v) => v.color === variante.color)
        .map((v) => ({ varianteId: v.id, talle: v.talle, disponible: v.disponible })),
    });
  }
  return {
    lineas,
    promos: catalogo.promociones,
    config: configPrecios(catalogo),
    // Sin Montevideo ni agencia habilitados no se habla de "envío gratis" (no hay envío que cobrar).
    envioGratisUmbral: enviosActivos(catalogo.config).despacho ? catalogo.config.envio_gratis_umbral : null,
  };
}

