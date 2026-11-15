-- =====================================================================
-- SHE GLAM — Seguridad: permisos (GRANT) + Row Level Security
--
-- Regla general:
--   * anon / clientas: solo LEEN catálogo y contenido visible.
--   * admin (profiles.rol = 'admin'): lee y escribe todo vía RLS.
--   * Pedidos, settings, cupones, suscriptoras, avisos: nunca accesibles para anon.
--     El servidor los maneja con la service role (que saltea RLS) tras validar con Zod.
--   * mp_events y rate_limits: solo service role.
-- Los GRANT explícitos hacen que el resultado no dependa de los permisos por defecto
-- del proyecto: aunque una política RLS quedara mal, anon no tiene permiso de escritura.
-- =====================================================================

-- ¿El usuario actual es admin? security definer para leer profiles sin recursión de RLS.
create or replace function public.es_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.profiles
    where id = (select auth.uid()) and rol = 'admin'
  );
$$;
revoke all on function public.es_admin() from public;
grant execute on function public.es_admin() to anon, authenticated;

-- Configuración pública (sin datos bancarios) para la tienda.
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
    'horas_reserva_transferencia', s.horas_reserva_transferencia,
    'efectivo_metodos_envio', to_jsonb(s.efectivo_metodos_envio)
  )
  from public.settings s
  where s.id = 1;
$$;
revoke all on function public.obtener_config_publica() from public;
grant execute on function public.obtener_config_publica() to anon, authenticated;

-- Las funciones de trigger no se llaman por API.
revoke all on function public.tocar_updated_at() from public, anon, authenticated;
revoke all on function public.products_antes_de_guardar() from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- Punto de partida: sin permisos para anon/authenticated en ninguna tabla.
-- ---------------------------------------------------------------------
revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;
alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke all on functions from anon, authenticated;

-- RLS en TODAS las tablas del esquema public.
do $$
declare
  t record;
begin
  for t in select tablename from pg_tables where schemaname = 'public'
  loop
    execute format('alter table public.%I enable row level security', t.tablename);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------
-- Catálogo y contenido: lectura pública (filtrada por RLS), escritura admin.
-- ---------------------------------------------------------------------
grant select on
  public.categories, public.size_guides, public.products, public.product_images,
  public.product_variants, public.product_relations, public.collections,
  public.collection_products, public.bundles, public.bundle_items, public.promotions,
  public.promotion_targets, public.banners, public.announcements, public.looks,
  public.look_hotspots, public.instagram_posts, public.customer_photos
to anon, authenticated;

grant insert, update, delete on
  public.categories, public.size_guides, public.products, public.product_images,
  public.product_variants, public.product_relations, public.collections,
  public.collection_products, public.bundles, public.bundle_items, public.promotions,
  public.promotion_targets, public.banners, public.announcements, public.looks,
  public.look_hotspots, public.instagram_posts, public.customer_photos
to authenticated;

-- Solo admin (autenticado), nunca anon.
grant select, insert, update, delete on
  public.orders, public.order_items, public.order_events, public.coupons,
  public.newsletter_subscribers, public.stock_alerts
to authenticated;
grant select, update on public.settings to authenticated;
grant select on public.profiles to authenticated;
-- mp_events, rate_limits: sin grants (solo service role).

-- Helper: ¿el producto está publicado?
create or replace function public.producto_visible(p_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.products where id = p_id and estado = 'publicado');
$$;
revoke all on function public.producto_visible(uuid) from public;
grant execute on function public.producto_visible(uuid) to anon, authenticated;

-- Helper: ¿está vigente ahora?
create or replace function public.vigente(p_desde timestamptz, p_hasta timestamptz)
returns boolean
language sql
stable
set search_path = ''
as $$
  select (p_desde is null or p_desde <= now()) and (p_hasta is null or p_hasta > now());
$$;
grant execute on function public.vigente(timestamptz, timestamptz) to anon, authenticated;

-- ----- Políticas de LECTURA -----
create policy "lectura categorías activas" on public.categories
  for select to anon, authenticated
  using (activa or (select public.es_admin()));

create policy "lectura guías de talles" on public.size_guides
  for select to anon, authenticated
  using (true);

create policy "lectura productos publicados" on public.products
  for select to anon, authenticated
  using (estado = 'publicado' or (select public.es_admin()));

create policy "lectura imágenes de productos publicados" on public.product_images
  for select to anon, authenticated
  using (public.producto_visible(product_id) or (select public.es_admin()));

