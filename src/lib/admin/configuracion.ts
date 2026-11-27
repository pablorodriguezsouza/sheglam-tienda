/**
 * Configuración del panel (fase 5d): Zod de cada sección (lo que manda la isla; la base vuelve a validar con
 * sus reglas y CHECKs en admin_guardar_configuracion), la forma de lo que devuelve la base y el estado de las
 * integraciones (solo sí/no: NUNCA el valor de un secreto). Sin dependencias de Astro ni de Supabase:
 * tests/unit/admin-configuracion.test.ts, el servidor y la isla Configuracion.
 */
import { z } from 'zod';
import { descuentoTransferenciaPct } from '../precios/calcularPrecios';
import type { ConfigPrecios } from '../precios/tipos';
import { normalizarTelefonoUY } from '../validacion/uruguay';

export const SECCIONES_CONFIGURACION = ['pagos', 'banco', 'whatsapp', 'envios', 'plazos'] as const;
export type SeccionConfiguracion = (typeof SECCIONES_CONFIGURACION)[number];

/** Hasta 2 decimales (con tolerancia de coma flotante: 2.49 × 100 = 249.00000000000003). */
export const dosDecimales = (n: number) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-7;
const Pct = (etiqueta: string, max = 50) =>
  z
    .number(`Completá «${etiqueta}».`)
    .min(0, `«${etiqueta}» no puede ser negativo.`)
    .max(max, `«${etiqueta}» puede ser hasta ${String(max)} %.`)
    .refine(dosDecimales, `«${etiqueta}»: hasta 2 decimales.`);
const Horas = (etiqueta: string) => z.number(`Completá «${etiqueta}».`).int(`«${etiqueta}»: horas enteras.`).min(1, `«${etiqueta}»: mínimo 1 hora.`).max(168, `«${etiqueta}»: máximo 168 horas (una semana).`);
const Texto = (etiqueta: string, max: number) => z.string().trim().min(1, `Completá «${etiqueta}».`).max(max, `«${etiqueta}»: hasta ${String(max)} caracteres.`);
const TextoOpcional = (etiqueta: string, max: number) => z.string().trim().max(max, `«${etiqueta}»: hasta ${String(max)} caracteres.`).optional();

export const PagosSchema = z
  .object({
    mp_comision_pct: Pct('Comisión de Mercado Pago'),
    mp_cuotas_sin_interes_pct: Pct('Costo de las cuotas sin interés'),
    iva_pct: Pct('IVA sobre las comisiones'),
    cuotas_sin_interes_max: z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(9), z.literal(12)], 'Las cuotas pueden ser 1, 3, 6, 9 o 12.'),
    descuento_transferencia_pct_override: Pct('Descuento por transferencia').nullable(),
    descuento_efectivo_pct: Pct('Descuento en efectivo').nullable(),
  })
  .refine((c) => descuentoTransferenciaPct(c as ConfigPrecios) < 50, {
    message: 'Con esos números el descuento por transferencia daría 50 % o más (demasiado). Revisá las comisiones.',
    path: ['mp_comision_pct'],
  });
export type Pagos = z.infer<typeof PagosSchema>;

export const BancoSchema = z.object({
  banco: Texto('Banco', 60),
  titular: Texto('Titular', 80),
  tipo_cuenta: Texto('Tipo de cuenta', 40),
  numero: Texto('Número de cuenta', 40).regex(/^\d[\d .-]*\d$/, 'El número de cuenta solo puede tener números, espacios, puntos o guiones.'),
  moneda: z.enum(['UYU', 'USD'], 'Elegí la moneda.'),
});

/** El WhatsApp se escribe como se quiera ("099 123 456", "+598 99 123 456") y se guarda normalizado (59899123456). */
export const WhatsappSchema = z.object({
  whatsapp: z
    .string()
    .transform((t, ctx) => {
      const numero = normalizarTelefonoUY(t);
      if (!numero) {
        ctx.addIssue({ code: 'custom', message: 'Escribí un celular uruguayo válido, por ejemplo 099 123 456.' });
        return z.NEVER;
      }
      return numero;
    }),
});

