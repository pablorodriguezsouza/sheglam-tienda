/**
 * Panel → Temas: la respuesta de admin_temas(), los formularios de /api/admin/temas/accion y los textos que
 * explican qué se ve en la tienda y por qué. Sin dependencias de Astro (tests/unit/temas.test.ts).
 */
import { z } from 'zod';
import { CAMPOS_TEXTO, CLAVES_TEMA, MAX_TEXTO, TEMAS, esClaveTema, type ClaveTema } from './definiciones';
import { largo, leerTextos, type TextosGuardados } from './resolver';

/** 'AAAA-MM-DD' de una fecha que existe (2027-02-30 no). */
export function esDia(valor: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(valor)) return false;
  const fecha = new Date(`${valor}T00:00:00Z`);
  return !Number.isNaN(fecha.getTime()) && fecha.toISOString().startsWith(valor);
}

const Dia = z.string().refine(esDia);

export const AdminTemasSchema = z.object({
  /** Hoy en Uruguay, según la base. */
  hoy: Dia,
  modo: z.enum(['auto', 'manual', 'normal']),
  clave_manual: z.string().nullable(),
  vigente: z.string().nullable(),
  temas: z.array(z.object({ clave: z.string(), desde: Dia.nullable(), hasta: Dia.nullable(), textos: z.record(z.string(), z.unknown()) })),
});
export type AdminTemas = z.infer<typeof AdminTemasSchema>;

export const RespuestaFechasSchema = z.union([
  z.object({ ok: z.literal(true), cambiado: z.boolean(), modo: z.enum(['auto', 'manual', 'normal']), hoy: Dia }),
  z.object({ ok: z.literal(false), error: z.literal('se_pisa'), con: z.string(), desde: Dia, hasta: Dia }),
]);

/** Orden en el panel: como van llegando en el año, empezando por las fiestas. */
export const ORDEN_PANEL: readonly ClaveTema[] = ['navidad-bordo', 'navidad-rojo', 'anio-nuevo', 'san-valentin', 'pascua'];

/** '2026-12-08' → '8/12/2026'. */
export function formatearDia(dia: string): string {
  const [a, m, d] = dia.split('-').map(Number) as [number, number, number];
  return `${String(d)}/${String(m)}/${String(a)}`;
}

export type EstadoFechas = 'sin_fechas' | 'futuro' | 'en_fechas' | 'pasado';

export function estadoFechas(desde: string | null, hasta: string | null, hoy: string): EstadoFechas {
  if (!desde || !hasta) return 'sin_fechas';
  if (hoy < desde) return 'futuro';
  return hoy > hasta ? 'pasado' : 'en_fechas';
}

export interface TarjetaTema {
  clave: ClaveTema;
  desde: string | null;
  hasta: string | null;
  fechas: EstadoFechas;
  textos: TextosGuardados;
  /** Es el que ven las clientas ahora. */
  enLaTienda: boolean;
  activadoAMano: boolean;
}

export function tarjetasDe(datos: AdminTemas): TarjetaTema[] {
  return ORDEN_PANEL.map((clave) => {
    const fila = datos.temas.find((t) => t.clave === clave);
    const desde = fila?.desde ?? null;
    const hasta = fila?.hasta ?? null;
    return {
      clave,
      desde,
      hasta,
      fechas: estadoFechas(desde, hasta, datos.hoy),
      textos: leerTextos(fila?.textos ?? {}),
      enLaTienda: datos.vigente === clave,
      activadoAMano: datos.modo === 'manual' && datos.clave_manual === clave,
    };
  });
}

const nombreDe = (clave: string | null) => (esClaveTema(clave) ? TEMAS[clave].nombre : null);

/** Lo que dice arriba de todo: qué ven las clientas ahora y por qué. */
export function resumenEstado(datos: AdminTemas): { titulo: string; detalle: string } {
  const titulo = nombreDe(datos.vigente) ?? 'Diseño normal';
  if (datos.modo === 'manual') return { titulo, detalle: 'Lo activaste a mano: queda puesto hasta que lo cambies. Las fechas no lo apagan.' };
  if (datos.modo === 'normal') return { titulo, detalle: 'Volviste al diseño normal: ningún tema se prende solo, aunque tenga fechas.' };
  const vigente = datos.temas.find((t) => t.clave === datos.vigente);
  if (vigente?.hasta) return { titulo, detalle: `Automático: se prendió por sus fechas y se apaga solo después del ${formatearDia(vigente.hasta)}.` };
  const proximo = datos.temas
    .filter((t) => t.desde !== null && t.desde > datos.hoy && esClaveTema(t.clave))
    .sort((a, b) => (a.desde as string).localeCompare(b.desde as string))[0];
  return {
    titulo,
    detalle: proximo
      ? `Automático: el próximo es «${nombreDe(proximo.clave) as string}», desde el ${formatearDia(proximo.desde as string)}.`
      : 'Automático: no hay ningún tema programado.',
  };
}

