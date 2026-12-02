/**
 * Funciones SQL de la fase 6b (supabase/migrations/20261130000001_clientas.sql) que usa el servidor con la
 * SERVICE ROLE, con las respuestas validadas con Zod. Sin dependencias de Astro: los tests lo arman sobre
 * PGlite (tests/db) o con un doble.
 */
import { z } from 'zod';
import type { LlamarRpc } from '../pedidos/repositorio';

export const ORIGENES_NEWSLETTER = ['footer', 'inicio', 'pagina'] as const;
export type OrigenNewsletter = (typeof ORIGENES_NEWSLETTER)[number];

export const ResultadoSuscribirSchema = z.object({
  enviar: z.boolean(),
  motivo: z.enum(['enviar', 'activa', 'intervalo', 'destinatario', 'subtope', 'cuota']),
  id: z.uuid(),
  /** consentimiento_at en microsegundos (epoch): va firmado en el link de confirmación (ver firmas.ts). */
  consentimiento: z.number().int().positive(),
  alerta_cuota: z.boolean(),
});
export type ResultadoSuscribir = z.infer<typeof ResultadoSuscribirSchema>;

export const ResultadoConfirmarSchema = z.object({
  ok: z.boolean(),
  estado: z.enum(['confirmada', 'ya_confirmada', 'baja', 'no_existe']),
});
export type ResultadoConfirmar = z.infer<typeof ResultadoConfirmarSchema>;

export const ResultadoBajaNewsletterSchema = z.object({
  ok: z.boolean(),
  estado: z.enum(['baja', 'ya_baja', 'no_existe']),
});
export type ResultadoBajaNewsletter = z.infer<typeof ResultadoBajaNewsletterSchema>;

export const ResultadoAvisoStockSchema = z.object({
  ok: z.boolean(),
  motivo: z.enum(['creado', 'ya_existe', 'maximo', 'hay_stock', 'variante']),
});
export type ResultadoAvisoStock = z.infer<typeof ResultadoAvisoStockSchema>;

export const AvisoReclamadoSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  /** Cuándo se dio de alta (para la clave de idempotencia del email). */
  alta: z.string(),
  producto: z.string(),
  slug: z.string(),
  talle: z.string(),
  color: z.string(),
});
export type AvisoReclamado = z.infer<typeof AvisoReclamadoSchema>;

export const ResultadoReclamarSchema = z.object({
  avisos: z.array(AvisoReclamadoSchema),
  cuota_agotada: z.boolean(),
  alerta_cuota: z.boolean(),
  quedan: z.number().int().nonnegative(),
});
export type ResultadoReclamar = z.infer<typeof ResultadoReclamarSchema>;

export const ResultadoBajaAvisosSchema = z.object({
  ok: z.boolean(),
  estado: z.enum(['baja', 'no_existe']),
  cantidad: z.number().int().nonnegative(),
});
export type ResultadoBajaAvisos = z.infer<typeof ResultadoBajaAvisosSchema>;

const ESTADOS_PEDIDO = ['pendiente_pago', 'pagado', 'preparando', 'enviado', 'entregado', 'cancelado'] as const;
export type EstadoPedidoSeguimiento = (typeof ESTADOS_PEDIDO)[number];

export const SeguimientoSchema = z.object({
  numero: z.string(),
  estado: z.enum(ESTADOS_PEDIDO),
  creado_at: z.string(),
  metodo_envio: z.enum(['retiro_salinas', 'entrega_montevideo', 'agencia_interior']),
  metodo_pago: z.enum(['mercadopago', 'transferencia', 'efectivo']),
  agencia: z.string().nullable(),
  seguimiento: z.string().nullable(),
  reserva_vence_at: z.string().nullable(),
  total: z.number().int(),
  items: z.array(z.object({ nombre: z.string(), talle: z.string(), color: z.string(), cantidad: z.number().int() })),
  eventos: z.array(z.object({ estado: z.enum(ESTADOS_PEDIDO), fecha: z.string() })),
});
export type Seguimiento = z.infer<typeof SeguimientoSchema>;

export interface RepositorioClientas {
  suscribirNewsletter(entrada: {
    email: string;
    origen: OrigenNewsletter;
    version: string;
    intervaloSegundos: number;
    maxPorDestinatarioDia: number;
  }): Promise<ResultadoSuscribir>;
  /** `consentimiento`: el que firmó el link (con una baja registrada, solo uno posterior a la baja la levanta). */
  confirmarNewsletter(id: string, consentimiento: number): Promise<ResultadoConfirmar>;
  bajaNewsletter(id: string, origen: 'link' | 'un_clic'): Promise<ResultadoBajaNewsletter>;
  crearAvisoStock(varianteId: string, email: string): Promise<ResultadoAvisoStock>;
  reclamarAvisosStock(limite: number): Promise<ResultadoReclamar>;
  devolverAvisoStock(id: string): Promise<boolean>;
  bajaAvisosStock(id: string): Promise<ResultadoBajaAvisos>;
  /** null si el número y el email no coinciden (o el pedido no existe): la base no distingue. */
  seguimientoPedido(numero: number, email: string): Promise<Seguimiento | null>;
}

export function repositorioClientasDesdeRpc(rpc: LlamarRpc): RepositorioClientas {
  return {
    async suscribirNewsletter(e) {
      return ResultadoSuscribirSchema.parse(
        await rpc('suscribir_newsletter', {
          p_email: e.email,
          p_origen: e.origen,
          p_version: e.version,
          p_intervalo_segundos: e.intervaloSegundos,
          p_max_por_destinatario_dia: e.maxPorDestinatarioDia,
        }),
      );
    },
    async confirmarNewsletter(id, consentimiento) {
      return ResultadoConfirmarSchema.parse(await rpc('confirmar_newsletter', { p_id: id, p_consentimiento: consentimiento }));
    },
    async bajaNewsletter(id, origen) {
      return ResultadoBajaNewsletterSchema.parse(await rpc('baja_newsletter', { p_id: id, p_origen: origen }));
    },
    async crearAvisoStock(varianteId, email) {
      return ResultadoAvisoStockSchema.parse(await rpc('crear_aviso_stock', { p_variant_id: varianteId, p_email: email }));
    },
    async reclamarAvisosStock(limite) {
      return ResultadoReclamarSchema.parse(await rpc('reclamar_avisos_stock', { p_limite: limite }));
    },
    async devolverAvisoStock(id) {
      return z.boolean().parse(await rpc('devolver_aviso_stock', { p_id: id }));
    },
    async bajaAvisosStock(id) {
      return ResultadoBajaAvisosSchema.parse(await rpc('baja_avisos_stock', { p_id: id }));
    },
    async seguimientoPedido(numero, email) {
      const datos = await rpc('seguimiento_pedido', { p_numero: numero, p_email: email });
      return datos === null ? null : SeguimientoSchema.parse(datos);
    },
  };
}
