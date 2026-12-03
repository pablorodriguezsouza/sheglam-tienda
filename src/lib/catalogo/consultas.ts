/**
 * Consultas sobre el catálogo en memoria: filtros, orden, búsqueda, facetas y paginación.
 * Todo puro (sin I/O) para poder testearlo a fondo.
 */
import { formatearPrecio } from '../formato/moneda';
import type { Catalogo, Categoria, Imagen, Producto, Promocion } from './tipos';

export const POR_PAGINA = 12;
export const UMBRAL_ULTIMAS_UNIDADES = 3;

const ORDEN_TALLES = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL', 'ÚNICO', 'UNICO'];

/** Compara talles: letras en orden XS→XXL, numéricos ascendentes, el resto alfabético. */
export function compararTalles(a: string, b: string): number {
  const ia = ORDEN_TALLES.indexOf(a.toUpperCase());
  const ib = ORDEN_TALLES.indexOf(b.toUpperCase());
  if (ia !== -1 && ib !== -1) return ia - ib;
  if (ia !== -1) return -1;
  if (ib !== -1) return 1;
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
  return a.localeCompare(b, 'es');
}

/** "Rosa fucsia" → "rosa-fucsia"; "Bordó" → "bordo". */
export function slugTexto(texto: string): string {
  return normalizar(texto)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** Minúsculas y sin tildes. */
export function normalizar(texto: string): string {
  return texto
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

// ---------------------------------------------------------------------------
// Datos derivados de un producto
// ---------------------------------------------------------------------------

export function stockTotal(p: Producto): number {
  return p.variantes.reduce((suma, v) => suma + v.disponible, 0);
}

export function estaAgotado(p: Producto): boolean {
  return stockTotal(p) === 0;
}

export function ultimasUnidades(p: Producto): boolean {
  const total = stockTotal(p);
  return total > 0 && total <= UMBRAL_ULTIMAS_UNIDADES;
}

export interface ColorProducto {
  nombre: string;
  slug: string;
  hex: string | null;
  disponible: boolean;
}

export function coloresDe(p: Producto): ColorProducto[] {
  const vistos = new Map<string, ColorProducto>();
  for (const v of p.variantes) {
    const actual = vistos.get(v.color);
    if (actual) actual.disponible ||= v.disponible > 0;
    else vistos.set(v.color, { nombre: v.color, slug: slugTexto(v.color), hex: v.color_hex, disponible: v.disponible > 0 });
  }
  return [...vistos.values()];
}

export function tallesDe(p: Producto): string[] {
  return [...new Set(p.variantes.map((v) => v.talle))].sort(compararTalles);
}

/** Imágenes de un color (si no hay del color, todas). */
export function imagenesDeColor(p: Producto, color: string | null): Imagen[] {
  if (!color) return p.imagenes;
  const delColor = p.imagenes.filter((i) => i.color === color);
  return delColor.length > 0 ? delColor : p.imagenes;
}

export function descuentoTachadoPct(p: Producto): number | null {
  if (!p.precio_anterior || p.precio_anterior <= p.precio_lista) return null;
  return Math.round(((p.precio_anterior - p.precio_lista) / p.precio_anterior) * 100);
}

export type Badge = { tipo: 'agotado' | 'nuevo' | 'descuento' | 'ultimas' | 'promo'; texto: string };

export function badgesDe(p: Producto, promos: readonly Promocion[] = []): Badge[] {
  if (estaAgotado(p)) return [{ tipo: 'agotado', texto: 'AGOTADO' }];
  const badges: Badge[] = [];
  const pct = descuentoTachadoPct(p);
  if (pct) badges.push({ tipo: 'descuento', texto: `−${pct}%` });
  const promo = promos[0];
  if (promo) badges.push({ tipo: 'promo', texto: textoPromo(promo) });
  if (p.es_nuevo) badges.push({ tipo: 'nuevo', texto: 'NUEVO' });
  if (ultimasUnidades(p)) badges.push({ tipo: 'ultimas', texto: 'ÚLTIMAS UNIDADES' });
  return badges;
}

export function textoPromo(promo: Promocion): string {
  if (promo.tipo === 'n_por_precio' && promo.cantidad && promo.precio) {
    return `${promo.cantidad} x ${formatearPrecio(promo.precio)}`;
  }
  return `−${promo.porcentaje}%`;
}

// ---------------------------------------------------------------------------
// Categorías, colecciones y promos
// ---------------------------------------------------------------------------

export function categoriasRaiz(catalogo: Catalogo): Categoria[] {
  return catalogo.categorias.filter((c) => c.parent_id === null);
}

export function hijasDe(catalogo: Catalogo, categoria: Categoria): Categoria[] {
  return catalogo.categorias.filter((c) => c.parent_id === categoria.id);
}

/** Busca por ruta de slugs: ["calzas"] o ["calzas", "largas"]. */
export function categoriaPorRuta(catalogo: Catalogo, ruta: readonly string[]): Categoria | null {
  let actual: Categoria | null = null;
  for (const slug of ruta) {
    const padreId: string | null = actual ? actual.id : null;
    actual = catalogo.categorias.find((c) => c.slug === slug && c.parent_id === padreId) ?? null;
    if (!actual) return null;
  }
  return actual;
}

export function rutaDeCategoria(catalogo: Catalogo, categoria: Categoria): Categoria[] {
  const ruta: Categoria[] = [categoria];
  let actual = categoria;
  while (actual.parent_id) {
    const padre = catalogo.categorias.find((c) => c.id === actual.parent_id);
    if (!padre || ruta.includes(padre)) break;
    ruta.unshift(padre);
    actual = padre;
  }
  return ruta;
}

export function urlCategoria(catalogo: Catalogo, categoria: Categoria): string {
  return `/categoria/${rutaDeCategoria(catalogo, categoria)
    .map((c) => c.slug)
    .join('/')}`;
}

/** Ids de la categoría y todas sus descendientes. */
export function idsConDescendientes(catalogo: Catalogo, categoria: Categoria): Set<string> {
  const ids = new Set([categoria.id]);
  let agregado = true;
  while (agregado) {
    agregado = false;
    for (const c of catalogo.categorias) {
      if (c.parent_id && ids.has(c.parent_id) && !ids.has(c.id)) {
        ids.add(c.id);
        agregado = true;
      }
    }
  }
  return ids;
}

export function productosDeCategoria(catalogo: Catalogo, categoria: Categoria): Producto[] {
  const ids = idsConDescendientes(catalogo, categoria);
  return catalogo.productos.filter((p) => p.category_id !== null && ids.has(p.category_id));
}

export function productosPorIds(catalogo: Catalogo, ids: readonly string[]): Producto[] {
  return ids.map((id) => catalogo.productos.find((p) => p.id === id)).filter((p): p is Producto => !!p);
}

export function promosDeProducto(catalogo: Catalogo, p: Producto): Promocion[] {
  const categoriasDelProducto = new Set<string>();
  if (p.category_id) {
    const categoria = catalogo.categorias.find((c) => c.id === p.category_id);
    if (categoria) for (const c of rutaDeCategoria(catalogo, categoria)) categoriasDelProducto.add(c.id);
  }
  const coleccionesDelProducto = new Set(catalogo.colecciones.filter((c) => c.productos.includes(p.id)).map((c) => c.id));
  return catalogo.promociones.filter(
    (promo) =>
      promo.productos.includes(p.id) ||
      promo.categorias.some((id) => categoriasDelProducto.has(id)) ||
      promo.colecciones.some((id) => coleccionesDelProducto.has(id)),
  );
}

export function productosEnPromo(catalogo: Catalogo): Producto[] {
  return catalogo.productos.filter((p) => promosDeProducto(catalogo, p).length > 0 || descuentoTachadoPct(p) !== null);
}

export function relacionados(catalogo: Catalogo, p: Producto, limite = 4) {
  const completaElLook = productosPorIds(
    catalogo,
    catalogo.relaciones.filter((r) => r.product_id === p.id && r.tipo === 'completa_el_look').map((r) => r.related_id),
  );
  const explicitos = productosPorIds(
    catalogo,
    catalogo.relaciones.filter((r) => r.product_id === p.id && r.tipo === 'tambien_te_puede_gustar').map((r) => r.related_id),
  );
  const excluir = new Set([p.id, ...completaElLook.map((x) => x.id), ...explicitos.map((x) => x.id)]);
  const mismaCategoria = catalogo.productos.filter(
    (x) => !excluir.has(x.id) && x.category_id === p.category_id && !estaAgotado(x),
  );
  const otros = catalogo.productos.filter((x) => !excluir.has(x.id) && x.category_id !== p.category_id && !estaAgotado(x));
  const tambien = [...explicitos, ...mismaCategoria, ...ordenar(otros, 'vendidos')].slice(0, limite);
  return { completaElLook: completaElLook.slice(0, limite), tambien };
}

// ---------------------------------------------------------------------------
// Lo nuevo
// ---------------------------------------------------------------------------

export const MAX_LO_NUEVO = 8;

/**
 * "Lo nuevo": los marcados como Nuevo y, si con stock no llegan a `completarHasta`, se completa con los
 * publicados más recientes que tengan stock. Cada grupo del más nuevo al más viejo; los nuevos agotados, al
 * final. La fila del inicio muestra los primeros con stock; la página /nuevo, todos.
 */
export function novedades(productos: readonly Producto[], completarHasta = MAX_LO_NUEVO): Producto[] {
  const alta = (p: Producto) => (p.published_at ? Date.parse(p.published_at) : 0);
  const recientes = [...productos].sort((a, b) => alta(b) - alta(a) || a.orden - b.orden || a.nombre.localeCompare(b.nombre, 'es'));
  const nuevos = recientes.filter((p) => p.es_nuevo);
  const conStock = nuevos.filter((p) => !estaAgotado(p));
  const relleno = recientes.filter((p) => !p.es_nuevo && !estaAgotado(p)).slice(0, Math.max(0, completarHasta - conStock.length));
  return [...conStock, ...relleno, ...nuevos.filter(estaAgotado)];
}

/** Los accesos rápidos de "Ver todo" (y de /nuevo): Todo, Nuevo, las categorías y Promo (si hay). */
export function accesosVerTodo(catalogo: Catalogo, actual: 'todo' | 'nuevo'): { nombre: string; href: string; actual: boolean }[] {
  return [
    { nombre: 'Todo', href: '/productos', actual: actual === 'todo' },
    ...(novedades(catalogo.productos).length > 0 ? [{ nombre: 'Nuevo ✨', href: '/nuevo', actual: actual === 'nuevo' }] : []),
    ...categoriasRaiz(catalogo).map((c) => ({ nombre: c.nombre, href: urlCategoria(catalogo, c), actual: false })),
    ...(productosEnPromo(catalogo).length > 0 ? [{ nombre: 'Promo 💘', href: '/promo', actual: false }] : []),
  ];
}

// ---------------------------------------------------------------------------
// Filtros
// ---------------------------------------------------------------------------

export const ORDENES = ['destacados', 'nuevos', 'precio-asc', 'precio-desc', 'vendidos'] as const;
export type Orden = (typeof ORDENES)[number];

export const ETIQUETAS_ORDEN: Record<Orden, string> = {
  destacados: 'Destacados',
  nuevos: 'Más nuevos',
  'precio-asc': 'Precio: menor a mayor',
  'precio-desc': 'Precio: mayor a menor',
  vendidos: 'Más vendidos',
};

/** Etiquetas de "modelo" que se ofrecen como filtro. */
export const MODELOS: Record<string, string> = {
  'con-frunce': 'Con frunce',
  'sin-frunce': 'Sin frunce',
  'tiro-alto': 'Tiro alto',
  'con-soporte': 'Con soporte',
};

export interface Filtros {
  talles: string[];
  colores: string[]; // slugs de color
  modelos: string[];
  precioMin: number | null;
  precioMax: number | null;
  conStock: boolean;
  orden: Orden;
  pagina: number;
  q: string;
}

export const FILTROS_VACIOS: Filtros = {
  talles: [],
  colores: [],
  modelos: [],
  precioMin: null,
  precioMax: null,
  conStock: false,
  orden: 'destacados',
  pagina: 1,
  q: '',
};

const MAX_VALORES = 20;

function entero(valor: string | null, min: number, max: number): number | null {
  if (valor === null || !/^\d{1,7}$/.test(valor.trim())) return null;
  const n = Number(valor.trim());
  return n >= min && n <= max ? n : null;
}

function lista(params: URLSearchParams, nombre: string, valido: (v: string) => boolean): string[] {
  const valores = params
    .getAll(nombre)
    .flatMap((v) => v.split(','))
    .map((v) => v.trim())
    .filter((v) => v.length > 0 && v.length <= 40 && valido(v));
  return [...new Set(valores)].slice(0, MAX_VALORES);
}

/** Lee filtros de la URL. Todo lo inválido se ignora (nunca rompe la página). */
export function filtrosDesdeUrl(params: URLSearchParams): Filtros {
  const orden = params.get('orden');
  const precioMin = entero(params.get('min'), 0, 1_000_000);
  const precioMax = entero(params.get('max'), 0, 1_000_000);
  return {
    talles: lista(params, 'talle', (v) => /^[A-Za-z0-9ÚúÁá ]{1,10}$/.test(v)),
    colores: lista(params, 'color', (v) => /^[a-z0-9-]+$/.test(v)),
    modelos: lista(params, 'modelo', (v) => v in MODELOS),
    precioMin,
    precioMax: precioMin !== null && precioMax !== null && precioMax < precioMin ? null : precioMax,
    conStock: params.get('stock') === '1',
    orden: (ORDENES as readonly string[]).includes(orden ?? '') ? (orden as Orden) : 'destacados',
    pagina: entero(params.get('pagina'), 1, 50) ?? 1,
    q: (params.get('q') ?? '').trim().slice(0, 80),
  };
}

/** Serializa en orden fijo y sin valores por defecto: URLs cortas, compartibles y canónicas. */
export function filtrosAUrl(f: Filtros, { conPagina = true } = {}): URLSearchParams {
  const params = new URLSearchParams();
  if (f.q) params.set('q', f.q);
  for (const t of [...f.talles].sort(compararTalles)) params.append('talle', t);
  for (const c of [...f.colores].sort()) params.append('color', c);
  for (const m of [...f.modelos].sort()) params.append('modelo', m);
  if (f.precioMin !== null) params.set('min', String(f.precioMin));
  if (f.precioMax !== null) params.set('max', String(f.precioMax));
  if (f.conStock) params.set('stock', '1');
  if (f.orden !== 'destacados') params.set('orden', f.orden);
  if (conPagina && f.pagina > 1) params.set('pagina', String(f.pagina));
  return params;
}

export function hayFiltrosActivos(f: Filtros): boolean {
  return (
    f.talles.length > 0 ||
    f.colores.length > 0 ||
    f.modelos.length > 0 ||
    f.precioMin !== null ||
    f.precioMax !== null ||
    f.conStock
  );
}

export function filtrar(productos: readonly Producto[], f: Filtros): Producto[] {
  return productos.filter((p) => {
    if (f.precioMin !== null && p.precio_lista < f.precioMin) return false;
    if (f.precioMax !== null && p.precio_lista > f.precioMax) return false;
    if (f.modelos.length > 0 && !f.modelos.some((m) => p.etiquetas.includes(m))) return false;
    // Talle y color se evalúan sobre la MISMA variante (ej. "negro en talle M con stock").
    const necesitaVariante = f.talles.length > 0 || f.colores.length > 0 || f.conStock;
    if (necesitaVariante) {
      const talles = new Set(f.talles.map((t) => t.toUpperCase()));
      const colores = new Set(f.colores);
      const alguna = p.variantes.some(
        (v) =>
          (talles.size === 0 || talles.has(v.talle.toUpperCase())) &&
          (colores.size === 0 || colores.has(slugTexto(v.color))) &&
          (!f.conStock || v.disponible > 0),
      );
      if (!alguna) return false;
    }
    return true;
  });
}

export function ordenar(productos: readonly Producto[], orden: Orden): Producto[] {
  const copia = [...productos];
  const porOrden = (a: Producto, b: Producto) => a.orden - b.orden || a.nombre.localeCompare(b.nombre, 'es');
  // Los agotados siempre al final.
  const agotadosAlFinal = (a: Producto, b: Producto) => Number(estaAgotado(a)) - Number(estaAgotado(b));
  const fecha = (p: Producto) => (p.published_at ? Date.parse(p.published_at) : 0);
  const comparadores: Record<Orden, (a: Producto, b: Producto) => number> = {
    destacados: (a, b) => Number(b.destacado) - Number(a.destacado) || porOrden(a, b),
    nuevos: (a, b) => Number(b.es_nuevo) - Number(a.es_nuevo) || fecha(b) - fecha(a) || porOrden(a, b),
    'precio-asc': (a, b) => a.precio_lista - b.precio_lista || porOrden(a, b),
    'precio-desc': (a, b) => b.precio_lista - a.precio_lista || porOrden(a, b),
    vendidos: (a, b) => b.ventas_count - a.ventas_count || porOrden(a, b),
  };
  return copia.sort((a, b) => agotadosAlFinal(a, b) || comparadores[orden](a, b));
}

// ---------------------------------------------------------------------------
// Facetas (opciones de filtro disponibles para un conjunto de productos)
// ---------------------------------------------------------------------------

export interface Facetas {
  talles: string[];
  colores: { slug: string; nombre: string; hex: string | null }[];
  modelos: { valor: string; nombre: string }[];
  precio: { min: number; max: number } | null;
}

export function facetas(productos: readonly Producto[]): Facetas {
  const talles = new Set<string>();
  const colores = new Map<string, { slug: string; nombre: string; hex: string | null }>();
  const modelos = new Set<string>();
  let min = Number.POSITIVE_INFINITY;
  let max = 0;
  for (const p of productos) {
    min = Math.min(min, p.precio_lista);
    max = Math.max(max, p.precio_lista);
    for (const e of p.etiquetas) if (e in MODELOS) modelos.add(e);
    for (const v of p.variantes) {
      talles.add(v.talle);
      const slug = slugTexto(v.color);
      if (!colores.has(slug)) colores.set(slug, { slug, nombre: v.color, hex: v.color_hex });
    }
  }
  return {
    talles: [...talles].sort(compararTalles),
    colores: [...colores.values()].sort((a, b) => a.nombre.localeCompare(b.nombre, 'es')),
    modelos: Object.entries(MODELOS)
      .filter(([valor]) => modelos.has(valor))
      .map(([valor, nombre]) => ({ valor, nombre })),
    precio: productos.length > 0 ? { min, max } : null,
  };
}

// ---------------------------------------------------------------------------
// Búsqueda
// ---------------------------------------------------------------------------

const PALABRAS_VACIAS = new Set(['de', 'del', 'la', 'las', 'el', 'los', 'y', 'para', 'en', 'un', 'una', 'unos', 'unas']);

/** Raíz muy simple para plurales en español: calzas → calza, colores → color. */
function raiz(palabra: string): string {
  if (palabra.length > 4 && palabra.endsWith('es')) return palabra.slice(0, -2);
  if (palabra.length > 3 && palabra.endsWith('s')) return palabra.slice(0, -1);
  return palabra;
}

function tokens(texto: string): string[] {
  return normalizar(texto)
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0 && !PALABRAS_VACIAS.has(t))
    .map(raiz);
}

/**
 * Búsqueda por palabras: TODAS las palabras de la consulta tienen que aparecer
 * (como prefijo de alguna palabra) en el producto. Se ordena por relevancia.
 */
export function buscar(catalogo: Catalogo, consulta: string): Producto[] {
  const buscadas = tokens(consulta);
  if (buscadas.length === 0) return [];
  const categorias = new Map(catalogo.categorias.map((c) => [c.id, c.nombre]));

  const resultados: { p: Producto; puntaje: number }[] = [];
  for (const p of catalogo.productos) {
    const campos: [string[], number][] = [
      [tokens(p.nombre), 4],
      [tokens(p.category_id ? (categorias.get(p.category_id) ?? '') : ''), 3],
      [tokens(p.etiquetas.join(' ')), 2],
      [tokens(p.variantes.map((v) => v.color).join(' ')), 2],
      [tokens(p.descripcion_md), 1],
    ];
    let puntaje = 0;
    let todas = true;
    for (const b of buscadas) {
      let mejor = 0;
      for (const [palabras, peso] of campos) {
        if (palabras.some((w) => w === b)) mejor = Math.max(mejor, peso * 2);
        else if (palabras.some((w) => w.startsWith(b))) mejor = Math.max(mejor, peso);
      }
      if (mejor === 0) {
        todas = false;
        break;
      }
      puntaje += mejor;
    }
    if (todas) resultados.push({ p, puntaje });
  }
  return resultados
    .sort((a, b) => b.puntaje - a.puntaje || Number(estaAgotado(a.p)) - Number(estaAgotado(b.p)) || a.p.orden - b.p.orden)
    .map((r) => r.p);
}

// ---------------------------------------------------------------------------
// Listado completo: filtros + orden + paginación acumulada
// ---------------------------------------------------------------------------

export interface ResultadoListado {
  productos: Producto[];
  total: number;
  hayMas: boolean;
  facetas: Facetas;
}

/**
 * `pagina` es acumulativa: pagina=3 muestra los primeros 36 (así un link compartido
 * reproduce exactamente lo que la clienta estaba viendo).
 * Con búsqueda y orden "destacados", se respeta el orden por relevancia.
 */
export function listar(base: readonly Producto[], f: Filtros, { porRelevancia = false } = {}): ResultadoListado {
  const filtrados = filtrar(base, f);
  const ordenados = porRelevancia && f.orden === 'destacados' ? filtrados : ordenar(filtrados, f.orden);
  const hasta = f.pagina * POR_PAGINA;
  return {
    productos: ordenados.slice(0, hasta),
    total: ordenados.length,
    hayMas: ordenados.length > hasta,
    facetas: facetas(base),
  };
}
