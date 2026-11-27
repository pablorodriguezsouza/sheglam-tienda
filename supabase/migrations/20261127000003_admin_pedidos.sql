-- =====================================================================
-- SHE GLAM — Panel de administración, fase 5c: pedidos
--
-- Como en la 5a y la 5b: las funciones admin_* se llaman por PostgREST CON EL JWT DE LA ADMIN (rol
-- authenticated); SECURITY DEFINER, search_path vacío, public.es_admin() al inicio (42501 si no) y EXECUTE
-- solo para authenticated. Los helpers internos no los ejecuta nadie por API.
--
-- Mover un pedido reusa las funciones de las fases 3 y 4 (que ya bloquean orders → product_variants por id →
-- products / coupons; emails_dia lo último):
--   marcar pagado      → marcar_pagado(…, 'admin')       (transferencia / efectivo; Mercado Pago ver abajo)
--   cancelar pendiente → liberar_reserva(…, 'admin')     (devuelve la reserva)
--   reactivar vencido  → reactivar_pedido(…, 'admin')    (vuelve a reservar si hay stock para TODO)
-- Cancelar un pedido YA PAGADO (pagado o preparando) devuelve las unidades al stock (y resta las ventas y el
-- uso del cupón), exige una explicación y deja una ALERTA "falta devolver la plata": el reembolso es manual
-- (transferencia/efectivo: la admin; Mercado Pago: desde Mercado Pago). Queda "para revisar" hasta que la
-- admin lo marque como revisado.
--
-- Mercado Pago a mano (criterio "pago tardío"): un pedido de Mercado Pago NO se marca pagado a mano (lo
-- confirma el webhook / la reconciliación consultando a Mercado Pago). ÚNICA excepción: el último estado leído
-- de Mercado Pago es processed/accredited y aplicar_order_mp ya registró para ESA order un pago acreditado
-- con el monto correcto que no pudo aplicar ('pago_sin_stock': se pagó un pedido vencido y no había stock;
-- 'pago_cancelado': se pagó un pedido que la tienda había cancelado). En ese caso "Reactivar" vuelve a
-- reservar (si ya hay stock) y lo marca pagado en la misma transacción (la plata ya entró), y lo saca de
-- "para revisar". Ver admin_mp_pago_tardio.
--
-- Transiciones: pendiente_pago → pagado → preparando → enviado → entregado; cancelado desde pendiente_pago,
-- pagado o preparando; reactivar desde cancelado (vencido o pago tardío de Mercado Pago). Idempotentes: si el
-- pedido ya está en el estado pedido, { ok, cambiado: false } y no se toca nada; si cambió desde lo que vio la
-- admin (p_desde), { ok: false, error: 'cambio' }. Todo deja order_events (actor 'admin') y admin_eventos
-- (quién: auth.uid()).
--
-- Errores para la admin: { ok: false, error, mensaje } (sin cambios); 22023 solo para parámetros inválidos
-- (la API ya los valida con Zod).
-- =====================================================================

-- ---------------------------------------------------------------------
-- orders: lo nuevo del panel
-- ---------------------------------------------------------------------
alter table public.orders
  -- Cuándo la admin lo marcó como revisado: las señales ('revisar: …', ALERTA) anteriores ya no cuentan.
  add column revisado_at timestamptz,
  -- Número de seguimiento de la agencia (lo carga la admin al marcarlo enviado; opcional).
  add column seguimiento text check (seguimiento is null or length(seguimiento) between 1 and 60),
  -- Emails de estado que ya salieron a la clienta desde el panel ('pagado', 'enviado'): uno de cada uno.
  add column emails_estado text[] not null default '{}' check (emails_estado <@ array['pagado', 'enviado']::text[]);

-- admin_eventos (5b) también registra lo que la admin hace con los pedidos.
alter table public.admin_eventos drop constraint admin_eventos_entidad_check;
alter table public.admin_eventos
  add constraint admin_eventos_entidad_check check (entidad in ('producto', 'variante', 'imagen', 'pedido'));

-- ---------------------------------------------------------------------
-- Comprobantes por borrar de Storage. limpiar_comprobantes_viejos() desvincula los comprobantes de los
-- pedidos cancelados hace más de N días y devuelve los paths UNA sola vez: acá quedan guardados hasta que el
-- servidor confirma que ya no están en Storage (si el borrado falla, se reintenta la próxima vez; nunca
-- quedan huérfanos sin registro). La admin solo puede BORRAR de Storage los comprobantes que están en esta
-- tabla (política de abajo): los de pedidos en curso no.
-- ---------------------------------------------------------------------
create table public.comprobantes_por_borrar (
  path text primary key check (path ~ '^pedidos/[0-9]{1,12}/[A-Za-z0-9._-]{1,120}$'),
  created_at timestamptz not null default now(),
  intentos integer not null default 0 check (intentos >= 0),
  ultimo_intento_at timestamptz
);
alter table public.comprobantes_por_borrar enable row level security;
revoke all on public.comprobantes_por_borrar from public, anon, authenticated;

-- ¿Está en la cola de borrado? (para la política de Storage; la evalúa el rol de la admin).
create or replace function public.comprobante_por_borrar(p_path text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.comprobantes_por_borrar c where c.path = p_path);
$$;

create policy "admin borra comprobantes desvinculados" on storage.objects
  for delete to authenticated
  using (bucket_id = 'comprobantes' and (select public.es_admin()) and public.comprobante_por_borrar(name));

-- ---------------------------------------------------------------------
-- Helpers internos
-- ---------------------------------------------------------------------

