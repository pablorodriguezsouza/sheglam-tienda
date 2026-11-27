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
};

export function avisoDe(codigo: string | null | undefined): Aviso | undefined {
  return codigo && Object.hasOwn(AVISOS, codigo) ? AVISOS[codigo] : undefined;
}
