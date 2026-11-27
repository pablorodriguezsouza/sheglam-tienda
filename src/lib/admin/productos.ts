/**
 * Productos en el panel (fase 5b): contrato de las APIs /api/admin/productos/* (Zod de entrada), forma de
 * lo que devuelven las funciones admin_* (Zod de salida: si la base cambia y esto no, falla claro) y la
 * traducción de errores de la base a mensajes. Sin dependencias de Astro ni de Supabase (se testea en
 * tests/unit/admin-productos.test.ts y lo usan el servidor y las islas).
 */
import { z } from 'zod';
import { PRECIO_MAXIMO } from '../precios/formulario';

export const TALLES_LETRAS = ['XS', 'S', 'M', 'L', 'XL', 'XXL'] as const;
export const MAX_VARIANTES = 200;
export const MAX_FOTOS = 30;
export const MAX_TEXTO = 5000;
export const STOCK_MAXIMO = 100_000;
/** Tope del JSON de "guardar producto" (200 variantes + 30 fotos + textos entran holgados). */
export const MAX_BYTES_PRODUCTO = 256 * 1024;

export const ESTADOS_PRODUCTO = ['borrador', 'publicado', 'archivado'] as const;
export type EstadoProducto = (typeof ESTADOS_PRODUCTO)[number];
export const ETIQUETA_ESTADO_PRODUCTO: Record<EstadoProducto, string> = {
  borrador: 'Borrador',
  publicado: 'Publicado',
  archivado: 'Archivado',
};

const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const Uuid = z.uuid();
const Entero = (min: number, max: number) => z.number().int().min(min).max(max);

