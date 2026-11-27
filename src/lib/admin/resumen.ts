/**
 * Respuesta de admin_resumen() (supabase/migrations/20261127000001_admin.sql), validada con Zod antes de
 * mostrarla. Sin dependencias de Astro.
 */
import { z } from 'zod';

const Entero = z.number().int();
const Periodo = z.object({ cantidad: Entero, monto: Entero });
const ESTADOS = ['pendiente_pago', 'pagado', 'preparando', 'enviado', 'entregado', 'cancelado'] as const;
export type EstadoPedido = (typeof ESTADOS)[number];

const JobCron = z.object({
  nombre: z.string(),
  activo: z.boolean().nullable(),
  ultima_corrida: z.object({ estado: z.string().nullable(), inicio: z.string().nullable() }).nullable(),
  fallas_24h: Entero,
});

export const ResumenSchema = z.object({
  generado_at: z.string(),
  ventas: z.object({ hoy: Periodo, semana: Periodo, mes: Periodo }),
  pendientes_pago: z.object({ cantidad: Entero, con_comprobante: Entero, monto: Entero }),
  para_preparar: z.object({ cantidad: Entero, preparando: Entero }),
  para_revisar: z.object({ cantidad: Entero }),
  stock_bajo: z.object({
    umbral: Entero,
    cantidad: Entero,
    variantes: z.array(
      z.object({
        variante_id: z.string(),
        producto_id: z.string(),
        producto: z.string(),
        talle: z.string(),
        color: z.string(),
        sku: z.string(),
        disponible: Entero,
      }),
    ),
  }),
  ultimos_pedidos: z.array(
    z.object({
      id: z.string(),
      numero: Entero,
      nombre: z.string(),
      total: Entero,
      estado: z.enum(ESTADOS),
      metodo_pago: z.enum(['mercadopago', 'transferencia', 'efectivo']),
      created_at: z.string(),
      para_revisar: z.boolean(),
      con_comprobante: z.boolean(),
    }),
  ),
  cron: z.object({ ok: z.boolean(), mensaje: z.string(), jobs: z.array(JobCron) }),
});

export type Resumen = z.infer<typeof ResumenSchema>;

export const ETIQUETA_ESTADO: Readonly<Record<EstadoPedido, string>> = {
  pendiente_pago: 'Pendiente de pago',
  pagado: 'Pagado',
  preparando: 'Preparando',
  enviado: 'Enviado',
  entregado: 'Entregado',
  cancelado: 'Cancelado',
};

export const ETIQUETA_METODO_PAGO: Readonly<Record<Resumen['ultimos_pedidos'][number]['metodo_pago'], string>> = {
  mercadopago: 'Mercado Pago',
  transferencia: 'Transferencia',
  efectivo: 'Efectivo',
};

const FECHA_CORTA = new Intl.DateTimeFormat('es-UY', {
  timeZone: 'America/Montevideo',
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
});

/** "27 nov., 15:30" en hora de Montevideo. */
export function formatearFechaCorta(iso: string): string {
  return FECHA_CORTA.format(new Date(iso));
}
