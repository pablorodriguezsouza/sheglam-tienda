/**
 * Configuración de la tienda, por secciones (cada una se guarda sola, toda junta): pagos y precios (con el
 * descuento resultante en vivo y "Recalcular precios de lista" con vista previa), datos bancarios, WhatsApp,
 * envíos y plazos y topes. Valida con los mismos Zod del servidor (src/lib/admin/configuracion.ts); la base
 * vuelve a validar. Al guardar vuelve a cargar la página con un aviso.
 */
import { useEffect, useState, type ReactNode } from 'react';
import {
  METODOS_ENVIO_CONFIG,
  configPreciosDe,
  validarGuardarConfiguracion,
  type Configuracion as DatosConfiguracion,
  type RecalculoSalida,
  type SeccionConfiguracion,
} from '../../../lib/admin/configuracion';
import { calcularPrecios, descuentoTransferenciaPct } from '../../../lib/precios/calcularPrecios';
import { recalcularPrecioLista } from '../../../lib/precios/recalcular';
import type { ConfigPrecios } from '../../../lib/precios/tipos';
import { formatearPrecio } from '../../../lib/formato/moneda';
import { formatearTelefonoUY, normalizarTelefonoUY } from '../../../lib/validacion/uruguay';
import { CLASE_CAMPO, CLASE_ETIQUETA, llamarApi } from '../productos/comun';

interface Props {
  datos: DatosConfiguracion;
}

const EJEMPLO = 2490;
const texto = (n: number | null | undefined) => (n === null || n === undefined ? '' : String(n));
const numero = (t: string): number | null => (t.trim() === '' ? null : Number(t.trim().replace(',', '.')));
const NOMBRE_ENVIO: Record<(typeof METODOS_ENVIO_CONFIG)[number], string> = {
  retiro_salinas: 'Retiro en Salinas',
  entrega_montevideo: 'Entrega en Montevideo',
  agencia_interior: 'Interior por agencia',
};

function Seccion({ id, titulo, children, descripcion }: { id: SeccionConfiguracion; titulo: string; descripcion: string; children: ReactNode }) {
  return (
    <section id={id} aria-labelledby={`titulo-${id}`} className="scroll-mt-20 rounded-lg bg-white p-4 shadow-suave md:p-6" data-seccion-config={id}>
      <h2 id={`titulo-${id}`} className="text-2xl">
        {titulo}
      </h2>
      <p className="mt-1 text-sm text-gris">{descripcion}</p>
      <div className="mt-4 space-y-4">{children}</div>
    </section>
  );
}

function Campo({ id, etiqueta, ayuda, children }: { id: string; etiqueta: string; ayuda?: string; children: ReactNode }) {
  return (
    <div>
      <label htmlFor={id} className={CLASE_ETIQUETA}>
        {etiqueta}
      </label>
      {children}
      {ayuda && (
        <p id={`${id}-ayuda`} className="mt-1 text-sm text-gris">
          {ayuda}
        </p>
      )}
    </div>
  );
}

function Entrada({ id, valor, onCambiar, modo = 'decimal', ayuda, sufijo }: { id: string; valor: string; onCambiar: (v: string) => void; modo?: 'decimal' | 'numeric' | 'text' | 'email' | 'tel'; ayuda?: boolean; sufijo?: string }) {
  return (
    <div className="flex items-center gap-2">
      <input
        id={id}
        type={modo === 'email' ? 'email' : modo === 'tel' ? 'tel' : 'text'}
        inputMode={modo === 'decimal' || modo === 'numeric' ? modo : undefined}
        value={valor}
        aria-describedby={ayuda ? `${id}-ayuda` : undefined}
        className={CLASE_CAMPO}
        onChange={(e) => onCambiar(e.target.value)}
      />
      {sufijo && <span aria-hidden="true">{sufijo}</span>}
    </div>
  );
}

function Check({ id, etiqueta, valor, onCambiar }: { id: string; etiqueta: string; valor: boolean; onCambiar: (v: boolean) => void }) {
  return (
    <label htmlFor={id} className="flex min-h-11 items-center gap-3 font-semibold">
      <input id={id} type="checkbox" checked={valor} className="size-5" onChange={(e) => onCambiar(e.target.checked)} />
      {etiqueta}
    </label>
  );
}

