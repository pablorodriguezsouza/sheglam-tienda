/**
 * Checkout en una sola página, sin registro: contacto → envío → pago → confirmar.
 * Los totales que se muestran son una vista previa: el servidor recalcula todo desde la base
 * y si no coincide con lo que vio la clienta, avisa antes de crear el pedido.
 *
 * Reintentos: cada intento de compra lleva una claveIdempotencia (UUID v4) guardada en sessionStorage.
 * Si la respuesta se pierde (red, 5xx, límite) o Turnstile no verificó, se reusa la misma clave y el
 * servidor devuelve el MISMO pedido en lugar de crear otro (lo busca antes de pedir Turnstile). Con una
 * respuesta definitiva (creado o rechazado por los datos) se descarta.
 *
 * Tarjeta con Mercado Pago: POST /api/checkout/mercadopago (mismo cuerpo) devuelve checkoutUrl y el navegador
 * va a Mercado Pago SIN vaciar el carrito (si el pago no sale, la clienta vuelve y paga con transferencia); lo
 * vacía /pago/resultado cuando el pago está aprobado.
 */
import { cloneElement, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode, type RefObject, type SyntheticEvent } from 'react';
import { cuandoEnEfectivo, enviosActivos, mayuscula, MENSAJE_COORDINAR_ENTREGA } from '../../lib/envios';
import { costoEnvio, NOMBRE_ENVIO } from '../../lib/pedidos/envio';
import { descuentoEfectivoPct, descuentoTransferenciaPct } from '../../lib/precios/calcularPrecios';
import { formatearPrecio, formatearPorcentaje } from '../../lib/formato/moneda';
import { DEPARTAMENTOS, normalizarTelefonoUY, validarCedula } from '../../lib/validacion/uruguay';
import {
  CheckoutSolicitudSchema,
  LARGO_MAX_NOMBRE,
  MENSAJE_LIMITE_CHECKOUT,
  MENSAJE_NOMBRE,
  MENSAJE_NOMBRE_CARACTERES,
  normalizarNombre,
  type CheckoutMercadoPagoRespuesta,
  type CheckoutRespuesta,
  type CheckoutSolicitud,
  type ConfigEnvios,
  type MetodoEnvio,
  type MetodoPago,
  type Totales,
} from '../../lib/checkout/contrato';
import { vaciar } from '../../stores/carrito';
import { registrarEvento } from '../../lib/analitica';
import { totalesVistaPrevia, useCupon, useDatosCarrito } from '../carrito/useDatosCarrito';

interface Props {
  envios: ConfigEnvios;
  efectivoMetodosEnvio: string[];
  mercadoPagoDisponible: boolean;
  /** Site key de Cloudflare Turnstile (leída en runtime; solo si el servidor exige el token). */
  turnstileSiteKey?: string | null;
  /** WhatsApp de la tienda (E.164 sin "+"), para los avisos que piden escribirnos. */
  whatsapp?: string | null;
  /** ¿Salen emails (hay RESEND_API_KEY)? Sin emails no se promete la confirmación. */
  conEmails?: boolean;
  /** Plazos de reserva en horas (settings, vía la config pública), para explicarlos antes de confirmar. */
  plazos?: { transferencia: number; conComprobante: number; efectivo: number; mercadoPago: number } | null;
}

/** Cómo sigue la reserva según el método de pago elegido (los plazos salen de settings). */
function textoReserva(metodo: MetodoPago | '', plazos: Props['plazos']): string {
  if (plazos && metodo === 'mercadopago') {
    return `Te llevamos a Mercado Pago para pagar con tarjeta. Te reservamos el pedido ${String(plazos.mercadoPago)} h mientras pagás. No necesitás crear una cuenta.`;
  }
  if (plazos && metodo === 'transferencia') {
    return `Te reservamos el pedido ${String(plazos.transferencia)} h para que transfieras y subas el comprobante. Cuando lo subas, te lo guardamos ${String(plazos.conComprobante)} h más mientras lo confirmamos. No necesitás crear una cuenta.`;
  }
  if (plazos && metodo === 'efectivo') {
    return `Te reservamos el pedido ${String(plazos.efectivo)} h para coordinar el pago en efectivo. No necesitás crear una cuenta.`;
  }
  return 'Reservamos tu pedido al confirmar. No necesitás crear una cuenta.';
}

interface Formulario {
  nombre: string;
  email: string;
  telefono: string;
  cedula: string;
  metodoEnvio: MetodoEnvio | '';
  departamento: string;
  localidad: string;
  direccion: string;
  agencia: string;
  notas: string;
  metodoPago: MetodoPago | '';
  aceptaTerminos: boolean;
}

const VACIO: Formulario = {
  nombre: '',
  email: '',
  telefono: '',
  cedula: '',
  metodoEnvio: '',
  departamento: '',
  localidad: '',
  direccion: '',
  agencia: '',
  notas: '',
  metodoPago: '',
  aceptaTerminos: false,
};

const CLAVE_BORRADOR = 'sg-checkout-borrador';
const CLAVE_INTENTO = 'sg-checkout-intento-v1';
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const URL_SCRIPT_TURNSTILE = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
/** Misma que ACCION_TURNSTILE de src/lib/pedidos/turnstile.ts (no se importa: ese módulo es del servidor). */
const ACCION_TURNSTILE = 'checkout';

/** Mapeo de errores del servidor ("contacto.email") a campos del formulario. */
const CAMPO_SERVIDOR: Record<string, keyof Formulario> = {
  'contacto.nombre': 'nombre',
  'contacto.email': 'email',
  'contacto.telefono': 'telefono',
  'contacto.cedula': 'cedula',
  'envio.metodo': 'metodoEnvio',
  'envio.departamento': 'departamento',
  'envio.localidad': 'localidad',
  'envio.direccion': 'direccion',
  'envio.agencia': 'agencia',
  'envio.notas': 'notas',
  metodoPago: 'metodoPago',
  aceptaTerminos: 'aceptaTerminos',
};