// ---------------------------------------------------------------------------
// Entrada: POST /api/admin/productos/guardar
// ---------------------------------------------------------------------------
export const VarianteEntradaSchema = z.object({
  id: Uuid.nullable().optional(),
  talle: z
    .string()
    .trim()
    .min(1, 'Falta un talle.')
    .max(10, 'Los talles pueden tener hasta 10 caracteres.')
    .transform((t) => t.toUpperCase()),
  color: z.string().trim().min(1, 'Falta el nombre de un color.').max(40, 'Los colores pueden tener hasta 40 caracteres.'),
  color_hex: z
    .string()
    .regex(/^#[0-9A-Fa-f]{6}$/, 'El color tiene que ser un hex como #1C1C1C.')
    .nullable()
    .optional(),
  stock: Entero(0, STOCK_MAXIMO),
  stock_visto: Entero(0, STOCK_MAXIMO).nullable().optional(),
});

export const ImagenEntradaSchema = z.object({
  id: Uuid.nullable().optional(),
  path: z.string().min(1).max(200),
  alt: z
    .string()
    .trim()
    .min(1, 'Cada foto necesita su texto alternativo (qué se ve, para quien no puede verla).')
    .max(200, 'El texto alternativo puede tener hasta 200 caracteres.'),
  color: z.string().trim().min(1).max(40).nullable().optional(),
  ancho: Entero(1, 10_000).nullable().optional(),
  alto: Entero(1, 10_000).nullable().optional(),
});

const Texto = z.string().max(MAX_TEXTO, `Los textos pueden tener hasta ${String(MAX_TEXTO)} caracteres.`);

export const ProductoEntradaSchema = z
  .object({
    id: Uuid,
    nombre: z.string().trim().min(1, 'Poné el nombre del producto.').max(120, 'El nombre puede tener hasta 120 caracteres.'),
    slug: z
      .string()
      .trim()
      .max(120)
      .refine((s) => s === '' || SLUG.test(s), 'La dirección solo puede tener minúsculas, números y guiones.')
      .optional(),
    category_id: Uuid.nullable(),
    descripcion_md: Texto,
    composicion_md: Texto,
    cuidados_md: Texto,
    etiquetas: z.array(z.string().regex(SLUG).max(40)).max(20),
    precio_lista: Entero(1, PRECIO_MAXIMO),
    precio_anterior: Entero(1, PRECIO_MAXIMO).nullable(),
    destacado: z.boolean(),
    es_nuevo: z.boolean(),
    orden: Entero(-100_000, 100_000),
    estado: z.enum(ESTADOS_PRODUCTO),
    variantes: z.array(VarianteEntradaSchema).max(MAX_VARIANTES, `Hasta ${String(MAX_VARIANTES)} variantes por producto.`),
    imagenes: z.array(ImagenEntradaSchema).max(MAX_FOTOS, `Hasta ${String(MAX_FOTOS)} fotos por producto.`),
  })
  .refine((p) => p.precio_anterior === null || p.precio_anterior > p.precio_lista, {
    message: 'El precio anterior (el tachado) tiene que ser mayor que el precio de lista.',
    path: ['precio_anterior'],
  });
export type ProductoEntrada = z.input<typeof ProductoEntradaSchema>;

export const ACCIONES_MASIVAS = ['publicar', 'borrador', 'archivar', 'precio'] as const;
export type AccionMasiva = (typeof ACCIONES_MASIVAS)[number];

export const MasivoEntradaSchema = z
  .object({
    ids: z.array(Uuid).min(1, 'Elegí al menos un producto.').max(200, 'Hasta 200 productos por vez.'),
    accion: z.enum(ACCIONES_MASIVAS),
    porcentaje: z.number().min(-90).max(300).nullable().optional(),
    aplicar: z.boolean().optional(),
    esperados: z.record(z.string(), z.number().int()).optional(),
  })
  .refine((m) => m.accion !== 'precio' || (typeof m.porcentaje === 'number' && m.porcentaje !== 0 && Math.round(m.porcentaje * 100) === m.porcentaje * 100), {
    message: 'El porcentaje tiene que estar entre −90 y 300 (sin contar el 0), con hasta 2 decimales.',
    path: ['porcentaje'],
  });

export const IdEntradaSchema = z.object({ id: Uuid });
export const BorrarFotoEntradaSchema = z.union([z.object({ id: Uuid }), z.object({ path: z.string().max(200) })]);

// ---------------------------------------------------------------------------
// Salida de las funciones admin_*
// ---------------------------------------------------------------------------
const ConfigPreciosSchema = z.object({
  mp_comision_pct: z.number(),
  mp_cuotas_sin_interes_pct: z.number(),
  iva_pct: z.number(),
  cuotas_sin_interes_max: z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(9), z.literal(12)]),
  descuento_transferencia_pct_override: z.number().nullable(),
  descuento_efectivo_pct: z.number().nullable(),
});

export const CategoriaAdminSchema = z.object({ id: Uuid, nombre: z.string(), parent_id: Uuid.nullable(), activa: z.boolean() });

export const VarianteAdminSchema = z.object({
  id: Uuid,
  talle: z.string(),
  color: z.string(),
  color_hex: z.string().nullable(),
  sku: z.string(),
  stock: z.number().int(),
  stock_reservado: z.number().int(),
  disponible: z.number().int(),
  orden: z.number().int(),
  archivada: z.boolean(),
  con_pedidos: z.boolean(),
});

export const ImagenAdminSchema = z.object({
  id: Uuid,
  path: z.string(),
  alt: z.string(),
  orden: z.number().int(),
  color: z.string().nullable(),
  ancho: z.number().int().nullable(),
  alto: z.number().int().nullable(),
});

export const ProductoAdminSchema = z.object({
  id: Uuid,
  slug: z.string(),
  nombre: z.string(),
  descripcion_md: z.string(),
  composicion_md: z.string(),
  cuidados_md: z.string(),
  category_id: Uuid.nullable(),
  etiquetas: z.array(z.string()),
  precio_lista: z.number().int(),
  precio_anterior: z.number().int().nullable(),
  destacado: z.boolean(),
  es_nuevo: z.boolean(),
  estado: z.enum(ESTADOS_PRODUCTO),
  orden: z.number().int(),
  ventas_count: z.number().int(),
  published_at: z.string().nullable(),
  updated_at: z.string(),
  variantes: z.array(VarianteAdminSchema),
  imagenes: z.array(ImagenAdminSchema),
  relaciones: z.array(z.object({ related_id: Uuid, tipo: z.string(), orden: z.number(), nombre: z.string() })),
});
export type ProductoAdmin = z.infer<typeof ProductoAdminSchema>;
export type VarianteAdmin = z.infer<typeof VarianteAdminSchema>;
export type ImagenAdmin = z.infer<typeof ImagenAdminSchema>;