function useGuardar(version: string) {
  const [estado, setEstado] = useState<{ seccion: SeccionConfiguracion | null; error: string | null }>({ seccion: null, error: null });
  async function guardar(seccion: SeccionConfiguracion, valores: unknown) {
    const validado = validarGuardarConfiguracion({ seccion, valores, version });
    if (!validado.ok) {
      setEstado({ seccion: null, error: `${seccion}:${validado.mensaje}` });
      return;
    }
    setEstado({ seccion, error: null });
    const r = await llamarApi<{ cambiados: string[] }>('/api/admin/configuracion/guardar', 'POST', { seccion, valores, version });
    if (r.ok) {
      window.location.assign(`/admin/configuracion?aviso=${r.datos.cambiados.length > 0 ? 'config-guardada' : 'config-sin-cambios'}#${seccion}`);
      return;
    }
    setEstado({ seccion: null, error: `${seccion}:${r.mensaje}` });
  }
  const errorDe = (seccion: SeccionConfiguracion) => (estado.error?.startsWith(`${seccion}:`) ? estado.error.slice(seccion.length + 1) : null);
  return { guardar, guardando: estado.seccion, errorDe };
}

function Pie({ seccion, guardando, error, onGuardar, extra }: { seccion: SeccionConfiguracion; guardando: SeccionConfiguracion | null; error: string | null; onGuardar: () => void; extra?: ReactNode }) {
  return (
    <div className="space-y-3 border-t border-cream pt-4">
      {error && (
        <p role="alert" className="rounded-md border border-blush-ink bg-cream-claro p-3 font-medium text-blush-ink" data-error-config={seccion}>
          {error}
        </p>
      )}
      <div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
        {extra}
        <button type="button" className="btn btn-primario" disabled={guardando !== null} onClick={onGuardar} data-guardar-config={seccion}>
          {guardando === seccion ? 'Guardando…' : 'Guardar'}
        </button>
      </div>
    </div>
  );
}