/** Campos de error del servidor que no corresponden a un input (van en el aviso general). */
const CAMPOS_AVISO = ['solicitud', 'items', 'turnstile', 'cupon', 'totalEsperado', 'claveIdempotencia'];

export default function Checkout({ envios, efectivoMetodosEnvio, mercadoPagoDisponible, turnstileSiteKey = null, whatsapp = null, conEmails = false, plazos = null }: Props) {
  const { datos, lineas, items, cargando } = useDatosCarrito();
  const {
    cupon,
    sinValidar,
    alConfirmar,
    error: errorCupon,
    validando: validandoCupon,
    reintentar: reintentarCupon,
    invalidar: invalidarCupon,
    confirmarDelServidor: confirmarCuponDelServidor,
  } = useCupon();
  const [f, setF] = useState<Formulario>(VACIO);
  const [errores, setErrores] = useState<Partial<Record<keyof Formulario, string>>>({});
  const [aviso, setAviso] = useState<ReactNode>(null);
  const [enviando, setEnviando] = useState(false);
  const [totalConfirmado, setTotalConfirmado] = useState<number | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const intento = useRef<string | null>(null);
  /** Contenido de la compra con el que se usó la clave actual. */
  const firmaIntento = useRef<string | null>(null);
  const turnstile = useTurnstile(turnstileSiteKey);

  /**
   * Clave del intento de compra actual: la misma en todos los reintentos de la MISMA compra (así un
   * reintento, o volver "atrás" desde Mercado Pago, nunca crea un segundo pedido). Si cambió el contenido
   * (método de pago, carrito, datos), es otra compra: clave nueva.
   */
  function claveDeIntento(firma: string): string {
    if (!intento.current) {
      try {
        const guardada = JSON.parse(sessionStorage.getItem(CLAVE_INTENTO) ?? 'null') as { clave?: unknown; firma?: unknown } | null;
        if (guardada && typeof guardada.clave === 'string' && UUID_V4.test(guardada.clave) && typeof guardada.firma === 'string') {
          intento.current = guardada.clave;
          firmaIntento.current = guardada.firma;
        }
      } catch {
        /* sin storage o formato viejo: se crea una nueva */
      }
    }
    if (!intento.current || firmaIntento.current !== firma) {
      intento.current = crypto.randomUUID();
      firmaIntento.current = firma;
    }
    try {
      sessionStorage.setItem(CLAVE_INTENTO, JSON.stringify({ clave: intento.current, firma }));
    } catch {
      /* sin storage: vive en memoria mientras dure la página */
    }
    return intento.current;
  }
  function terminarIntento() {
    intento.current = null;
    firmaIntento.current = null;
    try {
      sessionStorage.removeItem(CLAVE_INTENTO);
    } catch {
      /* sin storage */
    }
  }

  // Borrador del formulario (solo en esta pestaña)
  useEffect(() => {
    try {
      const guardado = sessionStorage.getItem(CLAVE_BORRADOR);
      if (guardado) setF({ ...VACIO, ...(JSON.parse(guardado) as Partial<Formulario>), aceptaTerminos: false });
    } catch {
      /* sin storage */
    }
  }, []);
  useEffect(() => {
    try {
      const { aceptaTerminos: _a, ...resto } = f;
      sessionStorage.setItem(CLAVE_BORRADOR, JSON.stringify(resto));
    } catch {
      /* sin storage */
    }
  }, [f]);

  const opcionesEnvio = useMemo(() => {
    const op: { metodo: MetodoEnvio; titulo: string; detalle: string; costo: number; costoTexto: string }[] = [];
    const r = envios.retiro_salinas;
    if (r?.habilitado) {
      op.push({
        metodo: 'retiro_salinas',
        titulo: 'Retiro en Salinas',
        detalle: [r.direccion, r.horarios].filter((x) => x && x !== 'A confirmar').join(' · ') || 'Coordinamos por WhatsApp',
        costo: 0,
        costoTexto: 'Gratis',
      });
    }
    const m = envios.entrega_montevideo;
    if (m?.habilitado) {
      op.push({
        metodo: 'entrega_montevideo',
        titulo: 'Entrega en Montevideo',
        detalle: m.dias ? `Entregamos ${m.dias.toLowerCase()}` : 'Coordinamos el día por WhatsApp',
        costo: costoEnvio('entrega_montevideo', envios),
        costoTexto: typeof m.precio === 'number' ? formatearPrecio(m.precio) : 'A coordinar',
      });
    }
    const a = envios.agencia_interior;
    if (a?.habilitado) {
      const fijo = a.modo === 'precio_fijo' && typeof a.precio === 'number';
      op.push({
        metodo: 'agencia_interior',
        titulo: 'Interior por agencia',
        detalle: `${(a.agencias ?? []).join(', ')}${fijo ? '' : ' · Pagás el envío al recibir'}`,
        costo: costoEnvio('agencia_interior', envios),
        costoTexto: fijo ? formatearPrecio(a.precio ?? 0) : 'Al recibir',
      });
    }
    return op;
  }, [envios]);

  const envioElegido = opcionesEnvio.find((o) => o.metodo === f.metodoEnvio) ?? null;
  const efectivoPermitido = !f.metodoEnvio || efectivoMetodosEnvio.includes(f.metodoEnvio);
  // Solo lo habilitado: los textos del efectivo y si se muestra.
  const conEfectivo = enviosActivos({ envios, efectivo_metodos_envio: efectivoMetodosEnvio }).efectivo;
  const hayEfectivo = conEfectivo.length > 0;
  const momentoEfectivo = mayuscula(cuandoEnEfectivo(envioElegido && efectivoPermitido ? [envioElegido.metodo] : conEfectivo));

  // Si cambia el envío y el efectivo deja de estar permitido, se deselecciona.
  useEffect(() => {
    if (f.metodoPago === 'efectivo' && (!efectivoPermitido || !hayEfectivo)) setF((x) => ({ ...x, metodoPago: '' }));
  }, [efectivoPermitido, hayEfectivo, f.metodoPago]);
  // Un borrador con Mercado Pago elegido, cuando Mercado Pago no está disponible.
  useEffect(() => {
    if (f.metodoPago === 'mercadopago' && !mercadoPagoDisponible) setF((x) => ({ ...x, metodoPago: '' }));
  }, [mercadoPagoDisponible, f.metodoPago]);

  const totales: Totales | null = totalesVistaPrevia(
    datos,
    lineas,
    cupon,
    envioElegido ? { metodo: envioElegido.metodo, costo: envioElegido.costo } : null,
    f.metodoPago || null,
  );

  // Analítica (iniciar_checkout): una vez, cuando ya están las prendas. Solo ids, cantidades y precios de lista
  // de la vista previa (no cambia nada del pedido, que el servidor recalcula). No envía nada si no hay
  // herramientas activadas con consentimiento (src/lib/analitica.ts).
  const checkoutRegistrado = useRef(false);
  useEffect(() => {
    if (checkoutRegistrado.current || lineas.length === 0) return;
    checkoutRegistrado.current = true;
    const items = lineas.map((l) => ({ id: l.productoId, nombre: l.nombre, precio: l.precioLista, cantidad: l.cantidad, variante: `${l.talle} / ${l.color}` }));
    registrarEvento({ tipo: 'iniciar_checkout', items, valor: items.reduce((s, i) => s + i.precio * i.cantidad, 0) });
  }, [lineas]);

  const cambiar = <K extends keyof Formulario>(campo: K, valor: Formulario[K]) => {
    setF((x) => ({ ...x, [campo]: valor }));
    if (errores[campo]) setErrores((e) => ({ ...e, [campo]: undefined }));
  };

  function validarLocal(): Partial<Record<keyof Formulario, string>> {
    const e: Partial<Record<keyof Formulario, string>> = {};
    if (f.nombre.trim().length < 2) e.nombre = MENSAJE_NOMBRE;
    else if (normalizarNombre(f.nombre) === null) e.nombre = MENSAJE_NOMBRE_CARACTERES;
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(f.email.trim())) e.email = 'Revisá el email';
    if (!normalizarTelefonoUY(f.telefono)) e.telefono = 'Revisá el teléfono (ej. 099 123 456)';
    if (f.cedula.trim() && !validarCedula(f.cedula)) e.cedula = 'Revisá la cédula (ej. 1.234.567-2)';
    if (!f.metodoEnvio) e.metodoEnvio = 'Elegí cómo recibís tu pedido';
    if (f.metodoEnvio === 'entrega_montevideo' && f.direccion.trim().length < 5) e.direccion = 'Escribí la dirección de entrega';
    if (f.metodoEnvio === 'agencia_interior') {
      if (!f.departamento) e.departamento = 'Elegí el departamento';
      if (f.localidad.trim().length < 2) e.localidad = 'Escribí la localidad';
      if (!f.agencia) e.agencia = 'Elegí la agencia';
    }
    if (!f.metodoPago) e.metodoPago = 'Elegí cómo pagás';
    if (!f.aceptaTerminos) e.aceptaTerminos = 'Tenés que aceptar los términos y condiciones';
    return e;
  }

  function enfocarPrimerError(e: Partial<Record<keyof Formulario, string>>) {
    const primero = Object.keys(e)[0];
    if (!primero) return;
    requestAnimationFrame(() => {
      formRef.current?.querySelector<HTMLElement>(`[data-campo="${primero}"]`)?.focus();
    });
  }

  async function confirmar(ev: SyntheticEvent<HTMLFormElement>) {
    ev.preventDefault();
    setAviso(null);
    const e = validarLocal();
    setErrores(e);
    if (Object.keys(e).length > 0 || !totales || !f.metodoEnvio || !f.metodoPago) {
      // Aviso visible junto al botón: los errores de cada campo pueden quedar fuera de la vista.
      const cantidad = Object.keys(e).length;
      setAviso(
        cantidad > 0
          ? `Falta completar ${cantidad === 1 ? '1 dato' : `${String(cantidad)} datos`}: ${Object.values(e).join(' · ')}.`
          : 'Revisá los datos del pedido.',
      );
      enfocarPrimerError(e);
      return;
    }
    if (turnstile.activo && !turnstile.token) {
      setAviso('Esperá a que termine la verificación de seguridad (arriba del botón) y confirmá de nuevo.');
      return;
    }

    // Contenido de la compra (sin la clave ni el token de Turnstile): define si es "la misma compra".
    const contenido = {
      items: items.map((i) => ({ varianteId: i.varianteId, cantidad: i.cantidad })),
      contacto: { nombre: f.nombre, email: f.email.trim(), telefono: f.telefono, ...(f.cedula.trim() ? { cedula: f.cedula } : {}) },
      envio: {
        metodo: f.metodoEnvio,
        ...(f.metodoEnvio === 'entrega_montevideo' ? { departamento: 'Montevideo' as const } : {}),
        ...(f.metodoEnvio === 'agencia_interior' && f.departamento ? { departamento: f.departamento as (typeof DEPARTAMENTOS)[number] } : {}),
        ...(f.localidad.trim() ? { localidad: f.localidad } : {}),
        ...(f.direccion.trim() ? { direccion: f.direccion } : {}),
        ...(f.agencia ? { agencia: f.agencia } : {}),
        ...(f.notas.trim() ? { notas: f.notas } : {}),
      },
      metodoPago: f.metodoPago,
      // Solo si se aplica: un cupón válido que no llega al mínimo no se manda (el total ya lo excluye).
      // Uno que la vista previa no pudo validar (429) se manda igual: lo valida el servidor. Como el total
      // de la vista previa NO lo incluye, si sirve la respuesta es 409 'precio_cambio' con el total nuevo.
      ...(cupon && totales.cupon?.aplicado ? { cupon: cupon.codigo } : !cupon && alConfirmar ? { cupon: alConfirmar } : {}),
      aceptaTerminos: true,
      totalEsperado: totalConfirmado ?? totales.total,
    } satisfies Omit<CheckoutSolicitud, 'claveIdempotencia' | 'turnstile'>;
    const solicitud: CheckoutSolicitud = {
      ...contenido,
      claveIdempotencia: claveDeIntento(JSON.stringify(contenido)),
      ...(turnstile.token ? { turnstile: turnstile.token } : {}),
    };
    // Misma validación que el servidor, para no hacer un viaje en vano
    const local = CheckoutSolicitudSchema.safeParse(solicitud);
    if (!local.success) {
      const mapeados: Partial<Record<keyof Formulario, string>> = {};
      let general: string | null = null;
      for (const issue of local.error.issues) {
        const campo = CAMPO_SERVIDOR[issue.path.join('.')];
        if (campo && !mapeados[campo]) mapeados[campo] = issue.message;
        else if (!campo && !general) general = issue.path[0] === 'items' && issue.code !== 'custom' ? 'Revisá los productos de tu carrito.' : issue.message;
      }
      setErrores(mapeados);
      enfocarPrimerError(mapeados);
      if (Object.keys(mapeados).length === 0) setAviso(general ?? 'Revisá los datos del pedido.');
      return;
    }

    setEnviando(true);
    try {
      const conTarjeta = solicitud.metodoPago === 'mercadopago';
      const r = await fetch(conTarjeta ? '/api/checkout/mercadopago' : '/api/checkout', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(solicitud),
      });
      const cuerpo = (await r.json()) as CheckoutRespuesta | CheckoutMercadoPagoRespuesta;
      // Respuesta definitiva (se creó o se rechazó por los datos): el próximo intento lleva otra clave. Con
      // 'limite', 'interno' o 'turnstile' no se sabe si un intento anterior llegó a crearlo: se reusa la
      // misma (el servidor busca la clave antes de pedir Turnstile) para no duplicar el pedido.
      // Excepción, Mercado Pago creado: la clave se CONSERVA. Si la clienta vuelve "atrás" desde Mercado Pago y
      // confirma de nuevo con los mismos datos, el servidor devuelve el MISMO pedido y la misma checkoutUrl
      // (no se crea un segundo pedido pagable). Si cambió algo, el servidor responde error y recién ahí se
      // descarta la clave.
      const esPagoMercadoPago = cuerpo.ok && 'checkoutUrl' in cuerpo;
      if (!esPagoMercadoPago && (cuerpo.ok || (cuerpo.error !== 'limite' && cuerpo.error !== 'interno' && cuerpo.error !== 'turnstile'))) {
        terminarIntento();
      }
      if (cuerpo.ok && 'checkoutUrl' in cuerpo) {
        // Mercado Pago: el carrito y el borrador quedan (si el pago no sale, se vuelve a usar).
        window.location.assign(cuerpo.checkoutUrl);
        return;
      }
      if (cuerpo.ok) {
        vaciar();
        try {
          sessionStorage.removeItem(CLAVE_BORRADOR);
        } catch {
          /* sin storage */
        }
        // La respuesta ya dejó la cookie HttpOnly del pedido: la URL va sin token.
        window.location.assign(cuerpo.pedido.urlConfirmacion);
        return;
      }
      turnstile.reiniciar(); // los tokens son de un solo uso
      switch (cuerpo.error) {
        case 'validacion': {
          const mapeados: Partial<Record<keyof Formulario, string>> = {};
          const generales: string[] = [];
          for (const [k, v] of Object.entries(cuerpo.campos)) {
            const campo = CAMPO_SERVIDOR[k];
            if (campo) mapeados[campo] = v;
            else if (CAMPOS_AVISO.includes(k)) generales.push(v);
          }
          setErrores(mapeados);
          enfocarPrimerError(mapeados);
          setAviso(generales.length > 0 ? generales.join(' ') : 'Revisá los datos marcados.');
          break;
        }
        case 'turnstile':
          // El widget ya se reinició: con el token nuevo se confirma de nuevo con la MISMA clave.
          setAviso(cuerpo.motivo);
          break;
        case 'stock':
          setAviso(
            cuerpo.motivo ? (
              <span data-aviso-talle-reservado>
                {cuerpo.motivo}
                {whatsapp && (
                  <>
                    {' '}
                    <a href={`https://wa.me/${whatsapp}`} target="_blank" rel="noopener" className="font-semibold underline">
                      Abrir WhatsApp<span className="solo-lectores"> (abre en una pestaña nueva)</span>
                    </a>
                  </>
                )}
              </span>
            ) : (
              'Mientras comprabas se agotaron algunos talles. Revisá tu carrito y volvé a confirmar.'
            ),
          );
          // fuerza a recargar los datos de stock
          window.dispatchEvent(new StorageEvent('storage', { key: 'sg-carrito-v1' }));
          break;
        case 'precio_cambio': {
          setTotalConfirmado(cuerpo.totales.total);
          // El servidor aplicó un cupón: pasa a validado (la vista previa y el resumen lo muestran).
          if (cuerpo.cupon) confirmarCuponDelServidor(cuerpo.cupon);
          const cuponAplicado = !cupon && alConfirmar && cuerpo.cupon && cuerpo.totales.cupon?.aplicado ? cuerpo.totales : null;
          setAviso(
            cuponAplicado ? (
              <span data-aviso-cupon-aplicado>
                Aplicamos tu cupón <strong>{cuponAplicado.cupon?.codigo}</strong>: ahorrás {formatearPrecio(cuponAplicado.descuentoCupon)}. El nuevo
                total es <strong data-total-nuevo>{formatearPrecio(cuponAplicado.total)}</strong>. Si estás de acuerdo, confirmá de nuevo.
              </span>
            ) : (
              <>
                Los precios cambiaron mientras comprabas. El nuevo total es <strong>{formatearPrecio(cuerpo.totales.total)}</strong>. Si estás de
                acuerdo, confirmá de nuevo.
              </>
            ),
          );
          break;
        }
        case 'cupon':
          // Respuesta de negocio: el cupón no sirve para este pedido. Se saca y se recalcula el total.
          invalidarCupon(cuerpo.motivo);
          setTotalConfirmado(null);
          setAviso(`No pudimos aplicar el cupón: ${cuerpo.motivo}. Lo sacamos de tu pedido: revisá el total y confirmá de nuevo.`);
          break;
        case 'envio':
          setErrores({ metodoEnvio: cuerpo.motivo });
          enfocarPrimerError({ metodoEnvio: cuerpo.motivo });
          break;
        case 'pendientes':
          setAviso(
            <span data-aviso-pendientes>
              {cuerpo.motivo} <LinkWhatsApp href={whatsapp ? `https://wa.me/${whatsapp}` : cuerpo.whatsapp} />
            </span>,
          );
          break;
        case 'limite':
          // Todo 429 ofrece WhatsApp: la clienta nunca queda sin salida (el de settings; si no, el del servidor).
          setAviso(
            <span data-aviso-limite>
              {MENSAJE_LIMITE_CHECKOUT} <LinkWhatsApp href={whatsapp ? `https://wa.me/${whatsapp}` : cuerpo.whatsapp} />
            </span>,
          );
          break;
        case 'mercadopago':
          // El pedido se canceló (y se liberó la reserva): se puede reintentar o elegir transferencia.
          setAviso(<span data-aviso-mercadopago>{cuerpo.motivo}.</span>);
          break;
        default:
          setAviso('Tuvimos un problema al crear tu pedido. Probá de nuevo o escribinos por WhatsApp.');
      }
    } catch {
      turnstile.reiniciar();
      setAviso('No pudimos conectarnos. Revisá tu conexión y probá de nuevo.');
    } finally {
      setEnviando(false);
    }
  }

  if (!cargando && items.length === 0) {
    return (
      <div className="rounded-lg bg-cream-claro px-6 py-12 text-center">
        <p className="font-serif text-2xl font-bold italic">Tu carrito está vacío</p>
        <a href="/" className="btn btn-primario mt-6">
          Ir a la tienda
        </a>
      </div>
    );
  }

  const ahorroTransferencia = totales ? totales.totalPorMetodo.mercadopago - totales.totalPorMetodo.transferencia : 0;
  const ahorroEfectivo = totales ? totales.totalPorMetodo.mercadopago - totales.totalPorMetodo.efectivo : 0;
  const pctTransferencia = datos ? descuentoTransferenciaPct(datos.config) : 0;
  const pctEfectivo = datos ? descuentoEfectivoPct(datos.config) : 0;
  const cuotas = datos?.config.cuotas_sin_interes_max ?? 1;
  const totalTarjeta = totales?.totalPorMetodo.mercadopago ?? 0;
  const detalleTarjeta = !mercadoPagoDisponible
    ? 'Muy pronto: contado o en cuotas sin interés'
    : totales && cuotas > 1
      ? `Hasta ${String(cuotas)} cuotas sin interés de ${formatearPrecio(Math.ceil(totalTarjeta / cuotas))}`
      : totales
        ? 'Contado con tarjeta de crédito o débito'
        : 'Contado o en cuotas sin interés';

  return (
    <form ref={formRef} onSubmit={confirmar} noValidate className="grid grid-cols-1 gap-8 lg:grid-cols-[minmax(0,1fr)_24rem] lg:gap-12" data-checkout>
      <div className="space-y-10">
        {/* Resumen colapsable en mobile */}
        <details className="rounded-lg bg-cream-claro p-4 lg:hidden">
          <summary className="flex cursor-pointer list-none justify-between font-semibold">
            <span>Ver resumen ({items.reduce((s, i) => s + i.cantidad, 0)} productos)</span>
            <span>{totales ? formatearPrecio(totales.total) : '…'}</span>
          </summary>
          <div className="mt-4">
            <Resumen lineas={lineas} totales={totales} />
          </div>
        </details>

        <Seccion numero={1} titulo="Tus datos">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Campo id="nombre" etiqueta="Nombre y apellido" error={errores.nombre} className="sm:col-span-2">
              <input id="nombre" data-campo="nombre" autoComplete="name" value={f.nombre} onChange={(e) => cambiar('nombre', e.target.value)} maxLength={LARGO_MAX_NOMBRE} />
            </Campo>
            <Campo id="email" etiqueta="Email" ayuda={conEmails ? 'Te mandamos la confirmación del pedido' : 'Lo vas a usar para seguir tu pedido'} error={errores.email}>
              <input id="email" data-campo="email" type="email" autoComplete="email" inputMode="email" value={f.email} onChange={(e) => cambiar('email', e.target.value)} maxLength={120} />
            </Campo>
            <Campo id="telefono" etiqueta="Celular" ayuda="Para coordinar por WhatsApp" error={errores.telefono}>
              <input id="telefono" data-campo="telefono" type="tel" autoComplete="tel" inputMode="tel" placeholder="099 123 456" value={f.telefono} onChange={(e) => cambiar('telefono', e.target.value)} maxLength={20} />
            </Campo>
            <Campo id="cedula" etiqueta="Cédula (opcional)" ayuda={envios.agencia_interior?.habilitado ? 'Algunas agencias la piden para retirar' : ''} error={errores.cedula}>
              <input id="cedula" data-campo="cedula" inputMode="numeric" placeholder="1.234.567-2" value={f.cedula} onChange={(e) => cambiar('cedula', e.target.value)} maxLength={14} />
            </Campo>
          </div>
        </Seccion>

        <Seccion numero={2} titulo="¿Cómo lo recibís?">
          {opcionesEnvio.length === 0 && (
            <p className="mb-3 rounded-md bg-cream px-4 py-3" data-sin-envios>
              {MENSAJE_COORDINAR_ENTREGA}{' '}
              {whatsapp && (
                <a href={`https://wa.me/${whatsapp}`} target="_blank" rel="noopener" className="font-semibold underline">
                  Abrir WhatsApp<span className="solo-lectores"> (abre en una pestaña nueva)</span>
                </a>
              )}
            </p>
          )}
          <fieldset aria-describedby={errores.metodoEnvio ? 'error-metodoEnvio' : undefined}>
            <legend className="solo-lectores">Método de envío</legend>
            <div className="space-y-3">
              {opcionesEnvio.map((o, i) => (
                <Opcion
                  key={o.metodo}
                  nombre="metodoEnvio"
                  valor={o.metodo}
                  elegido={f.metodoEnvio === o.metodo}
                  onElegir={() => cambiar('metodoEnvio', o.metodo)}
                  titulo={o.titulo}
                  detalle={o.detalle}
                  derecha={totales?.envioGratis && o.costo > 0 ? 'Gratis' : o.costoTexto}
                  dataCampo={i === 0 ? 'metodoEnvio' : undefined}
                />
              ))}
            </div>
            {errores.metodoEnvio && <ErrorCampo id="error-metodoEnvio" texto={errores.metodoEnvio} />}
          </fieldset>

          {f.metodoEnvio === 'entrega_montevideo' && (
            <div className="mt-4 grid grid-cols-1 gap-4">
              <Campo id="direccion" etiqueta="Dirección en Montevideo" error={errores.direccion}>
                <input id="direccion" data-campo="direccion" autoComplete="street-address" placeholder="Calle, número, apto." value={f.direccion} onChange={(e) => cambiar('direccion', e.target.value)} maxLength={160} />
              </Campo>
              <Campo id="notas" etiqueta="Indicaciones (opcional)" error={errores.notas}>
                <textarea id="notas" data-campo="notas" rows={2} placeholder="Barrio, entre calles, horario que te queda bien" value={f.notas} onChange={(e) => cambiar('notas', e.target.value)} maxLength={300} />
              </Campo>
            </div>
          )}
          {f.metodoEnvio === 'agencia_interior' && (
            <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Campo id="departamento" etiqueta="Departamento" error={errores.departamento}>
                <select id="departamento" data-campo="departamento" autoComplete="address-level1" value={f.departamento} onChange={(e) => cambiar('departamento', e.target.value)}>
                  <option value="">Elegí…</option>
                  {DEPARTAMENTOS.map((d) => (
                    <option key={d} value={d}>
                      {d}
                    </option>
                  ))}
                </select>
              </Campo>
              <Campo id="localidad" etiqueta="Localidad" error={errores.localidad}>
                <input id="localidad" data-campo="localidad" autoComplete="address-level2" value={f.localidad} onChange={(e) => cambiar('localidad', e.target.value)} maxLength={80} />
              </Campo>
              <Campo id="agencia" etiqueta="Agencia" error={errores.agencia}>
                <select id="agencia" data-campo="agencia" value={f.agencia} onChange={(e) => cambiar('agencia', e.target.value)}>
                  <option value="">Elegí…</option>
                  {(envios.agencia_interior?.agencias ?? []).map((a) => (
                    <option key={a} value={a}>
                      {a}
                    </option>
                  ))}
                </select>
              </Campo>
              <Campo id="direccion" etiqueta="Dirección (opcional)" error={errores.direccion}>
                <input id="direccion" data-campo="direccion" autoComplete="street-address" value={f.direccion} onChange={(e) => cambiar('direccion', e.target.value)} maxLength={160} />
              </Campo>
            </div>
          )}
        </Seccion>

        <Seccion numero={3} titulo="¿Cómo pagás?">
          <fieldset aria-describedby={errores.metodoPago ? 'error-metodoPago' : undefined}>
            <legend className="solo-lectores">Método de pago</legend>
            <div className="space-y-3">
              <Opcion
                nombre="metodoPago"
                valor="transferencia"
                elegido={f.metodoPago === 'transferencia'}
                onElegir={() => cambiar('metodoPago', 'transferencia')}
                titulo="Transferencia bancaria"
                detalle={
                  ahorroTransferencia > 0 && pctTransferencia > 0
                    ? `−${formatearPorcentaje(pctTransferencia, 2)} · Ahorrás ${formatearPrecio(ahorroTransferencia)}`
                    : 'Te pasamos los datos al confirmar'
                }
                derecha={totales ? formatearPrecio(totales.totalPorMetodo.transferencia) : ''}
                dataCampo="metodoPago"
              />
              {hayEfectivo && (
                <Opcion
                  nombre="metodoPago"
                  valor="efectivo"
                  elegido={f.metodoPago === 'efectivo'}
                  onElegir={() => cambiar('metodoPago', 'efectivo')}
                  titulo="Efectivo"
                  detalle={
                    efectivoPermitido
                      ? ahorroEfectivo > 0
                        ? `${momentoEfectivo} · −${formatearPorcentaje(pctEfectivo, 2)} · Ahorrás ${formatearPrecio(ahorroEfectivo)}`
                        : momentoEfectivo
                      : `Disponible con ${conEfectivo.map((m) => NOMBRE_ENVIO[m]).join(' o ')}`
                  }
                  derecha={totales ? formatearPrecio(totales.totalPorMetodo.efectivo) : ''}
                  deshabilitada={!efectivoPermitido}
                />
              )}
              <Opcion
                nombre="metodoPago"
                valor="mercadopago"
                elegido={f.metodoPago === 'mercadopago'}
                onElegir={() => cambiar('metodoPago', 'mercadopago')}
                titulo="Tarjeta con Mercado Pago"
                detalle={detalleTarjeta}
                derecha={totales ? formatearPrecio(totalTarjeta) : ''}
                deshabilitada={!mercadoPagoDisponible}
              />
            </div>
            {errores.metodoPago && <ErrorCampo id="error-metodoPago" texto={errores.metodoPago} />}
          </fieldset>
          {totales && totales.descuentoMetodoPago > 0 && (
            <p className="mt-4 rounded-md bg-cream px-4 py-3 font-semibold" aria-live="polite" data-ahorro>
              Ahorrás {formatearPrecio(totales.descuentoMetodoPago)} pagando con {f.metodoPago === 'efectivo' ? 'efectivo' : 'transferencia'} 🤎
            </p>
          )}
        </Seccion>
      </div>

      <aside className="lg:sticky lg:top-24 lg:self-start" aria-labelledby="titulo-resumen">
        <div className="space-y-5 rounded-lg bg-cream-claro p-5">
          <h2 id="titulo-resumen" className="text-2xl">
            Tu pedido
          </h2>
          <div className="hidden lg:block">
            <Resumen lineas={lineas} totales={totales} />
          </div>
          <div className="lg:hidden">
            {totales && (
              <p className="flex justify-between text-lg font-semibold">
                <span>Total</span>
                <span>{formatearPrecio(totales.total)}</span>
              </p>
            )}
          </div>

          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              data-campo="aceptaTerminos"
              checked={f.aceptaTerminos}
              onChange={(e) => cambiar('aceptaTerminos', e.target.checked)}
              className="mt-0.5 size-5 shrink-0 accent-chocolate"
              aria-invalid={errores.aceptaTerminos ? true : undefined}
              aria-describedby={errores.aceptaTerminos ? 'error-aceptaTerminos' : undefined}
            />
            <span>
              Acepto los{' '}
              <a href="/terminos-y-condiciones" target="_blank" rel="noopener" className="underline">
                términos y condiciones
              </a>{' '}
              y la{' '}
              <a href="/privacidad" target="_blank" rel="noopener" className="underline">
                política de privacidad
              </a>
              .
            </span>
          </label>
          {errores.aceptaTerminos && <ErrorCampo id="error-aceptaTerminos" texto={errores.aceptaTerminos} />}

          {sinValidar && (
            <div role="status" className="rounded-md bg-cream px-4 py-3 text-sm" data-aviso-cupon>
              No pudimos validar tu cupón <strong>{sinValidar}</strong>. Si confirmás ahora, el pedido sale sin el descuento del cupón.{' '}
              <button type="button" className="font-semibold underline" onClick={() => void reintentarCupon()} disabled={validandoCupon}>
                {validandoCupon ? 'Validando…' : 'Volver a intentar'}
              </button>
            </div>
          )}
          {!cupon && alConfirmar && (
            <div role="status" className="rounded-md bg-cream px-4 py-3 text-sm" data-aviso-cupon-al-confirmar>
              Cupón <strong>{alConfirmar}</strong>: {errorCupon ?? 'lo aplicamos al confirmar si es válido'}. El total de arriba todavía no incluye
              el descuento.
            </div>
          )}

          {turnstile.activo && <div ref={turnstile.contenedor} className="min-h-[65px]" data-turnstile data-action={ACCION_TURNSTILE} />}

          {aviso && (
            <div role="alert" className="rounded-md border border-blush-ink/40 bg-blanco px-4 py-3 text-sm">
              {aviso}
            </div>
          )}

          <button type="submit" className="btn btn-primario w-full text-base" disabled={enviando || cargando || !totales} data-confirmar>
            {enviando
              ? 'Confirmando…'
              : `${f.metodoPago === 'mercadopago' ? 'Pagar con Mercado Pago' : 'Confirmar pedido'}${totales ? ` · ${formatearPrecio(totales.total)}` : ''}`}
          </button>
          <p className="text-center text-xs text-gris" data-plazo-checkout>
            {textoReserva(f.metodoPago, plazos)}
          </p>
        </div>
      </aside>
    </form>
  );
}