export const DatosFormularioSchema = z.object({
  producto: ProductoAdminSchema.nullable(),
  categorias: z.array(CategoriaAdminSchema),
  config: ConfigPreciosSchema,
  umbral_stock_bajo: z.number().int(),
});
export type DatosFormulario = z.infer<typeof DatosFormularioSchema>;
export type CategoriaAdmin = z.infer<typeof CategoriaAdminSchema>;

export const FilaListadoSchema = z.object({
  id: Uuid,
  slug: z.string(),
  nombre: z.string(),
  estado: z.enum(ESTADOS_PRODUCTO),
  precio_lista: z.number().int(),
  precio_anterior: z.number().int().nullable(),
  category_id: Uuid.nullable(),
  categoria: z.string().nullable(),
  variantes: z.number().int(),
  stock_total: z.number().int(),
  reservado_total: z.number().int(),
  disponible_total: z.number().int(),
  agotadas: z.number().int(),
  bajas: z.number().int(),
  agotado: z.boolean(),
  stock_bajo: z.boolean(),
  foto: z.object({ path: z.string(), alt: z.string() }).nullable(),
  updated_at: z.string(),
});
export type FilaListado = z.infer<typeof FilaListadoSchema>;

export const ListadoSchema = z.object({
  total: z.number().int(),
  pagina: z.number().int(),
  por_pagina: z.number().int(),
  umbral: z.number().int(),
  productos: z.array(FilaListadoSchema),
  categorias: z.array(CategoriaAdminSchema),
  config: ConfigPreciosSchema,
});
export type Listado = z.infer<typeof ListadoSchema>;

export const GuardadoSchema = z.object({
  ok: z.literal(true),
  creado: z.boolean(),
  producto: ProductoAdminSchema,
  archivos_borrar: z.array(z.string()),
  ajustes_stock: z.array(z.object({ sku: z.string(), talle: z.string(), color: z.string(), pedido: z.number(), quedo: z.number() })),
  variantes_quitadas: z.array(z.object({ id: Uuid, talle: z.string(), color: z.string(), resultado: z.enum(['borrada', 'archivada']) })),
});
export type Guardado = z.infer<typeof GuardadoSchema>;

export const FilaPreciosMasivoSchema = z.object({
  id: Uuid,
  nombre: z.string(),
  antes: z.number().int(),
  despues: z.number().int(),
  precio_anterior: z.number().int().nullable(),
  precio_anterior_despues: z.number().int().nullable(),
});
export type FilaPreciosMasivo = z.infer<typeof FilaPreciosMasivoSchema>;
export const MasivoSalidaSchema = z.union([
  z.object({ ok: z.literal(true), accion: z.literal('precio'), aplicado: z.boolean(), porcentaje: z.number(), productos: z.array(FilaPreciosMasivoSchema) }),
  z.object({ ok: z.literal(true), accion: z.enum(['publicar', 'borrador', 'archivar']), cambiados: z.number().int() }),
]);
export type MasivoSalida = z.infer<typeof MasivoSalidaSchema>;

// ---------------------------------------------------------------------------
// Fotos: paths en Storage (bucket productos)
// ---------------------------------------------------------------------------
const UUID_TEXTO = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** Path de una foto subida desde el panel: '<producto>/<uuid>' (sin el sufijo de tamaño). */
export const PATH_FOTO = new RegExp(`^${UUID_TEXTO}/${UUID_TEXTO}$`);
export const BUCKET_PRODUCTOS = 'productos';

