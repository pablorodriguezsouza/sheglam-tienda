-- =====================================================================
-- SHE GLAM — Fase 4: pago con tarjeta por Mercado Pago (Checkout Pro con la API de Orders).
--
-- El servidor crea el pedido con crear_pedido (metodo_pago 'mercadopago', reserva de
-- settings.horas_reserva_mercadopago), crea la order en Mercado Pago (POST /v1/orders, con
-- external_reference = orders.id) y la guarda acá (registrar_order_mp). El estado del pago NUNCA sale del
-- cuerpo del webhook ni de los query params de la vuelta: el servidor consulta GET /v1/orders/{id} y le pasa
-- un resumen a aplicar_order_mp, que en UNA transacción (bajo el lock del pedido) verifica que la order sea
-- de este pedido (external_reference y mp_order_id), que la moneda sea UYU y que lo pagado sea el total, y
-- recién ahí mueve el pedido (marcar_pagado / liberar_reserva / reactivar_pedido). Es idempotente: cada
-- combinación order + estado queda UNA vez en mp_events (el mismo webhook dos veces no duplica nada) y las
-- funciones que mueven stock solo actúan si el pedido está en el estado esperado.
--
-- Los pedidos de Mercado Pago NO los cancela expirar_reservas (puede haber un pago en vuelo): los lista
-- pedidos_mp_para_reconciliar y el servidor los concilia contra Mercado Pago (POST /api/mercadopago/reconciliar,
-- programado por cron: ver README → Mercado Pago).
--
-- Todas las funciones nuevas: SECURITY DEFINER, search_path vacío, solo service_role.
-- Orden de bloqueo (el mismo de 20261116000001_pedidos.sql): orders → product_variants (por id) →
-- products / coupons; emails_dia siempre lo último.
-- =====================================================================

-- ---------------------------------------------------------------------
-- settings: plazo de la reserva de un pedido con Mercado Pago (editable desde el panel de la fase 5).
-- La order de Mercado Pago vence a las mismas horas (expiration_time = PT<horas>H).
-- ---------------------------------------------------------------------
alter table public.settings
  add column horas_reserva_mercadopago integer not null default 2
    check (horas_reserva_mercadopago between 1 and 168);

create or replace function public.horas_reserva(p_metodo public.metodo_pago)
returns integer
language sql
stable
set search_path = ''
as $$
  select case p_metodo
           when 'efectivo' then s.horas_reserva_efectivo
           when 'mercadopago' then s.horas_reserva_mercadopago
           else s.horas_reserva_transferencia_inicial
         end
  from public.settings s
  where s.id = 1;
$$;

-- ---------------------------------------------------------------------
-- orders: la order de Mercado Pago del pedido y el último estado que se leyó de la API.
-- ---------------------------------------------------------------------
alter table public.orders
  -- id de la order (ORD…); una sola por pedido.
  add column mp_order_id text,
  -- checkout_url de la order: un reintento del navegador recibe la MISMA.
  add column mp_checkout_url text,
  -- Último status / status_detail leídos con GET /v1/orders/{id} (para el panel y la página de vuelta).
  add column mp_estado text,
  add column mp_estado_detalle text,
  add column mp_sincronizado_at timestamptz,
  -- SHA-256 (hex) del token del link que va en el email "Recibimos tu pago" (lo genera el servidor cuando
  -- Mercado Pago confirma el pago: el token del checkout lo tiene solo el navegador). Solo el hash.
  add column token_pago_hash text;

alter table public.orders
  add constraint orders_mp_order_id_unico unique (mp_order_id),
  add constraint orders_mp_formato check (
    (mp_order_id is null or mp_order_id ~ '^[A-Za-z0-9_-]{1,64}$')
    and (mp_checkout_url is null or (length(mp_checkout_url) <= 2048 and mp_checkout_url ~ '^https?://'))
    and (mp_estado is null or length(mp_estado) <= 60)
    and (mp_estado_detalle is null or length(mp_estado_detalle) <= 60)
    and (token_pago_hash is null or token_pago_hash ~ '^[0-9a-f]{64}$')
    and (metodo_pago = 'mercadopago' or (mp_order_id is null and mp_checkout_url is null))
  );

-- Pedidos de Mercado Pago pendientes (reconciliación de los vencidos).
create index orders_mp_pendientes_idx on public.orders (reserva_vence_at)
  where estado = 'pendiente_pago' and metodo_pago = 'mercadopago';

