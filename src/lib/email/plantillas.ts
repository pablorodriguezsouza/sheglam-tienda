/**
 * Plantillas de email (HTML simple con estilos en línea + versión texto).
 * Todo lo dinámico se escapa: nombres e ítems vienen de la base pero los cargó una persona.
 *
 * El checkout no verifica el email, así que cualquiera puede hacer que le llegue esto a cualquier
 * dirección: por eso NO lleva nada que haya escrito la clienta (ni el nombre, ni notas, ni dirección).
 * Solo número de pedido, productos (nombres de la base), totales, cómo pagar, el link del pedido y
 * "¿No hiciste este pedido? Cancelalo" (para quien recibe un pedido que no hizo).
 * Los links llevan el token en el fragmento (#t=…): ver src/lib/pedidos/consulta.ts.
 */
import type { PedidoCliente } from '../checkout/contrato';
import { MAX_AVISOS_OMITIDOS_LISTADOS } from '../checkout/limites';
import { formatearVencimiento } from '../formato/fecha';
import { formatearPrecio } from '../formato/moneda';
import { puedeCancelarCliente } from '../pedidos/consulta';
import { brand } from '../../config/brand';

export interface LinksEmailPedido {
  /** https://sheglam.uy/pedido/SG-000123#t=… */
  urlPedido: string;
  /** El mismo con &cancelar=1 (abre la confirmación para cancelar). Solo si el pedido se puede cancelar. */
  urlCancelar?: string | undefined;
  /** https://sheglam.uy/seguimiento (número + email, sin token: sirve aunque se pierda este email). */
  urlSeguimiento?: string | undefined;
}

export interface Email {
  asunto: string;
  html: string;
  texto: string;
}

