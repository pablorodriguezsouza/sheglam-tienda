/**
 * Contenido del panel (fase 5d): qué secciones hay, qué campos tiene cada una (el formulario del panel se
 * arma con esto) y el Zod del servidor GENERADO de esos mismos campos (una sola fuente; la base vuelve a
 * validar todo, incluidas las reglas entre campos: admin_guardar_contenido en
 * supabase/migrations/20261127000004_admin_contenido.sql). Sin dependencias de Astro ni de Supabase:
 * tests/unit/admin-contenido.test.ts, el servidor y la isla EditorContenido.
 */
import { z } from 'zod';
import { CategoriaAdminSchema } from './productos';

export const SECCIONES_CONTENIDO = [
  'banners',
  'anuncios',
  'looks',
  'instagram',
  'ustedes',
  'guias',
  'colecciones',
  'conjuntos',
  'categorias',
  'relacionados',
  'cupones',
  'promos',
] as const;
export type SeccionContenido = (typeof SECCIONES_CONTENIDO)[number];

export function esSeccionContenido(valor: string | undefined): valor is SeccionContenido {
  return (SECCIONES_CONTENIDO as readonly string[]).includes(valor ?? '');
}

/** Carpeta del bucket "contenido" y proporción de cada imagen (el navegador recorta y comprime). */
export const CARPETAS_CONTENIDO = ['banners', 'looks', 'instagram', 'ustedes', 'colecciones'] as const;
export type CarpetaContenido = (typeof CARPETAS_CONTENIDO)[number];
export const FORMATOS_IMAGEN = { horizontal: { ancho: 16, alto: 9 }, vertical: { ancho: 4, alto: 5 }, cuadrada: { ancho: 1, alto: 1 } } as const;
export type FormatoImagen = keyof typeof FORMATOS_IMAGEN;
export const BUCKET_CONTENIDO = 'contenido';