-- ---------------------------------------------------------------------
-- mp_events (20261115000001_esquema.sql): idempotencia por order + estado. La columna era mp_payment_id
-- (API de Payments); con la API de Orders se identifica la order. status = '<status>/<status_detail>'.
-- payload: el resumen que se aplicó (sin datos de la clienta).
-- ---------------------------------------------------------------------
alter table public.mp_events rename column mp_payment_id to mp_order_id;
alter table public.mp_events
  add column order_id uuid references public.orders (id) on delete set null,
  -- Qué se hizo ('pagado', 'cancelado', 'monto_no_coincide', …).
  add column resultado text;
create index mp_events_order_idx on public.mp_events (order_id, created_at);

-- ---------------------------------------------------------------------
-- pedido_mp: lo que el servidor necesita para crear (o devolver) la order de un pedido. Sin datos de la
-- clienta (el email lo tiene el servidor de la solicitud).
--   vigencia_minutos: reserva_vence_at − created_at (la order vence a la par de la reserva; es fija para el
--                     pedido, así un reintento manda el MISMO cuerpo con la misma X-Idempotency-Key)
--   cuotas_max: las cuotas con las que se calculó el pedido (precios_snapshot) o, si faltan, las de settings
-- ---------------------------------------------------------------------
create or replace function public.pedido_mp(p_order_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', o.id,
    'numero', o.numero,
    'estado', o.estado,
    'metodo_pago', o.metodo_pago,
    'total', o.total,
    'reserva_vence_at', o.reserva_vence_at,
    'vigencia_minutos', greatest(floor(extract(epoch from (o.reserva_vence_at - o.created_at)) / 60), 0)::integer,
    'cuotas_max', coalesce(
      case when (o.precios_snapshot #>> '{config,cuotas_sin_interes_max}') ~ '^(1|3|6|9|12)$'
           then (o.precios_snapshot #>> '{config,cuotas_sin_interes_max}')::integer end,
      s.cuotas_sin_interes_max
    ),
    'mp_order_id', o.mp_order_id,
    'mp_checkout_url', o.mp_checkout_url,
    'mp_estado', o.mp_estado
  )
  from public.orders o
  cross join public.settings s
  where o.id = p_order_id and s.id = 1;
$$;

-- ---------------------------------------------------------------------
-- pedido_pago_cliente: la página de vuelta de Mercado Pago (/pago/resultado). Solo con el token del pedido
-- (el del checkout o el del email de pago): sin él, null (no dice si el pedido existe).
-- ---------------------------------------------------------------------
create or replace function public.pedido_pago_cliente(p_numero bigint, p_token_hash text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', o.id,
    'numero', o.numero,
    'estado', o.estado,
    'metodo_pago', o.metodo_pago,
    'total', o.total,
    'reserva_vence_at', o.reserva_vence_at,
    'mp_order_id', o.mp_order_id,
    'mp_checkout_url', o.mp_checkout_url,
    'mp_estado', o.mp_estado,
    'mp_estado_detalle', o.mp_estado_detalle,
    'mp_sincronizado_at', o.mp_sincronizado_at
  )
  from public.orders o
  where o.numero = p_numero
    and coalesce(p_token_hash, '') ~ '^[0-9a-f]{64}$'
    and (o.token_consulta_hash = p_token_hash or o.token_pago_hash = p_token_hash);
$$;

-- ---------------------------------------------------------------------
-- registrar_order_mp: guarda la order creada en Mercado Pago. Una sola por pedido: si ya tiene otra, no la
-- pisa (devuelve la guardada: dos reintentos simultáneos terminan en la misma checkout_url).
--   { ok: true, mp_order_id, checkout_url }
--   { ok: false, error: 'no_encontrado' | 'metodo' }
--   { ok: false, error: 'estado', estado }                 -- el pedido ya no está pendiente
--   { ok: false, error: 'distinta', mp_order_id, checkout_url }   -- ya tenía otra order
-- ---------------------------------------------------------------------
create or replace function public.registrar_order_mp(p_order_id uuid, p_mp_order_id text, p_checkout_url text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_order public.orders;
begin
  if coalesce(p_mp_order_id, '') !~ '^[A-Za-z0-9_-]{1,64}$'
     or coalesce(p_checkout_url, '') !~ '^https?://' or length(p_checkout_url) > 2048 then
    raise exception 'registrar_order_mp: datos inválidos' using errcode = '22023';
  end if;
  select * into v_order from public.orders where id = p_order_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'no_encontrado');
  end if;
  if v_order.metodo_pago <> 'mercadopago' then
    return jsonb_build_object('ok', false, 'error', 'metodo');
  end if;
  if v_order.mp_order_id is not null then
    if v_order.mp_order_id = p_mp_order_id then
      if v_order.mp_checkout_url is null then
        update public.orders set mp_checkout_url = p_checkout_url where id = p_order_id;
      end if;
      return jsonb_build_object('ok', true, 'mp_order_id', v_order.mp_order_id,
                                'checkout_url', coalesce(v_order.mp_checkout_url, p_checkout_url));
    end if;
    return jsonb_build_object('ok', false, 'error', 'distinta', 'mp_order_id', v_order.mp_order_id,
                              'checkout_url', v_order.mp_checkout_url);
  end if;
  if v_order.estado <> 'pendiente_pago' then
    return jsonb_build_object('ok', false, 'error', 'estado', 'estado', v_order.estado);
  end if;
  update public.orders
  set mp_order_id = p_mp_order_id, mp_checkout_url = p_checkout_url, mp_estado = 'created', mp_sincronizado_at = now()
  where id = p_order_id;
  insert into public.order_events (order_id, estado, nota, actor)
  values (p_order_id, 'pendiente_pago', 'Mercado Pago: se creó la order ' || p_mp_order_id, 'sistema');
  return jsonb_build_object('ok', true, 'mp_order_id', p_mp_order_id, 'checkout_url', p_checkout_url);
end;
$$;

-- ---------------------------------------------------------------------
-- aplicar_order_mp: aplica el estado REAL de una order (leído por el servidor con GET /v1/orders/{id}) al
-- pedido p_order_id (= external_reference). Atómica e idempotente.
--
-- p_mp (resumen armado por el servidor, validado con Zod; sin datos de la clienta):
--   { id, status, status_detail, external_reference, currency, total_centavos, pagado_centavos,
--     acreditado_centavos, pago_id, contracargo }
--   (montos en centavos, enteros: la API los manda como texto "1490.00")
-- p_cancelar_creada_vencida: la reconciliación de vencidos (cron). Si la order sigue 'created' (nadie
--   pagó) y la reserva venció hace más de p_gracia_minutos, cancela el pedido (reactivable si llega el pago).
--
-- Verificaciones (si alguna falla no se toca el pedido): el pedido existe, es de Mercado Pago, la
-- external_reference es su id y la order es la suya (si todavía no tenía, se asocia: GET con el access
-- token de la tienda solo devuelve orders de la tienda). Para dar un pago por bueno: moneda UYU,
-- total_amount, total_paid_amount y la suma de los pagos acreditados (acreditado_centavos) = total del pedido.
--
-- Estados de Mercado Pago (docs: Checkout Pro / Orders → Estado de la order):
--   con contracargos (transactions.chargebacks; p_mp.contracargo) → 'contracargo' (gana a cualquier status)
--   processed/accredited          → 'aprobado': marcar_pagado(…, 'mp'). Si el pedido estaba cancelado por
--                                   vencimiento o por Mercado Pago (vencido_at): reactivar_pedido + marcar_pagado;
--                                   sin stock, evento + ALERTA URGENTE (reembolsar). Cancelado por otra razón
--                                   (la admin): no se reactiva solo, ALERTA URGENTE.
--   processed/partially_refunded  → 'reembolso_parcial': evento + alerta (no se toca el stock)
--   processed/otro detalle        → 'revisar': evento + alerta (no se da por pagado)
--   refunded                      → 'reembolsado' ┐ pedido pagado: evento + alerta (el stock NO se devuelve solo:
--   contracargo                   → 'contracargo' ┘ lo decide la admin). Pendiente: se libera (la plata volvió).
--   failed / canceled / expired   → 'no_pagado': si sigue pendiente, liberar_reserva y vencido_at (si después
--                                   igual llegara un pago, se puede reactivar)
--   created / processing / action_required / otro → 'en_proceso': nada (salvo p_cancelar_creada_vencida)
--
--   { ok: true, accion, nuevo, numero, estado, total, variantes? }
--     accion: 'pagado' | 'pagado_tardio' | 'ya_pagado' | 'monto_no_coincide' | 'pago_sin_stock' | 'pago_cancelado'
--             | 'reembolso' | 'contracargo' | 'revisar' | 'cancelado' | 'vencido' | 'en_proceso' | 'sin_cambios'
--     nuevo: es la primera vez que se ve esta order con este estado (las alertas salen solo con nuevo)
--   { ok: false, error: 'no_encontrado' }
--   { ok: false, error: 'metodo' | 'referencia', numero }
--   { ok: false, error: 'order_distinta', numero, alerta }   -- alerta: primera vez que se ve PAGADA (avisar)
-- ---------------------------------------------------------------------
create or replace function public.aplicar_order_mp(
  p_order_id uuid,
  p_mp jsonb,
  p_cancelar_creada_vencida boolean default false,
  p_gracia_minutos integer default 15
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_order public.orders;
  v_id text := p_mp ->> 'id';
  v_status text := lower(trim(coalesce(p_mp ->> 'status', '')));
  v_detalle text := lower(trim(coalesce(p_mp ->> 'status_detail', '')));
  v_moneda text := p_mp ->> 'currency';
  v_total_mp bigint;
  v_pagado_mp bigint;
  v_acreditado_mp bigint;
  v_pago_id text := p_mp ->> 'pago_id';
  v_contracargo boolean := coalesce(jsonb_typeof(p_mp -> 'contracargo') = 'boolean' and (p_mp ->> 'contracargo')::boolean, false);
  -- Clave de idempotencia en mp_events: '<status>/<status_detail>' (+ '/contracargo': un contracargo llega
  -- con la order todavía processed/accredited y tiene que contar como un estado nuevo).
  v_clave text;
  v_clase text;
  v_nuevo boolean;
  v_filas integer;
  v_monto_ok boolean;
  v_accion text;
  v_reactivar jsonb;
  v_variantes jsonb := null;
  v_pagado constant public.estado_pedido[] := array['pagado', 'preparando', 'enviado', 'entregado']::public.estado_pedido[];
  v_estado public.estado_pedido;
begin
  if jsonb_typeof(p_mp) is distinct from 'object'
     or coalesce(v_id, '') !~ '^[A-Za-z0-9_-]{1,64}$'
     or length(v_status) not between 1 and 60 or length(v_detalle) > 60
     or (v_pago_id is not null and v_pago_id !~ '^[A-Za-z0-9_-]{1,64}$')
     or p_gracia_minutos is null or p_gracia_minutos not between 0 and 1440 then
    raise exception 'aplicar_order_mp: datos inválidos' using errcode = '22023';
  end if;
  -- (CASE: el cast falla si no es un número entero)
  v_total_mp := case when coalesce(p_mp ->> 'total_centavos', '') ~ '^[0-9]{1,15}$' then (p_mp ->> 'total_centavos')::bigint end;
  v_pagado_mp := case when coalesce(p_mp ->> 'pagado_centavos', '') ~ '^[0-9]{1,15}$' then (p_mp ->> 'pagado_centavos')::bigint end;
  v_acreditado_mp := case when coalesce(p_mp ->> 'acreditado_centavos', '') ~ '^[0-9]{1,15}$' then (p_mp ->> 'acreditado_centavos')::bigint end;
  v_clave := left(v_status || '/' || v_detalle || case when v_contracargo then '/contracargo' else '' end, 120);

  select * into v_order from public.orders where id = p_order_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'no_encontrado');
  end if;
  if v_order.metodo_pago <> 'mercadopago' then
    return jsonb_build_object('ok', false, 'error', 'metodo', 'numero', v_order.numero);
  end if;
  if (p_mp ->> 'external_reference') is distinct from v_order.id::text then
    return jsonb_build_object('ok', false, 'error', 'referencia', 'numero', v_order.numero);
  end if;
  if v_order.mp_order_id is not null and v_order.mp_order_id <> v_id then
    -- Otra order con la referencia de este pedido (no debería pasar: una por pedido, misma idempotency key).
    -- No se toca el pedido; si esa order tiene un pago aprobado, la plata entró: ALERTA (una vez).
    insert into public.mp_events (mp_order_id, status, order_id, payload, procesado_at, resultado)
    values (v_id, v_clave, v_order.id, p_mp, now(), 'order_distinta')
    on conflict (mp_order_id, status) do nothing;
    get diagnostics v_filas = row_count;
    if v_filas > 0 and v_status = 'processed' then
      insert into public.order_events (order_id, estado, nota, actor)
      values (v_order.id, v_order.estado, left(format(
        'ALERTA URGENTE Mercado Pago: la order %s (que no es la del pedido, %s) tiene un pago acreditado con la referencia de este pedido. Revisala en Mercado Pago y reembolsala si corresponde.',
        v_id, v_order.mp_order_id), 300), 'mp');
      update public.orders set para_revisar = true where id = v_order.id;
    end if;
    return jsonb_build_object('ok', false, 'error', 'order_distinta', 'numero', v_order.numero,
                              'alerta', v_filas > 0 and v_status = 'processed');
  end if;

  -- Solo processed/accredited es "pagado y acreditado" (docs: Estado de la order). Un processed con otro
  -- detalle desconocido no se da por pagado: queda para revisar.
  v_clase := case
    when v_contracargo or v_status = 'charged_back' then 'contracargo'
    when v_status = 'processed' and v_detalle = 'accredited' then 'aprobado'
    when v_status = 'processed' and v_detalle = 'partially_refunded' then 'reembolso_parcial'
    when v_status = 'processed' then 'desconocido'
    when v_status = 'refunded' then 'reembolsado'
    when v_status in ('failed', 'canceled', 'cancelled', 'expired') then 'no_pagado'
    else 'en_proceso'
  end;

  -- Idempotencia: cada order + estado, una vez.
  insert into public.mp_events (mp_order_id, status, order_id, payload, procesado_at, resultado)
  values (v_id, v_clave, v_order.id, p_mp, now(), v_clase)
  on conflict (mp_order_id, status) do nothing;
  get diagnostics v_filas = row_count;
  v_nuevo := v_filas > 0;

  update public.orders
  set mp_order_id = coalesce(mp_order_id, v_id),
      mp_estado = v_status,
      mp_estado_detalle = nullif(v_detalle, ''),
      mp_sincronizado_at = now()
  where id = v_order.id;
  if v_order.mp_order_id is null then
    insert into public.order_events (order_id, estado, nota, actor)
    values (v_order.id, v_order.estado, 'Mercado Pago: se asoció la order ' || v_id || ' (no estaba guardada)', 'mp');
  end if;

  v_monto_ok := coalesce(
    v_moneda = 'UYU' and v_total_mp = v_order.total::bigint * 100 and v_pagado_mp = v_order.total::bigint * 100
      and v_acreditado_mp = v_order.total::bigint * 100,
    false
  );

  if v_clase = 'aprobado' then
    if not v_monto_ok then
      v_accion := 'monto_no_coincide';
      if v_nuevo then
        insert into public.order_events (order_id, estado, nota, actor)
        values (v_order.id, v_order.estado, left(format(
          'ALERTA Mercado Pago: el pago de la order %s no coincide con el pedido (moneda %s, total %s, pagado %s; se esperaba UYU %s). NO se marcó como pagado: revisalo en Mercado Pago.',
          v_id, coalesce(v_moneda, '?'), coalesce((v_total_mp / 100.0)::text, '?'),
          coalesce((v_pagado_mp / 100.0)::text, '?'), v_order.total), 300), 'mp');
        update public.orders set para_revisar = true where id = v_order.id;
      end if;
    elsif v_order.estado = 'pendiente_pago' then
      perform public.marcar_pagado(v_order.id, 'mp');
      v_accion := 'pagado';
    elsif v_order.estado = any (v_pagado) then
      v_accion := 'ya_pagado';
    elsif v_order.vencido_at is not null then
      -- Pago tardío: el pedido se canceló por vencimiento (o porque Mercado Pago dijo que no se pagó).
      v_reactivar := public.reactivar_pedido(v_order.id, 'sistema');
      if (v_reactivar ->> 'ok')::boolean then
        perform public.marcar_pagado(v_order.id, 'mp');
        v_accion := 'pagado_tardio';
      else
        v_accion := 'pago_sin_stock';
        v_variantes := v_reactivar -> 'variantes';
        if v_nuevo then
          insert into public.order_events (order_id, estado, nota, actor)
          values (v_order.id, v_order.estado,
                  'ALERTA URGENTE Mercado Pago: se acreditó el pago de un pedido cancelado y ya no hay stock para reactivarlo. Reembolsá el pago en Mercado Pago o conseguí el producto y reactivalo a mano.',
                  'mp');
          update public.orders set para_revisar = true where id = v_order.id;
        end if;
      end if;
    else
      -- Cancelado por otra razón (p. ej. la admin): no se reactiva solo.
      v_accion := 'pago_cancelado';
      if v_nuevo then
        insert into public.order_events (order_id, estado, nota, actor)
        values (v_order.id, v_order.estado,
                'ALERTA URGENTE Mercado Pago: se acreditó el pago de un pedido cancelado. Reactivalo y marcalo pagado a mano, o reembolsá el pago en Mercado Pago.',
                'mp');
        update public.orders set para_revisar = true where id = v_order.id;
      end if;
    end if;

  elsif v_clase in ('reembolso_parcial', 'reembolsado', 'contracargo') then
    if v_clase <> 'reembolso_parcial' and v_order.estado = 'pendiente_pago' then
      -- Nunca se dio por pagado y la plata volvió: se libera la reserva.
      perform public.liberar_reserva(v_order.id, 'Mercado Pago: el pago se devolvió (' || v_status || ')', 'mp');
      v_accion := 'cancelado';
    elsif v_order.estado = 'cancelado' and v_clase <> 'reembolso_parcial' then
      v_accion := 'sin_cambios';
    else
      v_accion := case
        when v_order.estado <> all (v_pagado) then 'revisar'
        when v_clase = 'contracargo' then 'contracargo'
        else 'reembolso'
      end;
      if v_nuevo then
        insert into public.order_events (order_id, estado, nota, actor)
        values (v_order.id, v_order.estado, case v_clase
          when 'contracargo' then 'ALERTA Mercado Pago: la clienta desconoció el pago (contracargo). El stock no se tocó: revisá el pedido y el caso en Mercado Pago.'
          when 'reembolsado' then 'ALERTA Mercado Pago: el pago se reembolsó. El stock no se tocó: si el pedido no sale, cancelalo y devolvé el stock a mano.'
          else 'ALERTA Mercado Pago: hubo un reembolso parcial. El stock no se tocó: revisá el pedido.'
        end, 'mp');
        update public.orders set para_revisar = true where id = v_order.id;
      end if;
    end if;

  elsif v_clase = 'desconocido' then
    v_accion := 'revisar';
    if v_nuevo then
      insert into public.order_events (order_id, estado, nota, actor)
      values (v_order.id, v_order.estado, left(format(
        'ALERTA Mercado Pago: la order %s quedó processed/%s (estado no previsto). No se tocó el pedido: revisalo en Mercado Pago.',
        v_id, coalesce(nullif(v_detalle, ''), '?')), 300), 'mp');
      update public.orders set para_revisar = true where id = v_order.id;
    end if;

  elsif v_clase = 'no_pagado' then
    if v_order.estado = 'pendiente_pago' then
      perform public.liberar_reserva(v_order.id, left('Mercado Pago: el pago no se completó (' || v_status || '/' || v_detalle || ')', 300), 'mp');
      -- Reactivable: si igual llegara un pago aprobado de esta order, aplicar_order_mp lo reactiva.
      update public.orders set vencido_at = now() where id = v_order.id;
      v_accion := 'cancelado';
    else
      v_accion := 'sin_cambios';
    end if;

  else -- en_proceso
    if p_cancelar_creada_vencida and v_status = 'created' and v_order.estado = 'pendiente_pago'
       and v_order.reserva_vence_at < now() - make_interval(mins => p_gracia_minutos) then
      perform public.liberar_reserva(v_order.id, 'Se venció el plazo para pagar con Mercado Pago (la order seguía sin pago)', 'sistema');
      update public.orders set vencido_at = now() where id = v_order.id;
      v_accion := 'vencido';
    else
      v_accion := 'en_proceso';
    end if;
  end if;

  update public.mp_events set resultado = v_accion
  where v_nuevo and mp_order_id = v_id and status = v_clave;
  if v_accion in ('pagado', 'pagado_tardio') and v_pago_id is not null then
    update public.orders set mp_payment_id = v_pago_id
    where id = v_order.id and mp_payment_id is null
      and not exists (select 1 from public.orders o2 where o2.mp_payment_id = v_pago_id);
  end if;

  select o.estado into v_estado from public.orders o where o.id = v_order.id;
  return jsonb_strip_nulls(jsonb_build_object(
    'ok', true, 'accion', v_accion, 'nuevo', v_nuevo, 'numero', v_order.numero, 'estado', v_estado,
    'total', v_order.total, 'variantes', v_variantes
  ));
end;
$$;

-- ---------------------------------------------------------------------
-- expirar_reserva_mp: un pedido de Mercado Pago SIN order (la creación falló o nunca terminó) con la reserva
-- vencida hace más de p_gracia_minutos: se cancela y libera (sin order no puede haber un pago). true si lo hizo.
-- ---------------------------------------------------------------------
create or replace function public.expirar_reserva_mp(p_order_id uuid, p_gracia_minutos integer default 15)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_gracia_minutos is null or p_gracia_minutos not between 0 and 1440 then
    raise exception 'expirar_reserva_mp: datos inválidos' using errcode = '22023';
  end if;
  perform 1 from public.orders o
  where o.id = p_order_id and o.estado = 'pendiente_pago' and o.metodo_pago = 'mercadopago'
    and o.mp_order_id is null and o.reserva_vence_at < now() - make_interval(mins => p_gracia_minutos)
  for update skip locked;
  if not found then
    return false;
  end if;
  if not public.liberar_reserva(p_order_id, 'Se venció el plazo para pagar con Mercado Pago (sin order creada)', 'sistema') then
    return false;
  end if;
  update public.orders set vencido_at = now() where id = p_order_id;
  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- cancelar_pedido_mp_sin_order: no se pudo crear la order en Mercado Pago (caído, timeout, respuesta
-- inválida). Libera la reserva SOLO si el pedido sigue pendiente y SIN order guardada: si un reintento
-- simultáneo ya la guardó (y le devolvió el link a la clienta), no se toca. Marca vencido_at: si la order
-- igual se hubiera creado del lado de Mercado Pago y alguien la pagara, aplicar_order_mp la reactiva.
-- true si lo canceló.
-- ---------------------------------------------------------------------
create or replace function public.cancelar_pedido_mp_sin_order(p_order_id uuid)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform 1 from public.orders o
  where o.id = p_order_id and o.estado = 'pendiente_pago' and o.metodo_pago = 'mercadopago' and o.mp_order_id is null
  for update;
  if not found then
    return false;
  end if;
  if not public.liberar_reserva(p_order_id, 'No se pudo crear el pago en Mercado Pago', 'sistema') then
    return false;
  end if;
  update public.orders set vencido_at = now() where id = p_order_id;
  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- pedidos_mp_para_reconciliar: los pedidos de Mercado Pago pendientes con la reserva vencida hace más de
-- p_gracia_minutos (expirar_reservas no los toca). El servidor consulta cada order a Mercado Pago y aplica su
-- estado (aplicar_order_mp con p_cancelar_creada_vencida) o, si no tiene order, expirar_reserva_mp. Primero
-- los que hace más que no se consultan.
--   [{ id, numero, mp_order_id }]
-- ---------------------------------------------------------------------
create or replace function public.pedidos_mp_para_reconciliar(p_limite integer default 50, p_gracia_minutos integer default 15)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if p_limite is null or p_limite not between 1 and 200 or p_gracia_minutos is null or p_gracia_minutos not between 0 and 1440 then
    raise exception 'pedidos_mp_para_reconciliar: datos inválidos' using errcode = '22023';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', x.id, 'numero', x.numero, 'mp_order_id', x.mp_order_id)
                     order by x.mp_sincronizado_at nulls first, x.reserva_vence_at)
    from (
      select o.id, o.numero, o.mp_order_id, o.mp_sincronizado_at, o.reserva_vence_at
      from public.orders o
      where o.estado = 'pendiente_pago' and o.metodo_pago = 'mercadopago'
        and o.reserva_vence_at < now() - make_interval(mins => p_gracia_minutos)
      order by o.mp_sincronizado_at nulls first, o.reserva_vence_at
      limit p_limite
    ) x
  ), '[]'::jsonb);