-- "Para revisar" (una sola definición: resumen, pestaña y detalle):
--   - en curso (pendiente, pagado, preparando, enviado): orders.para_revisar, o un evento 'revisar: …' o
--     'ALERTA…' posterior a la última vez que la admin lo marcó revisado;
--   - cancelado: una ALERTA (de Mercado Pago o "falta devolver la plata") de los últimos 30 días, posterior a
--     revisado_at;
--   - entregado: no.
create or replace function public.pedido_para_revisar_en(p_order public.orders, p_ahora timestamptz)
returns boolean
language sql
stable
set search_path = ''
as $$
  select case
    when p_order.estado in ('pendiente_pago', 'pagado', 'preparando', 'enviado') then
      p_order.para_revisar
      or exists (select 1 from public.order_events e
                 where e.order_id = p_order.id
                   and (e.nota like 'revisar:%' or e.nota like 'ALERTA%')
                   and (p_order.revisado_at is null or e.created_at > p_order.revisado_at))
    when p_order.estado = 'cancelado' then
      exists (select 1 from public.order_events e
              where e.order_id = p_order.id
                and e.nota like 'ALERTA%'
                and e.created_at > p_ahora - interval '30 days'
                and (p_order.revisado_at is null or e.created_at > p_order.revisado_at))
    else false
  end;
$$;

-- Criterio "pago tardío de Mercado Pago" (ver el encabezado).
create or replace function public.admin_mp_pago_tardio(p_order public.orders)
returns boolean
language sql
stable
set search_path = ''
as $$
  select p_order.metodo_pago = 'mercadopago'
    and p_order.mp_order_id is not null
    and p_order.mp_estado = 'processed'
    and p_order.mp_estado_detalle = 'accredited'
    and exists (select 1 from public.mp_events e
                where e.order_id = p_order.id
                  and e.mp_order_id = p_order.mp_order_id
                  and e.resultado in ('pago_sin_stock', 'pago_cancelado'));
$$;

create or replace function public.etiqueta_estado_pedido(p_estado public.estado_pedido)
returns text
language sql
immutable
set search_path = ''
as $$
  select case p_estado
    when 'pendiente_pago' then 'pendiente de pago'
    when 'pagado' then 'pagado'
    when 'preparando' then 'preparando'
    when 'enviado' then 'enviado'
    when 'entregado' then 'entregado'
    else 'cancelado'
  end;
$$;

-- 1501 → '$ 1.501'
create or replace function public.texto_precio(p_monto integer)
returns text
language sql
immutable
set search_path = ''
as $$
  select '$ ' || replace(pg_catalog.to_char(p_monto, 'FM999,999,999,990'), ',', '.');
$$;

create or replace function public.con_comprobante(p_order public.orders)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select cardinality(p_order.comprobantes) > 0 or p_order.comprobante_path is not null;
$$;

-- Tarjeta de un pedido en el listado.
create or replace function public.admin_pedido_tarjeta(p_order public.orders, p_ahora timestamptz)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_order.id,
    'numero', p_order.numero,
    'nombre', p_order.nombre,
    'email', p_order.email::text,
    'telefono', p_order.telefono,
    'total', p_order.total,
    'estado', p_order.estado,
    'metodo_pago', p_order.metodo_pago,
    'metodo_envio', p_order.metodo_envio,
    'created_at', p_order.created_at,
    'reserva_vence_at', case when p_order.estado = 'pendiente_pago' then p_order.reserva_vence_at end,
    'con_comprobante', public.con_comprobante(p_order),
    'para_revisar', public.pedido_para_revisar_en(p_order, p_ahora),
    'mp_estado', p_order.mp_estado,
    'unidades', coalesce((select sum(i.cantidad)::integer from public.order_items i where i.order_id = p_order.id), 0)
  );
$$;

