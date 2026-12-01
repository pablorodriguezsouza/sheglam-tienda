/**
 * Sección "Clientas" del panel (fase 6b): respuestas de admin_clientas / admin_listar_suscriptoras /
 * admin_exportar_suscriptoras validadas con Zod, la entrada de los formularios y el CSV de suscriptoras
 * activas. Sin dependencias de Astro (tests/unit/clientas.test.ts).
 */
import { z } from 'zod';

const Entero = z.number().int();
const Fecha = z.string();

export const ClientasSchema = z.object({
  generado_at: Fecha,
  suscriptoras: z.object({ activas: Entero, pendientes: Entero, bajas: Entero }),
  avisos: z.object({ pendientes: Entero, listos: Entero, enviados: Entero }),
  avisos_por_variante: z.array(
    z.object({
      producto_id: z.uuid(),
      producto: z.string(),
      talle: z.string(),
      color: z.string(),
      disponible: Entero,
      pendientes: Entero,
      listos: Entero,
      enviados: Entero,
      ultimo_envio: Fecha.nullable(),
    }),
  ),
  emails_hoy: z.object({ suscripciones: Entero, max_suscripciones: Entero, enviados: Entero, max_dia: Entero }),
  ajustes: z.object({ max_emails_suscripciones_dia: Entero, max_avisos_stock_por_email: Entero, version: Fecha }),
});
export type Clientas = z.infer<typeof ClientasSchema>;

export const ESTADOS_SUSCRIPTORA = ['activas', 'pendientes', 'bajas'] as const;
export type EstadoSuscriptora = (typeof ESTADOS_SUSCRIPTORA)[number];
export const ETIQUETA_ESTADO_SUSCRIPTORA: Readonly<Record<EstadoSuscriptora, string>> = {
  activas: 'Activas',
  pendientes: 'Sin confirmar',
  bajas: 'Bajas',
};
export const POR_PAGINA_SUSCRIPTORAS = 50;

export const ETIQUETA_ORIGEN: Readonly<Record<string, string>> = { footer: 'Pie de página', inicio: 'Inicio', pagina: 'Página Newsletter' };
export const ETIQUETA_BAJA: Readonly<Record<string, string>> = { link: 'Link del email', un_clic: 'Botón del correo', admin: 'Desde el panel' };

export const ListadoSuscriptorasSchema = z.object({
  total: Entero,
  filas: z.array(
    z.object({
      id: z.uuid(),
      email: z.string(),
      origen: z.string(),
      consentimiento_at: Fecha,
      confirmado_at: Fecha.nullable(),
      baja_at: Fecha.nullable(),
      baja_origen: z.string().nullable(),
    }),
  ),
});
export type ListadoSuscriptoras = z.infer<typeof ListadoSuscriptorasSchema>;

export const ExportarSuscriptorasSchema = z.array(
  z.object({ id: z.uuid(), email: z.string(), origen: z.string(), consentimiento_at: Fecha, confirmado_at: Fecha }),
);
export type FilaExportar = z.infer<typeof ExportarSuscriptorasSchema>[number];

export function filtrosSuscriptoras(params: URLSearchParams): { estado: EstadoSuscriptora; pagina: number } {
  const estado = params.get('estado');
  const pagina = Number(params.get('pagina') ?? '1');
  return {
    estado: (ESTADOS_SUSCRIPTORA as readonly string[]).includes(estado ?? '') ? (estado as EstadoSuscriptora) : 'activas',
    pagina: Number.isInteger(pagina) && pagina >= 1 && pagina <= 10_000 ? pagina : 1,
  };
}

export function urlClientas(estado: EstadoSuscriptora, pagina = 1, aviso?: string): string {
  const p = new URLSearchParams({ estado });
  if (pagina > 1) p.set('pagina', String(pagina));
  if (aviso) p.set('aviso', aviso);
  return `/admin/clientas?${p.toString()}`;
}

// ---------------------------------------------------------------------------
// Formularios (POST /api/admin/clientas/accion)
// ---------------------------------------------------------------------------
const enteroDeTexto = (mensaje: string, min: number, max: number) =>
  z
    .string()
    .trim()
    .regex(/^\d{1,5}$/, mensaje)
    .transform(Number)
    .pipe(z.number().int().min(min, mensaje).max(max, mensaje));

export const AccionClientasSchema = z.discriminatedUnion('accion', [
  z.object({ accion: z.literal('baja'), id: z.uuid(), estado: z.enum(ESTADOS_SUSCRIPTORA).catch('activas') }),
  z.object({
    accion: z.literal('ajustes'),
    max_emails_suscripciones_dia: enteroDeTexto('Emails por día para newsletter y avisos: de 0 a 10.000.', 0, 10_000),
    max_avisos_stock_por_email: enteroDeTexto('Avisos de stock por email: de 1 a 100.', 1, 100),
    version: z.string().min(10).max(40),
  }),
]);

// ---------------------------------------------------------------------------
// CSV de suscriptoras activas
// ---------------------------------------------------------------------------
/**
 * Celda CSV segura: entre comillas (con las comillas duplicadas) y, si empieza con = + - @ tab o CR, con un
 * apóstrofo adelante (que una planilla no la ejecute como fórmula: "CSV injection").
 */
export function celdaCsv(valor: string): string {
  const seguro = /^[=+\-@\t\r]/.test(valor) ? `'${valor}` : valor;
  return `"${seguro.replaceAll('"', '""')}"`;
}

/**
 * CSV (UTF-8 con BOM, para que Excel muestre bien las tildes; separado por comas; CRLF). Columnas: email,
 * confirmada (fecha), consentimiento (fecha), origen y el link de baja firmado de cada una (para pegarlo en
 * los emails que se manden desde otra herramienta).
 */
export function csvSuscriptoras(filas: readonly (FilaExportar & { link_baja: string })[]): string {
  const encabezado = ['email', 'confirmada_el', 'consentimiento_el', 'origen', 'link_baja'];
  const lineas = filas.map((f) =>
    [f.email, f.confirmado_at, f.consentimiento_at, ETIQUETA_ORIGEN[f.origen] ?? f.origen, f.link_baja].map(celdaCsv).join(','),
  );
  return `﻿${[encabezado.join(','), ...lineas].join('\r\n')}\r\n`;
}

/** 'suscriptoras-activas-2026-11-30.csv' (fecha de Montevideo). */
export function nombreArchivoCsv(ahora: Date): string {
  const dia = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Montevideo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ahora);
  return `suscriptoras-activas-${dia}.csv`;
}