end;
$$;

-- ---------------------------------------------------------------------
-- registrar_email_pago: ¿se manda el email "Recibimos tu pago" de este pedido? Solo pedidos de Mercado Pago
-- PAGADOS y una sola vez (email_enviado_at). Un pago real no es un abuso del checkout para mandar emails, así
-- que no aplican los topes por destinatario y por conexión de registrar_email_pedido; sí la cuota diaria de
-- la tienda (reservar_email_dia). Guarda el hash del token del link del email (token_pago_hash).
--   { ok: true, email, alerta_cuota }   (email: el destinatario; solo para el servidor, nunca al log)
--   { ok: false, motivo: 'no_encontrado' | 'estado' | 'ya_enviado' | 'cuota_dia' }
-- ---------------------------------------------------------------------
create or replace function public.registrar_email_pago(p_order_id uuid, p_token_hash text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_order public.orders;
  v_cuota jsonb;
begin
  if coalesce(p_token_hash, '') !~ '^[0-9a-f]{64}$' then
    raise exception 'registrar_email_pago: token inválido' using errcode = '22023';
  end if;
  select * into v_order from public.orders where id = p_order_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'motivo', 'no_encontrado');
  end if;
  if v_order.metodo_pago <> 'mercadopago' or v_order.estado not in ('pagado', 'preparando', 'enviado', 'entregado') then
    return jsonb_build_object('ok', false, 'motivo', 'estado');
  end if;
  if v_order.email_enviado_at is not null then
    return jsonb_build_object('ok', false, 'motivo', 'ya_enviado');
  end if;
  v_cuota := public.reservar_email_dia(false);
  if not (v_cuota ->> 'ok')::boolean then
    return jsonb_build_object('ok', false, 'motivo', 'cuota_dia');
  end if;
  update public.orders set email_enviado_at = now(), token_pago_hash = p_token_hash where id = p_order_id;
  return jsonb_build_object('ok', true, 'email', v_order.email::text, 'alerta_cuota', (v_cuota ->> 'alerta')::boolean);
