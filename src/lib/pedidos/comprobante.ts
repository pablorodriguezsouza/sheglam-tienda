/**
 * Comprobante de transferencia: POST /pedido/[numero]/comprobante (multipart: "archivo"; el token va en
 * la cookie sg_pedido_<numero> o, si no, en el campo "token").
 *
 * - Rate limit por IP ANTES de leer el archivo, SOLO de la conexión individual (/64 o /32: M1 / B6): ni un
 *   POST sin token ni un token válido reutilizado pueden bloquear a su red (no hay niveles amplios). Por
 *   pedido ya hay topes propios: 3 comprobantes y el presupuesto de bytes (abajo).
 * - El cuerpo se lee con tope (5 MB + margen) sin confiar en Content-Length.
 * - El tipo se decide por los MAGIC BYTES del contenido (JPEG, PNG, WebP o PDF), nunca por la
 *   extensión ni por el Content-Type que manda el navegador (los dos los controla quien sube).
 * - El nombre del archivo lo arma el servidor: pedidos/<numero>/<uuid>.<ext> (nada de la clienta).
 * - Solo pedidos por transferencia pendientes de pago, con el token correcto, hasta 3 comprobantes.
 * - "Reemplazar" NO borra el anterior: se conservan los 3 (la admin puede revisarlos todos) y el vigente
 *   es el último. Si la base responde que NO lo registró (cambió el pedido en el medio, límite) se borra el
 *   recién subido. Si la llamada falla sin respuesta (timeout, red) NO se borra: pudo quedar registrado, y
 *   un huérfano es mejor que un pedido que apunta a un comprobante que ya no existe.
 * - Solo la PRIMERA subida extiende la reserva (settings.horas_reserva_con_comprobante desde la subida, con
 *   techo: ver registrar_comprobante); los reemplazos no la tocan. La respuesta trae el vencimiento.
 * - Presupuesto de bytes por conexión individual (/64 o /32): MAX_BYTES_COMPROBANTES_DIA por día. Con el
 *   pedido ya identificado por su token, se MIRA (un SELECT, sin escribir) antes de leer el cuerpo (si ya no
 *   queda nada, ni se lee) y antes de subir (si el archivo no entra, no se sube). Se DESCUENTA dentro de
 *   registrar_comprobante, atómico bajo el lock del pedido: si el registro responde ok:false (otra subida
 *   simultánea se llevó el último lugar, o los bytes ya no entran) no se descuenta nada y se borra lo subido.
 * - Si está settings.email_avisos_admin, cada comprobante registrado le avisa a la admin (src/lib/pedidos/
 *   avisos.ts: sin texto de la clienta y con presupuesto por hora).
 */
import { MAX_COMPROBANTES, type ComprobanteRespuesta, type PedidoCliente } from '../checkout/contrato';
import {
  LIMITES_IP,
  MAX_BYTES_COMPROBANTES_DIA,
  MENSAJE_PRESUPUESTO_BYTES,
  mensajeMuchosIntentos,
} from '../checkout/limites';
import type { EnviadorEmail } from '../email/resend';
import { parsearNumeroPedido } from '../formato/numeroPedido';
import { avisarComprobanteSubido } from './avisos';
import { WHATSAPP_RESPALDO } from './http';
import type { RepositorioPedidos, ResultadoRegistrarComprobante } from './repositorio';
import {
  TOKEN_VALIDO,
  claveTasaIndividual,
  clavesServidor,
  describirError,
  limitesPorIp,
  sha256Hex,
  type ClavesServidor,
} from './seguridad';

export const MAX_COMPROBANTE_BYTES = 5 * 1024 * 1024;
/** Tope del cuerpo multipart entero: el archivo + margen para los bordes y el resto de los campos. */
export const MAX_CUERPO_COMPROBANTE = MAX_COMPROBANTE_BYTES + 64 * 1024;

export interface TipoArchivo {
  ext: 'jpg' | 'png' | 'webp' | 'pdf';
  contentType: 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf';
}

function empiezaCon(bytes: Uint8Array, firma: readonly number[], desde = 0): boolean {
  return bytes.length >= desde + firma.length && firma.every((b, i) => bytes[desde + i] === b);
}

const ascii = (texto: string) => Array.from(texto, (c) => c.charCodeAt(0));

