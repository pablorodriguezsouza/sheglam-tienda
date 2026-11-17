/**
 * Fechas para la clienta, siempre en hora de Uruguay (el servidor corre en UTC): "martes, 17 de
 * noviembre, 15:30". La usan la página del pedido (servidor y script del navegador) y el email.
 */
const FECHA_HORA = new Intl.DateTimeFormat('es-UY', {
  timeZone: 'America/Montevideo',
  weekday: 'long',
  day: 'numeric',
  month: 'long',
  hour: '2-digit',
  minute: '2-digit',
});

/** Vencimiento de una reserva (ISO) en hora de Montevideo. */
export function formatearVencimiento(iso: string): string {
  return FECHA_HORA.format(new Date(iso));
}