end;
$$;

-- ---------------------------------------------------------------------
-- pedido_cliente (20261116000001_pedidos.sql): también con el token del email de pago (token_pago_hash).
-- ---------------------------------------------------------------------
create or replace function public.pedido_cliente(p_numero bigint, p_token_hash text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'numero', public.formato_numero_pedido(o.numero),
    'estado', o.estado,
    'creadoAt', o.created_at,
    'reservaVenceAt', o.reserva_vence_at,
    'metodoPago', o.metodo_pago,
    'metodoEnvio', o.metodo_envio,
    'nombre', o.nombre,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
        'nombre', i.nombre, 'talle', i.talle, 'color', i.color, 'cantidad', i.cantidad,
        'precioUnitario', i.precio_unitario, 'subtotal', i.subtotal
      ) order by i.nombre, i.talle, i.id)
      from public.order_items i
      where i.order_id = o.id
    ), '[]'::jsonb),
    'subtotal', o.subtotal,
    'descuentoPromos', o.descuento_promos,
    'descuentoCupon', o.descuento_cupon,
    'descuentoMetodoPago', o.descuento_metodo_pago,
    'costoEnvio', o.costo_envio,
    'total', o.total,
    'datosBancarios', case
      when o.metodo_pago = 'transferencia' and o.estado = 'pendiente_pago'
           and jsonb_typeof(s.datos_bancarios) = 'object' and s.datos_bancarios ? 'numero'
      then jsonb_build_object(
        'banco', coalesce(s.datos_bancarios ->> 'banco', ''),
        'titular', coalesce(s.datos_bancarios ->> 'titular', ''),
        'tipo_cuenta', coalesce(s.datos_bancarios ->> 'tipo_cuenta', ''),
        'numero', s.datos_bancarios ->> 'numero',
        'moneda', coalesce(s.datos_bancarios ->> 'moneda', 'UYU')
      )
    end,
    'comprobanteCargado', o.comprobante_path is not null,
    'comprobantesRestantes', greatest(3 - cardinality(o.comprobantes), 0),
    'horasReservaConComprobante', s.horas_reserva_con_comprobante,
    'whatsapp', s.whatsapp
  )
  from public.orders o
  cross join public.settings s
  where o.numero = p_numero
    and s.id = 1
    and p_token_hash is not null
    and (o.token_consulta_hash = p_token_hash or o.token_pago_hash = p_token_hash);
