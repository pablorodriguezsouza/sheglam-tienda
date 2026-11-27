/**
 * Estado del formulario de producto del panel (la isla FormularioProducto): del producto de la base al
 * borrador editable, del borrador al cuerpo de POST /api/admin/productos/guardar, la validación previa (la
 * de verdad la hacen el servidor y la base) y el autoguardado en el navegador. Puro: se testea en node.
 */
import { slugTexto } from '../catalogo/consultas';
import { resolverPrecio, validarPrecioAnterior, type ModoPrecio } from '../precios/formulario';
import type { ConfigPrecios } from '../precios/tipos';
import { ordenarTalles, parsearStock, type EstadoProducto, type ProductoAdmin, type ProductoEntrada, type VarianteAdmin } from './productos';

export interface ColorForm {
  /** Identificador estable dentro del formulario (renombrar un color conserva sus variantes). */
  clave: string;
  nombre: string;
  hex: string;
}

export interface FotoForm {
  /** Para React y el arrastre. */
  clave: string;
  /** null = subida en esta edición, todavía no guardada en el producto. */
  id: string | null;
  path: string;
  alt: string;
  color: string | null;
  ancho: number | null;
  alto: number | null;
}

export interface Borrador {
  id: string;
  nombre: string;
  /** '' = el actual (o uno generado desde el nombre, si es nuevo). */
  slug: string;
  categoriaId: string;
  descripcion: string;
  composicion: string;
  cuidados: string;
  etiquetas: string[];
  destacado: boolean;
  esNuevo: boolean;
  orden: string;
  modoPrecio: ModoPrecio;
  precioTexto: string;
  anteriorTexto: string;
  talles: string[];
  colores: ColorForm[];
  /** celda(talle, clave del color) → lo que escribió. */
  stock: Record<string, string>;
  fotos: FotoForm[];
}

/** Variantes que ya existen, por celda (para mandar id + stock_visto y mostrar reservado/disponible). */
export type Existentes = Record<string, VarianteAdmin>;

export const COLOR_POR_DEFECTO = '#1C1C1C';

export function celda(talle: string, claveColor: string): string {
  return `${talle}|${claveColor}`;
}

/** Borrador a partir del producto de la base (o vacío para uno nuevo con ese id). */
export function borradorDesde(producto: ProductoAdmin | null, id: string): { borrador: Borrador; existentes: Existentes } {
  if (!producto) {
    return {
      borrador: {
        id,
        nombre: '',
        slug: '',
        categoriaId: '',
        descripcion: '',
        composicion: '',
        cuidados: '',
        etiquetas: [],
        destacado: false,
        esNuevo: true,
        orden: '0',
        modoPrecio: 'lista',
        precioTexto: '',
        anteriorTexto: '',
        talles: [],
        colores: [],
        stock: {},
        fotos: [],
      },
      existentes: {},
    };
  }
  const activas = producto.variantes.filter((v) => !v.archivada);
  const colores: ColorForm[] = [];
  for (const v of activas) {
    if (!colores.some((c) => c.nombre === v.color)) colores.push({ clave: `c${String(colores.length + 1)}`, nombre: v.color, hex: v.color_hex ?? COLOR_POR_DEFECTO });
  }
  const talles = ordenarTalles([...new Set(activas.map((v) => v.talle))]);
  const stock: Record<string, string> = {};
  const existentes: Existentes = {};
  for (const v of activas) {
    const color = colores.find((c) => c.nombre === v.color);
    if (!color) continue;
    stock[celda(v.talle, color.clave)] = String(v.stock);
    existentes[celda(v.talle, color.clave)] = v;
  }
  return {
    borrador: {
      id: producto.id,
      nombre: producto.nombre,
      slug: producto.slug,
      categoriaId: producto.category_id ?? '',
      descripcion: producto.descripcion_md,
      composicion: producto.composicion_md,
      cuidados: producto.cuidados_md,
      etiquetas: [...producto.etiquetas],
      destacado: producto.destacado,
      esNuevo: producto.es_nuevo,
      orden: String(producto.orden),
      modoPrecio: 'lista',
      precioTexto: String(producto.precio_lista),
      anteriorTexto: producto.precio_anterior === null ? '' : String(producto.precio_anterior),
      talles,
      colores,
      stock,
      fotos: producto.imagenes.map((i) => ({ clave: i.id, id: i.id, path: i.path, alt: i.alt, color: i.color, ancho: i.ancho, alto: i.alto })),
    },
    existentes,
  };
}

export interface ResultadoValidacion {
  errores: string[];
  entrada: ProductoEntrada | null;
}

/**
 * Valida el borrador y arma el cuerpo para guardar con el estado elegido. Con errores, entrada = null.
 * Publicar exige al menos una variante y una foto (como la base).
 */
