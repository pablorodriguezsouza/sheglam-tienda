/**
 * POST /api/cupones/validar: vista previa del cupón en el carrito. Es solo informativa: el checkout
 * vuelve a validar todo (vigencia, usos, mínimo) en la misma transacción que reserva el stock.
 *
 * Contra la fuerza bruta de códigos:
 *   - el MISMO mensaje para cualquier cupón que no se pueda usar (no revela si el código existe);
 *   - rate limit por IP en todos sus niveles (LIMITES_IP.cupon: /64, /56, /48; /32, /24), cortando en el
 *     primero bloqueado: quien rota direcciones dentro de su /48 también choca. Si el bloqueado es una red
 *     amplia, no se le suma (suma en la conexión de quien insiste): el bloqueo se libera solo. Acá sí
 *     cuentan los niveles amplios sin captcha porque este 429 nunca deja a nadie sin comprar (ver abajo);
 *   - un contador GLOBAL de validaciones fallidas por hora (MAX_CUPONES_FALLIDOS_HORA) para un ataque
 *     repartido en muchas IPs: al pasarlo, 429 { error: 'limite_global' } a TODAS las validaciones nuevas
 *     (si fuera solo a las fallidas, el 429 diría "ese no es"), un ERROR en el log y, si está
 *     settings.email_avisos_admin, un email a la admin (uno por hora: src/lib/pedidos/avisos.ts).
 * Con cualquiera de los dos 429 la tienda NO se queda sin cupones: el carrito guarda el código como "se
 * valida al confirmar" y el checkout lo manda; ahí lo valida datos_checkout (con Turnstile) y, si sirve,
 * la respuesta es 409 'precio_cambio' con el total nuevo con el descuento.
 * (La vista previa no pide Turnstile: el widget se carga solo en /checkout, que ya lo exige al confirmar.)
 * Además (README): los códigos privados largos y aleatorios, y una regla de WAF para este endpoint.
 */
import { ValidarCuponSchema, type ValidarCuponRespuesta } from '../checkout/contrato';
import { LIMITES_IP, MAX_CUPONES_FALLIDOS_HORA } from '../checkout/limites';
import type { EnviadorEmail } from '../email/resend';
import { avisarAlerta } from './avisos';
import { WHATSAPP_RESPALDO } from './http';
import type { RepositorioPedidos } from './repositorio';
import { clavesServidor, describirError, limitesPorIp } from './seguridad';

/** Espera que se sugiere cuando se pasó el contador global (la ventana es de 1 hora). */
export const ESPERA_CUPONES_GLOBAL_SEGUNDOS = 15 * 60;

export interface RespuestaCupon {
  status: number;
  cuerpo: ValidarCuponRespuesta;
}

/**
 * 200 { ok: true, cupon } | 200 { ok: false, motivo } (cupón que no se puede usar)
 * 400 { ok: false, motivo } (código mal formado: no toca la base)
 * 429 { ok: false, error: 'limite', … } (esta conexión) | 429 { ok: false, error: 'limite_global', … } | 500
 * (los 429, con `whatsapp`: el link de la tienda)
 */
export async function validarCuponPreview(
  entrada: unknown,
  deps: {
    repo: RepositorioPedidos;
    ip: string;
    secreto: string;
    /** Link de WhatsApp de la tienda (settings) para los 429; si falta, el respaldo de desarrollo. */
    whatsapp?: string | undefined;
    /** Para tests: tope global de validaciones fallidas por hora. */
    maxFallidosHora?: number | undefined;
    /** Para el email de alerta a la admin (si además está settings.email_avisos_admin). */
    email?: EnviadorEmail | null | undefined;
    origen?: string | undefined;
    enSegundoPlano?: ((tarea: Promise<unknown>) => void) | undefined;
  },
): Promise<RespuestaCupon> {
  try {
    const parseo = ValidarCuponSchema.safeParse(entrada);
    if (!parseo.success || !/^[A-Za-z0-9_-]+$/.test(parseo.data.codigo)) {
      return { status: 400, cuerpo: { ok: false, motivo: 'Revisá el código del cupón' } };
    }

    const claves = await clavesServidor(deps.secreto);
    const espera = await deps.repo.limitarTasas(await limitesPorIp(claves, 'cupon', deps.ip, LIMITES_IP.cupon));
    if (espera > 0) {
      return { status: 429, cuerpo: { ok: false, error: 'limite', reintentarEnSegundos: espera, whatsapp: deps.whatsapp ?? WHATSAPP_RESPALDO } };
    }

    const resultado = await deps.repo.validarCupon(parseo.data.codigo, deps.maxFallidosHora ?? MAX_CUPONES_FALLIDOS_HORA);
    if (!resultado.ok && 'error' in resultado) {
      console.error(
        'cupones: ALERTA demasiadas validaciones de cupón fallidas en la última hora (posible fuerza bruta): la vista previa responde 429 (el checkout los sigue aplicando)',
      );
      await avisarAlerta(deps, 'alerta-cupones');
      return {
        status: 429,
        cuerpo: { ok: false, error: 'limite_global', reintentarEnSegundos: ESPERA_CUPONES_GLOBAL_SEGUNDOS, whatsapp: deps.whatsapp ?? WHATSAPP_RESPALDO },
      };
    }
    return { status: 200, cuerpo: resultado };
  } catch (error) {
    console.error(`cupones: error interno (${describirError(error)})`);
    return { status: 500, cuerpo: { ok: false, motivo: 'No pudimos validar el cupón. Probá de nuevo en un rato.' } };
  }
}
