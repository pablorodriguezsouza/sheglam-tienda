-- =====================================================================
-- SHE GLAM — Panel de administración, fase 5a: acceso y resumen
--
-- Las funciones admin_* se llaman por PostgREST CON EL JWT DE LA ADMIN (rol authenticated), nunca con la
-- service role: la base vuelve a chequear el rol aunque el middleware ya lo haya hecho (defensa en
-- profundidad). Todas: SECURITY DEFINER, search_path vacío, public.es_admin() al inicio (42501 si no) y
-- EXECUTE solo para authenticated (ni anon, ni service_role, ni PUBLIC).
-- =====================================================================

-- ---------------------------------------------------------------------
-- admin_yo: ¿la usuaria del JWT es admin? { id, email } si sí; 42501 si no (o sin sesión).
-- La usa src/middleware.ts después de auth.getUser() para cada página y API del panel.
-- ---------------------------------------------------------------------
create or replace function public.admin_yo()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_email text;
begin
  if v_uid is null or not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  select u.email::text into v_email from auth.users u where u.id = v_uid;
  return jsonb_build_object('id', v_uid, 'email', v_email);
end;
$$;

-- ---------------------------------------------------------------------
-- admin_resumen: la pantalla de inicio del panel.
--   { generado_at, zona_horaria, desde: { hoy, semana, mes },
--     ventas: { hoy | semana | mes: { cantidad, monto } },
--     pendientes_pago: { cantidad, con_comprobante, monto },
--     para_preparar: { cantidad, preparando },
--     para_revisar: { cantidad },
--     stock_bajo: { umbral, cantidad, variantes: [{ variante_id, producto_id, producto, slug, talle, color,
--                   sku, disponible }] (las 20 con menos stock) },
--     ultimos_pedidos: [{ id, numero, nombre, total, estado, metodo_pago, created_at, para_revisar,
--                         con_comprobante }] (los 10 más nuevos),
--     cron: estado_cron() }
-- Definiciones:
--   - Ventas: pedidos con paid_at en el período (hora de Montevideo; la semana empieza el lunes) que siguen
--     pagados (pagado, preparando, enviado o entregado: uno pagado y después cancelado no cuenta). Monto = total.
--   - Para revisar: orders.para_revisar o un evento 'revisar: …' (crear_pedido, Mercado Pago), en pedidos
--     que siguen en curso (pendiente, pagado, preparando, enviado), más los cancelados con una ALERTA de
--     Mercado Pago de los últimos 30 días (p. ej. un pago acreditado de un pedido cancelado: hay que
--     reembolsar). Marcar "revisado" llega con la sección Pedidos (5c).
--   - Stock bajo: variantes de productos no archivados con stock - stock_reservado <= settings.stock_bajo_umbral
--     (incluye las agotadas).
-- admin_resumen_en es lo mismo con el "ahora" explícito (tests deterministas). Helper interno: no lo ejecuta
-- nadie por API (lo llama admin_resumen como dueño).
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
  c_en_curso constant public.estado_pedido[] := array['pendiente_pago', 'pagado', 'preparando', 'enviado']::public.estado_pedido[];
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
    'con_comprobante', count(*) filter (where cardinality(o.comprobantes) > 0 or o.comprobante_path is not null),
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
  where (o.para_revisar
         or exists (select 1 from public.order_events e where e.order_id = o.id and e.nota like 'revisar:%'))
    and (o.estado = any (c_en_curso)
         or (o.estado = 'cancelado'
             and exists (select 1 from public.order_events e
                         where e.order_id = o.id and e.nota like 'ALERTA%' and e.created_at > p_ahora - interval '30 days')));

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
    where p.estado <> 'archivado' and v.stock - v.stock_reservado <= v_umbral
  ) x;

  select coalesce(jsonb_agg(t.fila order by t.created_at desc, t.numero desc), '[]'::jsonb) into v_ultimos
  from (
    select o.created_at, o.numero,
           jsonb_build_object(
             'id', o.id, 'numero', o.numero, 'nombre', o.nombre, 'total', o.total, 'estado', o.estado,
             'metodo_pago', o.metodo_pago, 'created_at', o.created_at, 'para_revisar', o.para_revisar,
             'con_comprobante', cardinality(o.comprobantes) > 0 or o.comprobante_path is not null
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

create or replace function public.admin_resumen()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  return public.admin_resumen_en(now());
end;
$$;

-- ---------------------------------------------------------------------
-- Storage: la admin también LEE los objetos de los buckets públicos (con su JWT). Supabase exige SELECT
-- además de DELETE para borrar (y SELECT + UPDATE para el upsert): sin esto, las fotos de productos y del
-- contenido (fases 5b y 5d) no se podrían reemplazar ni borrar. La lectura pública de esos buckets no pasa
-- por acá (es la URL pública). Los comprobantes ya tenían su política de lectura para la admin.
-- ---------------------------------------------------------------------
create policy "admin lee buckets públicos" on storage.objects
  for select to authenticated
  using (bucket_id in ('productos', 'contenido') and (select public.es_admin()));

-- ---------------------------------------------------------------------
-- Permisos
-- ---------------------------------------------------------------------
revoke all on function public.admin_yo() from public, anon, authenticated, service_role;
revoke all on function public.admin_resumen() from public, anon, authenticated, service_role;
revoke all on function public.admin_resumen_en(timestamptz) from public, anon, authenticated, service_role;
grant execute on function public.admin_yo() to authenticated;
grant execute on function public.admin_resumen() to authenticated;