function escapar(texto: string): string {
  return texto
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export { formatearVencimiento };

const ENTREGA: Record<PedidoCliente['metodoEnvio'], string> = {
  retiro_salinas: 'al retirar en Salinas',
  entrega_montevideo: 'cuando te lo entreguemos en Montevideo',
  agencia_interior: 'al recibirlo',
};

function lineasTotales(p: PedidoCliente): [string, string][] {
  const lineas: [string, string][] = [['Subtotal', formatearPrecio(p.subtotal)]];
  if (p.descuentoPromos > 0) lineas.push(['Promos', `−${formatearPrecio(p.descuentoPromos)}`]);
  if (p.descuentoCupon > 0) lineas.push(['Cupón', `−${formatearPrecio(p.descuentoCupon)}`]);
  if (p.descuentoMetodoPago > 0) {
    const metodo = p.metodoPago === 'efectivo' ? 'efectivo' : 'transferencia';
    lineas.push([`Descuento por ${metodo}`, `−${formatearPrecio(p.descuentoMetodoPago)}`]);
  }
  lineas.push(['Envío', p.costoEnvio > 0 ? formatearPrecio(p.costoEnvio) : 'Sin costo']);
  return lineas;
}

/** "Recibimos tu pedido": transferencia (datos bancarios y plazo) o efectivo (cómo sigue). */
export function emailPedidoRecibido(p: PedidoCliente, { urlPedido, urlCancelar, urlSeguimiento }: LinksEmailPedido): Email {
  const cancelar = urlCancelar && puedeCancelarCliente(p) ? urlCancelar : null;
  const vence = p.reservaVenceAt ? formatearVencimiento(p.reservaVenceAt) : null;
  const total = formatearPrecio(p.total);
  const pasos: string[] = [];

  if (p.metodoPago === 'transferencia') {
    pasos.push(`Para confirmar tu pedido, transferí ${total} a esta cuenta:`);
    if (p.datosBancarios) {
      const d = p.datosBancarios;
      pasos.push(
        `Banco: ${d.banco}`,
        `Titular: ${d.titular}`,
        `Tipo de cuenta: ${d.tipo_cuenta}`,
        `Número: ${d.numero}`,
        `Moneda: ${d.moneda}`,
      );
    }
    if (vence)
      pasos.push(
        `Tenés hasta el ${vence} para transferir y subir el comprobante. Cuando lo subas, te guardamos el pedido ${String(p.horasReservaConComprobante)} h más mientras lo confirmamos.`,
      );
    pasos.push('El comprobante lo subís desde el link de tu pedido (o mandalo por WhatsApp).');
  } else if (p.metodoPago === 'efectivo') {
    pasos.push(`Pagás ${total} en efectivo ${ENTREGA[p.metodoEnvio]}.`);
    pasos.push('Te vamos a escribir por WhatsApp para coordinar día y horario.');
    if (vence) pasos.push(`Te guardamos los productos hasta el ${vence}.`);
  } else {
    pasos.push('Apenas se acredite el pago te avisamos por acá.');
  }

  return armarEmailPedido(p, {
    asunto: `Recibimos tu pedido ${p.numero} 🤎`,
    intro: `Recibimos tu pedido ${p.numero}.`,
    introHtml: `Recibimos tu pedido <strong>${escapar(p.numero)}</strong>.`,
    pasos,
    urlPedido,
    cancelar,
    seguimiento: urlSeguimiento ?? null,
  });
}

/** "Recibimos tu pago" (Mercado Pago): sale una vez, cuando Mercado Pago confirma el pago acreditado. */
export function emailPagoRecibido(p: PedidoCliente, { urlPedido }: { urlPedido: string }): Email {
  return armarEmailPedido(p, {
    asunto: `Recibimos tu pago: pedido ${p.numero} 🤎`,
    intro: `Recibimos el pago de tu pedido ${p.numero} con Mercado Pago.`,
    introHtml: `Recibimos el pago de tu pedido <strong>${escapar(p.numero)}</strong> con Mercado Pago.`,
    pasos: ['Ahora preparamos tu pedido y te escribimos para coordinar la entrega.'],
    urlPedido,
    cancelar: null,
    seguimiento: null,
  });
}

interface PartesEmailPedido {
  asunto: string;
  intro: string;
  /** La misma intro en HTML (ya escapada). */
  introHtml: string;
  pasos: string[];
  urlPedido: string;
  cancelar: string | null;
  /** Link a /seguimiento (o null). */
  seguimiento: string | null;
}

const textoSeguimiento = (numero: string) => `También podés seguirlo con el número ${numero} y tu email en:`;

function armarEmailPedido(p: PedidoCliente, { asunto, intro, introHtml, pasos, urlPedido, cancelar, seguimiento }: PartesEmailPedido): Email {
  const total = formatearPrecio(p.total);
  const items = p.items.map((i) => ({
    detalle: `${i.nombre} — ${i.talle} / ${i.color} × ${String(i.cantidad)}`,
    precio: formatearPrecio(i.subtotal),
  }));

  const texto = [
    '¡Hola!',
    '',
    intro,
    '',
    ...items.map((i) => `· ${i.detalle}: ${i.precio}`),
    '',
    ...lineasTotales(p).map(([k, v]) => `${k}: ${v}`),
    `Total: ${total}`,
    '',
    ...pasos,
    '',
    `Mirá tu pedido: ${urlPedido}`,
    ...(seguimiento ? [`${textoSeguimiento(p.numero)} ${seguimiento}`] : []),
    ...(cancelar ? ['', `¿No hiciste este pedido? Cancelalo acá: ${cancelar}`] : []),
    '',
    'Gracias por elegirnos 🤎',
    'SHE GLAM',
  ].join('\n');

  const c = brand.colores;
  const fila = (k: string, v: string, fuerte = false) =>
    `<tr><td style="padding:4px 0">${fuerte ? '<strong>' : ''}${escapar(k)}${fuerte ? '</strong>' : ''}</td>` +
    `<td style="padding:4px 0;text-align:right">${fuerte ? '<strong>' : ''}${escapar(v)}${fuerte ? '</strong>' : ''}</td></tr>`;
  const html = `<!doctype html><html lang="es"><body style="margin:0;background:${c.cream};font-family:Arial,Helvetica,sans-serif;color:${c.chocolate}">
<div style="max-width:560px;margin:0 auto;padding:24px">
<h1 style="font-size:22px;margin:0 0 8px">¡Hola!</h1>
<p style="margin:0 0 16px">${introHtml}</p>
<table style="width:100%;border-collapse:collapse;background:#ffffff;border-radius:12px;padding:16px">
${items.map((i) => fila(i.detalle, i.precio)).join('\n')}
${lineasTotales(p)
  .map(([k, v]) => fila(k, v))
  .join('\n')}
${fila('Total', total, true)}
</table>
${pasos.map((t) => `<p style="margin:12px 0">${escapar(t)}</p>`).join('\n')}
<p style="margin:24px 0"><a href="${escapar(urlPedido)}" style="background:${c.chocolate};color:${c.cream};padding:12px 20px;border-radius:12px;text-decoration:none;display:inline-block">Ver mi pedido</a></p>
${seguimiento ? `<p style="margin:12px 0;font-size:14px">${escapar(textoSeguimiento(p.numero))} <a href="${escapar(seguimiento)}" style="color:${c.chocolate}">${escapar(seguimiento)}</a></p>` : ''}
${cancelar ? `<p style="margin:16px 0;font-size:14px">¿No hiciste este pedido? <a href="${escapar(cancelar)}" style="color:${c.chocolate}">Cancelalo</a></p>` : ''}
<p style="margin:24px 0 0">Gracias por elegirnos 🤎<br>SHE GLAM</p>
</div></body></html>`;

  return { asunto, html, texto };
}

// ---------------------------------------------------------------------------
// Avisos a la admin (settings.email_avisos_admin) mientras no existe el panel (fase 5). Tampoco llevan
// nada que haya escrito la clienta: número de pedido, total y cantidades, nada más.
// ---------------------------------------------------------------------------
function emailSimple(asunto: string, parrafos: string[], link?: { texto: string; url: string }): Email {
  const c = brand.colores;
  const texto = [...parrafos, ...(link ? ['', `${link.texto}: ${link.url}`] : []), '', '— Tienda SHE GLAM (aviso automático)'].join('\n');
  const html = `<!doctype html><html lang="es"><body style="margin:0;background:${c.cream};font-family:Arial,Helvetica,sans-serif;color:${c.chocolate}">
<div style="max-width:560px;margin:0 auto;padding:24px">
<h1 style="font-size:20px;margin:0 0 16px">${escapar(asunto)}</h1>
${parrafos.map((t) => `<p style="margin:12px 0">${escapar(t)}</p>`).join('\n')}
${link ? `<p style="margin:24px 0"><a href="${escapar(link.url)}" style="color:${c.chocolate}">${escapar(link.texto)}</a></p>` : ''}
<p style="margin:24px 0 0;font-size:13px">Tienda SHE GLAM (aviso automático)</p>
</div></body></html>`;
  return { asunto, html, texto };
}

export interface AvisoComprobante {
  /** 'SG-000123'. */
  numero: string;
  /** Carpeta del pedido en el bucket privado `comprobantes` ('pedidos/123/'). */
  carpeta: string;
  total: number;
  /** Cuántos comprobantes tiene el pedido con este (1 a MAX_COMPROBANTES). */
  cantidad: number;
  /** El vencimiento de la reserva después de la subida (ISO) y si esta subida lo extendió (la primera). */
  reservaVenceAt: string | null;
  extendida: boolean;
  /** orders.para_revisar: salió con muchos pendientes de la misma red o del mismo contacto. */
  revisar: boolean;
  /** Avisos que no se mandaron desde el último (presupuesto por hora o cuota diaria de emails). */
  omitidos: number;
  /** Números de pedido de esos avisos ('SG-000123'), hasta 50: se listan para que ninguno se pierda. */
  omitidosNumeros?: readonly string[];
  /** https://sheglam.uy/admin/pedidos/SG-000123 (el panel llega en la fase 5). */
  urlPanel: string;
}

export function emailAvisoComprobante(a: AvisoComprobante): Email {
  const vence = a.reservaVenceAt ? formatearVencimiento(a.reservaVenceAt) : null;
  const parrafos = [
    a.cantidad > 1
      ? `La clienta subió otro comprobante (el ${String(a.cantidad)}.º) para el pedido ${a.numero}, de ${formatearPrecio(a.total)}.`
      : `La clienta subió el comprobante de transferencia del pedido ${a.numero}, de ${formatearPrecio(a.total)}.`,
    `El archivo está en Supabase Storage, en el bucket privado "comprobantes" (carpeta ${a.carpeta}). Antes de marcar el pedido como pagado, fijate en el banco que la plata haya entrado: el archivo solo no alcanza.`,
  ];
  if (vence) {
    parrafos.push(
      a.extendida
        ? `La reserva se extendió hasta el ${vence}.`
        : `La reserva sigue venciendo el ${vence} (solo la extiende el primer comprobante).`,
    );
  }
  if (a.revisar) {
    parrafos.push(
      'Ojo: este pedido está marcado para revisar (salió con muchos pedidos pendientes desde la misma red o con el mismo contacto). Confirmá el pago en el banco antes de prepararlo.',
    );
  }
  if (a.omitidos > 0) {
    const numeros = a.omitidosNumeros ?? [];
    const lista =
      numeros.length > 0
        ? ` ${numeros.length === 1 ? 'Es del pedido' : 'Son de los pedidos'} ${numeros.join(', ')}${
            numeros.length >= MAX_AVISOS_OMITIDOS_LISTADOS ? ` (los primeros ${String(MAX_AVISOS_OMITIDOS_LISTADOS)}; puede haber más)` : ''
          }.`
        : '';
    parrafos.push(
      `Además, desde el último aviso se subieron ${String(a.omitidos)} comprobantes más que no te avisamos por email (para no llenarte la casilla): están en Storage.${lista}`,
    );
  }
  return emailSimple(`Comprobante subido: ${a.numero}`, parrafos, { texto: 'Ver el pedido (panel, fase 5)', url: a.urlPanel });
}

export interface AlertaAdmin {
  titulo: string;
  detalle: string[];
  /** Alertas del mismo tipo que no se mandaron desde la última (presupuesto: una por hora). */
  omitidos: number;
}

export function emailAlertaAdmin(a: AlertaAdmin): Email {
  const parrafos = [...a.detalle];
  if (a.omitidos > 0) {
    parrafos.push(`(Desde la última vez que te avisamos, se repitió ${String(a.omitidos)} veces más.)`);
  }
  return emailSimple(`ALERTA: ${a.titulo}`, parrafos);
}

// ---------------------------------------------------------------------------
// Emails de estado a la clienta desde el panel (fase 5c): "Recibimos tu pago" (transferencia / efectivo) y
// "Ya enviamos tu pedido". Salen cuando la admin cambia el estado (uno de cada uno: admin_cambiar_estado).
// Como el resto, sin nada que haya escrito la clienta: número, prendas (de la base), total, cómo llega (la
// agencia sale de la lista de settings) y el número de seguimiento (lo carga la admin). Sin link al pedido:
// el token del pedido solo lo tiene la clienta (lo tiene en el email "Recibimos tu pedido").
// ---------------------------------------------------------------------------
export interface DatosEmailEstado {
  tipo: 'pagado' | 'enviado';
  /** 'SG-000123'. */
  numero: string;
  items: readonly { nombre: string; talle: string; color: string; cantidad: number }[];
  total: number;
  metodoEnvio: PedidoCliente['metodoEnvio'];
  agencia: string | null;
  seguimiento: string | null;
  /** https://sheglam.uy/seguimiento: la clienta ve el estado con el número y su email (sin token). */
  urlSeguimiento?: string | undefined;
}

export function emailEstadoPedido(d: DatosEmailEstado): Email {
  const asunto =
    d.tipo === 'pagado'
      ? `Recibimos tu pago: pedido ${d.numero} 🤎`
      : d.metodoEnvio === 'retiro_salinas'
        ? `Tu pedido ${d.numero} está listo para retirar 🤎`
        : `Ya enviamos tu pedido ${d.numero} 🤎`;
  let intro: string;
  const pasos: string[] = [];
  if (d.tipo === 'pagado') {
    intro = `Recibimos el pago de tu pedido ${d.numero}.`;
    pasos.push('Ahora lo preparamos y te avisamos cuando salga.');
  } else if (d.metodoEnvio === 'retiro_salinas') {
    intro = `Tu pedido ${d.numero} ya está listo para retirar en Salinas.`;
    pasos.push('Escribinos por WhatsApp para coordinar el día y el horario.');
  } else if (d.metodoEnvio === 'agencia_interior') {
    intro = `Ya enviamos tu pedido ${d.numero}${d.agencia ? ` por ${d.agencia}` : ''}.`;
    if (d.seguimiento) pasos.push(`Número de seguimiento: ${d.seguimiento}`);
  } else {
    intro = `Tu pedido ${d.numero} ya salió para la entrega en Montevideo.`;
    if (d.seguimiento) pasos.push(`Número de seguimiento: ${d.seguimiento}`);
  }
  if (d.urlSeguimiento) pasos.push(`Seguí tu pedido con el número ${d.numero} y tu email en ${d.urlSeguimiento}`);
  const lineas = d.items.map((i) => `${i.nombre} — ${i.talle} / ${i.color} × ${String(i.cantidad)}`);
  const total = formatearPrecio(d.total);
  const texto = ['¡Hola!', '', intro, '', ...lineas.map((l) => `· ${l}`), `Total: ${total}`, '', ...pasos, '', 'Gracias por elegirnos 🤎', 'SHE GLAM'].join('\n');
  const c = brand.colores;
  const html = `<!doctype html><html lang="es"><body style="margin:0;background:${c.cream};font-family:Arial,Helvetica,sans-serif;color:${c.chocolate}">
<div style="max-width:560px;margin:0 auto;padding:24px">
<h1 style="font-size:22px;margin:0 0 8px">¡Hola!</h1>
<p style="margin:0 0 16px">${escapar(intro)}</p>
<ul style="background:#ffffff;border-radius:12px;padding:16px 16px 16px 32px;margin:0">
${lineas.map((l) => `<li style="padding:4px 0">${escapar(l)}</li>`).join('\n')}
</ul>
<p style="margin:12px 0"><strong>Total: ${escapar(total)}</strong></p>
${pasos.map((t) => `<p style="margin:12px 0">${escapar(t)}</p>`).join('\n')}
<p style="margin:24px 0 0">Gracias por elegirnos 🤎<br>SHE GLAM</p>
</div></body></html>`;
  return { asunto, html, texto };
}
