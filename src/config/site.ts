/**
 * Datos del sitio que no dependen de la base.
 * Los marcados con TODO se reemplazan con los datos reales de la marca
 * (y los editables pasan a `settings` en el panel admin, fase 5).
 */
export const site = {
  nombre: 'SHE GLAM',
  descripcion: 'Tu ropa deportiva favorita ⭐ Conjuntos, tops, calzas, shorts y chaquetas. Envíos a todo Uruguay.',
  locale: 'es-UY',
  instagram: 'https://www.instagram.com/sheglam.uy/',
  // TODO(marca): número real, formato internacional sin "+" ni espacios (ej. 59899123456). En producción,
  // con este número de ejemplo los endpoints de pedidos responden 503 (errorWhatsappTienda, B7).
  // TODO(fase 5): unificar con settings.whatsapp.
  whatsapp: '59800000000',
  // TODO(marca): email de atención.
  email: 'hola@sheglam.uy',
  // TODO(marca): horario de atención.
  horarioAtencion: 'Lunes a viernes de 10 a 19 h',
} as const;

export interface ItemMenu {
  nombre: string;
  href: string;
  hijos?: readonly ItemMenu[];
}

/** Menú principal. En la fase 2 se arma desde `categories`; esto es el fallback. */
export const menuPrincipal: readonly ItemMenu[] = [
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

/** Barra de anuncios por defecto (en la fase 6 sale de `announcements`). */
export const anunciosPorDefecto: readonly { texto: string; href?: string }[] = [
  { texto: 'Envíos a todo el país 🚚', href: '/envios' },
  { texto: '10% off pagando con transferencia o efectivo 🤎' },
  { texto: 'Retiros en Salinas · Entregas en Montevideo' },
];

export const enlacesFooter = {
  ayuda: [
    { nombre: 'Envíos y entregas', href: '/envios' },
    { nombre: 'Cambios y devoluciones', href: '/cambios-y-devoluciones' },
    { nombre: 'Preguntas frecuentes', href: '/preguntas-frecuentes' },
    { nombre: 'Seguí tu pedido', href: '/seguimiento' },
  ],
  marca: [
    { nombre: 'Sobre nosotras', href: '/sobre-nosotras' },
    { nombre: 'Contacto', href: '/contacto' },
  ],
  legal: [
    { nombre: 'Términos y condiciones', href: '/terminos-y-condiciones' },
    { nombre: 'Privacidad', href: '/privacidad' },
  ],
} as const;

export function urlWhatsApp(mensaje?: string): string {
  const base = `https://wa.me/${site.whatsapp}`;
  return mensaje ? `${base}?text=${encodeURIComponent(mensaje)}` : base;
}
