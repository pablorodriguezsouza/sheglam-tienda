/**
 * POST /pedido/[numero]/sesion  { token }: canjea el token del link del email (que viene en el fragmento
 * #t=…, así que solo lo puede mandar el script de la página) por la cookie HttpOnly del pedido.
 *
 * - Número y forma del cuerpo se validan sin tocar la base.
 * - Rate limit por IP SOLO de la conexión individual (/64 o /32: M1 / B6), antes de consultar: ni un token
 *   falso ni uno válido reutilizado pueden bloquear a su red (no hay niveles amplios).
 * - Token incorrecto, número inexistente o inválido: el MISMO 404 (no revela si el pedido existe).
 * - El 429 trae el link de WhatsApp de la tienda (la página lo ofrece siempre).
 * La cookie la pone el endpoint (src/pages/pedido/[numero]/sesion.ts) con opcionesCookiePedido.
 */
import { z } from 'zod';
import type { SesionPedidoRespuesta } from '../checkout/contrato';
import { LIMITES_IP, mensajeMuchosIntentos } from '../checkout/limites';
import { parsearNumeroPedido } from '../formato/numeroPedido';
import { obtenerPedidoCliente } from './consulta';
import { WHATSAPP_RESPALDO } from './http';
import type { RepositorioPedidos } from './repositorio';
import { TOKEN_VALIDO, clavesServidor, describirError, limitesPorIp } from './seguridad';
/** { "token": "<43 caracteres>" } pesa ~60 bytes. */
export const MAX_BYTES_SESION = 1024;

export const MENSAJE_SESION_NO_ENCONTRADO =
  'No pudimos abrir tu pedido. Abrí de nuevo el link del email o escribinos por WhatsApp.';

const CuerpoSesion = z.object({ token: z.string().regex(TOKEN_VALIDO) });

export interface RespuestaSesion {
  status: number;
  cuerpo: SesionPedidoRespuesta;
  /** Solo con 200: el endpoint deja la cookie sg_pedido_<numero> con este token. */
  cookie?: { numero: number; token: string };
}

const noEncontrado = (): RespuestaSesion => ({
  status: 404,
  cuerpo: { ok: false, motivo: MENSAJE_SESION_NO_ENCONTRADO },
});

const limite = (espera: number, whatsapp = WHATSAPP_RESPALDO): RespuestaSesion => ({
  status: 429,
  cuerpo: { ok: false, motivo: mensajeMuchosIntentos(espera), whatsapp },
});

export async function procesarSesion(
  entrada: { numero: string; cuerpo: unknown },
  deps: { repo: RepositorioPedidos; secreto: string; ip?: string | undefined; whatsapp?: string | undefined },
): Promise<RespuestaSesion> {
  try {
    const numero = parsearNumeroPedido(entrada.numero);
    const cuerpo = CuerpoSesion.safeParse(entrada.cuerpo);
    if (numero === null || !cuerpo.success) return noEncontrado();

    const claves = deps.ip === undefined ? null : await clavesServidor(deps.secreto);
    if (claves && deps.ip !== undefined) {
      const espera = await deps.repo.limitarTasas(await limitesPorIp(claves, 'sesion-pedido', deps.ip, LIMITES_IP.sesion, 'individual'));
      if (espera > 0) return limite(espera, deps.whatsapp);
    }

    const pedido = await obtenerPedidoCliente(String(numero), cuerpo.data.token, deps.repo);
    if (!pedido) return noEncontrado();
    return { status: 200, cuerpo: { ok: true }, cookie: { numero, token: cuerpo.data.token } };
  } catch (error) {
    console.error(`sesion: error interno (${describirError(error)})`);
    return { status: 500, cuerpo: { ok: false, motivo: 'No pudimos abrir tu pedido. Probá de nuevo en un rato.' } };
  }
}