const Precio = (etiqueta: string) => z.number(`Completá «${etiqueta}».`).int(`«${etiqueta}»: pesos enteros.`).min(0).max(100_000, `«${etiqueta}»: hasta $ 100.000.`);
export const METODOS_ENVIO_CONFIG = ['retiro_salinas', 'entrega_montevideo', 'agencia_interior'] as const;

export const EnviosSchema = z
  .object({
    retiro_salinas: z.object({ habilitado: z.boolean(), direccion: TextoOpcional('Dirección del retiro', 160), horarios: TextoOpcional('Horarios del retiro', 160) }),
    entrega_montevideo: z.object({ habilitado: z.boolean(), precio: Precio('Precio de la entrega en Montevideo'), dias: TextoOpcional('Días de entrega', 120) }),
    agencia_interior: z.object({
      habilitado: z.boolean(),
      modo: z.enum(['paga_al_recibir', 'precio_fijo']),
      agencias: z.array(z.string().trim().min(1).max(40, 'Cada agencia: hasta 40 caracteres.')).max(10, 'Hasta 10 agencias.'),
      precio: Precio('Precio del envío por agencia').nullable(),
    }),
    envio_gratis_umbral: z.number().int('Envío gratis: pesos enteros.').min(1).max(10_000_000).nullable(),
    efectivo_metodos_envio: z.array(z.enum(METODOS_ENVIO_CONFIG)),
  })
  .refine((e) => e.retiro_salinas.habilitado || e.entrega_montevideo.habilitado || e.agencia_interior.habilitado, {
    message: 'Dejá al menos una forma de envío habilitada.',
  })
  .refine((e) => e.agencia_interior.modo !== 'precio_fijo' || e.agencia_interior.precio !== null, {
    message: 'Con precio fijo, poné cuánto cuesta el envío por agencia.',
  })
  .refine((e) => !e.agencia_interior.habilitado || e.agencia_interior.agencias.length > 0, {
    message: 'Para enviar por agencia, escribí al menos una agencia.',
  });

export const PlazosSchema = z.object({
  horas_reserva_transferencia_inicial: Horas('Transferencia, al hacer el pedido'),
  horas_reserva_con_comprobante: Horas('Transferencia, con comprobante'),
  horas_reserva_efectivo: Horas('Efectivo'),
  horas_reserva_mercadopago: Horas('Mercado Pago'),
  horas_reserva_red_compartida: Horas('Muchos pedidos desde la misma red'),
  horas_reserva_revisar_contacto: Horas('Muchos pedidos del mismo contacto'),
  tope_reserva_pendientes_pct: z.number().min(1, 'El tope va de 1 a 100 %.').max(100, 'El tope va de 1 a 100 %.').refine(dosDecimales, 'Tope: hasta 2 decimales.').nullable(),
  stock_bajo_umbral: z.number('Completá «Aviso de stock bajo».').int().min(0).max(1000),
  max_emails_dia: z.number('Completá «Emails por día».').int().min(1, 'Emails por día: mínimo 1.').max(10_000, 'Emails por día: hasta 10.000.'),
  email_avisos_admin: z
    .string()
    .trim()
    .toLowerCase()
    .max(254)
    .refine((e) => e === '' || /^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/.test(e), 'El email para los avisos no es válido.')
    .transform((e) => (e === '' ? null : e))
    .nullable(),
});

const ESQUEMAS: Record<SeccionConfiguracion, z.ZodType> = {
  pagos: PagosSchema,
  banco: BancoSchema,
  whatsapp: WhatsappSchema,
  envios: EnviosSchema,
  plazos: PlazosSchema,
};

export const MAX_BYTES_CONFIGURACION = 16 * 1024;

/** { seccion, valores, version } → los valores ya normalizados (o el primer mensaje de error). */
export function validarGuardarConfiguracion(entrada: unknown):
  | { ok: true; seccion: SeccionConfiguracion; valores: unknown; version: string }
  | { ok: false; mensaje: string } {
  const base = z.object({ seccion: z.enum(SECCIONES_CONFIGURACION), valores: z.unknown(), version: z.string().min(10).max(40) }).safeParse(entrada);
  if (!base.success) return { ok: false, mensaje: 'No pudimos leer los datos. Recargá la página.' };
  const valores = ESQUEMAS[base.data.seccion].safeParse(base.data.valores);
  if (!valores.success) return { ok: false, mensaje: valores.error.issues[0]?.message ?? 'Revisá los datos.' };
  return { ok: true, seccion: base.data.seccion, valores: valores.data, version: base.data.version };
}

