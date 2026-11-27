/**
 * Forma del catálogo público (respuesta de `public.catalogo_publico()`).
 * Se valida con Zod al recibirla: si la base cambia y esto no, falla rápido y claro.
 */
import { z } from 'zod';

const uuid = z.uuid();
const fecha = z.string().nullable();

export const ImagenSchema = z.object({
  path: z.string(),
  alt: z.string(),
  orden: z.number(),
  color: z.string().nullable(),
  ancho: z.number().nullable(),
  alto: z.number().nullable(),
});

export const VarianteSchema = z.object({
  id: uuid,
  talle: z.string(),
  color: z.string(),
  color_hex: z.string().nullable(),
  sku: z.string(),
  disponible: z.number().int().nonnegative(),
});

export const ProductoSchema = z.object({
  id: uuid,
  slug: z.string(),
  nombre: z.string(),
  descripcion_md: z.string(),
  composicion_md: z.string(),
  cuidados_md: z.string(),
  category_id: uuid.nullable(),
  etiquetas: z.array(z.string()),
  precio_lista: z.number().int().positive(),
  precio_anterior: z.number().int().positive().nullable(),
  destacado: z.boolean(),
  es_nuevo: z.boolean(),
  orden: z.number(),
  ventas_count: z.number(),
  published_at: fecha,
  imagenes: z.array(ImagenSchema),
  variantes: z.array(VarianteSchema),
});

export const CategoriaSchema = z.object({
  id: uuid,
  parent_id: uuid.nullable(),
  slug: z.string(),
  nombre: z.string(),
  descripcion: z.string().nullable(),
  imagen_path: z.string().nullable(),
  orden: z.number(),
});

export const GuiaTallesSchema = z.object({
  category_id: uuid,
  titulo: z.string(),
  tabla: z.object({ columnas: z.array(z.string()), filas: z.array(z.array(z.string())) }),
  notas_md: z.string().nullable(),
});

export const ColeccionSchema = z.object({
  id: uuid,
  slug: z.string(),
  nombre: z.string(),
  descripcion: z.string().nullable(),
  imagen_path: z.string().nullable(),
  lanzamiento_at: fecha,
  mostrar_cuenta_regresiva: z.boolean(),
  orden: z.number(),
  productos: z.array(uuid),
});

export const ConjuntoSchema = z.object({
  id: uuid,
  slug: z.string(),
  nombre: z.string(),
  descripcion: z.string().nullable(),
  imagen_path: z.string().nullable(),
  orden: z.number(),
  productos: z.array(uuid),
});

export const PromocionSchema = z.object({
  id: uuid,
  nombre: z.string(),
  tipo: z.enum(['n_por_precio', 'porcentaje']),
  cantidad: z.number().nullable(),
  precio: z.number().nullable(),
  porcentaje: z.number().nullable(),
  hasta: fecha,
  prioridad: z.number(),
  aplica_descuento_metodo: z.boolean(),
  productos: z.array(uuid),
  categorias: z.array(uuid),
  colecciones: z.array(uuid),
});

export const ConfigPublicaSchema = z.object({
  mp_comision_pct: z.number(),
  mp_cuotas_sin_interes_pct: z.number(),
  iva_pct: z.number(),
  cuotas_sin_interes_max: z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(9), z.literal(12)]),
  descuento_transferencia_pct_override: z.number().nullable(),
  descuento_efectivo_pct: z.number().nullable(),
  whatsapp: z.string().nullable(),
  envios: z.record(z.string(), z.unknown()),
  envio_gratis_umbral: z.number().nullable(),
  /** Plazos de reserva (settings): se muestran en el checkout. */
  horas_reserva_transferencia_inicial: z.number().int().positive(),
  horas_reserva_con_comprobante: z.number().int().positive(),
  horas_reserva_efectivo: z.number().int().positive(),
  /** Opcional: los catálogos de demo generados antes de la fase 4 no lo traen (el checkout usa 2 h). */
  horas_reserva_mercadopago: z.number().int().positive().optional(),
  efectivo_metodos_envio: z.array(z.string()),
});

export const CatalogoSchema = z.object({
  generado_at: z.string(),
  config: ConfigPublicaSchema,
  categorias: z.array(CategoriaSchema),
  guias_talles: z.array(GuiaTallesSchema),
  productos: z.array(ProductoSchema),
  relaciones: z.array(
    z.object({ product_id: uuid, related_id: uuid, tipo: z.enum(['completa_el_look', 'tambien_te_puede_gustar']), orden: z.number() }),
  ),
  colecciones: z.array(ColeccionSchema),
  conjuntos: z.array(ConjuntoSchema),
  promociones: z.array(PromocionSchema),
  banners: z.array(
    z.object({
      id: uuid,
      ubicacion: z.enum(['hero', 'secundario', 'promo']),
      imagen_desktop: z.string().nullable(),
      imagen_mobile: z.string().nullable(),
      video_url: z.string().nullable(),
      titulo: z.string().nullable(),
      subtitulo: z.string().nullable(),
      cta_texto: z.string().nullable(),
      cta_url: z.string().nullable(),
    }),
  ),
  anuncios: z.array(z.object({ texto: z.string(), url: z.string().nullable() })),
  looks: z.array(
    z.object({
      id: uuid,
      imagen_path: z.string(),
      titulo: z.string().nullable(),
      hotspots: z.array(z.object({ product_id: uuid, x_pct: z.number(), y_pct: z.number() })),
    }),
  ),
  instagram: z.array(z.object({ imagen_path: z.string(), url: z.string().nullable() })),
  fotos_clientas: z.array(z.object({ imagen_path: z.string(), product_id: uuid.nullable() })),
});

export type Imagen = z.infer<typeof ImagenSchema>;
export type Variante = z.infer<typeof VarianteSchema>;
export type Producto = z.infer<typeof ProductoSchema>;
export type Categoria = z.infer<typeof CategoriaSchema>;
export type GuiaTalles = z.infer<typeof GuiaTallesSchema>;
export type Coleccion = z.infer<typeof ColeccionSchema>;
export type Conjunto = z.infer<typeof ConjuntoSchema>;
export type Promocion = z.infer<typeof PromocionSchema>;
export type ConfigPublica = z.infer<typeof ConfigPublicaSchema>;
export type Catalogo = z.infer<typeof CatalogoSchema>;