// ---------------------------------------------------------------------------
// Formularios (POST /api/admin/temas/accion)
// ---------------------------------------------------------------------------
const Clave = z.enum(CLAVES_TEMA);
const Texto = (maximo: number) => z.string().transform((t) => t.trim()).refine((t) => largo(t) <= maximo && !/\p{Cc}/u.test(t));

export const AccionTemasSchema = z.discriminatedUnion('accion', [
  z.object({ accion: z.literal('activar'), clave: Clave }),
  z.object({ accion: z.literal('normal') }),
  z.object({ accion: z.literal('automatico') }),
  z.object({ accion: z.literal('fechas'), clave: Clave, desde: z.string(), hasta: z.string() }),
  z.object({ accion: z.literal('quitar_fechas'), clave: Clave }),
  z.object({
    accion: z.literal('frases'),
    clave: Clave,
    anuncio: Texto(MAX_TEXTO.anuncio),
    frase: Texto(MAX_TEXTO.frase),
    titulo: Texto(MAX_TEXTO.titulo),
    bajada: Texto(MAX_TEXTO.bajada),
    boton: Texto(MAX_TEXTO.boton),
    /** Casilla "sumar las cuotas / promos al anuncio" (solo en los temas que suman algo). */
    sumar_extra: z.string().optional(),
  }),
  z.object({ accion: z.literal('restaurar'), clave: Clave }),
]);
export type AccionTemas = z.infer<typeof AccionTemasSchema>;
export type AccionFrases = Extract<AccionTemas, { accion: 'frases' }>;

/** Las fechas del formulario: código de aviso del error, o null si están bien. */
export function errorDeFechas(desde: string, hasta: string): 'tema-fechas-incompletas' | 'tema-fechas-invalidas' | 'tema-fechas-orden' | null {
  if (!desde || !hasta) return 'tema-fechas-incompletas';
  if (!esDia(desde) || !esDia(hasta) || desde < '2020-01-01' || hasta > '2100-12-31') return 'tema-fechas-invalidas';
  return hasta < desde ? 'tema-fechas-orden' : null;
}

/**
 * Lo que se guarda de las frases: solo lo que ella cambió (vacío o igual a la original no se guarda, así sigue
 * "la original"). La casilla destildada se guarda como sin_extra.
 */
export function textosParaGuardar(e: AccionFrases): TextosGuardados {
  const definicion = TEMAS[e.clave];
  const textos: TextosGuardados = {};
  for (const campo of CAMPOS_TEXTO) {
    if (e[campo] && e[campo] !== definicion.textos[campo]) textos[campo] = e[campo];
  }
  if (definicion.extra && !e.sumar_extra) textos.sin_extra = true;
  return textos;
}

/**
 * /admin/temas?aviso=…[&tema=…&…]#tema-<clave> (o #fechas-<clave> para lo que pasó con las fechas, así el
 * detalle queda a la vista). Solo códigos y claves conocidas: nunca texto libre.
 */
export function urlTemas(aviso: string, extra: { tema?: ClaveTema; con?: string; desde?: string; hasta?: string } = {}): string {
  const p = new URLSearchParams({ aviso });
  for (const [k, v] of Object.entries(extra)) if (v) p.set(k, v);
  const ancla = aviso.startsWith('tema-fechas') ? 'fechas' : 'tema';
  return `/admin/temas?${p.toString()}${extra.tema ? `#${ancla}-${extra.tema}` : ''}`;
}

/** El intento de fechas que se pisó (de la URL, validado): para explicarlo en la tarjeta y no perder lo escrito. */
export function pisadaDe(params: URLSearchParams): { tema: ClaveTema; con: ClaveTema; desde: string; hasta: string } | null {
  const tema = params.get('tema');
  const con = params.get('con');
  const desde = params.get('desde') ?? '';
  const hasta = params.get('hasta') ?? '';
  if (params.get('aviso') !== 'tema-fechas-pisadas' || !esClaveTema(tema) || !esClaveTema(con) || errorDeFechas(desde, hasta)) return null;
  return { tema, con, desde, hasta };
}
