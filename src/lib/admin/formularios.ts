/**
 * Formularios del acceso al panel (login, recuperar, contraseña nueva): esquemas Zod y mensajes. Sin
 * dependencias de Astro (tests/unit/admin-acceso.test.ts).
 */
import { z } from 'zod';

/** Tope de bytes de cualquiera de estos formularios (leerFormulario corta antes de parsear). */
export const MAX_BYTES_FORMULARIO_ADMIN = 4 * 1024;

/** Contraseña de la admin: mínimo 12 (como create-admin). Máximo 72 bytes: el límite de bcrypt en Supabase Auth. */
export const MIN_CONTRASENA = 12;
export const MAX_BYTES_CONTRASENA = 72;

/** Mensaje genérico de login fallido: no dice si el email existe ni si la contraseña era la que fallaba. */
export const MENSAJE_LOGIN_INVALIDO = 'Email o contraseña incorrectos';
/** Siempre lo mismo al pedir el link, exista o no el email. */
export const MENSAJE_RECUPERAR =
  'Si ese email es de una cuenta del panel, te mandamos un link para elegir una contraseña nueva. Revisá tu correo (y la carpeta de spam). El link vence en una hora.';
export const MENSAJE_LINK_VENCIDO = 'El link para cambiar la contraseña venció o ya se usó. Pedí uno nuevo.';
export const MENSAJE_NO_DISPONIBLE = 'No pudimos conectarnos ahora. Probá de nuevo en un rato.';

export function mensajeEsperaAdmin(reintentarEnSegundos: number): string {
  const minutos = Math.max(1, Math.ceil(reintentarEnSegundos / 60));
  return `Hiciste muchos intentos seguidos. Esperá ${String(minutos)} min y probá de nuevo.`;
}

const Email = z.string().trim().toLowerCase().min(3).max(254).regex(/^[^\s@]+@[^\s@]+$/);

export const LoginSchema = z.object({
  email: Email,
  password: z.string().min(1).max(200),
});

export const RecuperarSchema = z.object({ email: Email });

/** token_hash del email de Supabase Auth (TokenHash de la plantilla; 'pkce_…' si se pidió con PKCE). */
export const TOKEN_HASH = /^(pkce_)?[0-9a-f]{20,128}$/i;

export const NuevaContrasenaSchema = z
  .object({
    token_hash: z.string().regex(TOKEN_HASH),
    password: z
      .string()
      .min(MIN_CONTRASENA, `La contraseña tiene que tener al menos ${String(MIN_CONTRASENA)} caracteres.`)
      .refine((p) => new TextEncoder().encode(p).length <= MAX_BYTES_CONTRASENA, 'La contraseña es demasiado larga.'),
    confirmacion: z.string(),
  })
  .refine((d) => d.password === d.confirmacion, { message: 'Las dos contraseñas no coinciden.', path: ['confirmacion'] });

/** Los campos de texto del formulario (los archivos se ignoran). */
export function camposDe(formulario: FormData): Record<string, string> {
  const campos: Record<string, string> = {};
  formulario.forEach((valor, clave) => {
    if (typeof valor === 'string') campos[clave] = valor;
  });
  return campos;
}

/** Primer mensaje de error de un safeParse fallido (para mostrarlo arriba del formulario). */
export function primerError(error: z.ZodError): string {
  return error.issues[0]?.message ?? 'Revisá los datos.';
}

// ---------------------------------------------------------------------------
// Avisos (toasts) después de un redirect: ?aviso=<código>. Solo códigos conocidos: nunca se muestra texto
// que venga en la URL.
// ---------------------------------------------------------------------------
export type TipoAviso = 'exito' | 'error' | 'info';
export interface Aviso {
  tipo: TipoAviso;
  texto: string;
}

