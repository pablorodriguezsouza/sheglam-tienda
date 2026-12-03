/**
 * Páginas de contenido (src/content/paginas/*.md): frontmatter simple, valores en vivo de `settings`
 * ({{clave}} en el Markdown) y acordeones para las preguntas frecuentes. Todo pasa después por
 * markdownAHtml (que escapa el HTML), así que un valor de settings no puede inyectar marcas.
 */
import { ConfigEnviosSchema } from './checkout/contrato';
import { cuandoEnEfectivo, enviosActivos } from './envios';
import type { ConfigPublica } from './catalogo/tipos';
import { formatearPorcentaje, formatearPrecio } from './formato/moneda';
import { enLinea, generadorIds, markdownAHtml, TITULO_MD } from './markdown';
import { descuentoEfectivoPct, descuentoTransferenciaPct } from './precios/calcularPrecios';

export interface Pagina {
  titulo: string;
  descripcion: string;
  /** Muestra el aviso de borrador legal arriba de todo. */
  borradorLegal: boolean;
  /** Los "### " se muestran como acordeones (<details>). */
  acordeon: boolean;
  cuerpo: string;
}

/** Frontmatter mínimo: `clave: valor` por línea entre dos `---`. */
export function parsearPagina(raw: string): Pagina {
  const texto = raw.replace(/\r\n?/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(texto);
  if (!m) throw new Error('La página no tiene frontmatter (--- titulo / descripcion ---)');
  const datos: Record<string, string> = {};
  for (const linea of m[1]!.split('\n')) {
    const par = /^([a-zA-Z_]+):\s*(.*)$/.exec(linea.trim());
    if (par) datos[par[1]!] = par[2]!.replace(/^(["'])(.*)\1$/, '$2').trim();
  }
  const titulo = datos['titulo'];
  const descripcion = datos['descripcion'];
  if (!titulo || !descripcion) throw new Error('Falta titulo o descripcion en el frontmatter');
  return {
    titulo,
    descripcion,
    borradorLegal: datos['borrador_legal'] === 'true',
    acordeon: datos['acordeon'] === 'true',
    cuerpo: m[2]!.trim(),
  };
}

/**
 * Reemplaza {{clave}}. Un bloque {{#clave}}…{{/clave}} queda solo si ese valor no está vacío (así un envío
 * deshabilitado no deja ni su título). Una clave desconocida es un error (así un typo no llega a la página).
 */
export function interpolar(md: string, valores: Readonly<Record<string, string>>): string {
  const valorDe = (clave: string) => {
    const valor = valores[clave];
    if (valor === undefined) throw new Error(`Valor desconocido en la página: {{${clave}}}`);
    return valor;
  };
  let texto = md.replace(/\r\n?/g, '\n');
  let anterior: string;
  do {
    anterior = texto;
    texto = texto.replace(/\{\{#([a-z_]+)\}\}\n?([\s\S]*?)\{\{\/\1\}\}/g, (_m, clave: string, cuerpo: string) => (valorDe(clave) ? cuerpo : ''));
  } while (texto !== anterior);
  const sinCerrar = /\{\{[#/][^}]*\}\}/.exec(texto);
  if (sinCerrar) throw new Error(`Bloque mal cerrado en la página: ${sinCerrar[0]}`);
  return texto.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (_m, clave: string) => valorDe(clave));
}

/** Texto de settings en una sola línea (sin saltos que armen bloques nuevos). */
function linea(texto: string | undefined): string {
  return (texto ?? '').replace(/\s+/g, ' ').trim();
}

/** Vacío o "A confirmar" (el valor del seed) cuenta como dato faltante. */
function oCompletar(texto: string | undefined, falta: string): string {
  const limpio = linea(texto);
  return limpio && !/^a confirmar$/i.test(limpio) ? limpio : `[COMPLETAR: ${falta}]`;
}

function horas(n: number): string {
  if (n % 24 === 0) {
    const dias = n / 24;
    return `${String(n)} horas (${String(dias)} ${dias === 1 ? 'día' : 'días'})`;
  }
  return `${String(n)} ${n === 1 ? 'hora' : 'horas'}`;
}

function listaHumana(items: readonly string[], conjuncion = 'o'): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} ${conjuncion} ${items.at(-1) as string}`;
}

function pct(n: number): string {
  return formatearPorcentaje(n, Number.isInteger(n) ? 0 : 2);
}

/**
 * Valores en vivo para las páginas ({{clave}}): envíos, envío gratis, plazos de reserva, cuotas y descuentos.
 * Todos son texto Markdown de una línea.
 */
export function valoresTienda(config: ConfigPublica): Record<string, string> {
  const envios = ConfigEnviosSchema.safeParse(config.envios);
  const e = envios.success ? envios.data : {};
  const retiro = e.retiro_salinas;
  const montevideo = e.entrega_montevideo;
  const interior = e.agencia_interior;

  let descTransferencia = 0;
  let descEfectivo = 0;
  try {
    descTransferencia = descuentoTransferenciaPct(config);
    descEfectivo = descuentoEfectivoPct(config);
  } catch {
    // Config inválida: no se promete ningún descuento.
  }

  const agencias = interior?.agencias?.filter((a) => a.trim()) ?? [];
  const umbral = config.envio_gratis_umbral;
  const activos = enviosActivos(config);
  const cerca = [activos.retiro ? 'retiro en Salinas' : null, activos.montevideo ? 'entrega en Montevideo' : null].filter(Boolean).join(' o ');
  const cuandoLlega = [
    activos.despacho
      ? 'Preparamos tu pedido cuando se confirma el pago y lo despachamos en 24 a 72 horas hábiles.'
      : 'Preparamos tu pedido cuando se confirma el pago.',
    activos.interior ? 'Una vez enviado por agencia, la demora depende de la agencia.' : null,
    cerca ? `Para ${cerca}, coordinamos con vos por WhatsApp 🤎` : null,
  ];

  return {
    envio_gratis:
      umbral !== null && activos.despacho
        ? `**Envío gratis** en compras desde **${formatearPrecio(umbral)}**.`
        : activos.retiro
          ? 'El retiro en Salinas es siempre sin costo.'
          : '',
    hay_envios: activos.alguno ? 'si' : '',
    sin_envios: activos.alguno ? '' : 'Escribinos por [WhatsApp](/contacto) y coordinamos juntas cómo recibís tu pedido 🤎',
    cuando_llega: activos.alguno ? cuandoLlega.filter(Boolean).join(' ') : '',
    efectivo_cuando: cuandoEnEfectivo(activos.efectivo),
    retiro_salinas: retiro?.habilitado
      ? `Pasás a buscar tu pedido sin costo por **${oCompletar(retiro.direccion, 'dirección de retiro en Salinas')}**. Horarios: ${oCompletar(retiro.horarios, 'horarios de retiro')}. Te avisamos por WhatsApp cuando esté pronto para retirar.`
      : '',
    entrega_montevideo: montevideo?.habilitado
      ? `Te lo llevamos a tu casa${linea(montevideo.dias) ? ` los **${linea(montevideo.dias).toLowerCase()}**` : ''}. Costo: ${typeof montevideo.precio === 'number' && montevideo.precio > 0 ? `**${formatearPrecio(montevideo.precio)}**` : '**sin costo**'}.`
      : '',
    agencia_interior: interior?.habilitado
      ? `Despachamos por agencia${agencias.length > 0 ? ` (**${listaHumana(agencias)}**)` : ''}. ${
          interior.modo === 'precio_fijo' && typeof interior.precio === 'number'
            ? `El envío cuesta **${formatearPrecio(interior.precio)}**.`
            : 'El envío lo pagás al recibirlo en la agencia, según su tarifa.'
        } Cuando lo despachamos te pasamos el número de seguimiento.`
      : '',
    cuotas: config.cuotas_sin_interes_max > 1 ? `hasta **${String(config.cuotas_sin_interes_max)} cuotas sin interés**` : 'en un pago',
    descuento_transferencia: descTransferencia > 0 ? `**${pct(descTransferencia)} off**` : 'el precio de lista',
    descuento_efectivo: descEfectivo > 0 ? `**${pct(descEfectivo)} off**` : 'el precio de lista',
    reserva_transferencia: horas(config.horas_reserva_transferencia_inicial),
    reserva_comprobante: horas(config.horas_reserva_con_comprobante),
    reserva_efectivo: horas(config.horas_reserva_efectivo),
    reserva_mercadopago: horas(config.horas_reserva_mercadopago ?? 2),
  };
}

/**
 * Preguntas frecuentes: "## " son grupos (h2) y cada "### " es una pregunta que se abre en un <details>
 * con su respuesta. Lo que va antes de la primera pregunta se renderiza normal.
 */
export function faqAHtml(md: string): string {
  const idUnico = generadorIds();
  const partes: string[] = [];
  let pregunta: string | null = null;
  let cuerpo: string[] = [];
  const cerrar = () => {
    const html = markdownAHtml(cuerpo.join('\n'), idUnico);
    if (pregunta === null) partes.push(html);
    else {
      partes.push(
        `<details id="${idUnico(pregunta)}"><summary>${enLinea(pregunta)}</summary><div class="respuesta">${html}</div></details>`,
      );
    }
    cuerpo = [];
  };
  for (const l of md.replace(/\r\n?/g, '\n').split('\n')) {
    const titulo = TITULO_MD.exec(l);
    if (titulo?.[1] === '###') {
      cerrar();
      pregunta = titulo[2]!;
    } else if (titulo?.[1] === '##') {
      cerrar();
      pregunta = null;
      partes.push(markdownAHtml(l, idUnico));
    } else cuerpo.push(l);
  }
  cerrar();
  return partes.join('');
}
