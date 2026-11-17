/**
 * POST /pedido/[numero]/cancelar: "¿No hiciste este pedido? Cancelalo" (link del email y página del pedido).
 * Formulario común (funciona sin JavaScript) con el campo confirmar=1 que pone el botón de la confirmación;
 * el token va en la cookie sg_pedido_<numero> o, si no, en el campo "token".
 *
 * - Número inválido: 404 sin tocar la base. Rate limit por IP SOLO de la conexión individual (/64 o /32:
 *   M1 / B6), antes de leer el cuerpo: ni un POST sin token ni un token válido reutilizado pueden bloquear a
 *   su red (no hay niveles amplios). Además, cancelar_pedido_cliente solo actúa una vez por pedido.
 * - Solo pedidos pendiente_pago por transferencia o efectivo (cancelar_pedido_cliente, que llama a
 *   liberar_reserva con actor 'cliente' y devuelve el stock).
 * - Token incorrecto o pedido inexistente: el MISMO 404.
 * - El 429 lo responde el endpoint como una página mínima con el link "Escribinos por WhatsApp".
 */
import { LIMITES_IP } from '../checkout/limites';
import { parsearNumeroPedido } from '../formato/numeroPedido';
import type { LecturaFormulario } from './comprobante';
import type { RepositorioPedidos } from './repositorio';
import { TOKEN_VALIDO, clavesServidor, describirError, limitesPorIp, sha256Hex } from './seguridad';

/** El formulario tiene un campo (confirmar) y, como mucho, el token. */
export const MAX_BYTES_CANCELAR = 2 * 1024;

export type ResultadoCancelacion =
  | { resultado: 'cancelado'; numero: number }
  | { resultado: 'no_disponible'; numero: number }
  | { resultado: 'error'; numero: number }
  | { resultado: 'no_encontrado' }
  | { resultado: 'sin_confirmar' }
  | { resultado: 'limite'; reintentarEnSegundos: number };

export interface EntradaCancelacion {
  numero: string;
  tokenCookie?: string | null | undefined;
  leerFormulario: () => Promise<LecturaFormulario>;
}

export async function procesarCancelacion(
  entrada: EntradaCancelacion,
  deps: { repo: RepositorioPedidos; secreto: string; ip?: string | undefined },
): Promise<ResultadoCancelacion> {
  const numero = parsearNumeroPedido(entrada.numero);
  if (numero === null) return { resultado: 'no_encontrado' };
  try {
    const claves = deps.ip === undefined ? null : await clavesServidor(deps.secreto);
    if (claves && deps.ip !== undefined) {
      const espera = await deps.repo.limitarTasas(await limitesPorIp(claves, 'cancelar-pedido', deps.ip, LIMITES_IP.cancelar, 'individual'));
      if (espera > 0) return { resultado: 'limite', reintentarEnSegundos: espera };
    }

    const lectura = await entrada.leerFormulario();
    if (!lectura.ok || lectura.formulario.get('confirmar') !== '1') return { resultado: 'sin_confirmar' };

    // La cookie primero; si no está o no corresponde, el token del formulario.
    const candidatos = [entrada.tokenCookie, lectura.formulario.get('token')].filter(
      (t, i, todos): t is string => typeof t === 'string' && TOKEN_VALIDO.test(t) && todos.indexOf(t) === i,
    );
    let tokenHash: string | null = null;
    for (const token of candidatos) {
      const hash = await sha256Hex(token);
      if (await deps.repo.pedidoCliente(numero, hash)) {
        tokenHash = hash;
        break;
      }
    }
    if (tokenHash === null) return { resultado: 'no_encontrado' };

    const resultado = await deps.repo.cancelarPedidoCliente(numero, tokenHash);
    if (resultado.ok) return { resultado: 'cancelado', numero };
    if (resultado.error === 'estado') return { resultado: 'no_disponible', numero };
    return { resultado: 'no_encontrado' };
  } catch (error) {
    console.error(`cancelar: error interno (${describirError(error)})`);
    return { resultado: 'error', numero };
  }
}