/** "Abrir WhatsApp" para los avisos que piden escribirnos (todo 429 trae uno: nadie queda sin salida). */
function LinkWhatsApp({ href }: { href: string }) {
  return (
    <a href={href} target="_blank" rel="noopener" className="font-semibold underline">
      Abrir WhatsApp<span className="solo-lectores"> (abre en una pestaña nueva)</span>
    </a>
  );
}

function Seccion({ numero, titulo, children }: { numero: number; titulo: string; children: ReactNode }) {
  return (
    <section aria-labelledby={`seccion-${numero}`}>
      <h2 id={`seccion-${numero}`} className="mb-4 flex items-center gap-3 text-2xl">
        <span className="grid size-8 place-items-center rounded-full bg-chocolate font-sans text-base not-italic text-cream" aria-hidden="true">
          {numero}
        </span>
        {titulo}
      </h2>
      {children}
    </section>
  );
}

function Campo({ id, etiqueta, ayuda, error, className = '', children }: { id: string; etiqueta: string; ayuda?: string; error?: string | undefined; className?: string; children: ReactElement<Record<string, unknown>> }) {
  const descripcion = [ayuda ? `${id}-ayuda` : null, error ? `error-${id}` : null].filter(Boolean).join(' ') || undefined;
  return (
    <div className={`campo ${className}`}>
      <label htmlFor={id} className="mb-1 block text-sm font-semibold">
        {etiqueta}
      </label>
      {cloneElement(children, {
        'aria-invalid': error ? true : undefined,
        'aria-describedby': descripcion,
        className: `w-full min-h-12 rounded-md border bg-blanco px-3 py-2 ${error ? 'border-blush-ink' : 'border-sand'}`,
      })}
      {ayuda && (
        <p id={`${id}-ayuda`} className="mt-1 text-xs text-gris">
          {ayuda}
        </p>
      )}
      {error && <ErrorCampo id={`error-${id}`} texto={error} />}
    </div>
  );
}