create policy "lectura variantes de productos publicados" on public.product_variants
  for select to anon, authenticated
  using (public.producto_visible(product_id) or (select public.es_admin()));

create policy "lectura relaciones visibles" on public.product_relations
  for select to anon, authenticated
  using (
    (public.producto_visible(product_id) and public.producto_visible(related_id))
    or (select public.es_admin())
  );

create policy "lectura colecciones activas" on public.collections
  for select to anon, authenticated
  using (activa or (select public.es_admin()));

create policy "lectura productos de colecciones" on public.collection_products
  for select to anon, authenticated
  using (
    (public.producto_visible(product_id)
      and exists (select 1 from public.collections c where c.id = collection_id and c.activa))
    or (select public.es_admin())
  );

create policy "lectura conjuntos activos" on public.bundles
  for select to anon, authenticated
  using (activo or (select public.es_admin()));

create policy "lectura items de conjuntos" on public.bundle_items
  for select to anon, authenticated
  using (
    (public.producto_visible(product_id)
      and exists (select 1 from public.bundles b where b.id = bundle_id and b.activo))
    or (select public.es_admin())
  );

create policy "lectura promos vigentes" on public.promotions
  for select to anon, authenticated
  using ((activa and public.vigente(desde, hasta)) or (select public.es_admin()));

create policy "lectura alcance de promos vigentes" on public.promotion_targets
  for select to anon, authenticated
  using (
    exists (
      select 1 from public.promotions p
      where p.id = promotion_id and p.activa and public.vigente(p.desde, p.hasta)
    )
    or (select public.es_admin())
  );

create policy "lectura banners vigentes" on public.banners
  for select to anon, authenticated
  using ((activo and public.vigente(desde, hasta)) or (select public.es_admin()));

create policy "lectura anuncios vigentes" on public.announcements
  for select to anon, authenticated
  using ((activo and public.vigente(desde, hasta)) or (select public.es_admin()));

create policy "lectura looks activos" on public.looks
  for select to anon, authenticated
  using (activo or (select public.es_admin()));

create policy "lectura hotspots" on public.look_hotspots
  for select to anon, authenticated
  using (
    (public.producto_visible(product_id)
      and exists (select 1 from public.looks l where l.id = look_id and l.activo))
    or (select public.es_admin())
  );

create policy "lectura grilla instagram" on public.instagram_posts
  for select to anon, authenticated
  using (true);

create policy "lectura fotos de clientas" on public.customer_photos
  for select to anon, authenticated
  using (activo or (select public.es_admin()));

create policy "perfil propio o admin" on public.profiles
  for select to authenticated
  using (id = (select auth.uid()) or (select public.es_admin()));

-- ----- Políticas de ESCRITURA (solo admin) -----
do $$
declare
  t text;
begin
  foreach t in array array[
    'categories', 'size_guides', 'products', 'product_images', 'product_variants',
    'product_relations', 'collections', 'collection_products', 'bundles', 'bundle_items',
    'promotions', 'promotion_targets', 'banners', 'announcements', 'looks', 'look_hotspots',
    'instagram_posts', 'customer_photos'
  ]
  loop
    execute format(
      'create policy "admin inserta" on public.%I for insert to authenticated with check ((select public.es_admin()))', t);
    execute format(
      'create policy "admin actualiza" on public.%I for update to authenticated using ((select public.es_admin())) with check ((select public.es_admin()))', t);
    execute format(
      'create policy "admin borra" on public.%I for delete to authenticated using ((select public.es_admin()))', t);
  end loop;

  -- Tablas privadas: admin hace todo, nadie más ve nada.
  foreach t in array array[
    'orders', 'order_items', 'order_events', 'coupons', 'newsletter_subscribers', 'stock_alerts'
  ]
  loop
    execute format(
      'create policy "solo admin" on public.%I for all to authenticated using ((select public.es_admin())) with check ((select public.es_admin()))', t);
  end loop;
end;
$$;

create policy "admin lee settings" on public.settings
  for select to authenticated
  using ((select public.es_admin()));
create policy "admin actualiza settings" on public.settings
  for update to authenticated
  using ((select public.es_admin()))
  with check ((select public.es_admin()));
-- profiles: sin políticas de escritura. Los roles se asignan solo con la service role
-- (npm run create-admin), así nadie puede auto-promoverse a admin.