$$;

-- ---------------------------------------------------------------------
-- Configuración pública: con el plazo de Mercado Pago (el checkout lo explica).
-- ---------------------------------------------------------------------
create or replace function public.obtener_config_publica()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'mp_comision_pct', s.mp_comision_pct,
    'mp_cuotas_sin_interes_pct', s.mp_cuotas_sin_interes_pct,
    'iva_pct', s.iva_pct,
    'cuotas_sin_interes_max', s.cuotas_sin_interes_max,
    'descuento_transferencia_pct_override', s.descuento_transferencia_pct_override,
    'descuento_efectivo_pct', s.descuento_efectivo_pct,
    'whatsapp', s.whatsapp,
    'envios', s.envios,
    'envio_gratis_umbral', s.envio_gratis_umbral,
    'horas_reserva_transferencia_inicial', s.horas_reserva_transferencia_inicial,
    'horas_reserva_con_comprobante', s.horas_reserva_con_comprobante,
    'horas_reserva_efectivo', s.horas_reserva_efectivo,
    'horas_reserva_mercadopago', s.horas_reserva_mercadopago,
    'efectivo_metodos_envio', to_jsonb(s.efectivo_metodos_envio)
  )
  from public.settings s
  where s.id = 1;
$$;

-- ---------------------------------------------------------------------
-- Permisos: solo service_role.
-- ---------------------------------------------------------------------
revoke all on function public.pedido_mp(uuid) from public, anon, authenticated;
revoke all on function public.pedido_pago_cliente(bigint, text) from public, anon, authenticated;
revoke all on function public.registrar_order_mp(uuid, text, text) from public, anon, authenticated;
revoke all on function public.aplicar_order_mp(uuid, jsonb, boolean, integer) from public, anon, authenticated;
revoke all on function public.expirar_reserva_mp(uuid, integer) from public, anon, authenticated;
revoke all on function public.cancelar_pedido_mp_sin_order(uuid) from public, anon, authenticated;
revoke all on function public.pedidos_mp_para_reconciliar(integer, integer) from public, anon, authenticated;
revoke all on function public.registrar_email_pago(uuid, text) from public, anon, authenticated;
-- (create or replace conserva los permisos de pedido_cliente, horas_reserva y obtener_config_publica; igual
-- se repiten para que esta migración se pueda leer sola.)
revoke all on function public.pedido_cliente(bigint, text) from public, anon, authenticated;
revoke all on function public.horas_reserva(public.metodo_pago) from public, anon, authenticated, service_role;

grant execute on function public.pedido_mp(uuid) to service_role;
grant execute on function public.pedido_pago_cliente(bigint, text) to service_role;
grant execute on function public.registrar_order_mp(uuid, text, text) to service_role;
grant execute on function public.aplicar_order_mp(uuid, jsonb, boolean, integer) to service_role;
grant execute on function public.expirar_reserva_mp(uuid, integer) to service_role;
grant execute on function public.cancelar_pedido_mp_sin_order(uuid) to service_role;
grant execute on function public.pedidos_mp_para_reconciliar(integer, integer) to service_role;
grant execute on function public.registrar_email_pago(uuid, text) to service_role;
grant execute on function public.pedido_cliente(bigint, text) to service_role;
