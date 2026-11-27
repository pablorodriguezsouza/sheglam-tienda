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
};

export function avisoDe(codigo: string | null | undefined): Aviso | undefined {
  return codigo && Object.hasOwn(AVISOS, codigo) ? AVISOS[codigo] : undefined;
}
