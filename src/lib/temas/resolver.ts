/**
 * De lo que dice la base (tema_publico: qué tema se ve y las frases cambiadas) a lo que se pinta. Todo lo que
 * llega se valida acá: un tema desconocido, un texto raro o una respuesta inesperada dan el diseño normal o la
 * frase de fábrica; nunca rompen la tienda. Puro (tests/unit/temas.test.ts).
 */
import { z } from 'zod';
import type { Catalogo } from '../catalogo/tipos';
import { CAMPOS_TEXTO, MAX_TEXTO, TEMAS, esClaveTema, type CampoTexto, type ClaveTema, type DefinicionTema, type ExtraAnuncio, type TextosTema } from './definiciones';

/** Las frases que la dueña cambió (lo que no está, es la de fábrica). */
export type TextosGuardados = Partial<Record<CampoTexto, string>> & { sin_extra?: boolean };

export interface TemaPublico {
  clave: ClaveTema;
  textos: TextosGuardados;
}

const CRUDO = z.object({ clave: z.string(), textos: z.record(z.string(), z.unknown()).catch({}) });

/** Largo como lo cuenta la base (por caracteres, no por unidades UTF-16: un emoji cuenta 1). */
export const largo = (texto: string) => [...texto].length;

export function leerTextos(crudo: Readonly<Record<string, unknown>>): TextosGuardados {
  const textos: TextosGuardados = {};
  for (const campo of CAMPOS_TEXTO) {
    const valor = crudo[campo];
    if (typeof valor !== 'string') continue;
    const limpio = valor.trim();
    if (limpio && largo(limpio) <= MAX_TEXTO[campo]) textos[campo] = limpio;
  }
  if (crudo['sin_extra'] === true) textos.sin_extra = true;
  return textos;
}

/** La respuesta de tema_publico(). null = diseño normal (también ante cualquier cosa que no se entienda). */
export function leerTemaPublico(datos: unknown): TemaPublico | null {
  const r = CRUDO.safeParse(datos);
  if (!r.success || !esClaveTema(r.data.clave)) return null;
  return { clave: r.data.clave, textos: leerTextos(r.data.textos) };
}

/** Lo que hace falta de la tienda para no prometer cuotas ni promos que no hay. */
export interface ContextoTema {
  cuotas: number;
  /** Hay alguna promo 2x vigente (el catálogo público solo trae las vigentes). */
  hayPromos2x: boolean;
}

export function contextoTema(catalogo: Pick<Catalogo, 'config' | 'promociones'>): ContextoTema {
  return {
    cuotas: catalogo.config.cuotas_sin_interes_max,
    hayPromos2x: catalogo.promociones.some((p) => p.tipo === 'n_por_precio' && p.cantidad === 2),
  };
}

/** Lo que se suma al anuncio, o null si no aplica (sin cuotas, sin promos 2x o el tema no suma nada). */
export function extraDeAnuncio(extra: ExtraAnuncio | null, contexto: ContextoTema): string | null {
  if (extra === 'cuotas') return contexto.cuotas > 1 ? `Hasta ${String(contexto.cuotas)} cuotas sin interés` : null;
  if (extra === 'promos') return contexto.hayPromos2x ? 'Promos 2x para compartir' : null;
  return null;
}

export function textosEfectivos(definicion: DefinicionTema, guardados: TextosGuardados): TextosTema {
  return Object.fromEntries(CAMPOS_TEXTO.map((c) => [c, guardados[c] ?? definicion.textos[c]])) as Record<CampoTexto, string>;
}

export interface TemaResuelto {
  clave: ClaveTema;
  definicion: DefinicionTema;
  textos: TextosTema;
  /** El anuncio completo (con las cuotas o promos si aplican). */
  anuncio: string;
  /** Mostrar el botón "Promos 2x" de la portada. */
  hayPromos2x: boolean;
}

export function resolverTema(tema: TemaPublico | null, contexto: ContextoTema): TemaResuelto | null {
  if (!tema) return null;
  const definicion = TEMAS[tema.clave];
  const textos = textosEfectivos(definicion, tema.textos);
  const extra = tema.textos.sin_extra ? null : extraDeAnuncio(definicion.extra, contexto);
  return {
    clave: tema.clave,
    definicion,
    textos,
    anuncio: extra ? `${textos.anuncio} · ${extra}` : textos.anuncio,
    hayPromos2x: contexto.hayPromos2x,
  };
}
