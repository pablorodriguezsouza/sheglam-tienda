/**
 * Qué formas de recibir el pedido están habilitadas (panel → Configuración) y los textos que dependen de eso.
 * Regla de la dueña: lo deshabilitado no se muestra; la tienda no dice "no hacemos…". Puro
 * (tests/unit/envios.test.ts).
 */
import { ConfigEnviosSchema, METODOS_ENVIO, type MetodoEnvio } from './checkout/contrato';

export interface EnviosActivos {
  retiro: boolean;
  montevideo: boolean;
  interior: boolean;
  alguno: boolean;
  /** Se manda a algún lado (Montevideo o agencia): solo ahí tiene sentido hablar de envíos. */
  despacho: boolean;
  /** Envíos habilitados con los que se puede pagar en efectivo. */
  efectivo: MetodoEnvio[];
}

export function enviosActivos(config: { envios: unknown; efectivo_metodos_envio: readonly string[] }): EnviosActivos {
  const leidos = ConfigEnviosSchema.safeParse(config.envios);
  const envios = leidos.success ? leidos.data : {};
  const habilitado = (m: MetodoEnvio) => envios[m]?.habilitado === true;
  const retiro = habilitado('retiro_salinas');
  const montevideo = habilitado('entrega_montevideo');
  const interior = habilitado('agencia_interior');
  return {
    retiro,
    montevideo,
    interior,
    alguno: retiro || montevideo || interior,
    despacho: montevideo || interior,
    efectivo: METODOS_ENVIO.filter((m) => habilitado(m) && config.efectivo_metodos_envio.includes(m)),
  };
}

export const mayuscula = (texto: string) => texto.charAt(0).toUpperCase() + texto.slice(1);

function conY(items: readonly string[]): string {
  return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} y ${items.at(-1) as string}`;
}

/** "al retirar o contra entrega", según con qué envíos se acepta efectivo. '' = no se ofrece efectivo. */
export function cuandoEnEfectivo(metodos: readonly MetodoEnvio[]): string {
  const partes = [
    metodos.includes('retiro_salinas') ? 'al retirar' : null,
    metodos.some((m) => m !== 'retiro_salinas') ? 'contra entrega' : null,
  ];
  return partes.filter(Boolean).join(' o ');
}

/** La frase del pie de página. */
export function resumenEnvios(a: EnviosActivos): string {
  const partes = [a.interior ? 'envíos a todo el país' : null, a.retiro ? 'retiros en Salinas' : null, a.montevideo ? 'entregas en Montevideo' : null];
  const texto = conY(partes.filter((p): p is string => p !== null));
  return texto ? `${mayuscula(texto)}.` : 'Coordinamos tu entrega por WhatsApp.';
}

/** Para las descripciones (buscadores y al compartir): solo se promete "todo Uruguay" con agencia habilitada. */
export function fraseTodoUruguay(a: EnviosActivos | null): string {
  return a?.interior ? ' Envíos a todo Uruguay.' : '';
}

export interface Anuncio {
  texto: string;
  href?: string | undefined;
}

/** Anuncios de respaldo (cuando no hay ninguno cargado): solo lo que está habilitado. */
export function anunciosRespaldo(a: EnviosActivos, neutros: readonly Anuncio[]): readonly Anuncio[] {
  const cerca = [a.retiro ? 'Retiros en Salinas' : null, a.montevideo ? 'Entregas en Montevideo' : null].filter(Boolean).join(' · ');
  const anuncios: Anuncio[] = [
    ...(a.interior ? [{ texto: 'Envíos a todo el país 🚚', href: '/envios' }] : []),
    ...(cerca ? [{ texto: cerca }] : []),
  ];
  return anuncios.length > 0 ? anuncios : neutros;
}

export const MENSAJE_COORDINAR_ENTREGA = 'Escribinos por WhatsApp y coordinamos juntas cómo recibís tu pedido 🤎';