export const AVISOS: Readonly<Record<string, Aviso>> = {
  'sesion-cerrada': { tipo: 'exito', texto: 'Cerraste la sesión.' },
  'contrasena-cambiada': { tipo: 'exito', texto: 'Listo: cambiaste tu contraseña. Cerramos las sesiones abiertas en otros dispositivos.' },
  'contrasena-igual': { tipo: 'info', texto: 'Esa ya era tu contraseña: no cambió nada.' },
  'producto-duplicado': { tipo: 'exito', texto: 'Listo: esta es la copia, en borrador y con stock 0. Revisala antes de publicarla.' },
  'productos-actualizados': { tipo: 'exito', texto: 'Listo: actualizamos los productos elegidos.' },
  'producto-archivado': { tipo: 'exito', texto: 'Archivaste el producto: ya no se ve en la tienda.' },
  // Pedidos (5c): src/lib/admin/pedidos.ts → avisoDeCambio
  'pedido-pagado': { tipo: 'exito', texto: 'Listo: el pedido quedó pagado y pasa a «Para preparar». El stock ya se descontó.' },
  'pedido-preparando': { tipo: 'exito', texto: 'Listo: el pedido está en preparación.' },
  'pedido-enviado': { tipo: 'exito', texto: 'Listo: el pedido quedó enviado. Avisale a la clienta por WhatsApp.' },
  'pedido-entregado': { tipo: 'exito', texto: 'Listo: el pedido quedó entregado.' },
  'pedido-cancelado': { tipo: 'exito', texto: 'Cancelaste el pedido: las prendas vuelven a estar disponibles.' },
  'pedido-cancelado-reembolsar': {
    tipo: 'info',
    texto: 'Cancelaste el pedido y las prendas volvieron al stock. Acordate de devolver la plata: el pedido queda «para revisar» hasta que lo marques como revisado.',
  },
  'pedido-reactivado': { tipo: 'exito', texto: 'Listo: el pedido se reactivó y volvió a reservar el stock. Cuando cobres, marcalo como pagado.' },
  'pedido-reactivado-pagado': { tipo: 'exito', texto: 'Listo: el pedido se reactivó y quedó pagado («Para preparar»).' },
  'pedido-sin-cambios': { tipo: 'info', texto: 'El pedido ya estaba así: no cambió nada.' },
  'pedido-no-encontrado': { tipo: 'error', texto: 'No encontramos ese pedido.' },
  'pedido-cambio': { tipo: 'error', texto: 'El pedido cambió mientras tanto (otra pestaña o algo automático). Fijate cómo quedó y probá de nuevo.' },
  'pedido-transicion': { tipo: 'error', texto: 'Ese cambio no se puede hacer desde el estado en que está el pedido.' },
  'pedido-mercadopago': { tipo: 'error', texto: 'Los pagos con Mercado Pago se confirman solos cuando Mercado Pago avisa: no se marcan a mano.' },
  'pedido-falta-nota': { tipo: 'error', texto: 'Para cancelar un pedido que ya se pagó, escribí por qué.' },
  'pedido-no-reactivable': { tipo: 'error', texto: 'Este pedido no se puede reactivar: solo los que vencieron (o un pago tardío de Mercado Pago).' },
  'pedido-sin-stock': { tipo: 'error', texto: 'No hay stock para reactivarlo. Fijate en los productos qué falta (si una variante está archivada, volvé a cargarla).' },
  'pedido-error': { tipo: 'error', texto: 'No pudimos hacerlo ahora. Probá de nuevo en un rato.' },
  'datos-invalidos': { tipo: 'error', texto: 'Revisá los datos: algo no es válido.' },
  'nota-guardada': { tipo: 'exito', texto: 'Guardamos la nota interna.' },
  'pedido-revisado': { tipo: 'exito', texto: 'Listo: el pedido ya no está «para revisar».' },
  'comprobantes-limpiados': { tipo: 'exito', texto: 'Listo: borramos los comprobantes de los pedidos cancelados hace más de 30 días.' },
  'comprobantes-nada': { tipo: 'info', texto: 'No había comprobantes viejos para borrar.' },
  'comprobantes-pendientes': { tipo: 'error', texto: 'Algunos comprobantes no se pudieron borrar todavía. Probá de nuevo en un rato (quedan anotados).' },
  'comprobante-no-encontrado': { tipo: 'error', texto: 'No encontramos ese comprobante.' },
  // Contenido (5d): src/lib/admin/contenido.ts → avisoDeErrorContenido
  'contenido-guardado': { tipo: 'exito', texto: 'Listo: guardamos los cambios. En la tienda se ven enseguida (o en medio minuto).' },
  'contenido-borrado': { tipo: 'exito', texto: 'Listo: lo borramos.' },
  'contenido-movido': { tipo: 'exito', texto: 'Listo: cambiamos el orden.' },
  'contenido-sin-mover': { tipo: 'info', texto: 'Ya estaba en esa punta de la lista.' },
  'contenido-activado': { tipo: 'exito', texto: 'Listo: ahora se ve en la tienda (si está dentro de sus fechas).' },
  'contenido-desactivado': { tipo: 'exito', texto: 'Listo: ya no se ve en la tienda (no se borró).' },
  'contenido-con-productos': { tipo: 'error', texto: 'No se puede borrar una categoría con productos: pasalos a otra categoría o desactivala.' },
  'contenido-con-hijas': { tipo: 'error', texto: 'No se puede borrar: tiene subcategorías. Borralas o movelas primero.' },
  'contenido-en-promo': { tipo: 'error', texto: 'No se puede borrar: una promo la usa. Sacala de la promo primero.' },
  'cupon-usado': { tipo: 'error', texto: 'Ese cupón ya se usó en pedidos: desactivalo en lugar de borrarlo (así queda el historial).' },
  'contenido-no-existe': { tipo: 'error', texto: 'Eso ya no existe (¿lo borraste en otra pestaña?).' },
  'contenido-error': { tipo: 'error', texto: 'No pudimos hacerlo ahora. Probá de nuevo en un rato.' },
  // Configuración (5d)
  'config-guardada': { tipo: 'exito', texto: 'Listo: guardamos la configuración. La tienda la usa enseguida (en producción, en menos de medio minuto).' },
  'config-sin-cambios': { tipo: 'info', texto: 'No había cambios para guardar.' },
  'precios-recalculados': { tipo: 'exito', texto: 'Listo: guardamos las comisiones y los precios de lista nuevos.' },
  // Clientas (6b)
  'suscriptora-baja': { tipo: 'exito', texto: 'Listo: la diste de baja. No le van a llegar más emails de la newsletter.' },
  'suscriptora-sin-cambios': { tipo: 'info', texto: 'Ya estaba dada de baja: no cambió nada.' },
  'clientas-ajustes-guardados': { tipo: 'exito', texto: 'Listo: guardamos los topes de emails y avisos.' },
  'clientas-version': { tipo: 'error', texto: 'La configuración cambió mientras tanto (otra pestaña). Fijate los valores y guardá de nuevo.' },
  'clientas-error': { tipo: 'error', texto: 'No pudimos hacerlo ahora. Probá de nuevo en un rato.' },
  // Temas: src/lib/temas/admin.ts
  'tema-activado': { tipo: 'exito', texto: 'Listo: activaste el tema. En la tienda se ve en menos de medio minuto.' },
  'tema-normal': { tipo: 'exito', texto: 'Listo: la tienda vuelve al diseño normal (en menos de medio minuto).' },
  'tema-automatico': { tipo: 'exito', texto: 'Listo: ahora los temas se prenden y se apagan solos según sus fechas.' },
  'tema-sin-cambios': { tipo: 'info', texto: 'Ya estaba así: no cambió nada.' },
  'tema-fechas-guardadas': { tipo: 'exito', texto: 'Guardamos las fechas: el tema se prende y se apaga solo.' },
  'tema-fechas-guardadas-sin-auto': { tipo: 'info', texto: 'Guardamos las fechas, pero ahora no se aplican: tocá «Automático según fechas».' },
  'tema-fechas-pasadas': { tipo: 'info', texto: 'Guardamos las fechas, pero ya pasaron: con esas fechas el tema no se va a prender.' },
  'tema-fechas-quitadas': { tipo: 'exito', texto: 'Listo: le sacamos las fechas a ese tema.' },
  'tema-fechas-pisadas': { tipo: 'error', texto: 'No guardamos las fechas: se pisan con las de otro tema.' },
  'tema-fechas-incompletas': { tipo: 'error', texto: 'Completá la fecha de inicio y la de fin.' },
  'tema-fechas-orden': { tipo: 'error', texto: 'La fecha de fin no puede ser anterior a la de inicio.' },
  'tema-fechas-invalidas': { tipo: 'error', texto: 'Revisá las fechas: alguna no es válida.' },
  'tema-frases-guardadas': { tipo: 'exito', texto: 'Listo: guardamos las frases. En la tienda se ven en menos de medio minuto.' },
  'tema-frases-restauradas': { tipo: 'exito', texto: 'Listo: volvimos a las frases originales.' },
  'tema-frases-invalidas': { tipo: 'error', texto: 'No guardamos: alguna frase es demasiado larga.' },
  'temas-sin-base': { tipo: 'error', texto: 'Falta actualizar la base de datos para usar los temas. Avisale a quien te armó la tienda.' },
  'temas-error': { tipo: 'error', texto: 'No pudimos hacerlo ahora. Probá de nuevo en un rato.' },
};

export function avisoDe(codigo: string | null | undefined): Aviso | undefined {
  return codigo && Object.hasOwn(AVISOS, codigo) ? AVISOS[codigo] : undefined;
}