function ErrorCampo({ id, texto }: { id: string; texto: string }) {
  return (
    <p id={id} className="mt-1 text-sm font-medium text-blush-ink">
      {texto}
    </p>
  );
}

function Opcion(props: {
  nombre: string;
  valor: string;
  elegido: boolean;
  onElegir: () => void;
  titulo: string;
  detalle: string;
  derecha: string;
  deshabilitada?: boolean;
  dataCampo?: string | undefined;
}) {
  return (
    <label
      className={`flex cursor-pointer items-center gap-3 rounded-md border-2 px-4 py-3 transition-colors duration-150 ${
        props.elegido ? 'border-chocolate bg-cream-claro' : 'border-sand hover:border-chocolate-claro'
      } ${props.deshabilitada ? 'cursor-not-allowed opacity-60' : ''}`}
    >
      <input
        type="radio"
        name={props.nombre}
        value={props.valor}
        checked={props.elegido}
        onChange={props.onElegir}
        disabled={props.deshabilitada}
        data-campo={props.dataCampo}
        className="size-5 shrink-0 accent-chocolate"
      />
      <span className="flex-1">
        <span className="block font-semibold">{props.titulo}</span>
        <span className="block text-sm text-gris">{props.detalle}</span>
      </span>
      <span className="text-right font-semibold">{props.derecha}</span>
    </label>
  );
}