export function entradaDesde(b: Borrador, existentes: Existentes, estado: EstadoProducto, config: ConfigPrecios): ResultadoValidacion {
  const errores: string[] = [];
  const nombre = b.nombre.trim();
  if (!nombre) errores.push('Poné el nombre del producto.');
  else if (nombre.length > 120) errores.push('El nombre puede tener hasta 120 caracteres.');

  const precio = resolverPrecio(b.modoPrecio, b.precioTexto, config);
  if (!precio.ok) errores.push(`Precio: ${precio.error}`);
  const anterior = validarPrecioAnterior(b.anteriorTexto, precio.ok ? precio.lista : null);
  if (!anterior.ok) errores.push(`Precio anterior: ${anterior.error}`);

  const slug = b.slug.trim();
  if (slug && slugTexto(slug) !== slug) errores.push('La dirección solo puede tener minúsculas, números y guiones.');
  const orden = Number(b.orden.trim() || '0');
  if (!Number.isInteger(orden) || Math.abs(orden) > 100_000) errores.push('El orden tiene que ser un número entero.');

  const nombresColor = b.colores.map((c) => c.nombre.trim());
  if (nombresColor.some((n) => !n)) errores.push('Cada color necesita un nombre.');
  if (new Set(nombresColor.map((n) => n.toLowerCase())).size !== nombresColor.length) errores.push('Hay dos colores con el mismo nombre.');

  const variantes: ProductoEntrada['variantes'] = [];
  for (const color of b.colores) {
    for (const talle of b.talles) {
      const k = celda(talle, color.clave);
      const stock = parsearStock(b.stock[k] ?? '');
      if (stock === null) {
        errores.push(`El stock de ${color.nombre.trim() || 'un color'} ${talle} tiene que ser un número entero desde 0.`);
        continue;
      }
      const existente = existentes[k];
      variantes.push({
        id: existente?.id ?? null,
        talle,
        color: color.nombre.trim(),
        color_hex: color.hex,
        stock,
        stock_visto: existente ? existente.stock : null,
      });
    }
  }

  b.fotos.forEach((f, i) => {
    if (!f.alt.trim()) errores.push(`Falta el texto alternativo de la foto ${String(i + 1)} (describí qué se ve).`);
  });
  if (estado === 'publicado') {
    if (variantes.length === 0) errores.push('Para publicar, cargá al menos un talle y un color.');
    if (b.fotos.length === 0) errores.push('Para publicar, subí al menos una foto.');
  }

  if (errores.length > 0 || !precio.ok || !anterior.ok) return { errores, entrada: null };
  const colorValido = new Set(nombresColor);
  return {
    errores: [],
    entrada: {
      id: b.id,
      nombre,
      slug,
      category_id: b.categoriaId || null,
      descripcion_md: b.descripcion,
      composicion_md: b.composicion,
      cuidados_md: b.cuidados,
      etiquetas: [...new Set(b.etiquetas)],
      precio_lista: precio.lista,
      precio_anterior: anterior.valor,
      destacado: b.destacado,
      es_nuevo: b.esNuevo,
      orden,
      estado,
      variantes,
      imagenes: b.fotos.map((f) => ({
        id: f.id,
        path: f.path,
        alt: f.alt.trim(),
        color: f.color && colorValido.has(f.color) ? f.color : null,
        ancho: f.ancho,
        alto: f.alto,
      })),
    },
  };
}

/** Etiquetas escritas a mano ("Tiro alto, sin costuras") → slugs ("tiro-alto", "sin-costuras"). */
export function etiquetasDesdeTexto(texto: string): string[] {
  return [...new Set(texto.split(',').map((t) => slugTexto(t).slice(0, 40).replace(/-+$/, '')).filter(Boolean))];
}

// ---------------------------------------------------------------------------
// Autoguardado en el navegador (localStorage)
// ---------------------------------------------------------------------------
export const PREFIJO_BORRADOR = 'sg-admin-producto:';

export interface BorradorGuardado {
  v: 1;
  guardadoEn: number;
  /** updated_at del producto cuando se empezó a editar (null = nuevo). */
  base: string | null;
  borrador: Borrador;
}

export function claveBorrador(productoExiste: boolean, id: string): string {
  return `${PREFIJO_BORRADOR}${productoExiste ? id : 'nuevo'}`;
}

/** Lo guardado en localStorage, si es un borrador válido de este formulario (si no, null). */
export function leerBorradorGuardado(texto: string | null): BorradorGuardado | null {
  if (!texto) return null;
  try {
    const valor = JSON.parse(texto) as Partial<BorradorGuardado> | null;
    const b = valor?.borrador;
    if (valor?.v !== 1 || typeof valor.guardadoEn !== 'number' || !b || typeof b.id !== 'string' || !Array.isArray(b.fotos) || !Array.isArray(b.colores)) {
      return null;
    }
    return valor as BorradorGuardado;
  } catch {
    return null;
  }
}

/** ¿Cambió algo respecto de lo último guardado? */
export function mismoBorrador(a: Borrador, b: Borrador): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
