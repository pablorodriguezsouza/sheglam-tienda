/**
 * Email de estado a la clienta después de que la admin cambia el estado (fase 5c). La base ya reservó el envío
 * (admin_cambiar_estado con p_reservar_email: uno por tipo y con la cuota diaria) y devolvió el destinatario;
 * acá se arma y se manda. Nunca hace fallar el cambio de estado: cualquier error queda en el log. Sin
 * dependencias de Astro (tests/unit/admin-pedidos.test.ts).
 */
import { emailEstadoPedido } from '../email/plantillas';
import type { EnviadorEmail } from '../email/resend';
import { formatearNumeroPedido } from '../formato/numeroPedido';
import { describirError } from '../pedidos/seguridad';
import type { Detalle } from './pedidos';

export interface ReservaEmail {
  para: string;
  tipo: 'pagado' | 'enviado';
  alerta_cuota: boolean;
}

export interface DepsEmailEstado {
  enviador: EnviadorEmail;
  /** El detalle del pedido ya cambiado (admin_pedido con el JWT de la admin). */
  detalle: () => Promise<Detalle | null>;
  /** La base avisó que se llegó al 80 % de la cuota diaria: UNA alerta a la admin. */
  alertaCuota?: (() => Promise<void>) | undefined;
  /** Origen del sitio (https://sheglam.uy) para el link a /seguimiento. */
  origen?: string | undefined;
}

export async function enviarEmailEstado(deps: DepsEmailEstado, reserva: ReservaEmail): Promise<boolean> {
  try {
    if (reserva.alerta_cuota && deps.alertaCuota) await deps.alertaCuota();
    const detalle = await deps.detalle();
    if (!detalle) return false;
    const p = detalle.pedido;
    const numero = formatearNumeroPedido(p.numero);
    const email = emailEstadoPedido({
      tipo: reserva.tipo,
      numero,
      items: detalle.items,
      total: p.total,
      metodoEnvio: p.metodo_envio,
      agencia: p.agencia,
      seguimiento: p.seguimiento,
      ...(deps.origen ? { urlSeguimiento: `${deps.origen}/seguimiento` } : {}),
    });
    await deps.enviador.enviar({ para: reserva.para, ...email, idempotencia: `estado-${reserva.tipo}/${numero}` });
    return true;
  } catch (error) {
    console.error(`email: no se pudo enviar el email de estado "${reserva.tipo}" (${describirError(error)})`);
    return false;
  }
}