function Resumen({ lineas, totales }: { lineas: ReturnType<typeof useDatosCarrito>['lineas']; totales: Totales | null }) {
  return (
    <div className="space-y-4">
      <ul className="space-y-3">
        {lineas.map((l) => (
          <li key={l.varianteId} className="flex gap-3 text-sm">
            {l.imagen && <img src={l.imagen.src} srcSet={l.imagen.srcset} sizes="56px" alt="" width={56} height={70} className="h-17.5 w-14 rounded-sm bg-blanco object-cover" />}
            <span className="flex-1">
              <span className="block font-medium">{l.nombre}</span>
              <span className="text-gris">
                Talle {l.talle} · {l.color} · ×{l.cantidad}
              </span>
            </span>
            <span className="font-medium">{formatearPrecio(l.precioLista * l.cantidad)}</span>
          </li>
        ))}
      </ul>
      {totales && (
        <dl className="space-y-1.5 border-t border-sand pt-3 text-sm" data-resumen-totales>
          <Fila etiqueta="Subtotal" valor={formatearPrecio(totales.subtotal)} />
          {totales.promosAplicadas.map((p) => (
            <Fila key={p.id} etiqueta={`Promo ${p.nombre}`} valor={`−${formatearPrecio(p.ahorro)}`} destacada />
          ))}
          {totales.descuentoCupon > 0 && <Fila etiqueta={`Cupón ${totales.cupon?.codigo ?? ''}`} valor={`−${formatearPrecio(totales.descuentoCupon)}`} destacada />}
          {totales.descuentoMetodoPago > 0 && (
            <Fila etiqueta={`Descuento por método de pago (${formatearPorcentaje(totales.descuentoMetodoPagoPct, 2)})`} valor={`−${formatearPrecio(totales.descuentoMetodoPago)}`} destacada />
          )}
          <Fila etiqueta="Envío" valor={totales.envioGratis ? 'Gratis' : formatearPrecio(totales.costoEnvio)} />
          <div className="flex justify-between border-t border-sand pt-2 text-lg font-semibold" data-total>
            <dt>Total</dt>
            <dd>{formatearPrecio(totales.total)}</dd>
          </div>
        </dl>
      )}
    </div>
  );
}