/** Tipo real del archivo según su contenido, o null si no es uno de los permitidos. */
export function detectarTipoArchivo(bytes: Uint8Array): TipoArchivo | null {
  if (empiezaCon(bytes, [0xff, 0xd8, 0xff])) return { ext: 'jpg', contentType: 'image/jpeg' };
  if (empiezaCon(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return { ext: 'png', contentType: 'image/png' };
  if (empiezaCon(bytes, ascii('RIFF')) && empiezaCon(bytes, ascii('WEBP'), 8))
    return { ext: 'webp', contentType: 'image/webp' };
  if (empiezaCon(bytes, ascii('%PDF-'))) return { ext: 'pdf', contentType: 'application/pdf' };
  return null;
}

export interface RespuestaComprobante {
  status: number;
  cuerpo: ComprobanteRespuesta;
}

export type LecturaFormulario = { ok: true; formulario: FormData } | { ok: false; status: 400 | 413 };

export interface EntradaComprobante {
  /** Número del pedido tal como viene en la URL ('SG-000123'). */
  numero: string;
  /** Token de la cookie sg_pedido_<numero>, si vino. */
  tokenCookie?: string | null | undefined;
  /** Lee el multipart (acotado). Se llama recién después del rate limit y de validar lo que se pueda. */
  leerFormulario: () => Promise<LecturaFormulario>;
}

export interface DepsComprobante {
  repo: RepositorioPedidos;
  /** Secreto del servidor (para las claves HMAC del rate limit). */
  secreto: string;
  /** IP de la clienta; si no está (tests), no hay rate limit ni presupuesto de bytes. */
  ip?: string | undefined;
  /** Para el aviso a la admin (si además está settings.email_avisos_admin). */
  email?: EnviadorEmail | null | undefined;
  /** Origen absoluto del sitio (link al panel en el aviso). */
  origen?: string | undefined;
  /** Link de WhatsApp de la tienda (settings) para los 429; si falta, el respaldo de desarrollo. */
  whatsapp?: string | undefined;
  /** ctx.waitUntil (el aviso sigue después de responder). */
  enSegundoPlano?: ((tarea: Promise<unknown>) => void) | undefined;
}

const rechazo = (status: number, motivo: string): RespuestaComprobante => ({ status, cuerpo: { ok: false, motivo } });
/** Todo 429 trae el link de WhatsApp de la tienda (la clienta nunca queda sin salida). */
const limite = (motivo: string, whatsapp = WHATSAPP_RESPALDO): RespuestaComprobante => ({ status: 429, cuerpo: { ok: false, motivo, whatsapp } });

const NO_ENCONTRADO = rechazo(404, 'No encontramos el pedido. Abrí el link que te dimos al confirmar la compra.');
const YA_NO_NECESITA = rechazo(409, 'Este pedido ya no necesita comprobante');
const SIN_LUGAR = rechazo(
  409,
  `Ya subiste ${String(MAX_COMPROBANTES)} comprobantes para este pedido. Si necesitás cambiarlo, mandalo por WhatsApp 🤎`,
);
const MUY_GRANDE = rechazo(413, 'El archivo pesa más de 5 MB. Probá con una captura de pantalla.');
const ERROR_SUBIDA = rechazo(500, 'No pudimos subir el comprobante. Probá de nuevo o mandalo por WhatsApp.');

/** Por qué este pedido no admite (más) comprobantes, o null si sí. */
function noAdmite(pedido: PedidoCliente): RespuestaComprobante | null {
  if (pedido.metodoPago !== 'transferencia' || pedido.estado !== 'pendiente_pago') return YA_NO_NECESITA;
  if (pedido.comprobantesRestantes <= 0) return SIN_LUGAR;
  return null;
}

/** Borra de Storage sin hacer fallar la respuesta (un huérfano es mejor que un error a la clienta). */
async function borrarSinFallar(repo: RepositorioPedidos, path: string): Promise<void> {
  try {
    await repo.borrarComprobante(path);
  } catch (error) {
    console.error(`comprobante: no se pudo borrar un archivo de Storage (${describirError(error)})`);
  }
}

export async function procesarComprobante(
  entrada: EntradaComprobante,
  deps: DepsComprobante,
): Promise<RespuestaComprobante> {
  const { repo } = deps;
  try {
    // 1) Rate limit de la conexión individual (antes de leer nada del cuerpo).
    /** Claves HMAC (solo con IP; sin IP, en tests, no hay rate limit ni presupuesto de bytes). */
    let claves: ClavesServidor | null = null;
    if (deps.ip !== undefined) {
      claves = await clavesServidor(deps.secreto);
      const espera = await repo.limitarTasas(await limitesPorIp(claves, 'comprobante', deps.ip, LIMITES_IP.comprobante, 'individual'));
      if (espera > 0) return limite(mensajeMuchosIntentos(espera), deps.whatsapp);
    }
    /** Clave HMAC del presupuesto de bytes (conexión individual): se arma con el pedido ya identificado. */
    const presupuesto: { clave: string | null } = { clave: null };
    /** Token del pedido validado: la clave del presupuesto de bytes. */
    const conPedidoIdentificado = async (): Promise<void> => {
      if (!claves || deps.ip === undefined) return;
      presupuesto.clave = await claveTasaIndividual(claves, 'comprobante-bytes', deps.ip);
    };
    /** ¿Entra `n` bytes (0: ¿queda algo?) en el presupuesto del día? Solo mira (un SELECT). */
    const entranBytes = async (n: number): Promise<boolean> =>
      presupuesto.clave === null || (await repo.consultarBytesComprobante(presupuesto.clave, n, MAX_BYTES_COMPROBANTES_DIA)).ok;

    // 2) Número y token de la cookie, todavía sin leer el archivo.
    const numero = parsearNumeroPedido(entrada.numero);
    if (numero === null) return NO_ENCONTRADO;
    let tokenHash: string | null = null;
    let pedido: PedidoCliente | null = null;
    if (entrada.tokenCookie && TOKEN_VALIDO.test(entrada.tokenCookie)) {
      const hash = await sha256Hex(entrada.tokenCookie);
      pedido = await repo.pedidoCliente(numero, hash);
      if (pedido) tokenHash = hash;
    }
    if (pedido) {
      await conPedidoIdentificado();
      const motivo = noAdmite(pedido);
      if (motivo) return motivo;
      // Presupuesto de bytes del día: si ya no queda nada, ni se lee el cuerpo (hasta 5 MB).
      if (!(await entranBytes(0))) return limite(MENSAJE_PRESUPUESTO_BYTES, deps.whatsapp);
    }

    // 3) El cuerpo, acotado.
    const lectura = await entrada.leerFormulario();
    if (!lectura.ok) return lectura.status === 413 ? MUY_GRANDE : rechazo(400, 'No pudimos leer el archivo. Probá de nuevo.');
    const formulario = lectura.formulario;

    // 4) Sin cookie válida: token del formulario.
    if (!pedido || !tokenHash) {
      const token = formulario.get('token');
      if (typeof token !== 'string' || !TOKEN_VALIDO.test(token)) return NO_ENCONTRADO;
      const hash = await sha256Hex(token);
      pedido = await repo.pedidoCliente(numero, hash);
      if (!pedido) return NO_ENCONTRADO;
      tokenHash = hash;
      await conPedidoIdentificado();
      const motivo = noAdmite(pedido);
      if (motivo) return motivo;
    }

    // 5) El archivo.
    const archivo = formulario.get('archivo');
    if (archivo === null || typeof archivo === 'string') return rechazo(400, 'Elegí el archivo del comprobante');
    if (archivo.size === 0) return rechazo(400, 'El archivo está vacío');
    if (archivo.size > MAX_COMPROBANTE_BYTES) return MUY_GRANDE;
    const bytes = new Uint8Array(await archivo.arrayBuffer());
    const tipo = detectarTipoArchivo(bytes);
    if (!tipo) return rechazo(415, 'Subí una foto (JPG, PNG o WebP) o un PDF');
    // Si no entra en el presupuesto del día, ni se sube (solo se mira: se descuenta al registrarlo).
    if (!(await entranBytes(bytes.byteLength))) return limite(MENSAJE_PRESUPUESTO_BYTES, deps.whatsapp);

    // 6) Subir, registrar (y descontar los bytes, en la misma transacción) y limpiar.
    const path = `pedidos/${String(numero)}/${crypto.randomUUID()}.${tipo.ext}`;
    await repo.subirComprobante(path, bytes, tipo.contentType);
    let registro: ResultadoRegistrarComprobante;
    try {
      const descontar =
        presupuesto.clave === null ? null : { clave: presupuesto.clave, bytes: bytes.byteLength, maxBytes: MAX_BYTES_COMPROBANTES_DIA };
      registro = await repo.registrarComprobante(numero, tokenHash, path, descontar);
    } catch (error) {
      // Sin respuesta no se sabe si quedó registrado (la transacción pudo confirmarse y perderse la
      // respuesta): el archivo se queda. Para la admin: el número de pedido (no es un dato personal).
      console.error(
        `comprobante: no se pudo confirmar el registro del pedido ${String(numero)}; el archivo queda en Storage (${describirError(error)})`,
      );
      return ERROR_SUBIDA;
    }
    if (!registro.ok) {
      // No quedó registrado: no se descontó nada; se borra lo subido.
      await borrarSinFallar(repo, path);
      if (registro.error === 'bytes') return limite(MENSAJE_PRESUPUESTO_BYTES, deps.whatsapp);
      return registro.error === 'limite' ? SIN_LUGAR : YA_NO_NECESITA;
    }
    await avisarComprobanteSubido(deps, {
      numero,
      total: registro.total,
      cantidad: registro.cantidad,
      reservaVenceAt: registro.reservaVenceAt,
      extendida: registro.extendida,
      revisar: registro.revisar,
    });
    return { status: 200, cuerpo: { ok: true, reservaVenceAt: registro.reservaVenceAt } };
  } catch (error) {
    console.error(`comprobante: error interno (${describirError(error)})`);
    return ERROR_SUBIDA;
  }
}
