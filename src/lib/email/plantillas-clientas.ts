/**
 * Emails a clientas que no son de un pedido: confirmación de la newsletter (doble opt-in) y "Volvió tu talle"
 * (aviso de stock). Cualquiera puede escribir el email de otra persona en un formulario, así que no llevan
 * nada que haya escrito nadie: textos fijos, el nombre del producto (de la base) y los links firmados.
 * Todos llevan el link de baja (y las cabeceras List-Unsubscribe / List-Unsubscribe-Post, RFC 8058, para el
 * "Darse de baja" del cliente de correo).
 */
import { brand } from '../../config/brand';
import type { Email } from './plantillas';

function escapar(texto: string): string {
  return texto
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export interface EmailConCabeceras extends Email {
  encabezados: Record<string, string>;
}

/** List-Unsubscribe con el link firmado (el POST "un clic" lo atiende la misma página de baja). */
export function cabecerasBaja(urlBaja: string): Record<string, string> {
  return { 'List-Unsubscribe': `<${urlBaja}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
}

function armar(asunto: string, parrafos: string[], boton: { texto: string; url: string }, pie: string[], urlBaja: string, textoBaja: string): EmailConCabeceras {
  const c = brand.colores;
  const texto = ['¡Hola!', '', ...parrafos, '', `${boton.texto}: ${boton.url}`, '', ...pie, '', `${textoBaja}: ${urlBaja}`, '', 'SHE GLAM 🤎'].join('\n');
  const html = `<!doctype html><html lang="es"><body style="margin:0;background:${c.cream};font-family:Arial,Helvetica,sans-serif;color:${c.chocolate}">
<div style="max-width:560px;margin:0 auto;padding:24px">
<h1 style="font-size:22px;margin:0 0 8px">¡Hola!</h1>
${parrafos.map((t) => `<p style="margin:12px 0">${escapar(t)}</p>`).join('\n')}
<p style="margin:24px 0"><a href="${escapar(boton.url)}" style="background:${c.chocolate};color:${c.cream};padding:12px 20px;border-radius:12px;text-decoration:none;display:inline-block">${escapar(boton.texto)}</a></p>
${pie.map((t) => `<p style="margin:12px 0;font-size:14px">${escapar(t)}</p>`).join('\n')}
<p style="margin:24px 0 0">SHE GLAM 🤎</p>
<p style="margin:16px 0 0;font-size:12px"><a href="${escapar(urlBaja)}" style="color:${c.chocolate}">${escapar(textoBaja)}</a></p>
</div></body></html>`;
  return { asunto, html, texto, encabezados: cabecerasBaja(urlBaja) };
}

/** Doble opt-in: "Confirmá tu suscripción". El link vence a los 7 días. */
export function emailConfirmarNewsletter(urls: { confirmar: string; baja: string }): EmailConCabeceras {
  return armar(
    'Confirmá tu suscripción a SHE GLAM 🤎',
    ['Alguien (seguro vos) pidió recibir las novedades, drops y promos de SHE GLAM en este email.', 'Para empezar a recibirlas, confirmá tu suscripción:'],
    { texto: 'Confirmar mi suscripción', url: urls.confirmar },
    ['El link vence en 7 días.', 'Si no fuiste vos, ignorá este email: sin confirmar no te vamos a escribir.'],
    urls.baja,
    'No quiero recibir emails de SHE GLAM',
  );
}

export interface DatosAvisoStock {
  producto: string;
  talle: string;
  color: string;
  /** Link a la ficha con el talle y el color elegidos. */
  urlProducto: string;
  urlBaja: string;
}

/** "Volvió tu talle": UN email por alta. */
export function emailAvisoStock(d: DatosAvisoStock): EmailConCabeceras {
  return armar(
    `¡Volvió ${d.producto} en talle ${d.talle}! 🤎`,
    [
      `Nos pediste que te avisáramos: ${d.producto} en talle ${d.talle}, color ${d.color.toLowerCase()}, ya tiene stock otra vez.`,
      'Las unidades son pocas y no te las podemos guardar: si lo querés, aprovechá ahora.',
    ],
    { texto: 'Ver el producto', url: d.urlProducto },
    ['Te escribimos una sola vez por este aviso.'],
    d.urlBaja,
    'No quiero más avisos de stock',
  );
}