-- ---------------------------------------------------------------------
-- admin_listar_pedidos: listado del panel, del más nuevo al más viejo.
--   p_vista: 'pendientes' (pendiente_pago) | 'preparar' (pagado, preparando) | 'enviados' | 'todos' | 'revisar'
--   p_estado / p_metodo: filtro exacto opcional; p_comprobante: con (true) / sin (false) comprobante;
--   p_busqueda: número (SG-000123 o 123), nombre, email o teléfono (099 123 456); p_desde / p_hasta: fecha de
--   creación en hora de Montevideo (inclusive).
--   { generado_at, total, pagina, por_pagina, contadores: { pendientes, preparar, enviados, todos, revisar },
--     pedidos: [tarjeta] }   (los contadores son de toda la tienda, sin los filtros)
-- ---------------------------------------------------------------------
create or replace function public.admin_listar_pedidos(
  p_vista text default 'pendientes',
  p_estado text default null,
  p_metodo text default null,
  p_comprobante boolean default null,
  p_busqueda text default null,
  p_desde date default null,
  p_hasta date default null,
  p_pagina integer default 1,
  p_por_pagina integer default 20
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  c_tz constant text := 'America/Montevideo';
  v_ahora timestamptz := now();
  v_estado public.estado_pedido;
  v_metodo public.metodo_pago;
  v_q text := nullif(trim(coalesce(p_busqueda, '')), '');
  v_like text;
  v_numero bigint;
  v_digitos text;
  v_ids uuid[];
  v_desde integer;
  v_pedidos jsonb;
  v_contadores jsonb;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if p_vista is null or p_vista not in ('pendientes', 'preparar', 'enviados', 'todos', 'revisar')
     or (p_estado is not null and p_estado not in ('pendiente_pago', 'pagado', 'preparando', 'enviado', 'entregado', 'cancelado'))
     or (p_metodo is not null and p_metodo not in ('mercadopago', 'transferencia', 'efectivo'))
     or length(coalesce(v_q, '')) > 100
     or (p_desde is not null and p_hasta is not null and p_desde > p_hasta)
     or p_pagina is null or p_pagina not between 1 and 10000
     or p_por_pagina is null or p_por_pagina not between 1 and 100 then
    raise exception 'admin_listar_pedidos: parámetros inválidos' using errcode = '22023';
  end if;
  v_estado := p_estado::public.estado_pedido;
  v_metodo := p_metodo::public.metodo_pago;
  if v_q is not null then
    v_like := '%' || replace(replace(replace(v_q, '\', '\\'), '%', '\%'), '_', '\_') || '%';
    if v_q ~* '^(sg-?)?[0-9]{1,12}$' then
      v_numero := regexp_replace(v_q, '^(sg-?)', '', 'i')::bigint;
    end if;
    -- Teléfono: se guarda como 598XXXXXXXX; '099 123 456' → '99123456'.
    v_digitos := ltrim(regexp_replace(v_q, '[^0-9]', '', 'g'), '0');
    if length(v_digitos) < 6 then
      v_digitos := null;
    end if;
  end if;

  select coalesce(array_agg(o.id order by o.created_at desc, o.numero desc), '{}') into v_ids
  from public.orders o
  where (case p_vista
           when 'pendientes' then o.estado = 'pendiente_pago'
           when 'preparar' then o.estado in ('pagado', 'preparando')
           when 'enviados' then o.estado = 'enviado'
           when 'revisar' then public.pedido_para_revisar_en(o, v_ahora)
           else true
         end)
    and (v_estado is null or o.estado = v_estado)
    and (v_metodo is null or o.metodo_pago = v_metodo)
    and (p_comprobante is null or public.con_comprobante(o) = p_comprobante)
    and (v_q is null
         or o.numero = v_numero
         or o.nombre ilike v_like
         or o.email::text ilike v_like
         or (v_digitos is not null and o.telefono like '%' || v_digitos || '%'))
    and (p_desde is null or (o.created_at at time zone c_tz)::date >= p_desde)
    and (p_hasta is null or (o.created_at at time zone c_tz)::date <= p_hasta);

  v_desde := (p_pagina - 1) * p_por_pagina;
  select coalesce(jsonb_agg(public.admin_pedido_tarjeta(o, v_ahora) order by o.created_at desc, o.numero desc), '[]'::jsonb)
  into v_pedidos
  from public.orders o
  where o.id = any (v_ids[v_desde + 1 : v_desde + p_por_pagina]);

  select jsonb_build_object(
    'pendientes', count(*) filter (where o.estado = 'pendiente_pago'),
    'preparar', count(*) filter (where o.estado in ('pagado', 'preparando')),
    'enviados', count(*) filter (where o.estado = 'enviado'),
    'todos', count(*),
    'revisar', count(*) filter (where public.pedido_para_revisar_en(o, v_ahora))
  ) into v_contadores
  from public.orders o;

  return jsonb_build_object(
    'generado_at', v_ahora,
    'total', cardinality(v_ids),
    'pagina', p_pagina,
    'por_pagina', p_por_pagina,
    'contadores', v_contadores,
    'pedidos', v_pedidos
  );
end;
$$;

-- ---------------------------------------------------------------------
-- admin_pedido: el detalle completo de un pedido (null si no existe).
--   { generado_at, pedido: {…}, items: [{ …snapshot, disponible, archivada }], eventos: [...],
--     comprobantes: [{ indice, extension, vigente }], alertas: [{ nota, created_at, vigente }] }
-- items.disponible: stock − reservado actual de la variante (null si se borró): para explicar si se puede
-- reactivar. Los paths de los comprobantes no salen: se piden de a uno (admin_comprobante) para firmarlos.
-- ---------------------------------------------------------------------
create or replace function public.admin_pedido(p_numero bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_order public.orders;
  v_ahora timestamptz := now();
  v_tardio boolean;
  v_comprobantes text[];
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if p_numero is null or p_numero < 1 then
    raise exception 'admin_pedido: parámetros inválidos' using errcode = '22023';
  end if;
  select * into v_order from public.orders o where o.numero = p_numero;
  if not found then
    return null;
  end if;
  v_tardio := public.admin_mp_pago_tardio(v_order);
  v_comprobantes := case
    when cardinality(v_order.comprobantes) > 0 then v_order.comprobantes
    when v_order.comprobante_path is not null then array[v_order.comprobante_path]
    else '{}'::text[]
  end;

  return jsonb_build_object(
    'generado_at', v_ahora,
    'pedido', jsonb_build_object(
      'id', v_order.id,
      'numero', v_order.numero,
      'estado', v_order.estado,
      'created_at', v_order.created_at,
      'updated_at', v_order.updated_at,
      'paid_at', v_order.paid_at,
      'reserva_vence_at', v_order.reserva_vence_at,
      'vencido_at', v_order.vencido_at,
      'cancelado_por_cliente_at', v_order.cancelado_por_cliente_at,
      'email', v_order.email::text,
      'nombre', v_order.nombre,
      'telefono', v_order.telefono,
      'cedula', v_order.cedula,
      'departamento', v_order.departamento,
      'localidad', v_order.localidad,
      'direccion', v_order.direccion,
      'notas_cliente', v_order.notas_cliente,
      'metodo_envio', v_order.metodo_envio,
      'agencia', v_order.agencia,
      'seguimiento', v_order.seguimiento,
      'metodo_pago', v_order.metodo_pago,
      'subtotal', v_order.subtotal,
      'descuento_promos', v_order.descuento_promos,
      'descuento_cupon', v_order.descuento_cupon,
      'cupon', (select c.codigo::text from public.coupons c where c.id = v_order.coupon_id),
      'descuento_metodo_pago', v_order.descuento_metodo_pago,
      'costo_envio', v_order.costo_envio,
      'total', v_order.total,
      'mp_order_id', v_order.mp_order_id,
      'mp_estado', v_order.mp_estado,
      'mp_estado_detalle', v_order.mp_estado_detalle,
      'mp_sincronizado_at', v_order.mp_sincronizado_at,
      'notas_admin', v_order.notas_admin,
      'para_revisar', public.pedido_para_revisar_en(v_order, v_ahora),
      'revisado_at', v_order.revisado_at,
      'mp_pago_tardio', v_tardio,
      'reactivable', v_order.estado = 'cancelado' and (v_order.vencido_at is not null or v_tardio),
      'emails_estado', to_jsonb(v_order.emails_estado)
    ),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', i.id, 'nombre', i.nombre, 'talle', i.talle, 'color', i.color, 'sku', i.sku,
               'precio_unitario', i.precio_unitario, 'cantidad', i.cantidad, 'subtotal', i.subtotal,
               'variant_id', i.variant_id, 'product_id', i.product_id,
               'disponible', case when v.id is not null then greatest(v.stock - v.stock_reservado, 0) end,
               'archivada', coalesce(v.archivada_at is not null, false)
             ) order by i.nombre, i.talle, i.color, i.id)
      from public.order_items i
      left join public.product_variants v on v.id = i.variant_id
      where i.order_id = v_order.id
    ), '[]'::jsonb),
    'eventos', coalesce((
      select jsonb_agg(jsonb_build_object('id', e.id, 'estado', e.estado, 'nota', e.nota, 'actor', e.actor,
                                          'created_at', e.created_at) order by e.created_at, e.id)
      from public.order_events e
      where e.order_id = v_order.id
    ), '[]'::jsonb),
    'comprobantes', coalesce((
      select jsonb_agg(jsonb_build_object(
               'indice', c.n,
               'extension', lower(substring(c.path from '\.([A-Za-z0-9]{1,5})$')),
               'vigente', c.path = coalesce(v_order.comprobante_path, v_comprobantes[cardinality(v_comprobantes)])
             ) order by c.n)
      from unnest(v_comprobantes) with ordinality as c (path, n)
    ), '[]'::jsonb),
    'alertas', coalesce((
      select jsonb_agg(jsonb_build_object(
               'nota', e.nota, 'created_at', e.created_at,
               'vigente', v_order.revisado_at is null or e.created_at > v_order.revisado_at
             ) order by e.created_at, e.id)
      from public.order_events e
      where e.order_id = v_order.id and (e.nota like 'revisar:%' or e.nota like 'ALERTA%')
    ), '[]'::jsonb)
  );
end;
$$;

-- ---------------------------------------------------------------------
-- admin_comprobante: el path en Storage del comprobante p_indice (1 = el primero que subió) del pedido, para
-- que el servidor lo firme con la sesión de la admin (la política de Storage exige es_admin para leerlo).
-- null si no existe.
-- ---------------------------------------------------------------------
create or replace function public.admin_comprobante(p_numero bigint, p_indice integer)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_order public.orders;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if p_numero is null or p_numero < 1 or p_indice is null or p_indice not between 1 and 10 then
    raise exception 'admin_comprobante: parámetros inválidos' using errcode = '22023';
  end if;
  select * into v_order from public.orders o where o.numero = p_numero;
  if not found then
    return null;
  end if;
  if cardinality(v_order.comprobantes) > 0 then
    return v_order.comprobantes[p_indice];
  end if;
  return case when p_indice = 1 then v_order.comprobante_path end;
end;
$$;

-- ---------------------------------------------------------------------
-- admin_cambiar_estado: mover un pedido (ver el encabezado).
--   p_accion: 'pagado' | 'preparando' | 'enviado' | 'entregado' | 'cancelar' | 'reactivar'
--   p_desde: el estado que vio la admin (si cambió mientras tanto: error 'cambio')
--   p_nota: explicación opcional (obligatoria para cancelar un pedido ya pagado); p_seguimiento: al enviar
--   p_reservar_email: el servidor puede mandar emails (RESEND_API_KEY): al pasar a pagado o enviado se reserva
--     el email de estado (uno de cada tipo, con la cuota diaria) y se devuelve el destinatario.
--   { ok: true, cambiado, numero, estado, email: null | { para, tipo, alerta_cuota } | { omitido } }
--   { ok: false, error: 'no_encontrado' | 'cambio' | 'transicion' | 'mercadopago' | 'falta_nota'
--                       | 'no_reactivable' | 'sin_stock', mensaje, estado?, variantes? }
-- ---------------------------------------------------------------------
create or replace function public.admin_cambiar_estado(
  p_numero bigint,
  p_accion text,
  p_desde text,
  p_nota text default null,
  p_seguimiento text default null,
  p_reservar_email boolean default false
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_order public.orders;
  v_nota text := nullif(trim(coalesce(p_nota, '')), '');
  v_seguimiento text := nullif(trim(coalesce(p_seguimiento, '')), '');
  v_tardio boolean;
  v_objetivo public.estado_pedido;
  v_requiere public.estado_pedido[];
  v_r jsonb;
  v_faltan text;
  v_texto text;
  v_cuota jsonb;
  v_email jsonb := null;
  v_metodo text;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if p_numero is null or p_numero < 1
     or p_accion is null or p_accion not in ('pagado', 'preparando', 'enviado', 'entregado', 'cancelar', 'reactivar')
     or p_desde is null or p_desde not in ('pendiente_pago', 'pagado', 'preparando', 'enviado', 'entregado', 'cancelado')
     or length(coalesce(v_nota, '')) > 300 or length(coalesce(v_seguimiento, '')) > 60
     or (v_seguimiento is not null and p_accion <> 'enviado') then
    raise exception 'admin_cambiar_estado: parámetros inválidos' using errcode = '22023';
  end if;

  select * into v_order from public.orders o where o.numero = p_numero for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'no_encontrado', 'mensaje', 'No encontramos ese pedido.');
  end if;
  v_tardio := public.admin_mp_pago_tardio(v_order);
  v_objetivo := case p_accion
    when 'cancelar' then 'cancelado'
    when 'reactivar' then case when v_tardio then 'pagado' else 'pendiente_pago' end
    else p_accion
  end::public.estado_pedido;

  -- Idempotente: ya está donde se pidió (doble toque, otra pestaña, el cron lo canceló antes).
  if v_order.estado = v_objetivo then
    return jsonb_build_object('ok', true, 'cambiado', false, 'numero', v_order.numero, 'estado', v_order.estado, 'email', null);
  end if;
  if v_order.estado::text <> p_desde then
    return jsonb_build_object('ok', false, 'error', 'cambio', 'estado', v_order.estado,
      'mensaje', format('El pedido cambió mientras tanto: ahora está %s. Recargá la página.', public.etiqueta_estado_pedido(v_order.estado)));
  end if;

  v_requiere := case p_accion
    when 'pagado' then array['pendiente_pago']
    when 'preparando' then array['pagado']
    when 'enviado' then array['preparando']
    when 'entregado' then array['enviado']
    when 'cancelar' then array['pendiente_pago', 'pagado', 'preparando']
    else array['cancelado']
  end::public.estado_pedido[];
  if not (v_order.estado = any (v_requiere)) then
    return jsonb_build_object('ok', false, 'error', 'transicion', 'estado', v_order.estado,
      'mensaje', format('Un pedido %s no se puede pasar a %s.', public.etiqueta_estado_pedido(v_order.estado), public.etiqueta_estado_pedido(v_objetivo)));
  end if;

  v_metodo := case v_order.metodo_pago when 'mercadopago' then 'Mercado Pago' when 'transferencia' then 'transferencia' else 'efectivo' end;

  if p_accion = 'pagado' then
    if v_order.metodo_pago = 'mercadopago' and not v_tardio then
      return jsonb_build_object('ok', false, 'error', 'mercadopago',
        'mensaje', 'Los pagos con Mercado Pago se confirman solos cuando Mercado Pago avisa. No se marcan a mano.');
    end if;
    perform public.marcar_pagado(v_order.id, 'admin');
    update public.order_events e
    set nota = left('Pago confirmado por la tienda (' || v_metodo || ')' || coalesce(': ' || v_nota, ''), 300)
    where e.id = (select max(x.id) from public.order_events x where x.order_id = v_order.id);

  elsif p_accion in ('preparando', 'enviado', 'entregado') then
    update public.orders o
    set estado = v_objetivo,
        seguimiento = case when p_accion = 'enviado' then v_seguimiento else o.seguimiento end
    where o.id = v_order.id;
    v_texto := case p_accion
      when 'preparando' then 'Pedido en preparación'
      when 'enviado' then case v_order.metodo_envio
        when 'retiro_salinas' then 'Listo para retirar en Salinas'
        when 'entrega_montevideo' then 'Salió para la entrega en Montevideo'
        else 'Enviado' || coalesce(' por ' || v_order.agencia, '') || coalesce(' (seguimiento: ' || v_seguimiento || ')', '')
      end
      else 'Pedido entregado'
    end;
    insert into public.order_events (order_id, estado, nota, actor)
    values (v_order.id, v_objetivo, left(v_texto || coalesce(': ' || v_nota, ''), 300), 'admin');

  elsif p_accion = 'cancelar' then
    if v_order.estado = 'pendiente_pago' then
      perform public.liberar_reserva(v_order.id, left('Cancelado por la tienda' || coalesce(': ' || v_nota, ''), 300), 'admin');
    else
      -- Ya pagado (pagado o preparando): marcar_pagado había descontado el stock, sumado ventas y el uso del
      -- cupón. Se deshace todo eso; la plata la devuelve la admin (ALERTA hasta que lo marque revisado).
      if v_nota is null then
        return jsonb_build_object('ok', false, 'error', 'falta_nota',
          'mensaje', 'Para cancelar un pedido que ya se pagó, escribí por qué (queda en el historial).');
      end if;
      perform 1 from public.product_variants v
      where v.id in (select i.variant_id from public.order_items i where i.order_id = v_order.id)
      order by v.id
      for update;
      -- (Una variante archivada no recupera stock: el trigger de la 5b la deja en disponible 0.)
      update public.product_variants v
      set stock = v.stock + i.cantidad
      from (
        select variant_id, sum(cantidad)::integer as cantidad
        from public.order_items
        where order_id = v_order.id and variant_id is not null
        group by variant_id
      ) i
      where v.id = i.variant_id;
      update public.products p
      set ventas_count = greatest(p.ventas_count - i.cantidad, 0)
      from (
        select product_id, sum(cantidad)::integer as cantidad
        from public.order_items
        where order_id = v_order.id and product_id is not null
        group by product_id
      ) i
      where p.id = i.product_id;
      if v_order.coupon_id is not null then
        update public.coupons c set usos_count = greatest(c.usos_count - 1, 0) where c.id = v_order.coupon_id;
      end if;
      update public.orders o set estado = 'cancelado' where o.id = v_order.id;
      insert into public.order_events (order_id, estado, nota, actor)
      values (v_order.id, 'cancelado', left('Cancelado por la tienda (ya estaba pagado; el stock volvió): ' || v_nota, 300), 'admin');
      insert into public.order_events (order_id, estado, nota, actor)
      values (v_order.id, 'cancelado', left(format(
        'ALERTA reembolso: falta devolverle %s a la clienta %s. Cuando lo hagas, marcá el pedido como revisado.',
        public.texto_precio(v_order.total),
        case v_order.metodo_pago
          when 'mercadopago' then 'desde Mercado Pago (en la actividad de tu cuenta, el pago → Devolver dinero)'
          when 'transferencia' then 'por transferencia'
          else 'en efectivo'
        end), 300), 'admin');
    end if;

  else -- reactivar
    if not (v_order.vencido_at is not null or v_tardio) then
      return jsonb_build_object('ok', false, 'error', 'no_reactivable',
        'mensaje', 'Solo se reactivan los pedidos que se cancelaron porque venció la reserva (o un pago tardío de Mercado Pago).');
    end if;
    -- reactivar_pedido solo acepta los cancelados por vencimiento: un pago tardío de un pedido que canceló la
    -- tienda ('pago_cancelado') se marca igual (si falta stock, se deshace abajo).
    if v_order.vencido_at is null then
      update public.orders o set vencido_at = now() where o.id = v_order.id;
    end if;
    v_r := public.reactivar_pedido(v_order.id, 'admin');
    if not coalesce((v_r ->> 'ok')::boolean, false) then
      update public.orders o set vencido_at = v_order.vencido_at where o.id = v_order.id;
      select string_agg(format('%s (%s / %s): pide %s, hay %s%s', i.nombre, i.talle, i.color, x.cantidad, x.disponible,
                               case when i.archivada then ' (variante archivada: volvé a cargar ese talle y color en el producto)'
                                    when i.borrada then ' (variante borrada)' else '' end),
                        '; ' order by i.nombre)
      into v_faltan
      from jsonb_to_recordset(coalesce(v_r -> 'variantes', '[]'::jsonb)) as x ("varianteId" uuid, cantidad integer, disponible integer)
      cross join lateral (
        select it.nombre, it.talle, it.color, v.archivada_at is not null as archivada, v.id is null as borrada
        from public.order_items it
        left join public.product_variants v on v.id = it.variant_id
        where it.order_id = v_order.id and it.variant_id is not distinct from x."varianteId"
        limit 1
      ) i;
      return jsonb_build_object('ok', false, 'error', 'sin_stock', 'variantes', coalesce(v_r -> 'variantes', '[]'::jsonb),
        'mensaje', left('No hay stock para reactivarlo: ' || coalesce(v_faltan, 'faltan productos') || '.', 1000));
    end if;
    if v_tardio then
      perform public.marcar_pagado(v_order.id, 'admin');
      update public.order_events e
      set nota = 'Pago confirmado por la tienda (pago tardío de Mercado Pago ya acreditado)'
      where e.id = (select max(x.id) from public.order_events x where x.order_id = v_order.id);
      update public.orders o set para_revisar = false, revisado_at = now() where o.id = v_order.id;
      insert into public.order_events (order_id, estado, nota, actor)
      values (v_order.id, 'pagado', left('Revisado: pago tardío de Mercado Pago resuelto (reactivado y pagado)' || coalesce('. ' || v_nota, ''), 300), 'admin');
    elsif v_nota is not null then
      update public.order_events e
      set nota = left(e.nota || ': ' || v_nota, 300)
      where e.id = (select max(x.id) from public.order_events x where x.order_id = v_order.id);
    end if;
  end if;

  insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
  values ((select auth.uid()), 'pedido', v_order.id, 'estado', jsonb_strip_nulls(jsonb_build_object(
    'numero', v_order.numero, 'accion', p_accion, 'desde', v_order.estado, 'hasta', v_objetivo,
    'nota', v_nota, 'seguimiento', v_seguimiento)));

  -- Email de estado a la clienta (pagado / enviado): uno de cada uno, con la cuota diaria de la tienda.
  -- Un pago de Mercado Pago ya tiene su propio email ("Recibimos tu pago", del webhook).
  if p_reservar_email and v_objetivo in ('pagado', 'enviado')
     and not (v_objetivo = 'pagado' and v_order.metodo_pago = 'mercadopago') then
    if v_objetivo::text = any (v_order.emails_estado) then
      v_email := jsonb_build_object('omitido', 'ya_enviado');
    else
      v_cuota := public.reservar_email_dia(false);
      if (v_cuota ->> 'ok')::boolean then
        update public.orders o set emails_estado = o.emails_estado || v_objetivo::text where o.id = v_order.id;
        v_email := jsonb_build_object('para', v_order.email::text, 'tipo', v_objetivo,
                                      'alerta_cuota', coalesce((v_cuota ->> 'alerta')::boolean, false));
      else
        v_email := jsonb_build_object('omitido', 'cuota_dia');
      end if;
    end if;
  end if;

  return jsonb_build_object('ok', true, 'cambiado', true, 'numero', v_order.numero, 'estado', v_objetivo, 'email', v_email);
end;
$$;

-- ---------------------------------------------------------------------
-- admin_nota_pedido: notas internas de la admin (orders.notas_admin; la clienta nunca las ve). Vacío = borrar.
--   { ok: true, cambiado }   (sin cambios si es el mismo texto)
-- ---------------------------------------------------------------------
create or replace function public.admin_nota_pedido(p_numero bigint, p_nota text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_order public.orders;
  v_nota text := nullif(trim(coalesce(p_nota, '')), '');
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if p_numero is null or p_numero < 1 or length(coalesce(v_nota, '')) > 2000 then
    raise exception 'admin_nota_pedido: parámetros inválidos' using errcode = '22023';
  end if;
  select * into v_order from public.orders o where o.numero = p_numero for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'no_encontrado', 'mensaje', 'No encontramos ese pedido.');
  end if;
  if v_order.notas_admin is not distinct from v_nota then
    return jsonb_build_object('ok', true, 'cambiado', false);
  end if;
  update public.orders o set notas_admin = v_nota where o.id = v_order.id;
  insert into public.order_events (order_id, estado, nota, actor)
  values (v_order.id, v_order.estado,
          case when v_nota is null then 'Nota interna borrada' else left('Nota interna: ' || v_nota, 300) end, 'admin');
  insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
  values ((select auth.uid()), 'pedido', v_order.id, 'nota', jsonb_build_object('numero', v_order.numero));
  return jsonb_build_object('ok', true, 'cambiado', true);
end;
$$;

-- ---------------------------------------------------------------------
-- admin_marcar_revisado: saca el pedido de "para revisar" (para_revisar = false y revisado_at = ahora: las
-- señales anteriores ya no cuentan; una ALERTA nueva lo vuelve a poner). Idempotente.
--   { ok: true, cambiado }
-- ---------------------------------------------------------------------
create or replace function public.admin_marcar_revisado(p_numero bigint, p_nota text default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_order public.orders;
  v_nota text := nullif(trim(coalesce(p_nota, '')), '');
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if p_numero is null or p_numero < 1 or length(coalesce(v_nota, '')) > 300 then
    raise exception 'admin_marcar_revisado: parámetros inválidos' using errcode = '22023';
  end if;
  select * into v_order from public.orders o where o.numero = p_numero for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'no_encontrado', 'mensaje', 'No encontramos ese pedido.');
  end if;
  if not public.pedido_para_revisar_en(v_order, now()) then
    return jsonb_build_object('ok', true, 'cambiado', false);
  end if;
  update public.orders o set para_revisar = false, revisado_at = now() where o.id = v_order.id;
  insert into public.order_events (order_id, estado, nota, actor)
  values (v_order.id, v_order.estado, left('Revisado' || coalesce(': ' || v_nota, ''), 300), 'admin');
  insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
  values ((select auth.uid()), 'pedido', v_order.id, 'revisado',
          jsonb_strip_nulls(jsonb_build_object('numero', v_order.numero, 'nota', v_nota)));
  return jsonb_build_object('ok', true, 'cambiado', true);
end;
$$;

-- ---------------------------------------------------------------------
-- Comprobantes viejos (pedidos cancelados hace más de p_dias):
--   admin_limpiar_comprobantes: desvincula los nuevos (limpiar_comprobantes_viejos), los suma a la cola y
--     devuelve los paths a borrar AHORA (los nuevos + los que quedaron de antes; hasta 500 por vez).
--     { paths, pendientes }   (pendientes: cuántos hay en la cola en total)
--   admin_confirmar_comprobantes_borrados: el servidor confirma los que ya no están en Storage.
--     { confirmados, pendientes }
-- ---------------------------------------------------------------------
create or replace function public.admin_limpiar_comprobantes(p_dias integer default 30)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_paths text[];
  v_pendientes integer;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if p_dias is null or p_dias not between 30 and 3650 then
    raise exception 'admin_limpiar_comprobantes: parámetros inválidos' using errcode = '22023';
  end if;
  insert into public.comprobantes_por_borrar (path)
  select p from unnest(public.limpiar_comprobantes_viejos(p_dias)) as p
  on conflict (path) do nothing;

  -- (Cada pedido desvinculado ya quedó en su historial: limpiar_comprobantes_viejos agrega el evento.)
  with lote as (
    select c.path from public.comprobantes_por_borrar c
    order by c.ultimo_intento_at nulls first, c.created_at, c.path
    limit 500
    for update skip locked
  ), marcados as (
    update public.comprobantes_por_borrar c
    set intentos = c.intentos + 1, ultimo_intento_at = now()
    from lote
    where c.path = lote.path
    returning c.path
  )
  select coalesce(array_agg(m.path order by m.path), '{}') into v_paths from marcados m;
  select count(*) into v_pendientes from public.comprobantes_por_borrar;
  return jsonb_build_object('paths', to_jsonb(v_paths), 'pendientes', v_pendientes);
end;
$$;

create or replace function public.admin_confirmar_comprobantes_borrados(p_paths text[])
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_confirmados integer;
  v_pendientes integer;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if p_paths is null or cardinality(p_paths) > 500 then
    raise exception 'admin_confirmar_comprobantes_borrados: parámetros inválidos' using errcode = '22023';
  end if;
  delete from public.comprobantes_por_borrar c where c.path = any (p_paths);
  get diagnostics v_confirmados = row_count;
  select count(*) into v_pendientes from public.comprobantes_por_borrar;
  return jsonb_build_object('confirmados', v_confirmados, 'pendientes', v_pendientes);
end;
$$;

-- ---------------------------------------------------------------------
-- admin_resumen_en (5a/5b): "para revisar" con la definición de pedido_para_revisar_en (respeta "Marcar como
-- revisado") y los últimos pedidos con el mismo criterio. Igual a la de 20261127000002_admin_productos.sql
-- salvo esas dos cosas.
-- ---------------------------------------------------------------------
create or replace function public.admin_resumen_en(p_ahora timestamptz)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  c_tz constant text := 'America/Montevideo';
  c_pagados constant public.estado_pedido[] := array['pagado', 'preparando', 'enviado', 'entregado']::public.estado_pedido[];
  c_max_stock_bajo constant integer := 20;
  v_local timestamp;
  v_hoy timestamptz;
  v_semana timestamptz;
  v_mes timestamptz;
  v_umbral integer;
  v_ventas jsonb;
  v_pendientes jsonb;
  v_preparar jsonb;
  v_revisar integer;
  v_stock jsonb;
  v_ultimos jsonb;
begin
  if p_ahora is null then
    raise exception 'admin_resumen: parámetros inválidos' using errcode = '22023';
  end if;
  v_local := p_ahora at time zone c_tz;
  v_hoy := pg_catalog.date_trunc('day', v_local) at time zone c_tz;
  v_semana := pg_catalog.date_trunc('week', v_local) at time zone c_tz;
  v_mes := pg_catalog.date_trunc('month', v_local) at time zone c_tz;
  select coalesce(max(s.stock_bajo_umbral), 3) into v_umbral from public.settings s where s.id = 1;

  select jsonb_build_object(
    'hoy', jsonb_build_object('cantidad', count(*) filter (where o.paid_at >= v_hoy),
                              'monto', coalesce(sum(o.total) filter (where o.paid_at >= v_hoy), 0)),
    'semana', jsonb_build_object('cantidad', count(*) filter (where o.paid_at >= v_semana),
                                 'monto', coalesce(sum(o.total) filter (where o.paid_at >= v_semana), 0)),
    'mes', jsonb_build_object('cantidad', count(*) filter (where o.paid_at >= v_mes),
                              'monto', coalesce(sum(o.total) filter (where o.paid_at >= v_mes), 0))
  ) into v_ventas
  from public.orders o
  where o.estado = any (c_pagados)
    and o.paid_at >= least(v_hoy, v_semana, v_mes)
    and o.paid_at <= p_ahora;

  select jsonb_build_object(
    'cantidad', count(*),
    'con_comprobante', count(*) filter (where public.con_comprobante(o)),
    'monto', coalesce(sum(o.total), 0)
  ) into v_pendientes
  from public.orders o
  where o.estado = 'pendiente_pago';

  select jsonb_build_object(
    'cantidad', count(*) filter (where o.estado = 'pagado'),
    'preparando', count(*) filter (where o.estado = 'preparando')
  ) into v_preparar
  from public.orders o
  where o.estado in ('pagado', 'preparando');

  select count(*) into v_revisar
  from public.orders o
  where public.pedido_para_revisar_en(o, p_ahora);

  select jsonb_build_object(
    'umbral', v_umbral,
    'cantidad', count(*),
    'variantes', coalesce(jsonb_agg(x.fila order by x.n) filter (where x.n <= c_max_stock_bajo), '[]'::jsonb)
  ) into v_stock
  from (
    select jsonb_build_object(
             'variante_id', v.id, 'producto_id', p.id, 'producto', p.nombre, 'slug', p.slug,
             'talle', v.talle, 'color', v.color, 'sku', v.sku, 'disponible', v.stock - v.stock_reservado
           ) as fila,
           row_number() over (order by v.stock - v.stock_reservado, p.nombre, v.orden, v.sku) as n
    from public.product_variants v
    join public.products p on p.id = v.product_id
    where p.estado <> 'archivado' and v.archivada_at is null and v.stock - v.stock_reservado <= v_umbral
  ) x;

  select coalesce(jsonb_agg(t.fila order by t.created_at desc, t.numero desc), '[]'::jsonb) into v_ultimos
  from (
    select o.created_at, o.numero,
           jsonb_build_object(
             'id', o.id, 'numero', o.numero, 'nombre', o.nombre, 'total', o.total, 'estado', o.estado,
             'metodo_pago', o.metodo_pago, 'created_at', o.created_at,
             'para_revisar', public.pedido_para_revisar_en(o, p_ahora),
             'con_comprobante', public.con_comprobante(o)
           ) as fila
    from public.orders o
    order by o.created_at desc, o.numero desc
    limit 10
  ) t;

  return jsonb_build_object(
    'generado_at', p_ahora,
    'zona_horaria', c_tz,
    'desde', jsonb_build_object('hoy', v_hoy, 'semana', v_semana, 'mes', v_mes),
    'ventas', v_ventas,
    'pendientes_pago', v_pendientes,
    'para_preparar', v_preparar,
    'para_revisar', jsonb_build_object('cantidad', v_revisar),
    'stock_bajo', v_stock,
    'ultimos_pedidos', v_ultimos,
    'cron', public.estado_cron()
  );
end;
$$;

-- ---------------------------------------------------------------------
-- Permisos: las funciones de la API, solo authenticated; los helpers, nadie (los usan las de arriba como
-- dueñas). comprobante_por_borrar la evalúa la política de Storage con el rol de la admin: authenticated.
-- ---------------------------------------------------------------------
revoke all on function public.pedido_para_revisar_en(public.orders, timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.admin_mp_pago_tardio(public.orders) from public, anon, authenticated, service_role;
revoke all on function public.etiqueta_estado_pedido(public.estado_pedido) from public, anon, authenticated, service_role;
revoke all on function public.texto_precio(integer) from public, anon, authenticated, service_role;
revoke all on function public.con_comprobante(public.orders) from public, anon, authenticated, service_role;
revoke all on function public.admin_pedido_tarjeta(public.orders, timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.admin_resumen_en(timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.comprobante_por_borrar(text) from public, anon, authenticated, service_role;
grant execute on function public.comprobante_por_borrar(text) to authenticated;

revoke all on function public.admin_listar_pedidos(text, text, text, boolean, text, date, date, integer, integer) from public, anon, authenticated, service_role;
revoke all on function public.admin_pedido(bigint) from public, anon, authenticated, service_role;
revoke all on function public.admin_comprobante(bigint, integer) from public, anon, authenticated, service_role;
revoke all on function public.admin_cambiar_estado(bigint, text, text, text, text, boolean) from public, anon, authenticated, service_role;
revoke all on function public.admin_nota_pedido(bigint, text) from public, anon, authenticated, service_role;
revoke all on function public.admin_marcar_revisado(bigint, text) from public, anon, authenticated, service_role;
revoke all on function public.admin_limpiar_comprobantes(integer) from public, anon, authenticated, service_role;
revoke all on function public.admin_confirmar_comprobantes_borrados(text[]) from public, anon, authenticated, service_role;
grant execute on function public.admin_listar_pedidos(text, text, text, boolean, text, date, date, integer, integer) to authenticated;
grant execute on function public.admin_pedido(bigint) to authenticated;
grant execute on function public.admin_comprobante(bigint, integer) to authenticated;
grant execute on function public.admin_cambiar_estado(bigint, text, text, text, text, boolean) to authenticated;
grant execute on function public.admin_nota_pedido(bigint, text) to authenticated;
grant execute on function public.admin_marcar_revisado(bigint, text) to authenticated;
grant execute on function public.admin_limpiar_comprobantes(integer) to authenticated;
grant execute on function public.admin_confirmar_comprobantes_borrados(text[]) to authenticated;