export default function Configuracion({ datos }: Props) {
  const s = datos.settings;
  const { guardar, guardando, errorDe } = useGuardar(datos.version);
  // Marca que la isla ya es interactiva (los tests e2e esperan esto antes de escribir).
  const [listo, setListo] = useState(false);
  useEffect(() => setListo(true), []);

  // ---- Pagos y precios ----
  const [pagos, setPagos] = useState({
    mp_comision_pct: texto(s.mp_comision_pct),
    mp_cuotas_sin_interes_pct: texto(s.mp_cuotas_sin_interes_pct),
    iva_pct: texto(s.iva_pct),
    cuotas_sin_interes_max: texto(s.cuotas_sin_interes_max),
    descuento_transferencia_pct_override: texto(s.descuento_transferencia_pct_override),
    descuento_efectivo_pct: texto(s.descuento_efectivo_pct),
  });
  const valoresPagos = {
    mp_comision_pct: numero(pagos.mp_comision_pct),
    mp_cuotas_sin_interes_pct: numero(pagos.mp_cuotas_sin_interes_pct),
    iva_pct: numero(pagos.iva_pct),
    cuotas_sin_interes_max: Number(pagos.cuotas_sin_interes_max),
    descuento_transferencia_pct_override: numero(pagos.descuento_transferencia_pct_override),
    descuento_efectivo_pct: numero(pagos.descuento_efectivo_pct),
  };
  const guardada = configPreciosDe(s);
  const validacionPagos = validarGuardarConfiguracion({ seccion: 'pagos', valores: valoresPagos, version: datos.version });
  const nueva: ConfigPrecios | null = validacionPagos.ok ? (validacionPagos.valores as ConfigPrecios) : null;
  const cambiaronComisiones = nueva !== null && JSON.stringify(nueva) !== JSON.stringify(guardada);

  // ---- Recalcular ----
  const [recalcular, setRecalcular] = useState(false);
  const [alcance, setAlcance] = useState<'todos' | 'categorias'>('todos');
  const [cats, setCats] = useState<string[]>([]);
  const [vista, setVista] = useState<RecalculoSalida | null>(null);
  const [ocupado, setOcupado] = useState(false);
  const [errorRecalculo, setErrorRecalculo] = useState<string | null>(null);

  async function pedirVista(aplicar: boolean) {
    if (!nueva) return;
    setErrorRecalculo(null);
    setOcupado(true);
    const cuerpo = {
      config: valoresPagos,
      categorias: alcance === 'todos' ? null : cats,
      aplicar,
      ...(aplicar && vista ? { esperados: { config: vista.config_actual, precios: Object.fromEntries(vista.productos.map((p) => [p.id, p.antes])) } } : {}),
    };
    const r = await llamarApi<RecalculoSalida>('/api/admin/configuracion/recalcular', 'POST', cuerpo);
    setOcupado(false);
    if (!r.ok) {
      setErrorRecalculo(r.mensaje);
      if (r.status === 409) setVista(null);
      return;
    }
    if (aplicar) {
      window.location.assign('/admin/configuracion?aviso=precios-recalculados#pagos');
      return;
    }
    setVista(r.datos);
  }

  // ---- Banco ----
  const [banco, setBanco] = useState({
    banco: s.datos_bancarios.banco ?? '',
    titular: s.datos_bancarios.titular ?? '',
    tipo_cuenta: s.datos_bancarios.tipo_cuenta ?? 'Caja de ahorro',
    numero: s.datos_bancarios.numero ?? '',
    moneda: s.datos_bancarios.moneda ?? 'UYU',
  });

  // ---- WhatsApp ----
  const [whatsapp, setWhatsapp] = useState(s.whatsapp && normalizarTelefonoUY(s.whatsapp) === s.whatsapp ? formatearTelefonoUY(s.whatsapp) : '');
  const whatsappNormalizado = normalizarTelefonoUY(whatsapp);

  // ---- Envíos ----
  const e = s.envios;
  const [envios, setEnvios] = useState({
    retiro_habilitado: e.retiro_salinas?.habilitado ?? false,
    retiro_direccion: e.retiro_salinas?.direccion ?? '',
    retiro_horarios: e.retiro_salinas?.horarios ?? '',
    mvd_habilitado: e.entrega_montevideo?.habilitado ?? false,
    mvd_precio: texto(e.entrega_montevideo?.precio ?? 0),
    mvd_dias: e.entrega_montevideo?.dias ?? '',
    agencia_habilitado: e.agencia_interior?.habilitado ?? false,
    agencia_modo: e.agencia_interior?.modo === 'precio_fijo' ? 'precio_fijo' : 'paga_al_recibir',
    agencia_agencias: (e.agencia_interior?.agencias ?? []).join('\n'),
    agencia_precio: texto(e.agencia_interior?.precio),
    envio_gratis_umbral: texto(s.envio_gratis_umbral),
    efectivo: s.efectivo_metodos_envio,
  });
  const valoresEnvios = {
    retiro_salinas: { habilitado: envios.retiro_habilitado, direccion: envios.retiro_direccion, horarios: envios.retiro_horarios },
    entrega_montevideo: { habilitado: envios.mvd_habilitado, precio: numero(envios.mvd_precio) ?? 0, dias: envios.mvd_dias },
    agencia_interior: {
      habilitado: envios.agencia_habilitado,
      modo: envios.agencia_modo,
      agencias: envios.agencia_agencias.split('\n').map((a) => a.trim()).filter(Boolean),
      precio: numero(envios.agencia_precio),
    },
    envio_gratis_umbral: numero(envios.envio_gratis_umbral),
    efectivo_metodos_envio: envios.efectivo,
  };

  // ---- Plazos ----
  const [plazos, setPlazos] = useState({
    horas_reserva_transferencia_inicial: texto(s.horas_reserva_transferencia_inicial),
    horas_reserva_con_comprobante: texto(s.horas_reserva_con_comprobante),
    horas_reserva_efectivo: texto(s.horas_reserva_efectivo),
    horas_reserva_mercadopago: texto(s.horas_reserva_mercadopago),
    horas_reserva_red_compartida: texto(s.horas_reserva_red_compartida),
    horas_reserva_revisar_contacto: texto(s.horas_reserva_revisar_contacto),
    tope_reserva_pendientes_pct: texto(s.tope_reserva_pendientes_pct),
    stock_bajo_umbral: texto(s.stock_bajo_umbral),
    max_emails_dia: texto(s.max_emails_dia),
    email_avisos_admin: s.email_avisos_admin ?? '',
  });
  const valoresPlazos = Object.fromEntries(
    Object.entries(plazos).map(([k, v]) => [k, k === 'email_avisos_admin' ? v : numero(v)]),
  ) as Record<string, number | string | null>;

  const CAMPOS_PLAZOS: [keyof typeof plazos, string, string][] = [
    ['horas_reserva_transferencia_inicial', 'Transferencia, al hacer el pedido (horas)', 'Cuánto tiempo se guardan las prendas mientras la clienta transfiere. Si no sube el comprobante en ese plazo, el pedido se cancela solo y las prendas vuelven a estar a la venta.'],
    ['horas_reserva_con_comprobante', 'Transferencia, con comprobante (horas)', 'Al subir el comprobante, la reserva se extiende hasta este plazo para que puedas revisar el banco.'],
    ['horas_reserva_efectivo', 'Efectivo (horas)', 'Para retirar o recibir y pagar en efectivo.'],
    ['horas_reserva_mercadopago', 'Mercado Pago (horas)', 'Lo que tiene la clienta para terminar de pagar con tarjeta.'],
    ['horas_reserva_red_compartida', 'Muchos pedidos desde la misma red (horas)', 'Reserva más corta si llegan muchos pedidos sin pagar desde la misma conexión (el pedido entra igual, marcado «para revisar»).'],
    ['horas_reserva_revisar_contacto', 'Muchos pedidos del mismo contacto (horas)', 'Reserva más corta si el mismo email o teléfono tiene 3 o más pedidos sin pagar (entra igual, «para revisar»).'],
  ];

  return (
    <div className="space-y-6" data-configuracion data-listo={listo ? '' : undefined}>
      <Seccion id="pagos" titulo="Pagos y precios" descripcion="Lo que cobra Mercado Pago define el descuento por transferencia y efectivo: el precio de lista es el de tarjeta.">
        <div className="grid gap-4 sm:grid-cols-2">
          <Campo id="cfg-comision" etiqueta="Comisión de Mercado Pago (%)" ayuda="La que figura en tu cuenta de Mercado Pago, sin IVA.">
            <Entrada id="cfg-comision" valor={pagos.mp_comision_pct} ayuda sufijo="%" onCambiar={(v) => setPagos({ ...pagos, mp_comision_pct: v })} />
          </Campo>
          <Campo id="cfg-cuotas-pct" etiqueta="Costo de las cuotas sin interés (%)" ayuda="Lo que te cobra Mercado Pago por ofrecer cuotas sin interés, sin IVA.">
            <Entrada id="cfg-cuotas-pct" valor={pagos.mp_cuotas_sin_interes_pct} ayuda sufijo="%" onCambiar={(v) => setPagos({ ...pagos, mp_cuotas_sin_interes_pct: v })} />
          </Campo>
          <Campo id="cfg-iva" etiqueta="IVA sobre las comisiones (%)" ayuda="El IVA que se suma a las comisiones (no a la venta). Hoy 22 %.">
            <Entrada id="cfg-iva" valor={pagos.iva_pct} ayuda sufijo="%" onCambiar={(v) => setPagos({ ...pagos, iva_pct: v })} />
          </Campo>
          <Campo id="cfg-cuotas" etiqueta="Cuotas sin interés (máximo)" ayuda="Tiene que coincidir con lo configurado en tu cuenta de Mercado Pago.">
            <select id="cfg-cuotas" value={pagos.cuotas_sin_interes_max} aria-describedby="cfg-cuotas-ayuda" className={CLASE_CAMPO} onChange={(ev) => setPagos({ ...pagos, cuotas_sin_interes_max: ev.target.value })}>
              {[1, 3, 6, 9, 12].map((n) => (
                <option key={n} value={String(n)}>
                  {n === 1 ? 'Sin cuotas' : `${String(n)} cuotas`}
                </option>
              ))}
            </select>
          </Campo>
          <Campo id="cfg-override" etiqueta="Descuento por transferencia (opcional, %)" ayuda="Vacío = automático (las comisiones con IVA, redondeado hacia abajo). Si lo escribís, se usa ese número tal cual.">
            <Entrada id="cfg-override" valor={pagos.descuento_transferencia_pct_override} ayuda sufijo="%" onCambiar={(v) => setPagos({ ...pagos, descuento_transferencia_pct_override: v })} />
          </Campo>
          <Campo id="cfg-efectivo" etiqueta="Descuento en efectivo (opcional, %)" ayuda="Vacío = el mismo que con transferencia.">
            <Entrada id="cfg-efectivo" valor={pagos.descuento_efectivo_pct} ayuda sufijo="%" onCambiar={(v) => setPagos({ ...pagos, descuento_efectivo_pct: v })} />
          </Campo>
        </div>
        {nueva ? (
          <EjemploPrecios guardada={guardada} nueva={nueva} cambiaron={cambiaronComisiones} />
        ) : (
          <p className="rounded-md bg-cream-claro p-3 text-sm" data-ejemplo-precios>
            {validacionPagos.ok ? '' : validacionPagos.mensaje}
          </p>
        )}
        {recalcular && nueva && (
          <div className="space-y-3 rounded-md border border-sand p-3" data-recalcular>
            <p className="font-semibold">Recalcular precios de lista</p>
            <p className="text-sm">
              Cada producto mantiene lo que recibís con transferencia (su neto actual) y el precio de lista se recalcula con estas comisiones, redondeado hacia arriba a …90. Se guardan las comisiones y los precios juntos.
            </p>
            <fieldset>
              <legend className={CLASE_ETIQUETA}>¿Qué productos?</legend>
              <label className="flex min-h-11 items-center gap-3">
                <input type="radio" name="alcance" checked={alcance === 'todos'} onChange={() => { setAlcance('todos'); setVista(null); }} /> Todos ({datos.productos})
              </label>
              <label className="flex min-h-11 items-center gap-3">
                <input type="radio" name="alcance" checked={alcance === 'categorias'} onChange={() => { setAlcance('categorias'); setVista(null); }} /> Solo algunas categorías
              </label>
              {alcance === 'categorias' && (
                <div className="ml-6 grid gap-1 sm:grid-cols-2">
                  {datos.categorias
                    .filter((c) => c.parent_id === null)
                    .map((c) => (
                      <label key={c.id} className="flex min-h-11 items-center gap-3">
                        <input
                          type="checkbox"
                          checked={cats.includes(c.id)}
                          data-categoria-recalcular={c.nombre}
                          onChange={(ev) => {
                            setVista(null);
                            setCats(ev.target.checked ? [...cats, c.id] : cats.filter((x) => x !== c.id));
                          }}
                        />
                        {c.nombre} ({c.productos})
                      </label>
                    ))}
                </div>
              )}
            </fieldset>
            <button type="button" className="btn btn-secundario" disabled={ocupado || (alcance === 'categorias' && cats.length === 0)} onClick={() => void pedirVista(false)} data-ver-vista-previa>
              {ocupado && !vista ? 'Calculando…' : 'Ver vista previa'}
            </button>
            {vista && <VistaRecalculo vista={vista} />}
            {errorRecalculo && (
              <p role="alert" className="rounded-md border border-blush-ink bg-cream-claro p-3 font-medium text-blush-ink">
                {errorRecalculo}
              </p>
            )}
            {vista && (
              <button type="button" className="btn btn-primario w-full sm:w-auto" disabled={ocupado} onClick={() => void pedirVista(true)} data-confirmar-recalculo>
                {ocupado ? 'Guardando…' : `Confirmar: guardar comisiones y ${String(vista.cambian)} precio(s)`}
              </button>
            )}
          </div>
        )}
        <Pie
          seccion="pagos"
          guardando={guardando}
          error={errorDe('pagos')}
          onGuardar={() => void guardar('pagos', valoresPagos)}
          extra={
            !recalcular && (
              <button type="button" className="btn btn-secundario" disabled={!nueva} onClick={() => setRecalcular(true)} data-abrir-recalcular>
                Recalcular precios de lista…
              </button>
            )
          }
        />
        <p className="text-sm text-gris">«Guardar» cambia las comisiones sin tocar los precios de lista (cambia lo que recibís con transferencia). «Recalcular» mantiene lo que recibís y ajusta el precio de lista.</p>
      </Seccion>

      <Seccion id="banco" titulo="Datos bancarios" descripcion="Los ve la clienta cuando elige pagar con transferencia (en la página del pedido y en el email).">
        <div className="grid gap-4 sm:grid-cols-2">
          {(
            [
              ['banco', 'Banco', 'Por ejemplo BROU, Itaú, Santander.'],
              ['titular', 'Titular de la cuenta', 'Como figura en el banco.'],
              ['numero', 'Número de cuenta', 'Tal cual lo tiene que copiar la clienta.'],
            ] as const
          ).map(([clave, etiqueta, ayuda]) => (
            <Campo key={clave} id={`cfg-${clave}`} etiqueta={etiqueta} ayuda={ayuda}>
              <Entrada id={`cfg-${clave}`} modo="text" valor={banco[clave]} ayuda onCambiar={(v) => setBanco({ ...banco, [clave]: v })} />
            </Campo>
          ))}
          <Campo id="cfg-tipo-cuenta" etiqueta="Tipo de cuenta">
            <select id="cfg-tipo-cuenta" value={banco.tipo_cuenta} className={CLASE_CAMPO} onChange={(ev) => setBanco({ ...banco, tipo_cuenta: ev.target.value })}>
              {['Caja de ahorro', 'Cuenta corriente', ...(['Caja de ahorro', 'Cuenta corriente'].includes(banco.tipo_cuenta) ? [] : [banco.tipo_cuenta])].map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
          </Campo>
          <Campo id="cfg-moneda" etiqueta="Moneda">
            <select id="cfg-moneda" value={banco.moneda} className={CLASE_CAMPO} onChange={(ev) => setBanco({ ...banco, moneda: ev.target.value })}>
              <option value="UYU">Pesos uruguayos</option>
              <option value="USD">Dólares</option>
            </select>
          </Campo>
        </div>
        <Pie seccion="banco" guardando={guardando} error={errorDe('banco')} onGuardar={() => void guardar('banco', banco)} />
      </Seccion>

      <Seccion id="whatsapp" titulo="WhatsApp de la tienda" descripcion="El único número de la tienda: el botón verde, la ficha, el carrito, los pedidos y los avisos de «escribinos por WhatsApp».">
        <Campo id="cfg-whatsapp" etiqueta="Celular" ayuda="Uruguayo, como lo escribas (099 123 456 o +598 99 123 456).">
          <Entrada id="cfg-whatsapp" modo="tel" valor={whatsapp} ayuda onCambiar={setWhatsapp} />
        </Campo>
        {whatsappNormalizado ? (
          <p className="text-sm">
            Se guarda como {whatsappNormalizado}.{' '}
            <a href={`https://wa.me/${whatsappNormalizado}`} target="_blank" rel="noopener noreferrer" className="underline">
              Probar el link<span className="solo-lectores"> (abre en una pestaña nueva)</span>
            </a>
          </p>
        ) : (
          !s.whatsapp || whatsapp === '' ? <p className="text-sm font-semibold text-blush-ink">Todavía no hay un WhatsApp cargado: sin él, la tienda no toma pedidos en producción.</p> : null
        )}
        <Pie seccion="whatsapp" guardando={guardando} error={errorDe('whatsapp')} onGuardar={() => void guardar('whatsapp', { whatsapp })} />
      </Seccion>

      <Seccion id="envios" titulo="Envíos" descripcion="Las formas de recibir el pedido que se ofrecen en el checkout.">
        <fieldset className="space-y-3 rounded-md border border-sand p-3">
          <legend className="px-1 font-semibold">Retiro en Salinas</legend>
          <Check id="cfg-retiro" etiqueta="Ofrecer retiro en Salinas" valor={envios.retiro_habilitado} onCambiar={(v) => setEnvios({ ...envios, retiro_habilitado: v })} />
          <Campo id="cfg-retiro-dir" etiqueta="Dirección" ayuda="Se muestra en el checkout y en el pedido.">
            <Entrada id="cfg-retiro-dir" modo="text" valor={envios.retiro_direccion} ayuda onCambiar={(v) => setEnvios({ ...envios, retiro_direccion: v })} />
          </Campo>
          <Campo id="cfg-retiro-hor" etiqueta="Horarios">
            <Entrada id="cfg-retiro-hor" modo="text" valor={envios.retiro_horarios} onCambiar={(v) => setEnvios({ ...envios, retiro_horarios: v })} />
          </Campo>
        </fieldset>
        <fieldset className="space-y-3 rounded-md border border-sand p-3">
          <legend className="px-1 font-semibold">Entrega en Montevideo</legend>
          <Check id="cfg-mvd" etiqueta="Ofrecer entrega en Montevideo" valor={envios.mvd_habilitado} onCambiar={(v) => setEnvios({ ...envios, mvd_habilitado: v })} />
          <Campo id="cfg-mvd-precio" etiqueta="Precio ($)" ayuda="0 = sin costo.">
            <Entrada id="cfg-mvd-precio" modo="numeric" valor={envios.mvd_precio} ayuda onCambiar={(v) => setEnvios({ ...envios, mvd_precio: v })} />
          </Campo>
          <Campo id="cfg-mvd-dias" etiqueta="Días de entrega (opcional)" ayuda="Por ejemplo: martes y jueves.">
            <Entrada id="cfg-mvd-dias" modo="text" valor={envios.mvd_dias} ayuda onCambiar={(v) => setEnvios({ ...envios, mvd_dias: v })} />
          </Campo>
        </fieldset>
        <fieldset className="space-y-3 rounded-md border border-sand p-3">
          <legend className="px-1 font-semibold">Interior por agencia</legend>
          <Check id="cfg-agencia" etiqueta="Ofrecer envío por agencia" valor={envios.agencia_habilitado} onCambiar={(v) => setEnvios({ ...envios, agencia_habilitado: v })} />
          <Campo id="cfg-agencias" etiqueta="Agencias (una por línea)" ayuda="La clienta elige una de estas.">
            <textarea id="cfg-agencias" rows={3} value={envios.agencia_agencias} aria-describedby="cfg-agencias-ayuda" className={`${CLASE_CAMPO} py-2`} onChange={(ev) => setEnvios({ ...envios, agencia_agencias: ev.target.value })} />
          </Campo>
          <Campo id="cfg-agencia-modo" etiqueta="¿Quién paga el envío?">
            <select id="cfg-agencia-modo" value={envios.agencia_modo} className={CLASE_CAMPO} onChange={(ev) => setEnvios({ ...envios, agencia_modo: ev.target.value as 'paga_al_recibir' | 'precio_fijo' })}>
              <option value="paga_al_recibir">La clienta lo paga al recibir (en la agencia)</option>
              <option value="precio_fijo">Precio fijo que se cobra en el pedido</option>
            </select>
          </Campo>
          {envios.agencia_modo === 'precio_fijo' && (
            <Campo id="cfg-agencia-precio" etiqueta="Precio fijo ($)">
              <Entrada id="cfg-agencia-precio" modo="numeric" valor={envios.agencia_precio} onCambiar={(v) => setEnvios({ ...envios, agencia_precio: v })} />
            </Campo>
          )}
        </fieldset>
        <Campo id="cfg-gratis" etiqueta="Envío gratis desde ($, opcional)" ayuda="Vacío = nunca es gratis. Si ponés 3500, las compras de $ 3.500 o más no pagan envío.">
          <Entrada id="cfg-gratis" modo="numeric" valor={envios.envio_gratis_umbral} ayuda onCambiar={(v) => setEnvios({ ...envios, envio_gratis_umbral: v })} />
        </Campo>
        <fieldset>
          <legend className={CLASE_ETIQUETA}>Se puede pagar en efectivo con…</legend>
          {METODOS_ENVIO_CONFIG.map((m) => (
            <label key={m} className="flex min-h-11 items-center gap-3">
              <input
                type="checkbox"
                checked={envios.efectivo.includes(m)}
                onChange={(ev) => setEnvios({ ...envios, efectivo: ev.target.checked ? [...envios.efectivo, m] : envios.efectivo.filter((x) => x !== m) })}
              />
              {NOMBRE_ENVIO[m]}
            </label>
          ))}
        </fieldset>
        <Pie seccion="envios" guardando={guardando} error={errorDe('envios')} onGuardar={() => void guardar('envios', valoresEnvios)} />
      </Seccion>

      <Seccion id="plazos" titulo="Plazos y topes" descripcion="Cuánto tiempo se guardan las prendas de un pedido sin pagar, y los avisos.">
        <div className="grid gap-4 sm:grid-cols-2">
          {CAMPOS_PLAZOS.map(([clave, etiqueta, ayuda]) => (
            <Campo key={clave} id={`cfg-${clave}`} etiqueta={etiqueta} ayuda={`${ayuda} Entre 1 y 168 horas.`}>
              <Entrada id={`cfg-${clave}`} modo="numeric" valor={plazos[clave]} ayuda onCambiar={(v) => setPlazos({ ...plazos, [clave]: v })} />
            </Campo>
          ))}
        </div>
        <Campo
          id="cfg-tope"
          etiqueta="Tope de stock reservado sin pagar (%, opcional)"
          ayuda="Vacío = sin tope (como hasta ahora): los pedidos sin pagar pueden reservar todo el stock de un talle hasta que venza su plazo. El riesgo: alguien puede hacer pedidos que no piensa pagar y dejar un talle «agotado» por horas. Si ponés 50, los pedidos sin pagar pueden retener como mucho la mitad de cada talle (mínimo 1 prenda) y el resto queda para quien paga primero."
        >
          <Entrada id="cfg-tope" valor={plazos.tope_reserva_pendientes_pct} ayuda sufijo="%" onCambiar={(v) => setPlazos({ ...plazos, tope_reserva_pendientes_pct: v })} />
        </Campo>
        <div className="grid gap-4 sm:grid-cols-2">
          <Campo id="cfg-stock-bajo" etiqueta="Aviso de stock bajo (prendas)" ayuda="Un talle con esta cantidad o menos aparece en «Stock bajo» del resumen.">
            <Entrada id="cfg-stock-bajo" modo="numeric" valor={plazos.stock_bajo_umbral} ayuda onCambiar={(v) => setPlazos({ ...plazos, stock_bajo_umbral: v })} />
          </Campo>
          <Campo id="cfg-emails" etiqueta="Emails por día (máximo)" ayuda="El plan gratis de Resend manda 100 por día; dejamos margen. Con un plan pago, subilo.">
            <Entrada id="cfg-emails" modo="numeric" valor={plazos.max_emails_dia} ayuda onCambiar={(v) => setPlazos({ ...plazos, max_emails_dia: v })} />
          </Campo>
        </div>
        <Campo id="cfg-email-avisos" etiqueta="Email para los avisos (opcional)" ayuda="A dónde te avisamos de cada comprobante subido y de las alertas. Vacío = no se avisa por email.">
          <Entrada id="cfg-email-avisos" modo="email" valor={plazos.email_avisos_admin} ayuda onCambiar={(v) => setPlazos({ ...plazos, email_avisos_admin: v })} />
        </Campo>
        <Pie seccion="plazos" guardando={guardando} error={errorDe('plazos')} onGuardar={() => void guardar('plazos', valoresPlazos)} />
      </Seccion>
    </div>
  );
}

function EjemploPrecios({ guardada, nueva, cambiaron }: { guardada: ConfigPrecios; nueva: ConfigPrecios; cambiaron: boolean }) {
  const p = calcularPrecios(EJEMPLO, nueva);
  const recalculo = recalcularPrecioLista(EJEMPLO, guardada, nueva);
  return (
    <div className="rounded-md bg-cream-claro p-3 text-sm" aria-live="polite" data-ejemplo-precios>
      <p>
        Descuento con transferencia: <strong data-descuento-transferencia>{descuentoTransferenciaPct(nueva)} %</strong>
        {p.ahorroEfectivoPct !== p.ahorroPct && <> · en efectivo: <strong>{p.ahorroEfectivoPct} %</strong></>}
      </p>
      <p className="mt-1">
        Un producto de <strong>{formatearPrecio(EJEMPLO)}</strong>: con transferencia {formatearPrecio(p.transferencia)}, en efectivo {formatearPrecio(p.efectivo)}
        {p.cuotas > 1 ? `, o ${String(p.cuotas)} cuotas de ${formatearPrecio(p.valorCuota)}` : ''}.
      </p>
      {cambiaron && (
        <p className="mt-1" data-ejemplo-recalculo>
          Si recalculás los precios de lista, ese producto pasaría a <strong>{formatearPrecio(recalculo.despues)}</strong> (para que sigas recibiendo {formatearPrecio(recalculo.neto)} con transferencia).
        </p>
      )}
    </div>
  );
}

function VistaRecalculo({ vista }: { vista: RecalculoSalida }) {
  const cambian = vista.productos.filter((f) => f.antes !== f.despues || f.precio_anterior !== f.precio_anterior_despues);
  return (
    <div className="space-y-2" data-vista-recalculo>
      <p className="text-sm">
        Descuento con transferencia: {vista.pct_actual} % → <strong>{vista.pct_nuevo} %</strong>. Cambian <strong data-cambian>{vista.cambian}</strong> de {vista.productos.length} productos.
      </p>
      {cambian.length > 0 ? (
        <div className="max-h-80 overflow-auto rounded-md border border-sand">
          <table className="w-full text-left text-sm">
            <thead className="sticky top-0 bg-cream">
              <tr>
                <th scope="col" className="px-2 py-1">Producto</th>
                <th scope="col" className="px-2 py-1">Antes</th>
                <th scope="col" className="px-2 py-1">Después</th>
                <th scope="col" className="px-2 py-1">Recibís</th>
              </tr>
            </thead>
            <tbody>
              {cambian.map((f) => (
                <tr key={f.id} className="border-t border-cream" data-fila-recalculo={f.nombre}>
                  <td className="px-2 py-1">{f.nombre}</td>
                  <td className="px-2 py-1">{formatearPrecio(f.antes)}</td>
                  <td className="px-2 py-1 font-semibold">{formatearPrecio(f.despues)}</td>
                  <td className="px-2 py-1">{formatearPrecio(f.neto)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="text-sm">Ningún precio de lista cambia (igual podés confirmar para guardar las comisiones).</p>
      )}
    </div>
  );
}