const UUID_TEXTO = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** Path de una imagen subida desde el panel: '<carpeta>/<uuid>' (sin sufijo de tamaño). */
export const PATH_CONTENIDO = new RegExp(`^(${CARPETAS_CONTENIDO.join('|')})/${UUID_TEXTO}$`);
/** Imagen guardable: subida desde el panel o una ruta del sitio (placeholders), nunca "//otro-sitio". */
export function esImagenContenido(path: string): boolean {
  return PATH_CONTENIDO.test(path) || (/^\/[A-Za-z0-9_-][A-Za-z0-9._/-]{0,199}$/.test(path) && !path.includes('..') && !path.includes('//'));
}
/** Link de un botón o anuncio: ruta de la tienda ("/categoria/tops") o https://… (igual que admin_leer_url). */
export function esLinkValido(url: string): boolean {
  return (url.startsWith('/') && !url.startsWith('//') && !/[\s<>"'\\]/.test(url)) || /^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[^\s<>"'\\]*)?$/.test(url);
}
const FECHA_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;

// ---------------------------------------------------------------------------
// Campos
// ---------------------------------------------------------------------------
interface CampoBase {
  clave: string;
  etiqueta: string;
  ayuda?: string;
  /** Solo se muestra (y se manda) si el campo `clave` tiene uno de esos valores. */
  si?: { clave: string; valores: readonly string[] };
}
export type Campo =
  | (CampoBase & { tipo: 'texto'; max: number; requerido?: boolean; placeholder?: string })
  | (CampoBase & { tipo: 'parrafo'; max: number; requerido?: boolean; filas?: number })
  | (CampoBase & { tipo: 'url' })
  | (CampoBase & { tipo: 'fecha' })
  | (CampoBase & { tipo: 'si_no'; defecto: boolean })
  | (CampoBase & { tipo: 'entero'; min: number; max: number; requerido?: boolean; prefijo?: string })
  | (CampoBase & { tipo: 'decimal'; min: number; max: number; requerido?: boolean; sufijo?: string })
  | (CampoBase & { tipo: 'opciones'; opciones: readonly (readonly [string, string])[]; defecto: string })
  | (CampoBase & { tipo: 'imagen'; formato: FormatoImagen; carpeta: CarpetaContenido; requerido?: boolean })
  | (CampoBase & { tipo: 'producto'; requerido?: boolean })
  | (CampoBase & { tipo: 'productos'; max: number })
  | (CampoBase & { tipo: 'categoria'; requerido?: boolean; soloPrincipales?: boolean; vacio?: string })
  | (CampoBase & { tipo: 'categorias'; max: number })
  | (CampoBase & { tipo: 'colecciones'; max: number })
  | (CampoBase & { tipo: 'hotspots'; imagen: string })
  | (CampoBase & { tipo: 'tabla' });

export interface DefSeccion {
  id: SeccionContenido;
  titulo: string;
  /** "el banner", "la colección": para los textos. */
  singular: string;
  descripcion: string;
  /** Aclaración que se muestra arriba de la lista y del formulario (opcional). */
  nota?: string;
  nuevo: string;
  campos: readonly Campo[];
  orden: boolean;
  activo: boolean;
  vigencia: boolean;
}

const VIGENCIA: readonly Campo[] = [
  { tipo: 'fecha', clave: 'desde', etiqueta: 'Desde', ayuda: 'Vacío = ya mismo.' },
  { tipo: 'fecha', clave: 'hasta', etiqueta: 'Hasta', ayuda: 'Vacío = sin fecha de fin. Pasada esta fecha deja de verse solo.' },
];
const ACTIVO = (ayuda = 'Si lo apagás, deja de verse en la tienda (no se borra).'): Campo => ({
  tipo: 'si_no',
  clave: 'activo',
  etiqueta: 'Activo (se ve en la tienda)',
  defecto: true,
  ayuda,
});
const SLUG: Campo = {
  tipo: 'texto',
  clave: 'slug',
  etiqueta: 'Dirección (opcional)',
  max: 120,
  ayuda: 'Se arma sola con el nombre. Solo minúsculas, números y guiones. Si la cambiás, los links viejos dejan de andar.',
};

export const SECCIONES: Readonly<Record<SeccionContenido, DefSeccion>> = {
  banners: {
    id: 'banners',
    titulo: 'Portada y banners',
    singular: 'el banner',
    descripcion: 'La foto grande de la portada y los banners del inicio y de promos.',
    // La base agrega cada banner nuevo primero en la lista (admin_guardar_contenido).
    nota: 'La portada muestra el primero de la lista que esté activo y marcado como «Portada». Un banner nuevo queda primero, así que se ve enseguida. Para volver a mostrar uno anterior, subilo con «↑ Subir» o desactivá los que tenga arriba.',
    nuevo: 'Nuevo banner',
    orden: true,
    activo: true,
    vigencia: true,
    campos: [
      {
        tipo: 'opciones',
        clave: 'ubicacion',
        etiqueta: 'Dónde se muestra',
        defecto: 'hero',
        opciones: [
          ['hero', 'Portada (la foto grande de arriba)'],
          ['secundario', 'Banner en el medio del inicio'],
          ['promo', 'Arriba de la página de promos'],
        ],
        ayuda: 'La portada muestra el primero activo de la lista. Para cambiarlo, ordenalo con ↑ ↓ en la lista.',
      },
      { tipo: 'imagen', clave: 'imagen_desktop', etiqueta: 'Imagen para computadora', formato: 'horizontal', carpeta: 'banners', requerido: true },
      { tipo: 'imagen', clave: 'imagen_mobile', etiqueta: 'Imagen para celular (opcional)', formato: 'vertical', carpeta: 'banners', ayuda: 'Vertical. Si no subís una, en el celular se usa la de computadora.' },
      { tipo: 'texto', clave: 'titulo', etiqueta: 'Título', max: 80 },
      { tipo: 'texto', clave: 'subtitulo', etiqueta: 'Subtítulo', max: 160 },
      { tipo: 'texto', clave: 'cta_texto', etiqueta: 'Texto del botón', max: 30, placeholder: 'Ver conjuntos', ayuda: 'Botón y link van juntos (o los dos vacíos).' },
      { tipo: 'url', clave: 'cta_url', etiqueta: 'Link del botón', ayuda: 'Una página de la tienda, por ejemplo /categoria/conjuntos.' },
      ...VIGENCIA,
      ACTIVO(),
    ],
  },
  anuncios: {
    id: 'anuncios',
    titulo: 'Barra de anuncios',
    singular: 'el anuncio',
    descripcion: 'Los mensajes cortos que rotan arriba de todo en la tienda.',
    nuevo: 'Nuevo anuncio',
    orden: true,
    activo: true,
    vigencia: true,
    campos: [
      { tipo: 'texto', clave: 'texto', etiqueta: 'Texto', max: 140, requerido: true, placeholder: 'Envíos a todo el país 🚚' },
      { tipo: 'url', clave: 'url', etiqueta: 'Link (opcional)', ayuda: 'Si ponés un link, el anuncio se puede tocar.' },
      ...VIGENCIA,
      ACTIVO(),
    ],
  },
  looks: {
    id: 'looks',
    titulo: 'Shop the look',
    singular: 'el look',
    descripcion: 'Una foto con las prendas marcadas: tocando cada punto se va al producto.',
    nuevo: 'Nuevo look',
    orden: true,
    activo: true,
    vigencia: false,
    campos: [
      { tipo: 'imagen', clave: 'imagen_path', etiqueta: 'Foto del look', formato: 'vertical', carpeta: 'looks', requerido: true },
      { tipo: 'texto', clave: 'titulo', etiqueta: 'Título', max: 80, placeholder: 'Look scrunch bordó' },
      { tipo: 'hotspots', clave: 'hotspots', etiqueta: 'Prendas marcadas', imagen: 'imagen_path', ayuda: 'Elegí el producto y tocá en la foto dónde está (o escribí la posición).' },
      ACTIVO(),
    ],
  },
  instagram: {
    id: 'instagram',
    titulo: 'Grilla de Instagram',
    singular: 'la publicación',
    descripcion: 'Las fotos de la grilla "Seguinos en Instagram" del inicio.',
    nuevo: 'Nueva publicación',
    orden: true,
    activo: true,
    vigencia: false,
    campos: [
      { tipo: 'imagen', clave: 'imagen_path', etiqueta: 'Foto', formato: 'cuadrada', carpeta: 'instagram', requerido: true },
      { tipo: 'url', clave: 'url', etiqueta: 'Link a la publicación (opcional)', ayuda: 'Pegá el link de Instagram. Vacío = el perfil de la tienda.' },
      ACTIVO(),
    ],
  },
  ustedes: {
    id: 'ustedes',
    titulo: 'Ustedes 🤎',
    singular: 'la foto',
    descripcion: 'Fotos de clientas con sus prendas (con el producto, si querés).',
    nuevo: 'Nueva foto',
    orden: true,
    activo: true,
    vigencia: false,
    campos: [
      { tipo: 'imagen', clave: 'imagen_path', etiqueta: 'Foto', formato: 'vertical', carpeta: 'ustedes', requerido: true },
      { tipo: 'producto', clave: 'product_id', etiqueta: 'Producto que tiene puesto (opcional)' },
      ACTIVO(),
    ],
  },
  guias: {
    id: 'guias',
    titulo: 'Guías de talles',
    singular: 'la guía',
    descripcion: 'La tabla de medidas de cada categoría (se ve en la ficha del producto).',
    nuevo: 'Nueva guía',
    orden: false,
    activo: false,
    vigencia: false,
    campos: [
      { tipo: 'categoria', clave: 'category_id', etiqueta: 'Categoría', requerido: true, ayuda: 'Se muestra en los productos de esta categoría y de sus subcategorías.' },
      { tipo: 'texto', clave: 'titulo', etiqueta: 'Título', max: 80, requerido: true, placeholder: 'Guía de talles — Calzas' },
      { tipo: 'tabla', clave: 'tabla', etiqueta: 'Tabla de medidas', ayuda: 'La primera columna suele ser el talle.' },
      { tipo: 'parrafo', clave: 'notas_md', etiqueta: 'Notas (opcional)', max: 2000, filas: 3, ayuda: 'Markdown simple: **negrita**, *itálica*, listas con "- ".' },
    ],
  },
  colecciones: {
    id: 'colecciones',
    titulo: 'Colecciones y drops',
    singular: 'la colección',
    descripcion: 'Grupos de productos con su página; con fecha de lanzamiento y cuenta regresiva.',
    nuevo: 'Nueva colección',
    orden: true,
    activo: true,
    vigencia: false,
    campos: [
      { tipo: 'texto', clave: 'nombre', etiqueta: 'Nombre', max: 80, requerido: true },
      SLUG,
      { tipo: 'parrafo', clave: 'descripcion', etiqueta: 'Descripción', max: 500, filas: 3 },
      { tipo: 'imagen', clave: 'imagen_path', etiqueta: 'Imagen (opcional)', formato: 'horizontal', carpeta: 'colecciones' },
      { tipo: 'fecha', clave: 'lanzamiento_at', etiqueta: 'Fecha de lanzamiento (opcional)', ayuda: 'El inicio muestra el drop con esta fecha.' },
      { tipo: 'si_no', clave: 'mostrar_cuenta_regresiva', etiqueta: 'Mostrar cuenta regresiva hasta el lanzamiento', defecto: false },
      { tipo: 'productos', clave: 'productos', etiqueta: 'Productos (en este orden)', max: 100 },
      ACTIVO(),
    ],
  },
  conjuntos: {
    id: 'conjuntos',
    titulo: 'Conjuntos',
    singular: 'el conjunto',
    descripcion: 'Prendas que se compran juntas (top + calza o short).',
    nuevo: 'Nuevo conjunto',
    orden: true,
    activo: true,
    vigencia: false,
    campos: [
      { tipo: 'texto', clave: 'nombre', etiqueta: 'Nombre', max: 80, requerido: true },
      SLUG,
      { tipo: 'parrafo', clave: 'descripcion', etiqueta: 'Descripción', max: 500, filas: 2 },
      { tipo: 'productos', clave: 'productos', etiqueta: 'Productos que lo forman (2 o más)', max: 10 },
      ACTIVO(),
    ],
  },
  categorias: {
    id: 'categorias',
    titulo: 'Categorías',
    singular: 'la categoría',
    descripcion: 'El menú de la tienda: categorías y subcategorías.',
    nuevo: 'Nueva categoría',
    orden: true,
    activo: true,
    vigencia: false,
    campos: [
      { tipo: 'texto', clave: 'nombre', etiqueta: 'Nombre', max: 80, requerido: true },
      { tipo: 'categoria', clave: 'parent_id', etiqueta: 'Dentro de', soloPrincipales: true, vacio: 'Ninguna (categoría principal)', ayuda: 'Para una subcategoría (por ejemplo Calzas › Largas).' },
      { ...SLUG, ayuda: 'Se arma sola con el nombre. Cambiar el nombre no cambia la dirección (los links siguen andando).' },
      { tipo: 'parrafo', clave: 'descripcion', etiqueta: 'Descripción (opcional)', max: 300, filas: 2 },
      ACTIVO('Si la apagás, desaparece del menú y sus productos no se ven por la categoría.'),
    ],
  },
  relacionados: {
    id: 'relacionados',
    titulo: 'Productos relacionados',
    singular: 'los relacionados',
    descripcion: '"Completá el look" y "También te puede gustar" en la ficha de cada producto.',
    nuevo: 'Elegir producto',
    orden: false,
    activo: false,
    vigencia: false,
    campos: [
      { tipo: 'producto', clave: 'product_id', etiqueta: 'Producto', requerido: true },
      { tipo: 'productos', clave: 'completa_el_look', etiqueta: 'Completá el look', max: 12, ayuda: 'Prendas que combinan (se muestran primero).' },
      { tipo: 'productos', clave: 'tambien_te_puede_gustar', etiqueta: 'También te puede gustar', max: 12, ayuda: 'Si lo dejás vacío, la tienda elige de la misma categoría.' },
    ],
  },
  cupones: {
    id: 'cupones',
    titulo: 'Cupones',
    singular: 'el cupón',
    descripcion: 'Códigos de descuento para el carrito.',
    nuevo: 'Nuevo cupón',
    orden: false,
    activo: true,
    vigencia: true,
    campos: [
      { tipo: 'texto', clave: 'codigo', etiqueta: 'Código', max: 30, requerido: true, placeholder: 'VERANO10', ayuda: '3 a 30 letras sin tildes, números o guiones. No importan mayúsculas.' },
      {
        tipo: 'opciones',
        clave: 'tipo',
        etiqueta: 'Tipo',
        defecto: 'porcentaje',
        opciones: [
          ['porcentaje', 'Porcentaje de descuento'],
          ['monto_fijo', 'Monto fijo en pesos'],
          ['envio_gratis', 'Envío gratis'],
        ],
      },
      { tipo: 'entero', clave: 'valor', etiqueta: 'Porcentaje', min: 1, max: 100, si: { clave: 'tipo', valores: ['porcentaje'] } },
      { tipo: 'entero', clave: 'valor', etiqueta: 'Pesos de descuento', min: 1, max: 10_000_000, prefijo: '$', si: { clave: 'tipo', valores: ['monto_fijo'] } },
      { tipo: 'entero', clave: 'minimo_compra', etiqueta: 'Compra mínima (opcional)', min: 0, max: 10_000_000, prefijo: '$' },
      { tipo: 'entero', clave: 'usos_max', etiqueta: 'Usos máximos (opcional)', min: 1, max: 1_000_000, ayuda: 'Vacío = sin límite. Cuentan los pedidos pagados y los que están esperando el pago.' },
      ...VIGENCIA,
      { tipo: 'si_no', clave: 'combinable_con_promos', etiqueta: 'Se puede usar junto con las promos', defecto: false },
      ACTIVO('Si lo apagás, el código deja de funcionar.'),
    ],
  },
  promos: {
    id: 'promos',
    titulo: 'Promos 2x y %',
    singular: 'la promo',
    descripcion: '"2 tops x $ 1.250" o un % de descuento en productos, categorías o colecciones.',
    nuevo: 'Nueva promo',
    orden: false,
    activo: true,
    vigencia: true,
    campos: [
      { tipo: 'texto', clave: 'nombre', etiqueta: 'Nombre', max: 80, requerido: true, placeholder: '2 tops x $ 1.250' },
      {
        tipo: 'opciones',
        clave: 'tipo',
        etiqueta: 'Tipo',
        defecto: 'n_por_precio',
        opciones: [
          ['n_por_precio', 'Llevá N por $ (2x)'],
          ['porcentaje', 'Porcentaje de descuento'],
        ],
      },
      { tipo: 'entero', clave: 'cantidad', etiqueta: 'Cantidad', min: 2, max: 10, si: { clave: 'tipo', valores: ['n_por_precio'] } },
      { tipo: 'entero', clave: 'precio', etiqueta: 'Precio por esa cantidad', min: 1, max: 10_000_000, prefijo: '$', si: { clave: 'tipo', valores: ['n_por_precio'] } },
      { tipo: 'decimal', clave: 'porcentaje', etiqueta: 'Porcentaje de descuento', min: 0.01, max: 99.99, sufijo: '%', si: { clave: 'tipo', valores: ['porcentaje'] } },
      { tipo: 'productos', clave: 'productos', etiqueta: 'Productos', max: 200 },
      { tipo: 'categorias', clave: 'categorias', etiqueta: 'Categorías', max: 50, ayuda: 'Incluye sus subcategorías.' },
      { tipo: 'colecciones', clave: 'colecciones', etiqueta: 'Colecciones', max: 50 },
      ...VIGENCIA,
      { tipo: 'entero', clave: 'prioridad', etiqueta: 'Prioridad', min: -1000, max: 1000, ayuda: 'Si un producto entra en dos promos, se aplica la de mayor prioridad.' },
      {
        tipo: 'si_no',
        clave: 'aplica_descuento_metodo',
        etiqueta: 'Además se aplica el descuento por transferencia/efectivo',
        defecto: true,
        ayuda: 'Si lo apagás, el precio de la promo es final (no suma el descuento por pagar con transferencia).',
      },
      ACTIVO(),
    ],
  },
};

// ---------------------------------------------------------------------------
// Zod del servidor, generado de los campos
// ---------------------------------------------------------------------------
const Uuid = z.uuid();

function esquemaCampo(campo: Campo): z.ZodType {
  switch (campo.tipo) {
    case 'texto':
    case 'parrafo': {
      const base = z.string().trim().max(campo.max, `«${campo.etiqueta}» puede tener hasta ${String(campo.max)} caracteres.`);
      return campo.requerido ? base.min(1, `Completá «${campo.etiqueta}».`) : base.nullable().optional();
    }
    case 'url':
      return z
        .string()
        .trim()
        .max(300)
        .refine((u) => u === '' || esLinkValido(u), `«${campo.etiqueta}»: poné una dirección de la tienda que empiece con / o un link https://.`)
        .nullable()
        .optional();
    case 'fecha':
      return z.string().regex(FECHA_ISO, `«${campo.etiqueta}» no es una fecha válida.`).nullable().optional();
    case 'si_no':
      return z.boolean().optional();
    case 'entero': {
      const base = z.number().int(`«${campo.etiqueta}» tiene que ser un número entero.`).min(campo.min).max(campo.max);
      return campo.requerido ? base : base.nullable().optional();
    }
    case 'decimal': {
      const base = z
        .number()
        .min(campo.min)
        .max(campo.max)
        .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-7, `«${campo.etiqueta}»: hasta 2 decimales.`);
      return campo.requerido ? base : base.nullable().optional();
    }
    case 'opciones':
      return z.enum(campo.opciones.map(([v]) => v) as [string, ...string[]]);
    case 'imagen': {
      const base = z.string().max(220).refine(esImagenContenido, `«${campo.etiqueta}»: volvé a subir la imagen.`);
      return campo.requerido ? base : base.nullable().optional();
    }
    case 'producto':
    case 'categoria':
      return campo.requerido ? z.uuid({ error: `Elegí «${campo.etiqueta}».` }) : Uuid.nullable().optional();
    case 'productos':
    case 'categorias':
    case 'colecciones':
      return z.array(Uuid).max(campo.max, `«${campo.etiqueta}»: hasta ${String(campo.max)}.`).optional();
    case 'hotspots':
      return z
        .array(z.object({ product_id: Uuid, x_pct: z.number().min(0).max(100), y_pct: z.number().min(0).max(100) }))
        .max(8, 'Un look puede tener hasta 8 productos marcados.')
        .optional();
    case 'tabla':
      return z.object({
        columnas: z.array(z.string().max(30)).min(1, 'La tabla necesita al menos una columna.').max(8, 'Hasta 8 columnas.'),
        filas: z.array(z.array(z.string().max(30))).max(30, 'Hasta 30 filas.'),
      });
  }
}

/** Zod de los datos de una sección (los campos condicionales repetidos, como el valor del cupón, se unen). */
export function esquemaSeccion(seccion: SeccionContenido): z.ZodType<Record<string, unknown>> {
  const forma: Record<string, z.ZodType> = { id: Uuid.optional() };
  for (const campo of SECCIONES[seccion].campos) {
    if (forma[campo.clave] && campo.clave !== 'id') {
      // Mismo campo con otro rango según el tipo (valor del cupón): la base valida el rango que corresponde.
      forma[campo.clave] = z.number().int().min(0).max(10_000_000).nullable().optional();
      continue;
    }
    forma[campo.clave] = campo.si ? esquemaCampo(campo).nullable().optional() : esquemaCampo(campo);
  }
  return z
    .object(forma)
    .refine((d) => typeof d['desde'] !== 'string' || typeof d['hasta'] !== 'string' || Date.parse(d['desde']) < Date.parse(d['hasta']), {
      message: 'La fecha «Hasta» tiene que ser posterior a «Desde».',
      path: ['hasta'],
    }) as unknown as z.ZodType<Record<string, unknown>>;
}

export const MAX_BYTES_CONTENIDO = 64 * 1024;

export const GuardarContenidoEntradaSchema = z.object({
  seccion: z.enum(SECCIONES_CONTENIDO),
  datos: z.record(z.string(), z.unknown()),
});

/** Valida la entrada de "guardar": la sección y sus datos (con el id que generó el navegador). */
export function validarGuardarContenido(entrada: unknown):
  | { ok: true; seccion: SeccionContenido; datos: Record<string, unknown> }
  | { ok: false; mensaje: string } {
  const base = GuardarContenidoEntradaSchema.safeParse(entrada);
  if (!base.success) return { ok: false, mensaje: 'No pudimos leer los datos. Recargá la página.' };
  const { seccion } = base.data;
  const datos = esquemaSeccion(seccion).safeParse(base.data.datos);
  if (!datos.success) return { ok: false, mensaje: datos.error.issues[0]?.message ?? 'Revisá los datos.' };
  const clave = seccion === 'relacionados' ? 'product_id' : 'id';
  if (typeof datos.data[clave] !== 'string') return { ok: false, mensaje: seccion === 'relacionados' ? 'Elegí el producto.' : 'No pudimos leer los datos. Recargá la página.' };
  return { ok: true, seccion, datos: datos.data };
}

export const ACCIONES_CONTENIDO = ['subir', 'bajar', 'activar', 'desactivar', 'borrar'] as const;
export const AccionContenidoEntradaSchema = z.object({
  seccion: z.enum(SECCIONES_CONTENIDO),
  id: Uuid,
  accion: z.enum(ACCIONES_CONTENIDO),
});

// ---------------------------------------------------------------------------
// Salida de las funciones admin_*
// ---------------------------------------------------------------------------
export const ItemListaSchema = z.object({
  id: Uuid,
  titulo: z.string(),
  detalle: z.string().nullable(),
  imagen: z.string().nullable(),
  activo: z.boolean().nullable(),
  desde: z.string().nullable(),
  hasta: z.string().nullable(),
  orden: z.number().int().nullable(),
});
export type ItemLista = z.infer<typeof ItemListaSchema>;

export const OpcionesContenidoSchema = z.object({
  productos: z.array(z.object({ id: Uuid, nombre: z.string(), estado: z.string(), imagen: z.string().nullable() })),
  categorias: z.array(CategoriaAdminSchema),
  colecciones: z.array(z.object({ id: Uuid, nombre: z.string() })),
});
export type OpcionesContenido = z.infer<typeof OpcionesContenidoSchema>;

export const ContenidoListaSchema = z.object({ seccion: z.string(), items: z.array(ItemListaSchema), opciones: OpcionesContenidoSchema });
export const ContenidoItemSchema = z.object({
  seccion: z.string(),
  item: z.record(z.string(), z.unknown()).nullable(),
  opciones: OpcionesContenidoSchema,
});
export const ResumenContenidoSchema = z.record(z.string(), z.number().int());
export const GuardadoContenidoSchema = z.object({ ok: z.literal(true), id: Uuid, creado: z.boolean(), archivos_borrar: z.array(z.string()) });
export const BorradoContenidoSchema = z.object({ ok: z.literal(true), archivos_borrar: z.array(z.string()) });

// ---------------------------------------------------------------------------
// Vigencia y avisos
// ---------------------------------------------------------------------------
export type EstadoVigencia = 'siempre' | 'vigente' | 'programado' | 'vencido';
export function estadoVigencia(desde: string | null, hasta: string | null, ahora: Date): EstadoVigencia {
  if (desde && Date.parse(desde) > ahora.getTime()) return 'programado';
  if (hasta && Date.parse(hasta) <= ahora.getTime()) return 'vencido';
  return desde || hasta ? 'vigente' : 'siempre';
}

/** Error de admin_borrar_contenido (22023, texto de la base) → aviso conocido de la lista. */
export function avisoDeErrorContenido(mensaje: string): string {
  if (/tiene \d+ producto/.test(mensaje)) return 'contenido-con-productos';
  if (/subcategorías/.test(mensaje)) return 'contenido-con-hijas';
  if (/una promo se aplica/.test(mensaje)) return 'contenido-en-promo';
  if (/cupón ya se usó/.test(mensaje)) return 'cupon-usado';
  if (/ya no existe/.test(mensaje)) return 'contenido-no-existe';
  return 'contenido-error';
}

/** Pasa un valor de <input type="datetime-local"> (hora del navegador) a ISO, o null si está vacío. */
export function fechaLocalAIso(valor: string): string | null {
  if (!valor) return null;
  const fecha = new Date(valor);
  return Number.isNaN(fecha.getTime()) ? null : fecha.toISOString();
}

/** ISO → valor de <input type="datetime-local"> en la hora del navegador ('' si no hay). */
export function isoAFechaLocal(iso: string | null | undefined): string {
  if (!iso) return '';
  const f = new Date(iso);
  if (Number.isNaN(f.getTime())) return '';
  const dos = (n: number) => String(n).padStart(2, '0');
  return `${String(f.getFullYear())}-${dos(f.getMonth() + 1)}-${dos(f.getDate())}T${dos(f.getHours())}:${dos(f.getMinutes())}`;
}