const InsumosSchema = z.object({
  mp_comision_pct: z.number(),
  mp_cuotas_sin_interes_pct: z.number(),
  iva_pct: z.number(),
  cuotas_sin_interes_max: z.number().int(),
  descuento_transferencia_pct_override: z.number().nullable(),
  descuento_efectivo_pct: z.number().nullable(),
});

export const RecalcularEntradaSchema = z.object({
  config: PagosSchema,
  /** null = todos los productos (no archivados). */
  categorias: z.array(z.uuid()).min(1, 'Elegí al menos una categoría.').max(100).nullable(),
  aplicar: z.boolean().optional(),
  esperados: z.object({ config: InsumosSchema, precios: z.record(z.string(), z.number().int()) }).optional(),
});

export const FilaRecalculoSchema = z.object({
  id: z.uuid(),
  nombre: z.string(),
  categoria: z.string().nullable(),
  antes: z.number().int(),
  neto: z.number().int(),
  despues: z.number().int(),
  precio_anterior: z.number().int().nullable(),
  precio_anterior_despues: z.number().int().nullable(),
});
export type FilaRecalculoBase = z.infer<typeof FilaRecalculoSchema>;
export const RecalculoSalidaSchema = z.object({
  ok: z.literal(true),
  aplicado: z.boolean(),
  pct_actual: z.number(),
  pct_nuevo: z.number(),
  config_actual: InsumosSchema,
  config_nueva: InsumosSchema,
  cambian: z.number().int(),
  productos: z.array(FilaRecalculoSchema),
  version: z.string().optional(),
});
export type RecalculoSalida = z.infer<typeof RecalculoSalidaSchema>;

export const GuardadoConfiguracionSchema = z.object({ ok: z.literal(true), version: z.string(), cambiados: z.array(z.string()) });

// ---------------------------------------------------------------------------
// Lo que devuelve admin_configuracion()
// ---------------------------------------------------------------------------
const ConfigEnviosGuardadaSchema = z
  .object({
    retiro_salinas: z.object({ habilitado: z.boolean().optional(), direccion: z.string().optional(), horarios: z.string().optional() }).partial().optional(),
    entrega_montevideo: z.object({ habilitado: z.boolean().optional(), precio: z.number().nullable().optional(), dias: z.string().optional() }).partial().optional(),
    agencia_interior: z
      .object({ habilitado: z.boolean().optional(), modo: z.string().optional(), agencias: z.array(z.string()).optional(), precio: z.number().nullable().optional() })
      .partial()
      .optional(),
  })
  .loose();

export const SettingsSchema = InsumosSchema.extend({
  datos_bancarios: z.object({ banco: z.string(), titular: z.string(), tipo_cuenta: z.string(), numero: z.string(), moneda: z.string() }).partial(),
  whatsapp: z.string().nullable(),
  envios: ConfigEnviosGuardadaSchema,
  envio_gratis_umbral: z.number().int().nullable(),
  efectivo_metodos_envio: z.array(z.string()),
  horas_reserva_transferencia_inicial: z.number().int(),
  horas_reserva_con_comprobante: z.number().int(),
  horas_reserva_efectivo: z.number().int(),
  horas_reserva_mercadopago: z.number().int(),
  horas_reserva_red_compartida: z.number().int(),
  horas_reserva_revisar_contacto: z.number().int(),
  tope_reserva_pendientes_pct: z.number().nullable(),
  stock_bajo_umbral: z.number().int(),
  max_emails_dia: z.number().int(),
  email_avisos_admin: z.string().nullable(),
});
export type Settings = z.infer<typeof SettingsSchema>;

