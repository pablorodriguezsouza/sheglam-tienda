/**
 * Datos del sitio que no dependen de la base.
 * Los marcados con TODO se reemplazan con los datos reales de la marca
 * (y los editables pasan a `settings` en el panel admin, fase 5).
 */
export const site = {
  nombre: 'SHE GLAM',
  descripcion: 'Tu ropa deportiva favorita ⭐ Conjuntos, tops, calzas, shorts y chaquetas.',
  locale: 'es-UY',
  instagram: 'https://www.instagram.com/sheglam.uy/',
  // Solo RESPALDO DE DESARROLLO: el WhatsApp de la tienda es settings.whatsapp (panel → Configuración;
  // src/lib/whatsapp.ts). En producción este número no se usa nunca.
  whatsapp: '59800000000',
} as const;

export interface ItemMenu {
  nombre: string;
  href: string;
  hijos?: readonly ItemMenu[];
}

/** Menú principal. En la fase 2 se arma desde `categories`; esto es el fallback. */
export const menuPrincipal: readonly ItemMenu[] = [
  { nombre: 'Ver todo', href: '/productos' },
  { nombre: 'Conjuntos', href: '/categoria/conjuntos' },
  { nombre: 'Tops', href: '/categoria/tops' },
  {
    nombre: 'Calzas',
    href: '/categoria/calzas',
    hijos: [
      { nombre: 'Largas', href: '/categoria/calzas/largas' },
      { nombre: 'Capri', href: '/categoria/calzas/capri' },
    ],
  },
  { nombre: 'Shorts', href: '/categoria/shorts' },
  { nombre: 'Chaquetas', href: '/categoria/chaquetas' },
  { nombre: 'Enterizos', href: '/categoria/enterizos' },
  { nombre: 'Promo 💘', href: '/promo' },
];

/**
 * Anuncio de respaldo si no se puede leer el catálogo (no promete nada). Con catálogo y sin anuncios cargados
 * salen de la configuración (anunciosRespaldo, src/lib/envios.ts).
 */
export const anunciosPorDefecto: readonly { texto: string; href?: string }[] = [{ texto: 'Tu ropa deportiva favorita ⭐' }];

export const enlacesFooter = {
  ayuda: [
    { nombre: 'Envíos y entregas', href: '/envios' },
    { nombre: 'Cambios y devoluciones', href: '/cambios-y-devoluciones' },
    { nombre: 'Preguntas frecuentes', href: '/preguntas-frecuentes' },
    // /seguimiento: número de pedido + email (fase 6b). El link del email del pedido sigue andando.
    { nombre: 'Seguí tu pedido', href: '/seguimiento' },
  ],
  marca: [
    { nombre: 'Sobre SHEGLAM', href: '/sobre-nosotras' },
    { nombre: 'Contacto', href: '/contacto' },
  ],
  legal: [
    { nombre: 'Términos y condiciones', href: '/terminos-y-condiciones' },
    { nombre: 'Privacidad', href: '/privacidad' },
  ],
} as const;