function Fila({ etiqueta, valor, destacada = false }: { etiqueta: string; valor: string; destacada?: boolean }) {
  return (
    <div className={`flex justify-between gap-4 ${destacada ? 'text-blush-ink' : ''}`}>
      <dt>{etiqueta}</dt>
      <dd className="shrink-0">{valor}</dd>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Cloudflare Turnstile (obligatorio en producción). El script se carga solo acá (solo en /checkout) y solo
// si hay site key, que la página lee en runtime del servidor y pasa por prop.
// ---------------------------------------------------------------------------
interface ApiTurnstile {
  render(
    elemento: HTMLElement,
    opciones: {
      sitekey: string;
      action?: string;
      language?: string;
      callback: (token: string) => void;
      'expired-callback'?: () => void;
      'error-callback'?: () => void;
    },
  ): string;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: ApiTurnstile;
  }
}

let scriptTurnstile: Promise<void> | null = null;

function cargarScriptTurnstile(): Promise<void> {
  scriptTurnstile ??= new Promise<void>((resolver, rechazar) => {
    const script = document.createElement('script');
    script.src = URL_SCRIPT_TURNSTILE;
    script.async = true;
    script.defer = true;
    script.onload = () => resolver();
    script.onerror = () => {
      scriptTurnstile = null;
      rechazar(new Error('No se pudo cargar Turnstile'));
    };
    document.head.append(script);
  });
  return scriptTurnstile;
}

function useTurnstile(siteKey: string | null): {
  activo: boolean;
  token: string | null;
  contenedor: RefObject<HTMLDivElement | null>;
  reiniciar: () => void;
} {
  const contenedor = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);
  const [token, setToken] = useState<string | null>(null);

  useEffect(() => {
    if (!siteKey) return;
    let cancelado = false;
    const dibujar = () => {
      if (cancelado || !window.turnstile || !contenedor.current || widget.current) return;
      widget.current = window.turnstile.render(contenedor.current, {
        sitekey: siteKey,
        // El servidor exige esta acción en la respuesta de siteverify (src/lib/pedidos/turnstile.ts).
        action: ACCION_TURNSTILE,
        language: 'es',
        callback: (t) => setToken(t),
        'expired-callback': () => setToken(null),
        'error-callback': () => setToken(null),
      });
    };
    if (window.turnstile) dibujar();
    else cargarScriptTurnstile().then(dibujar, () => undefined);
    return () => {
      cancelado = true;
      if (widget.current) window.turnstile?.remove(widget.current);
      widget.current = null;
    };
  }, [siteKey]);

  return {
    activo: Boolean(siteKey),
    token,
    contenedor,
    reiniciar: () => {
      setToken(null);
      if (widget.current) window.turnstile?.reset(widget.current);
    },
  };
}