const JobCron = z.object({ nombre: z.string(), activo: z.boolean().nullable().optional(), ultima_corrida: z.unknown().optional() }).loose();
export const ConfiguracionSchema = z.object({
  version: z.string(),
  settings: SettingsSchema,
  cron: z.object({ ok: z.boolean(), mensaje: z.string(), jobs: z.array(JobCron) }).loose(),
  categorias: z.array(z.object({ id: z.uuid(), nombre: z.string(), parent_id: z.uuid().nullable(), activa: z.boolean(), productos: z.number().int() })),
  productos: z.number().int(),
  historial: z.array(
    z.object({ id: z.number().int(), quien: z.string().nullable(), entidad: z.string(), entidad_id: z.string().nullable(), accion: z.string(), created_at: z.string() }),
  ),
});
export type Configuracion = z.infer<typeof ConfiguracionSchema>;

/** Los insumos de precios de settings, con el tipo de calcularPrecios. */
export function configPreciosDe(s: z.infer<typeof InsumosSchema>): ConfigPrecios {
  return {
    mp_comision_pct: s.mp_comision_pct,
    mp_cuotas_sin_interes_pct: s.mp_cuotas_sin_interes_pct,
    iva_pct: s.iva_pct,
    cuotas_sin_interes_max: s.cuotas_sin_interes_max as ConfigPrecios['cuotas_sin_interes_max'],
    descuento_transferencia_pct_override: s.descuento_transferencia_pct_override,
    descuento_efectivo_pct: s.descuento_efectivo_pct,
  };
}

// ---------------------------------------------------------------------------
// Estado de las integraciones (solo sí / no)
// ---------------------------------------------------------------------------
export interface Integracion {
  nombre: string;
  configurada: boolean;
  detalle: string;
}

const hay = (v: string | undefined) => (v?.trim() ?? '') !== '';
const esPruebaTurnstile = (v: string | undefined) => /^[123]x0+/.test(v?.trim() ?? '');

/** Qué variables del servidor están cargadas. Recibe los valores pero devuelve SOLO booleanos y textos fijos. */
export function estadoIntegraciones(env: {
  MP_ACCESS_TOKEN?: string | undefined;
  MP_WEBHOOK_SECRET?: string | undefined;
  RESEND_API_KEY?: string | undefined;
  PUBLIC_TURNSTILE_SITE_KEY?: string | undefined;
  TURNSTILE_SECRET_KEY?: string | undefined;
  PEDIDOS_HMAC_SECRET?: string | undefined;
  CRON_SECRET?: string | undefined;
}): Integracion[] {
  const turnstile = hay(env.PUBLIC_TURNSTILE_SITE_KEY) && hay(env.TURNSTILE_SECRET_KEY);
  const turnstilePrueba = esPruebaTurnstile(env.PUBLIC_TURNSTILE_SITE_KEY) || esPruebaTurnstile(env.TURNSTILE_SECRET_KEY);
  return [
    { nombre: 'Mercado Pago (MP_ACCESS_TOKEN)', configurada: hay(env.MP_ACCESS_TOKEN), detalle: 'Sin esto no se ofrece pagar con tarjeta.' },
    { nombre: 'Avisos de Mercado Pago (MP_WEBHOOK_SECRET)', configurada: hay(env.MP_WEBHOOK_SECRET), detalle: 'Para que los pagos se confirmen solos. Obligatorio en producción.' },
    { nombre: 'Emails (RESEND_API_KEY)', configurada: hay(env.RESEND_API_KEY), detalle: 'Sin esto no salen los emails a las clientas ni los avisos.' },
    {
      nombre: 'Anti-robots del checkout (Turnstile)',
      configurada: turnstile && !turnstilePrueba,
      detalle: turnstilePrueba ? 'Tiene claves de PRUEBA: en producción el checkout queda apagado.' : 'Obligatorio en producción (si falta, el checkout se apaga).',
    },
    {
      nombre: 'Secreto de los pedidos (PEDIDOS_HMAC_SECRET)',
      configurada: (env.PEDIDOS_HMAC_SECRET?.trim().length ?? 0) >= 32,
      detalle: 'Obligatorio en producción (32 caracteres o más).',
    },
    { nombre: 'Tareas programadas (CRON_SECRET)', configurada: hay(env.CRON_SECRET), detalle: 'Para revisar los pagos de Mercado Pago vencidos cada tanto.' },
  ];
}

