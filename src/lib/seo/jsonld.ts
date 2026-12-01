/**
 * Datos estructurados (schema.org en JSON-LD): Product con su oferta, Organization y WebSite (con el buscador)
 * para la home, y BreadcrumbList para las migas. Funciones puras: las páginas les pasan URLs ya absolutas.
 */
import type { Producto } from '../catalogo/tipos';

export type JsonLd = Record<string, unknown>;

const CONTEXTO = 'https://schema.org';

/**
 * JSON para un <script type="application/ld+json">: escapa `<` (nadie puede cerrar el script con un
 * "</script>" en un nombre o una descripción), `>` y `&`.
 */
export function serializarJsonLd(datos: JsonLd): string {
  return JSON.stringify(datos)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026');
}

export interface DatosProducto {
  producto: Pick<Producto, 'nombre' | 'slug' | 'precio_lista' | 'variantes'>;
  /** Texto plano (sin markdown). */
  descripcion: string;
  /** URL absoluta de la ficha (la canónica). */
  url: string;
  /** URLs absolutas de las fotos (las primeras). */
  imagenes: readonly string[];
  agotado: boolean;
  marca: string;
  categoria?: string | null | undefined;
}

/**
 * Product con una Offer: el precio es el de lista (el que se ve en la ficha y se paga con Mercado Pago; los
 * descuentos por transferencia o efectivo dependen del medio de pago, no son otra oferta), en pesos uruguayos.
 */
export function jsonLdProducto({ producto, descripcion, url, imagenes, agotado, marca, categoria }: DatosProducto): JsonLd {
  const unicaVariante = producto.variantes.length === 1 ? producto.variantes[0] : undefined;
  return {
    '@context': CONTEXTO,
    '@type': 'Product',
    name: producto.nombre,
    description: descripcion,
    url,
    ...(imagenes.length > 0 ? { image: [...imagenes] } : {}),
    ...(unicaVariante ? { sku: unicaVariante.sku } : {}),
    ...(categoria ? { category: categoria } : {}),
    brand: { '@type': 'Brand', name: marca },
    offers: {
      '@type': 'Offer',
      url,
      price: producto.precio_lista.toFixed(2),
      priceCurrency: 'UYU',
      availability: agotado ? 'https://schema.org/OutOfStock' : 'https://schema.org/InStock',
      itemCondition: 'https://schema.org/NewCondition',
      seller: { '@type': 'Organization', name: marca },
    },
  };
}

export interface DatosOrganizacion {
  nombre: string;
  /** URL absoluta de la home. */
  url: string;
  /** URL absoluta del logo (PNG cuadrado). */
  logo: string;
  redes: readonly string[];
}

export function jsonLdOrganizacion({ nombre, url, logo, redes }: DatosOrganizacion): JsonLd {
  return {
    '@context': CONTEXTO,
    '@type': 'Organization',
    name: nombre,
    url,
    logo,
    ...(redes.length > 0 ? { sameAs: [...redes] } : {}),
  };
}

/** WebSite con SearchAction: el cuadro de búsqueda apunta a /buscar?q=. */
export function jsonLdSitioWeb({ nombre, url, idioma }: { nombre: string; url: string; idioma: string }): JsonLd {
  const buscar = new URL('/buscar', url);
  return {
    '@context': CONTEXTO,
    '@type': 'WebSite',
    name: nombre,
    url,
    inLanguage: idioma,
    potentialAction: {
      '@type': 'SearchAction',
      target: { '@type': 'EntryPoint', urlTemplate: `${buscar.href}?q={search_term_string}` },
      'query-input': 'required name=search_term_string',
    },
  };
}

/** BreadcrumbList: el último ítem (la página actual) puede ir sin URL. */
export function jsonLdMigas(items: readonly { nombre: string; url?: string | undefined }[]): JsonLd {
  return {
    '@context': CONTEXTO,
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      name: item.nombre,
      ...(item.url ? { item: item.url } : {}),
    })),
  };
}