/** Los 3 archivos de una foto en Storage: '<path>-480.webp', '-960.webp', '-1600.webp'. */
export function archivosDeFoto(path: string, anchos: readonly number[] = [480, 960, 1600]): string[] {
  return anchos.map((ancho) => `${path}-${String(ancho)}.webp`);
}

// ---------------------------------------------------------------------------
// Errores de la base → respuesta de la API
// ---------------------------------------------------------------------------
export interface RespuestaError {
  status: 403 | 409 | 422 | 503;
  cuerpo: { ok: false; error: 'prohibido' | 'validacion' | 'conflicto' | 'duplicado' | 'no_disponible'; mensaje: string };
}

export const MENSAJE_NO_DISPONIBLE_PANEL = 'No pudimos guardar ahora. Probá de nuevo en un rato.';

/**
 * 42501 → 403; 22023 (validación de admin_*: el mensaje es nuestro, en castellano) → 422; 40001 (cambió
 * desde la vista previa) → 409; 23505 (algo repetido que se coló por una carrera) → 409; 23514 → 422;
 * el resto (caída, timeout) → 503 sin detalles.
 */
export function respuestaDeErrorRpc(error: { code?: string | undefined; message?: string | undefined }): RespuestaError {
  const mensaje = (error.message ?? '').slice(0, 500);
  switch (error.code) {
    case '42501':
      return { status: 403, cuerpo: { ok: false, error: 'prohibido', mensaje: 'No tenés permiso para hacer esto.' } };
    case '22023':
      return { status: 422, cuerpo: { ok: false, error: 'validacion', mensaje: mensaje || 'Revisá los datos.' } };
    case '40001':
      return { status: 409, cuerpo: { ok: false, error: 'conflicto', mensaje: mensaje || 'Algo cambió mientras tanto. Recargá la página.' } };
    case '23505':
      return {
        status: 409,
        cuerpo: { ok: false, error: 'duplicado', mensaje: 'Ya existe un producto con esa dirección o una variante con ese talle y color. Revisá y probá de nuevo.' },
      };
    case '23514':
      return { status: 422, cuerpo: { ok: false, error: 'validacion', mensaje: 'Algún dato no es válido. Revisá los precios y el stock.' } };
    default:
      return { status: 503, cuerpo: { ok: false, error: 'no_disponible', mensaje: MENSAJE_NO_DISPONIBLE_PANEL } };
  }
}

/** Primer error de Zod como mensaje para la admin. */
export function mensajeZod(error: z.ZodError): string {
  return error.issues[0]?.message ?? 'Revisá los datos.';
}

// ---------------------------------------------------------------------------
// Generador de variantes (talles × colores)
// ---------------------------------------------------------------------------
export interface ColorVariante {
  nombre: string;
  hex: string;
}

/** Clave de una celda de la matriz (sin importar mayúsculas, como la base). */
export function claveVariante(talle: string, color: string): string {
  return `${talle.trim().toLowerCase()}\u0000${color.trim().toLowerCase()}`;
}

/** Talle normalizado ("xl " → "XL"). */
export function normalizarTalle(talle: string): string {
  return talle.trim().toUpperCase();
}

/** Ordena talles: letras XS → XXL en su orden, después los numéricos de menor a mayor, el resto como vinieron. */
export function ordenarTalles(talles: readonly string[]): string[] {
  const letras: readonly string[] = TALLES_LETRAS;
  const peso = (t: string) => {
    const i = letras.indexOf(t);
    if (i !== -1) return i;
    return /^\d+(\.\d+)?$/.test(t) ? 100 + Number(t) : 1_000_000;
  };
  return [...talles].map((t, i) => ({ t, i })).sort((a, b) => peso(a.t) - peso(b.t) || a.i - b.i).map((x) => x.t);
}

/** Stock pedido para una celda: entero 0–100.000 o null si lo escrito no sirve. Vacío = 0. */
export function parsearStock(texto: string): number | null {
  const limpio = texto.trim();
  if (limpio === '') return 0;
  if (!/^\d{1,6}$/.test(limpio)) return null;
  const n = Number(limpio);
  return n <= STOCK_MAXIMO ? n : null;
}
