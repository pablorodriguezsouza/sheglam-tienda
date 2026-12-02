-- =====================================================================
-- SHE GLAM — Panel de administración, fase 5d: contenido y configuración
--
-- Como en la 5a–5c: las funciones admin_* se llaman por PostgREST CON EL JWT DE LA ADMIN (rol authenticated);
-- SECURITY DEFINER, search_path vacío, public.es_admin() al inicio (42501 si no) y EXECUTE solo para
-- authenticated. Los helpers internos no los ejecuta nadie por API (los usan las de arriba como dueñas).
--
-- Errores para la admin: SQLSTATE 22023 con el mensaje en castellano (la API lo muestra tal cual); 40001 si
-- algo cambió desde lo que vio (vista previa, otra pestaña). Cada llamada es una transacción: si algo falla,
-- no queda nada escrito.
--
-- Contenido (una sección = una tabla):
--   banners → banners          anuncios → announcements      looks → looks (+ look_hotspots)
--   instagram → instagram_posts ustedes → customer_photos     guias → size_guides
--   colecciones → collections (+ collection_products)        conjuntos → bundles (+ bundle_items)
--   categorias → categories    relacionados → product_relations (por producto)
--   cupones → coupons          promos → promotions (+ promotion_targets)
-- admin_contenido (listado o un ítem), admin_guardar_contenido (crear/editar; el id lo genera el navegador:
-- un reintento edita en vez de duplicar), admin_borrar_contenido, admin_mover_contenido (↑↓) y
-- admin_activar_contenido. Imágenes: paths '<carpeta>/<uuid>' en el bucket "contenido" (los 3 tamaños los
-- sube el servidor) o rutas "/..." de los placeholders; cuando una imagen deja de usarse, su path vuelve en
-- archivos_borrar para que el servidor la borre de Storage.
--
-- Configuración: admin_configuracion (todo settings + estado_cron + historial del panel),
-- admin_guardar_configuracion (una sección por vez, con la versión que vio la admin) y
-- admin_recalcular_precios (vista previa + p_esperados, como el cambio de precio masivo de la 5b).
-- =====================================================================

-- ---------------------------------------------------------------------
-- admin_eventos: también contenido y configuración (la configuración es una fila única: sin entidad_id).
-- ---------------------------------------------------------------------
alter table public.admin_eventos drop constraint admin_eventos_entidad_check;
alter table public.admin_eventos alter column entidad_id drop not null;
alter table public.admin_eventos
  add constraint admin_eventos_entidad_check check (entidad in (
    'producto', 'variante', 'imagen', 'pedido',
    'banner', 'anuncio', 'look', 'instagram', 'foto_clienta', 'guia_talles', 'coleccion', 'conjunto',
    'categoria', 'relaciones', 'cupon', 'promo', 'configuracion')),
  add constraint admin_eventos_entidad_id_check check (entidad = 'configuracion' or entidad_id is not null);

-- ---------------------------------------------------------------------
-- Grilla de Instagram: activo / inactivo (como el resto del contenido).
-- ---------------------------------------------------------------------
alter table public.instagram_posts add column activo boolean not null default true;
drop policy "lectura grilla instagram" on public.instagram_posts;
create policy "lectura grilla instagram" on public.instagram_posts
  for select to anon, authenticated
  using (activo or (select public.es_admin()));

-- ---------------------------------------------------------------------
-- settings: formas básicas (el detalle lo valida admin_guardar_configuracion). El WhatsApp es E.164 sin "+"
-- (el panel solo acepta números uruguayos válidos; acá alcanza con que sean dígitos).
-- ---------------------------------------------------------------------
alter table public.settings
  add constraint settings_whatsapp_formato check (whatsapp is null or whatsapp ~ '^[0-9]{8,15}$'),
  add constraint settings_datos_bancarios_objeto check (jsonb_typeof(datos_bancarios) = 'object'),
  add constraint settings_envios_objeto check (jsonb_typeof(envios) = 'object');

-- =====================================================================
-- Helpers de validación (internos)
-- =====================================================================

-- Texto (recortado; '' = null). «etiqueta» es el nombre del campo como lo ve la admin.
create or replace function public.admin_leer_texto(
  p_datos jsonb, p_campo text, p_etiqueta text, p_max integer, p_requerido boolean default false
)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v jsonb := p_datos -> p_campo;
  t text;
begin
  if v is null or jsonb_typeof(v) = 'null' then
    t := null;
  elsif jsonb_typeof(v) <> 'string' then
    raise exception '«%» no es válido.', p_etiqueta using errcode = '22023';
  else
    t := nullif(btrim(v #>> '{}'), '');
  end if;
  if t is null and p_requerido then
    raise exception 'Completá «%».', p_etiqueta using errcode = '22023';
  end if;
  if length(t) > p_max then
    raise exception '«%» puede tener hasta % caracteres.', p_etiqueta, p_max using errcode = '22023';
  end if;
  return t;
end;
$$;

create or replace function public.admin_leer_entero(
  p_datos jsonb, p_campo text, p_etiqueta text, p_min integer, p_max integer, p_requerido boolean default false
)
returns integer
language plpgsql
immutable
set search_path = ''
as $$
declare
  v jsonb := p_datos -> p_campo;
  n integer;
begin
  if v is null or jsonb_typeof(v) = 'null' then
    if p_requerido then
      raise exception 'Completá «%».', p_etiqueta using errcode = '22023';
    end if;
    return null;
  end if;
  n := public.jsonb_entero(v);
  if n is null or n < p_min or n > p_max then
    raise exception '«%» tiene que ser un número entero entre % y %.', p_etiqueta, p_min, p_max using errcode = '22023';
  end if;
  return n;
end;
$$;

-- Número con hasta 2 decimales (porcentajes).
create or replace function public.admin_leer_numero(
  p_datos jsonb, p_campo text, p_etiqueta text, p_min numeric, p_max numeric, p_requerido boolean default false
)
returns numeric
language plpgsql
immutable
set search_path = ''
as $$
declare
  v jsonb := p_datos -> p_campo;
  x numeric;
begin
  if v is null or jsonb_typeof(v) = 'null' then
    if p_requerido then
      raise exception 'Completá «%».', p_etiqueta using errcode = '22023';
    end if;
    return null;
  end if;
  if jsonb_typeof(v) <> 'number' then
    raise exception '«%» tiene que ser un número.', p_etiqueta using errcode = '22023';
  end if;
  x := (v #>> '{}')::numeric;
  if x < p_min or x > p_max or x <> round(x, 2) then
    raise exception '«%» tiene que ser un número entre % y %, con hasta 2 decimales.', p_etiqueta, p_min, p_max using errcode = '22023';
  end if;
  return x;
end;
$$;

create or replace function public.admin_leer_booleano(p_datos jsonb, p_campo text, p_defecto boolean)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
declare
  v jsonb := p_datos -> p_campo;
begin
  if v is null or jsonb_typeof(v) = 'null' then
    return p_defecto;
  end if;
  if jsonb_typeof(v) <> 'boolean' then
    raise exception 'Dato inválido (%).', p_campo using errcode = '22023';
  end if;
  return (v #>> '{}')::boolean;
end;
$$;

-- Fecha y hora ISO 8601 con zona ('2026-12-01T10:00:00.000Z' o '…-03:00').
create or replace function public.admin_leer_fecha(p_datos jsonb, p_campo text, p_etiqueta text)
returns timestamptz
language plpgsql
stable
set search_path = ''
as $$
declare
  t text := public.admin_leer_texto(p_datos, p_campo, p_etiqueta, 40);
  f timestamptz;
begin
  if t is null then
    return null;
  end if;
  if t !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$' then
    raise exception '«%» no es una fecha válida.', p_etiqueta using errcode = '22023';
  end if;
  begin
    f := t::timestamptz;
  exception when others then
    raise exception '«%» no es una fecha válida.', p_etiqueta using errcode = '22023';
  end;
  if f < '2020-01-01T00:00:00Z'::timestamptz or f > '2100-01-01T00:00:00Z'::timestamptz then
    raise exception '«%» no es una fecha válida.', p_etiqueta using errcode = '22023';
  end if;
  return f;
end;
$$;

-- Link: una ruta de la tienda ("/categoria/tops", nunca "//otro-sitio") o https://…
create or replace function public.admin_leer_url(p_datos jsonb, p_campo text, p_etiqueta text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  t text := public.admin_leer_texto(p_datos, p_campo, p_etiqueta, 300);
begin
  if t is not null and not (
       (t ~ '^/' and t !~ '^//' and t !~ '[\s<>"''\\]')
       or t ~ '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[^\s<>"''\\]*)?$'
     ) then
    raise exception '«%»: poné una dirección de la tienda que empiece con / (por ejemplo /categoria/tops) o un link completo que empiece con https://.', p_etiqueta
      using errcode = '22023';
  end if;
  return t;
end;
$$;

-- Imagen de contenido: '<carpeta>/<uuid>' (subida desde el panel) o una ruta "/..." del sitio (placeholders).
create or replace function public.admin_path_contenido(p_path text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_path ~ '^(banners|looks|instagram|ustedes|colecciones)/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
$$;

create or replace function public.admin_leer_imagen(p_datos jsonb, p_campo text, p_etiqueta text, p_requerido boolean)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  t text := public.admin_leer_texto(p_datos, p_campo, p_etiqueta, 220);
begin
  if t is null and p_requerido then
    raise exception 'Subí «%».', p_etiqueta using errcode = '22023';
  end if;
  if t is not null and not (
       public.admin_path_contenido(t)
       or (t ~ '^/[A-Za-z0-9_-][A-Za-z0-9._/-]{0,199}$' and t !~ '\.\.' and t !~ '//')
     ) then
    raise exception '«%»: volvé a subir la imagen.', p_etiqueta using errcode = '22023';
  end if;
  return t;
end;
$$;

create or replace function public.admin_leer_uuid(p_datos jsonb, p_campo text, p_etiqueta text, p_requerido boolean default false)
returns uuid
language plpgsql
immutable
set search_path = ''
as $$
declare
  t text := lower(public.admin_leer_texto(p_datos, p_campo, p_etiqueta, 36, p_requerido));
begin
  if t is null then
    return null;
  end if;
  if t !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception '«%» no es válido.', p_etiqueta using errcode = '22023';
  end if;
  return t::uuid;
end;
$$;

-- Lista de uuids en orden, sin repetidos (queda la primera aparición).
create or replace function public.admin_leer_uuids(p_datos jsonb, p_campo text, p_etiqueta text, p_max integer)
returns uuid[]
language plpgsql
immutable
set search_path = ''
as $$
declare
  v jsonb := p_datos -> p_campo;
  r uuid[];
begin
  if v is null or jsonb_typeof(v) = 'null' then
    return '{}';
  end if;
  if jsonb_typeof(v) <> 'array' then
    raise exception '«%» no es válido.', p_etiqueta using errcode = '22023';
  end if;
  if jsonb_array_length(v) > p_max then
    raise exception '«%»: hasta % elementos.', p_etiqueta, p_max using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_array_elements(v) e
    where jsonb_typeof(e) <> 'string'
       or lower(e #>> '{}') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ) then
    raise exception '«%» no es válido.', p_etiqueta using errcode = '22023';
  end if;
  select array_agg(s.x order by s.o) into r
  from (
    select lower(e #>> '{}')::uuid as x, min(o) as o
    from jsonb_array_elements(v) with ordinality as t (e, o)
    group by 1
  ) s;
  return coalesce(r, '{}');
end;
$$;

create or replace function public.admin_verificar_vigencia(p_desde timestamptz, p_hasta timestamptz)
returns void
language plpgsql
immutable
set search_path = ''
as $$
begin
  if p_desde is not null and p_hasta is not null and p_desde >= p_hasta then
    raise exception 'La fecha «Hasta» tiene que ser posterior a «Desde».' using errcode = '22023';
  end if;
end;
$$;

create or replace function public.admin_verificar_productos(p_ids uuid[])
returns void
language plpgsql
stable
set search_path = ''
as $$
begin
  if exists (select 1 from unnest(p_ids) x where not exists (select 1 from public.products p where p.id = x)) then
    raise exception 'Alguno de los productos elegidos ya no existe. Recargá la página.' using errcode = '22023';
  end if;
end;
$$;

-- Slug libre (sufijo -2, -3…) en colecciones, conjuntos o categorías (estas, únicas dentro de su padre).
create or replace function public.admin_slug_libre(p_tabla text, p_texto text, p_excepto uuid, p_padre uuid default null)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  v_base text := rtrim(left(coalesce(nullif(public.slug_desde_texto(p_texto), ''), 'item'), 110), '-');
  v_slug text := v_base;
  v_n integer := 1;
  v_ocupado boolean;
begin
  loop
    if p_tabla = 'categories' then
      select exists (select 1 from public.categories c
                     where c.slug = v_slug and c.parent_id is not distinct from p_padre and c.id is distinct from p_excepto)
      into v_ocupado;
    elsif p_tabla = 'collections' then
      select exists (select 1 from public.collections c where c.slug = v_slug and c.id is distinct from p_excepto) into v_ocupado;
    elsif p_tabla = 'bundles' then
      select exists (select 1 from public.bundles b where b.slug = v_slug and b.id is distinct from p_excepto) into v_ocupado;
    else
      raise exception 'admin_slug_libre: tabla inválida' using errcode = '22023';
    end if;
    exit when not v_ocupado;
    v_n := v_n + 1;
    v_slug := v_base || '-' || v_n::text;
  end loop;
  return v_slug;
end;
$$;

-- Slug para guardar: el elegido (validado y libre), el actual o uno generado desde el nombre.
create or replace function public.admin_slug_para(
  p_tabla text, p_pedido text, p_actual text, p_nombre text, p_id uuid, p_padre uuid default null
)
returns text
language plpgsql
stable
set search_path = ''
as $$
begin
  if p_pedido is null then
    return coalesce(p_actual, public.admin_slug_libre(p_tabla, p_nombre, p_id, p_padre));
  end if;
  if p_pedido !~ '^[a-z0-9]+(-[a-z0-9]+)*$' or length(p_pedido) > 120 then
    raise exception 'La dirección solo puede tener minúsculas, números y guiones.' using errcode = '22023';
  end if;
  if p_pedido is distinct from p_actual and public.admin_slug_libre(p_tabla, p_pedido, p_id, p_padre) <> p_pedido then
    raise exception 'Ya hay otra con esa dirección (%). Elegí otra.', p_pedido using errcode = '22023';
  end if;
  return p_pedido;
end;
$$;

-- ¿Alguna fila de contenido usa esta imagen?
create or replace function public.admin_imagen_en_uso(p_path text)
returns boolean
language sql
stable
set search_path = ''
as $$
  select p_path is not null and (
    exists (select 1 from public.banners b where b.imagen_desktop = p_path or b.imagen_mobile = p_path)
    or exists (select 1 from public.looks l where l.imagen_path = p_path)
    or exists (select 1 from public.instagram_posts i where i.imagen_path = p_path)
    or exists (select 1 from public.customer_photos f where f.imagen_path = p_path)
    or exists (select 1 from public.collections c where c.imagen_path = p_path)
    or exists (select 1 from public.bundles b where b.imagen_path = p_path)
    or exists (select 1 from public.categories c where c.imagen_path = p_path)
  );
$$;

-- De estos paths, los subidos desde el panel que ya nadie usa (el servidor los borra de Storage).
create or replace function public.admin_archivos_libres(p_paths text[])
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(jsonb_agg(distinct x), '[]'::jsonb)
  from unnest(coalesce(p_paths, '{}')) x
  where public.admin_path_contenido(x) and not public.admin_imagen_en_uso(x);
$$;

-- =====================================================================
-- Precios (iguales a src/lib/precios/calcularPrecios.ts, con aritmética decimal exacta)
-- =====================================================================

-- % de descuento por transferencia: el override, o (comisión + cuotas) × (1 + IVA/100) redondeado hacia abajo.
create or replace function public.pct_transferencia_de(p_comision numeric, p_cuotas numeric, p_iva numeric, p_override numeric)
returns numeric
language sql
immutable
set search_path = ''
as $$
  select coalesce(p_override, div((p_comision + p_cuotas) * (100 + p_iva), 100));
$$;

-- piso(monto × (100 − pct) / 100)  (= aplicarDescuento).
create or replace function public.precio_con_descuento(p_monto integer, p_pct numeric)
returns integer
language sql
immutable
set search_path = ''
as $$
  select div(p_monto::numeric * (100 - p_pct), 100)::integer;
$$;

-- redondearPrecioComercial(techo(neto × 100 / (100 − pct)))  (= precioListaDesdeNeto; pct con hasta 2 decimales).
create or replace function public.precio_lista_desde_neto(p_neto integer, p_pct numeric)
returns integer
language sql
immutable
set search_path = ''
as $$
  select public.redondear_precio_comercial(
    div(p_neto::numeric * 10000 + (10000 - p_pct * 100) - 1, 10000 - p_pct * 100)::integer
  );
$$;

-- Los 6 insumos de precios (Pagos y precios), validados. → jsonb con esos campos y 'pct_transferencia'.
create or replace function public.admin_leer_config_precios(d jsonb)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_comision numeric := public.admin_leer_numero(d, 'mp_comision_pct', 'Comisión de Mercado Pago', 0, 50, true);
  v_cuotas numeric := public.admin_leer_numero(d, 'mp_cuotas_sin_interes_pct', 'Costo de las cuotas sin interés', 0, 50, true);
  v_iva numeric := public.admin_leer_numero(d, 'iva_pct', 'IVA sobre las comisiones', 0, 50, true);
  v_max integer := public.admin_leer_entero(d, 'cuotas_sin_interes_max', 'Cuotas sin interés', 1, 12, true);
  v_override numeric := public.admin_leer_numero(d, 'descuento_transferencia_pct_override', 'Descuento por transferencia', 0, 50);
  v_efectivo numeric := public.admin_leer_numero(d, 'descuento_efectivo_pct', 'Descuento en efectivo', 0, 50);
  v_pct numeric;
begin
  if v_max not in (1, 3, 6, 9, 12) then
    raise exception 'Las cuotas sin interés pueden ser 1, 3, 6, 9 o 12.' using errcode = '22023';
  end if;
  v_pct := public.pct_transferencia_de(v_comision, v_cuotas, v_iva, v_override);
  if v_pct >= 50 then
    raise exception 'Con esos números el descuento por transferencia daría % %% (demasiado). Revisá las comisiones.', v_pct
      using errcode = '22023';
  end if;
  return jsonb_build_object(
    'mp_comision_pct', v_comision, 'mp_cuotas_sin_interes_pct', v_cuotas, 'iva_pct', v_iva,
    'cuotas_sin_interes_max', v_max, 'descuento_transferencia_pct_override', v_override,
    'descuento_efectivo_pct', v_efectivo, 'pct_transferencia', v_pct
  );
end;
$$;

-- Los insumos de precios guardados (misma forma).
create or replace function public.config_precios_actual()
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'mp_comision_pct', s.mp_comision_pct, 'mp_cuotas_sin_interes_pct', s.mp_cuotas_sin_interes_pct,
    'iva_pct', s.iva_pct, 'cuotas_sin_interes_max', s.cuotas_sin_interes_max,
    'descuento_transferencia_pct_override', s.descuento_transferencia_pct_override,
    'descuento_efectivo_pct', s.descuento_efectivo_pct,
    'pct_transferencia', public.pct_transferencia_de(s.mp_comision_pct, s.mp_cuotas_sin_interes_pct, s.iva_pct,
                                                     s.descuento_transferencia_pct_override)
  )
  from public.settings s
  where s.id = 1;
$$;

-- =====================================================================
-- Guardar contenido: una función interna por sección. Reciben el id (ya validado) y los datos; devuelven
-- { entidad, antes, despues, viejas: [paths de imágenes que dejaron de usarse en esta fila] }.
-- =====================================================================

create or replace function public.admin_guardar_banners(p_id uuid, d jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_ubicacion text := coalesce(public.admin_leer_texto(d, 'ubicacion', 'Dónde se muestra', 20), 'hero');
  v_desktop text := public.admin_leer_imagen(d, 'imagen_desktop', 'Imagen para computadora', true);
  v_mobile text := public.admin_leer_imagen(d, 'imagen_mobile', 'Imagen para celular', false);
  v_titulo text := public.admin_leer_texto(d, 'titulo', 'Título', 80);
  v_subtitulo text := public.admin_leer_texto(d, 'subtitulo', 'Subtítulo', 160);
  v_cta_texto text := public.admin_leer_texto(d, 'cta_texto', 'Texto del botón', 30);
  v_cta_url text := public.admin_leer_url(d, 'cta_url', 'Link del botón');
  v_desde timestamptz := public.admin_leer_fecha(d, 'desde', 'Desde');
  v_hasta timestamptz := public.admin_leer_fecha(d, 'hasta', 'Hasta');
  v_activo boolean := public.admin_leer_booleano(d, 'activo', true);
  v_antes public.banners;
  v_existe boolean;
  v_fila public.banners;
begin
  if v_ubicacion not in ('hero', 'secundario', 'promo') then
    raise exception 'Elegí dónde se muestra el banner.' using errcode = '22023';
  end if;
  if (v_cta_texto is null) <> (v_cta_url is null) then
    raise exception 'Para mostrar un botón completá el texto y el link (o dejá los dos vacíos).' using errcode = '22023';
  end if;
  perform public.admin_verificar_vigencia(v_desde, v_hasta);
  select * into v_antes from public.banners b where b.id = p_id for update;
  v_existe := found;
  if v_existe then
    update public.banners b
    set ubicacion = v_ubicacion, imagen_desktop = v_desktop, imagen_mobile = v_mobile, titulo = v_titulo,
        subtitulo = v_subtitulo, cta_texto = v_cta_texto, cta_url = v_cta_url, desde = v_desde, hasta = v_hasta,
        activo = v_activo
    where b.id = p_id
    returning * into v_fila;
  else
    insert into public.banners (id, ubicacion, imagen_desktop, imagen_mobile, titulo, subtitulo, cta_texto, cta_url,
                                desde, hasta, activo, orden)
    values (p_id, v_ubicacion, v_desktop, v_mobile, v_titulo, v_subtitulo, v_cta_texto, v_cta_url, v_desde, v_hasta,
            v_activo, (select coalesce(min(b.orden), 1) - 1 from public.banners b)) -- primero: la portada muestra el primero activo
    returning * into v_fila;
  end if;
  return jsonb_build_object(
    'entidad', 'banner',
    'antes', case when v_existe then to_jsonb(v_antes) end,
    'despues', to_jsonb(v_fila),
    'viejas', to_jsonb(array_remove(array[
      case when v_existe and v_antes.imagen_desktop is distinct from v_desktop then v_antes.imagen_desktop end,
      case when v_existe and v_antes.imagen_mobile is distinct from v_mobile then v_antes.imagen_mobile end
    ], null))
  );
end;
$$;

create or replace function public.admin_guardar_anuncios(p_id uuid, d jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_texto text := public.admin_leer_texto(d, 'texto', 'Texto', 140, true);
  v_url text := public.admin_leer_url(d, 'url', 'Link');
  v_desde timestamptz := public.admin_leer_fecha(d, 'desde', 'Desde');
  v_hasta timestamptz := public.admin_leer_fecha(d, 'hasta', 'Hasta');
  v_activo boolean := public.admin_leer_booleano(d, 'activo', true);
  v_antes public.announcements;
  v_existe boolean;
  v_fila public.announcements;
begin
  perform public.admin_verificar_vigencia(v_desde, v_hasta);
  select * into v_antes from public.announcements a where a.id = p_id for update;
  v_existe := found;
  if v_existe then
    update public.announcements a
    set texto = v_texto, url = v_url, desde = v_desde, hasta = v_hasta, activo = v_activo
    where a.id = p_id
    returning * into v_fila;
  else
    insert into public.announcements (id, texto, url, desde, hasta, activo, orden)
    values (p_id, v_texto, v_url, v_desde, v_hasta, v_activo, (select coalesce(max(a.orden), 0) + 1 from public.announcements a))
    returning * into v_fila;
  end if;
  return jsonb_build_object('entidad', 'anuncio', 'antes', case when v_existe then to_jsonb(v_antes) end,
                            'despues', to_jsonb(v_fila), 'viejas', '[]'::jsonb);
end;
$$;

create or replace function public.admin_guardar_looks(p_id uuid, d jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_imagen text := public.admin_leer_imagen(d, 'imagen_path', 'Foto del look', true);
  v_titulo text := public.admin_leer_texto(d, 'titulo', 'Título', 80);
  v_activo boolean := public.admin_leer_booleano(d, 'activo', true);
  v_puntos jsonb := coalesce(d -> 'hotspots', '[]'::jsonb);
  v_antes public.looks;
  v_existe boolean;
  v_fila public.looks;
  v_ids uuid[];
  v_hotspots jsonb;
begin
  if jsonb_typeof(v_puntos) <> 'array' or jsonb_array_length(v_puntos) > 8 then
    raise exception 'Un look puede tener hasta 8 productos marcados.' using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_array_elements(v_puntos) h
    where jsonb_typeof(h) <> 'object'
       or jsonb_typeof(h -> 'x_pct') is distinct from 'number' or jsonb_typeof(h -> 'y_pct') is distinct from 'number'
       or (h ->> 'x_pct')::numeric not between 0 and 100 or (h ->> 'y_pct')::numeric not between 0 and 100
       or lower(coalesce(h ->> 'product_id', '')) !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ) then
    raise exception 'Cada punto del look necesita un producto y una posición entre 0 y 100 %%.' using errcode = '22023';
  end if;
  v_ids := array(select lower(h ->> 'product_id')::uuid from jsonb_array_elements(v_puntos) h);
  if cardinality(v_ids) <> (select count(distinct x) from unnest(v_ids) x) then
    raise exception 'Cada producto puede marcarse una sola vez en el look.' using errcode = '22023';
  end if;
  perform public.admin_verificar_productos(v_ids);

  select * into v_antes from public.looks l where l.id = p_id for update;
  v_existe := found;
  if v_existe then
    update public.looks l set imagen_path = v_imagen, titulo = v_titulo, activo = v_activo where l.id = p_id
    returning * into v_fila;
  else
    insert into public.looks (id, imagen_path, titulo, activo, orden)
    values (p_id, v_imagen, v_titulo, v_activo, (select coalesce(max(l.orden), 0) + 1 from public.looks l))
    returning * into v_fila;
  end if;
  delete from public.look_hotspots h where h.look_id = p_id;
  insert into public.look_hotspots (look_id, product_id, x_pct, y_pct)
  select p_id, lower(h ->> 'product_id')::uuid, round((h ->> 'x_pct')::numeric, 2), round((h ->> 'y_pct')::numeric, 2)
  from jsonb_array_elements(v_puntos) h;
  select coalesce(jsonb_agg(jsonb_build_object('product_id', h.product_id, 'x_pct', h.x_pct, 'y_pct', h.y_pct)), '[]'::jsonb)
  into v_hotspots
  from public.look_hotspots h where h.look_id = p_id;
  return jsonb_build_object(
    'entidad', 'look', 'antes', case when v_existe then to_jsonb(v_antes) end,
    'despues', to_jsonb(v_fila) || jsonb_build_object('hotspots', v_hotspots),
    'viejas', to_jsonb(array_remove(array[case when v_existe and v_antes.imagen_path <> v_imagen then v_antes.imagen_path end], null))
  );
end;
$$;

create or replace function public.admin_guardar_instagram(p_id uuid, d jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_imagen text := public.admin_leer_imagen(d, 'imagen_path', 'Foto', true);
  v_url text := public.admin_leer_url(d, 'url', 'Link a la publicación');
  v_activo boolean := public.admin_leer_booleano(d, 'activo', true);
  v_antes public.instagram_posts;
  v_existe boolean;
  v_fila public.instagram_posts;
begin
  if v_url is not null and v_url !~ '^https://' then
    raise exception '«Link a la publicación»: pegá el link completo de Instagram (empieza con https://).' using errcode = '22023';
  end if;
  select * into v_antes from public.instagram_posts i where i.id = p_id for update;
  v_existe := found;
  if v_existe then
    update public.instagram_posts i set imagen_path = v_imagen, url = v_url, activo = v_activo where i.id = p_id
    returning * into v_fila;
  else
    insert into public.instagram_posts (id, imagen_path, url, activo, orden)
    values (p_id, v_imagen, v_url, v_activo, (select coalesce(max(i.orden), 0) + 1 from public.instagram_posts i))
    returning * into v_fila;
  end if;
  return jsonb_build_object(
    'entidad', 'instagram', 'antes', case when v_existe then to_jsonb(v_antes) end, 'despues', to_jsonb(v_fila),
    'viejas', to_jsonb(array_remove(array[case when v_existe and v_antes.imagen_path <> v_imagen then v_antes.imagen_path end], null))
  );
end;
$$;

create or replace function public.admin_guardar_ustedes(p_id uuid, d jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_imagen text := public.admin_leer_imagen(d, 'imagen_path', 'Foto', true);
  v_producto uuid := public.admin_leer_uuid(d, 'product_id', 'Producto');
  v_activo boolean := public.admin_leer_booleano(d, 'activo', true);
  v_antes public.customer_photos;
  v_existe boolean;
  v_fila public.customer_photos;
begin
  if v_producto is not null then
    perform public.admin_verificar_productos(array[v_producto]);
  end if;
  select * into v_antes from public.customer_photos f where f.id = p_id for update;
  v_existe := found;
  if v_existe then
    update public.customer_photos f set imagen_path = v_imagen, product_id = v_producto, activo = v_activo where f.id = p_id
    returning * into v_fila;
  else
    insert into public.customer_photos (id, imagen_path, product_id, activo, orden)
    values (p_id, v_imagen, v_producto, v_activo, (select coalesce(max(f.orden), 0) + 1 from public.customer_photos f))
    returning * into v_fila;
  end if;
  return jsonb_build_object(
    'entidad', 'foto_clienta', 'antes', case when v_existe then to_jsonb(v_antes) end, 'despues', to_jsonb(v_fila),
    'viejas', to_jsonb(array_remove(array[case when v_existe and v_antes.imagen_path <> v_imagen then v_antes.imagen_path end], null))
  );
end;
$$;

-- Guía de talles: tabla { columnas: [1–8 textos], filas: [0–30 filas de ese largo] }, celdas de hasta 30.
create or replace function public.admin_guardar_guias(p_id uuid, d jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_categoria uuid := public.admin_leer_uuid(d, 'category_id', 'Categoría', true);
  v_titulo text := public.admin_leer_texto(d, 'titulo', 'Título', 80, true);
  v_notas text := public.admin_leer_texto(d, 'notas_md', 'Notas', 2000);
  v_tabla jsonb := d -> 'tabla';
  v_columnas jsonb;
  v_filas jsonb;
  v_n integer;
  v_antes public.size_guides;
  v_existe boolean;
  v_fila public.size_guides;
begin
  if not exists (select 1 from public.categories c where c.id = v_categoria) then
    raise exception 'Esa categoría ya no existe. Recargá la página.' using errcode = '22023';
  end if;
  if exists (select 1 from public.size_guides g where g.category_id = v_categoria and g.id <> p_id) then
    raise exception 'Esa categoría ya tiene su guía de talles: editá esa.' using errcode = '22023';
  end if;
  if v_tabla is null or jsonb_typeof(v_tabla) <> 'object'
     or jsonb_typeof(v_tabla -> 'columnas') is distinct from 'array' or jsonb_typeof(v_tabla -> 'filas') is distinct from 'array' then
    raise exception 'La tabla de talles no es válida.' using errcode = '22023';
  end if;
  -- Textos recortados.
  select coalesce(jsonb_agg(to_jsonb(btrim(c #>> '{}')) order by o), '[]'::jsonb) into v_columnas
  from jsonb_array_elements(v_tabla -> 'columnas') with ordinality as t (c, o);
  v_n := jsonb_array_length(v_columnas);
  if v_n < 1 or v_n > 8 then
    raise exception 'La tabla tiene que tener entre 1 y 8 columnas.' using errcode = '22023';
  end if;
  if jsonb_array_length(v_tabla -> 'filas') > 30 then
    raise exception 'La tabla puede tener hasta 30 filas.' using errcode = '22023';
  end if;
  if exists (select 1 from jsonb_array_elements(v_tabla -> 'columnas') c
             where jsonb_typeof(c) <> 'string' or btrim(c #>> '{}') = '' or length(btrim(c #>> '{}')) > 30) then
    raise exception 'Cada columna necesita un nombre (hasta 30 caracteres).' using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_array_elements(v_tabla -> 'filas') f
    where jsonb_typeof(f) <> 'array' or jsonb_array_length(f) <> v_n
       or exists (select 1 from jsonb_array_elements(f) c where jsonb_typeof(c) <> 'string' or length(btrim(c #>> '{}')) > 30)
  ) then
    raise exception 'Cada fila tiene que tener una celda por columna (hasta 30 caracteres cada una).' using errcode = '22023';
  end if;
  select coalesce(jsonb_agg(x.fila order by x.o), '[]'::jsonb) into v_filas
  from (
    select o, (select jsonb_agg(to_jsonb(btrim(c #>> '{}')) order by k) from jsonb_array_elements(f) with ordinality as u (c, k)) as fila
    from jsonb_array_elements(v_tabla -> 'filas') with ordinality as t (f, o)
  ) x;

  select * into v_antes from public.size_guides g where g.id = p_id for update;
  v_existe := found;
  if v_existe then
    update public.size_guides g
    set category_id = v_categoria, titulo = v_titulo, notas_md = v_notas,
        tabla = jsonb_build_object('columnas', v_columnas, 'filas', v_filas)
    where g.id = p_id
    returning * into v_fila;
  else
    insert into public.size_guides (id, category_id, titulo, tabla, notas_md)
    values (p_id, v_categoria, v_titulo, jsonb_build_object('columnas', v_columnas, 'filas', v_filas), v_notas)
    returning * into v_fila;
  end if;
  return jsonb_build_object('entidad', 'guia_talles', 'antes', case when v_existe then to_jsonb(v_antes) end,
                            'despues', to_jsonb(v_fila), 'viejas', '[]'::jsonb);
end;
$$;

create or replace function public.admin_guardar_colecciones(p_id uuid, d jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_nombre text := public.admin_leer_texto(d, 'nombre', 'Nombre', 80, true);
  v_slug_pedido text := public.admin_leer_texto(d, 'slug', 'Dirección', 120);
  v_descripcion text := public.admin_leer_texto(d, 'descripcion', 'Descripción', 500);
  v_imagen text := public.admin_leer_imagen(d, 'imagen_path', 'Imagen', false);
  v_lanzamiento timestamptz := public.admin_leer_fecha(d, 'lanzamiento_at', 'Fecha de lanzamiento');
  v_cuenta boolean := public.admin_leer_booleano(d, 'mostrar_cuenta_regresiva', false);
  v_activo boolean := public.admin_leer_booleano(d, 'activo', true);
  v_productos uuid[] := public.admin_leer_uuids(d, 'productos', 'Productos', 100);
  v_antes public.collections;
  v_existe boolean;
  v_fila public.collections;
begin
  if v_cuenta and v_lanzamiento is null then
    raise exception 'Para mostrar la cuenta regresiva, poné la fecha de lanzamiento.' using errcode = '22023';
  end if;
  perform public.admin_verificar_productos(v_productos);
  select * into v_antes from public.collections c where c.id = p_id for update;
  v_existe := found;
  if v_existe then
    update public.collections c
    set nombre = v_nombre, slug = public.admin_slug_para('collections', v_slug_pedido, v_antes.slug, v_nombre, p_id),
        descripcion = v_descripcion, imagen_path = v_imagen, lanzamiento_at = v_lanzamiento,
        mostrar_cuenta_regresiva = v_cuenta, activa = v_activo
    where c.id = p_id
    returning * into v_fila;
  else
    insert into public.collections (id, slug, nombre, descripcion, imagen_path, lanzamiento_at, mostrar_cuenta_regresiva, activa, orden)
    values (p_id, public.admin_slug_para('collections', v_slug_pedido, null, v_nombre, p_id), v_nombre, v_descripcion, v_imagen,
            v_lanzamiento, v_cuenta, v_activo, (select coalesce(max(c.orden), 0) + 1 from public.collections c))
    returning * into v_fila;
  end if;
  delete from public.collection_products cp where cp.collection_id = p_id;
  insert into public.collection_products (collection_id, product_id, orden)
  select p_id, x, o::integer from unnest(v_productos) with ordinality as t (x, o);
  return jsonb_build_object(
    'entidad', 'coleccion', 'antes', case when v_existe then to_jsonb(v_antes) end,
    'despues', to_jsonb(v_fila) || jsonb_build_object('productos', to_jsonb(v_productos)),
    'viejas', to_jsonb(array_remove(array[case when v_existe and v_antes.imagen_path is distinct from v_imagen then v_antes.imagen_path end], null))
  );
end;
$$;

create or replace function public.admin_guardar_conjuntos(p_id uuid, d jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_nombre text := public.admin_leer_texto(d, 'nombre', 'Nombre', 80, true);
  v_slug_pedido text := public.admin_leer_texto(d, 'slug', 'Dirección', 120);
  v_descripcion text := public.admin_leer_texto(d, 'descripcion', 'Descripción', 500);
  v_activo boolean := public.admin_leer_booleano(d, 'activo', true);
  v_productos uuid[] := public.admin_leer_uuids(d, 'productos', 'Productos', 10);
  v_antes public.bundles;
  v_existe boolean;
  v_fila public.bundles;
begin
  if cardinality(v_productos) < 2 then
    raise exception 'Un conjunto necesita al menos 2 productos (por ejemplo, top + calza).' using errcode = '22023';
  end if;
  perform public.admin_verificar_productos(v_productos);
  select * into v_antes from public.bundles b where b.id = p_id for update;
  v_existe := found;
  if v_existe then
    update public.bundles b
    set nombre = v_nombre, slug = public.admin_slug_para('bundles', v_slug_pedido, v_antes.slug, v_nombre, p_id),
        descripcion = v_descripcion, activo = v_activo
    where b.id = p_id
    returning * into v_fila;
  else
    insert into public.bundles (id, slug, nombre, descripcion, activo, orden)
    values (p_id, public.admin_slug_para('bundles', v_slug_pedido, null, v_nombre, p_id), v_nombre, v_descripcion, v_activo,
            (select coalesce(max(b.orden), 0) + 1 from public.bundles b))
    returning * into v_fila;
  end if;
  delete from public.bundle_items bi where bi.bundle_id = p_id;
  insert into public.bundle_items (bundle_id, product_id, orden)
  select p_id, x, o::integer from unnest(v_productos) with ordinality as t (x, o);
  return jsonb_build_object('entidad', 'conjunto', 'antes', case when v_existe then to_jsonb(v_antes) end,
                            'despues', to_jsonb(v_fila) || jsonb_build_object('productos', to_jsonb(v_productos)),
                            'viejas', '[]'::jsonb);
end;
$$;

-- Categorías: dos niveles (como el menú). Una con subcategorías no puede pasar a ser subcategoría.
create or replace function public.admin_guardar_categorias(p_id uuid, d jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_nombre text := public.admin_leer_texto(d, 'nombre', 'Nombre', 80, true);
  v_slug_pedido text := public.admin_leer_texto(d, 'slug', 'Dirección', 120);
  v_descripcion text := public.admin_leer_texto(d, 'descripcion', 'Descripción', 300);
  v_padre uuid := public.admin_leer_uuid(d, 'parent_id', 'Categoría madre');
  v_activo boolean := public.admin_leer_booleano(d, 'activo', true);
  v_antes public.categories;
  v_existe boolean;
  v_fila public.categories;
begin
  if v_padre is not null then
    if v_padre = p_id then
      raise exception 'Una categoría no puede estar dentro de sí misma.' using errcode = '22023';
    end if;
    if not exists (select 1 from public.categories c where c.id = v_padre and c.parent_id is null) then
      raise exception 'La categoría madre tiene que ser una categoría principal (no una subcategoría).' using errcode = '22023';
    end if;
    if exists (select 1 from public.categories c where c.parent_id = p_id) then
      raise exception 'Esta categoría tiene subcategorías: no puede quedar dentro de otra.' using errcode = '22023';
    end if;
  end if;
  select * into v_antes from public.categories c where c.id = p_id for update;
  v_existe := found;
  if v_existe then
    update public.categories c
    set nombre = v_nombre, descripcion = v_descripcion, parent_id = v_padre, activa = v_activo,
        slug = public.admin_slug_para('categories', v_slug_pedido,
                                      case when v_antes.parent_id is not distinct from v_padre then v_antes.slug end,
                                      coalesce(v_antes.slug, v_nombre), p_id, v_padre)
    where c.id = p_id
    returning * into v_fila;
  else
    insert into public.categories (id, parent_id, slug, nombre, descripcion, activa, orden)
    values (p_id, v_padre, public.admin_slug_para('categories', v_slug_pedido, null, v_nombre, p_id, v_padre), v_nombre,
            v_descripcion, v_activo,
            (select coalesce(max(c.orden), 0) + 1 from public.categories c where c.parent_id is not distinct from v_padre))
    returning * into v_fila;
  end if;
  return jsonb_build_object('entidad', 'categoria', 'antes', case when v_existe then to_jsonb(v_antes) end,
                            'despues', to_jsonb(v_fila), 'viejas', '[]'::jsonb);
end;
$$;

-- Relacionados de UN producto (el id es el del producto): reemplaza las dos listas, en orden.
create or replace function public.admin_guardar_relacionados(p_id uuid, d jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_look uuid[] := public.admin_leer_uuids(d, 'completa_el_look', 'Completá el look', 12);
  v_tambien uuid[] := public.admin_leer_uuids(d, 'tambien_te_puede_gustar', 'También te puede gustar', 12);
  v_antes jsonb;
begin
  perform 1 from public.products p where p.id = p_id for update;
  if not found then
    raise exception 'Ese producto ya no existe. Recargá la página.' using errcode = '22023';
  end if;
  if p_id = any (v_look) or p_id = any (v_tambien) then
    raise exception 'Un producto no puede estar relacionado consigo mismo.' using errcode = '22023';
  end if;
  perform public.admin_verificar_productos(v_look || v_tambien);
  select jsonb_build_object(
           'completa_el_look', coalesce(jsonb_agg(r.related_id order by r.orden) filter (where r.tipo = 'completa_el_look'), '[]'::jsonb),
           'tambien_te_puede_gustar', coalesce(jsonb_agg(r.related_id order by r.orden) filter (where r.tipo = 'tambien_te_puede_gustar'), '[]'::jsonb))
  into v_antes
  from public.product_relations r where r.product_id = p_id;
  delete from public.product_relations r where r.product_id = p_id;
  insert into public.product_relations (product_id, related_id, tipo, orden)
  select p_id, x, 'completa_el_look', o::integer from unnest(v_look) with ordinality as t (x, o)
  union all
  select p_id, x, 'tambien_te_puede_gustar', o::integer from unnest(v_tambien) with ordinality as t (x, o);
  return jsonb_build_object(
    'entidad', 'relaciones', 'antes', v_antes,
    'despues', jsonb_build_object('completa_el_look', to_jsonb(v_look), 'tambien_te_puede_gustar', to_jsonb(v_tambien)),
    'viejas', '[]'::jsonb, 'existia', true
  );
end;
$$;

create or replace function public.admin_guardar_cupones(p_id uuid, d jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_codigo text := upper(public.admin_leer_texto(d, 'codigo', 'Código', 30, true));
  v_tipo text := public.admin_leer_texto(d, 'tipo', 'Tipo', 20, true);
  v_valor integer := public.admin_leer_entero(d, 'valor', 'Valor', 0, 10000000);
  v_minimo integer := coalesce(public.admin_leer_entero(d, 'minimo_compra', 'Compra mínima', 0, 10000000), 0);
  v_usos_max integer := public.admin_leer_entero(d, 'usos_max', 'Usos máximos', 1, 1000000);
  v_desde timestamptz := public.admin_leer_fecha(d, 'desde', 'Desde');
  v_hasta timestamptz := public.admin_leer_fecha(d, 'hasta', 'Hasta');
  v_activo boolean := public.admin_leer_booleano(d, 'activo', true);
  v_combinable boolean := public.admin_leer_booleano(d, 'combinable_con_promos', false);
  v_antes public.coupons;
  v_existe boolean;
  v_fila public.coupons;
begin
  if v_codigo !~ '^[A-Z0-9_-]{3,30}$' then
    raise exception 'El código puede tener de 3 a 30 letras sin tildes, números, guiones o guiones bajos (sin espacios).' using errcode = '22023';
  end if;
  if v_tipo not in ('porcentaje', 'monto_fijo', 'envio_gratis') then
    raise exception 'Elegí el tipo de cupón.' using errcode = '22023';
  end if;
  if v_tipo = 'envio_gratis' then
    v_valor := 0;
  elsif v_tipo = 'porcentaje' and (v_valor is null or v_valor < 1 or v_valor > 100) then
    raise exception 'El porcentaje del cupón tiene que estar entre 1 y 100.' using errcode = '22023';
  elsif v_tipo = 'monto_fijo' and (v_valor is null or v_valor < 1) then
    raise exception 'Poné cuántos pesos descuenta el cupón.' using errcode = '22023';
  end if;
  perform public.admin_verificar_vigencia(v_desde, v_hasta);
  if exists (select 1 from public.coupons c where c.codigo = v_codigo::extensions.citext and c.id <> p_id) then
    raise exception 'Ya hay un cupón con el código %.', v_codigo using errcode = '22023';
  end if;
  select * into v_antes from public.coupons c where c.id = p_id for update;
  v_existe := found;
  if v_existe then
    update public.coupons c
    set codigo = v_codigo, tipo = v_tipo::public.tipo_cupon, valor = v_valor, minimo_compra = v_minimo, usos_max = v_usos_max,
        desde = v_desde, hasta = v_hasta, activo = v_activo, combinable_con_promos = v_combinable
    where c.id = p_id
    returning * into v_fila;
  else
    insert into public.coupons (id, codigo, tipo, valor, minimo_compra, usos_max, desde, hasta, activo, combinable_con_promos)
    values (p_id, v_codigo, v_tipo::public.tipo_cupon, v_valor, v_minimo, v_usos_max, v_desde, v_hasta, v_activo, v_combinable)
    returning * into v_fila;
  end if;
  return jsonb_build_object('entidad', 'cupon', 'antes', case when v_existe then to_jsonb(v_antes) end,
                            'despues', to_jsonb(v_fila), 'viejas', '[]'::jsonb);
end;
$$;

create or replace function public.admin_guardar_promos(p_id uuid, d jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_nombre text := public.admin_leer_texto(d, 'nombre', 'Nombre', 80, true);
  v_tipo text := public.admin_leer_texto(d, 'tipo', 'Tipo', 20, true);
  v_cantidad integer := public.admin_leer_entero(d, 'cantidad', 'Cantidad', 2, 10);
  v_precio integer := public.admin_leer_entero(d, 'precio', 'Precio', 1, 10000000);
  v_porcentaje numeric := public.admin_leer_numero(d, 'porcentaje', 'Porcentaje', 0.01, 99.99);
  v_desde timestamptz := public.admin_leer_fecha(d, 'desde', 'Desde');
  v_hasta timestamptz := public.admin_leer_fecha(d, 'hasta', 'Hasta');
  v_activo boolean := public.admin_leer_booleano(d, 'activo', true);
  v_prioridad integer := coalesce(public.admin_leer_entero(d, 'prioridad', 'Prioridad', -1000, 1000), 0);
  v_aplica boolean := public.admin_leer_booleano(d, 'aplica_descuento_metodo', true);
  v_productos uuid[] := public.admin_leer_uuids(d, 'productos', 'Productos', 200);
  v_categorias uuid[] := public.admin_leer_uuids(d, 'categorias', 'Categorías', 50);
  v_colecciones uuid[] := public.admin_leer_uuids(d, 'colecciones', 'Colecciones', 50);
  v_antes public.promotions;
  v_existe boolean;
  v_fila public.promotions;
begin
  if v_tipo = 'n_por_precio' then
    if v_cantidad is null or v_precio is null then
      raise exception 'Para una promo «N por $» completá la cantidad (2 o más) y el precio.' using errcode = '22023';
    end if;
    v_porcentaje := null;
  elsif v_tipo = 'porcentaje' then
    if v_porcentaje is null then
      raise exception 'Poné el porcentaje de descuento de la promo.' using errcode = '22023';
    end if;
    v_cantidad := null;
    v_precio := null;
  else
    raise exception 'Elegí el tipo de promo.' using errcode = '22023';
  end if;
  perform public.admin_verificar_vigencia(v_desde, v_hasta);
  if cardinality(v_productos) + cardinality(v_categorias) + cardinality(v_colecciones) = 0 then
    raise exception 'Elegí a qué productos, categorías o colecciones se aplica la promo.' using errcode = '22023';
  end if;
  perform public.admin_verificar_productos(v_productos);
  if exists (select 1 from unnest(v_categorias) x where not exists (select 1 from public.categories c where c.id = x))
     or exists (select 1 from unnest(v_colecciones) x where not exists (select 1 from public.collections c where c.id = x)) then
    raise exception 'Alguna categoría o colección elegida ya no existe. Recargá la página.' using errcode = '22023';
  end if;
  select * into v_antes from public.promotions p where p.id = p_id for update;
  v_existe := found;
  if v_existe then
    update public.promotions p
    set nombre = v_nombre, tipo = v_tipo::public.tipo_promo, cantidad = v_cantidad, precio = v_precio, porcentaje = v_porcentaje,
        desde = v_desde, hasta = v_hasta, activa = v_activo, prioridad = v_prioridad, aplica_descuento_metodo = v_aplica
    where p.id = p_id
    returning * into v_fila;
  else
    insert into public.promotions (id, nombre, tipo, cantidad, precio, porcentaje, desde, hasta, activa, prioridad, aplica_descuento_metodo)
    values (p_id, v_nombre, v_tipo::public.tipo_promo, v_cantidad, v_precio, v_porcentaje, v_desde, v_hasta, v_activo, v_prioridad, v_aplica)
    returning * into v_fila;
  end if;
  delete from public.promotion_targets t where t.promotion_id = p_id;
  insert into public.promotion_targets (promotion_id, product_id) select p_id, x from unnest(v_productos) x;
  insert into public.promotion_targets (promotion_id, category_id) select p_id, x from unnest(v_categorias) x;
  insert into public.promotion_targets (promotion_id, collection_id) select p_id, x from unnest(v_colecciones) x;
  return jsonb_build_object(
    'entidad', 'promo', 'antes', case when v_existe then to_jsonb(v_antes) end,
    'despues', to_jsonb(v_fila) || jsonb_build_object('productos', to_jsonb(v_productos), 'categorias', to_jsonb(v_categorias),
                                                      'colecciones', to_jsonb(v_colecciones)),
    'viejas', '[]'::jsonb
  );
end;
$$;

-- =====================================================================
-- Lectura del contenido
-- =====================================================================

-- Opciones de los formularios: productos (sin archivados), categorías y colecciones.
create or replace function public.admin_opciones_contenido()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'productos', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', p.id, 'nombre', p.nombre, 'estado', p.estado,
               'imagen', (select i.path from public.product_images i where i.product_id = p.id order by i.orden, i.created_at limit 1)
             ) order by p.nombre, p.id)
      from public.products p where p.estado <> 'archivado'
    ), '[]'::jsonb),
    'categorias', public.admin_categorias_json(),
    'colecciones', coalesce((select jsonb_agg(jsonb_build_object('id', c.id, 'nombre', c.nombre) order by c.orden, c.nombre)
                             from public.collections c), '[]'::jsonb)
  );
$$;

-- Un ítem completo para el formulario (null si no existe). activo/activa se devuelve siempre como 'activo'.
create or replace function public.admin_contenido_item(p_seccion text, p_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  r jsonb;
begin
  case p_seccion
    when 'banners' then
      select to_jsonb(b) into r from public.banners b where b.id = p_id;
    when 'anuncios' then
      select to_jsonb(a) into r from public.announcements a where a.id = p_id;
    when 'looks' then
      select to_jsonb(l) || jsonb_build_object('hotspots', coalesce((
               select jsonb_agg(jsonb_build_object('product_id', h.product_id, 'x_pct', h.x_pct, 'y_pct', h.y_pct) order by h.y_pct, h.x_pct)
               from public.look_hotspots h where h.look_id = l.id), '[]'::jsonb))
      into r from public.looks l where l.id = p_id;
    when 'instagram' then
      select to_jsonb(i) into r from public.instagram_posts i where i.id = p_id;
    when 'ustedes' then
      select to_jsonb(f) into r from public.customer_photos f where f.id = p_id;
    when 'guias' then
      select to_jsonb(g) into r from public.size_guides g where g.id = p_id;
    when 'colecciones' then
      select (to_jsonb(c) - 'activa') || jsonb_build_object('activo', c.activa, 'productos', coalesce((
               select jsonb_agg(cp.product_id order by cp.orden) from public.collection_products cp where cp.collection_id = c.id), '[]'::jsonb))
      into r from public.collections c where c.id = p_id;
    when 'conjuntos' then
      select to_jsonb(b) || jsonb_build_object('productos', coalesce((
               select jsonb_agg(bi.product_id order by bi.orden) from public.bundle_items bi where bi.bundle_id = b.id), '[]'::jsonb))
      into r from public.bundles b where b.id = p_id;
    when 'categorias' then
      select (to_jsonb(c) - 'activa') || jsonb_build_object(
               'activo', c.activa,
               'productos_count', (select count(*) from public.products p where p.category_id = c.id),
               'hijas_count', (select count(*) from public.categories h where h.parent_id = c.id))
      into r from public.categories c where c.id = p_id;
    when 'relacionados' then
      select jsonb_build_object(
               'id', p.id, 'product_id', p.id, 'nombre', p.nombre,
               'completa_el_look', coalesce((select jsonb_agg(x.related_id order by x.orden) from public.product_relations x
                                             where x.product_id = p.id and x.tipo = 'completa_el_look'), '[]'::jsonb),
               'tambien_te_puede_gustar', coalesce((select jsonb_agg(x.related_id order by x.orden) from public.product_relations x
                                                    where x.product_id = p.id and x.tipo = 'tambien_te_puede_gustar'), '[]'::jsonb))
      into r from public.products p where p.id = p_id;
    when 'cupones' then
      select (to_jsonb(c) - 'codigo') || jsonb_build_object(
               'codigo', c.codigo::text,
               'usos', jsonb_build_object(
                 'pagados', c.usos_count,
                 'pendientes', (select count(*) from public.orders o
                                where o.coupon_id = c.id and o.estado = 'pendiente_pago' and o.reserva_vence_at > now()),
                 'pedidos', coalesce((
                   select jsonb_agg(jsonb_build_object('numero', o.numero, 'estado', o.estado, 'total', o.total,
                                                       'descuento', o.descuento_cupon, 'created_at', o.created_at)
                                    order by o.created_at desc)
                   from (select * from public.orders o2 where o2.coupon_id = c.id order by o2.created_at desc limit 20) o
                 ), '[]'::jsonb)))
      into r from public.coupons c where c.id = p_id;
    when 'promos' then
      select (to_jsonb(p) - 'activa') || jsonb_build_object(
               'activo', p.activa,
               'productos', coalesce((select jsonb_agg(t.product_id) from public.promotion_targets t where t.promotion_id = p.id and t.product_id is not null), '[]'::jsonb),
               'categorias', coalesce((select jsonb_agg(t.category_id) from public.promotion_targets t where t.promotion_id = p.id and t.category_id is not null), '[]'::jsonb),
               'colecciones', coalesce((select jsonb_agg(t.collection_id) from public.promotion_targets t where t.promotion_id = p.id and t.collection_id is not null), '[]'::jsonb))
      into r from public.promotions p where p.id = p_id;
    else
      raise exception 'Sección desconocida.' using errcode = '22023';
  end case;
  return r;
end;
$$;

-- Tarjetas del listado: { id, titulo, detalle, imagen, activo, desde, hasta, orden } (activo/orden null si la
-- sección no tiene).
create or replace function public.admin_contenido_lista(p_seccion text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  r jsonb;
begin
  case p_seccion
    when 'banners' then
      select jsonb_agg(jsonb_build_object(
               'id', b.id, 'titulo', coalesce(b.titulo, 'Banner sin título'),
               'detalle', case b.ubicacion when 'hero' then 'Portada' when 'secundario' then 'Banner del inicio' else 'Página de promos' end
                          || coalesce(' · botón «' || b.cta_texto || '»', ''),
               'imagen', coalesce(b.imagen_mobile, b.imagen_desktop), 'activo', b.activo, 'desde', b.desde, 'hasta', b.hasta,
               'orden', b.orden) order by b.orden, b.created_at, b.id)
      into r from public.banners b;
    when 'anuncios' then
      select jsonb_agg(jsonb_build_object(
               'id', a.id, 'titulo', a.texto, 'detalle', a.url, 'imagen', null, 'activo', a.activo, 'desde', a.desde,
               'hasta', a.hasta, 'orden', a.orden) order by a.orden, a.created_at, a.id)
      into r from public.announcements a;
    when 'looks' then
      select jsonb_agg(jsonb_build_object(
               'id', l.id, 'titulo', coalesce(l.titulo, 'Look sin título'),
               'detalle', (select count(*) from public.look_hotspots h where h.look_id = l.id)::text || ' productos marcados',
               'imagen', l.imagen_path, 'activo', l.activo, 'desde', null, 'hasta', null, 'orden', l.orden)
             order by l.orden, l.created_at, l.id)
      into r from public.looks l;
    when 'instagram' then
      select jsonb_agg(jsonb_build_object(
               'id', i.id, 'titulo', 'Publicación ' || i.n::text, 'detalle', i.url, 'imagen', i.imagen_path,
               'activo', i.activo, 'desde', null, 'hasta', null, 'orden', i.orden) order by i.n)
      into r from (select x.*, row_number() over (order by x.orden, x.created_at, x.id) as n from public.instagram_posts x) i;
    when 'ustedes' then
      select jsonb_agg(jsonb_build_object(
               'id', f.id, 'titulo', coalesce(p.nombre, 'Foto de clienta'),
               'detalle', case when p.id is null then 'Sin producto relacionado' else 'Con el producto relacionado' end,
               'imagen', f.imagen_path, 'activo', f.activo, 'desde', null, 'hasta', null, 'orden', f.orden)
             order by f.orden, f.created_at, f.id)
      into r from public.customer_photos f left join public.products p on p.id = f.product_id;
    when 'guias' then
      select jsonb_agg(jsonb_build_object(
               'id', g.id, 'titulo', g.titulo,
               'detalle', 'Categoría: ' || case when pa.id is null then c.nombre else pa.nombre || ' › ' || c.nombre end
                          || ' · ' || jsonb_array_length(g.tabla -> 'filas')::text || ' filas',
               'imagen', null, 'activo', null, 'desde', null, 'hasta', null, 'orden', null)
             order by coalesce(pa.orden, c.orden), c.orden, g.titulo)
      into r from public.size_guides g
      join public.categories c on c.id = g.category_id
      left join public.categories pa on pa.id = c.parent_id;
    when 'colecciones' then
      select jsonb_agg(jsonb_build_object(
               'id', c.id, 'titulo', c.nombre,
               'detalle', (select count(*) from public.collection_products cp where cp.collection_id = c.id)::text || ' productos'
                          || case when c.lanzamiento_at is not null then ' · lanzamiento ' || to_char(c.lanzamiento_at at time zone 'America/Montevideo', 'DD/MM/YYYY HH24:MI') else '' end,
               'imagen', c.imagen_path, 'activo', c.activa, 'desde', null, 'hasta', null, 'orden', c.orden)
             order by c.orden, c.created_at, c.id)
      into r from public.collections c;
    when 'conjuntos' then
      select jsonb_agg(jsonb_build_object(
               'id', b.id, 'titulo', b.nombre,
               'detalle', coalesce((select string_agg(p.nombre, ' + ' order by bi.orden) from public.bundle_items bi
                                    join public.products p on p.id = bi.product_id where bi.bundle_id = b.id), 'Sin productos'),
               'imagen', null, 'activo', b.activo, 'desde', null, 'hasta', null, 'orden', b.orden)
             order by b.orden, b.created_at, b.id)
      into r from public.bundles b;
    when 'categorias' then
      -- Madres seguidas de sus hijas (el orden ↑↓ es entre hermanas).
      select jsonb_agg(jsonb_build_object(
               'id', c.id, 'titulo', case when pa.id is null then c.nombre else pa.nombre || ' › ' || c.nombre end,
               'detalle', (select count(*) from public.products p where p.category_id = c.id)::text || ' productos'
                          || case when pa.id is null then '' else ' · subcategoría' end,
               'imagen', null, 'activo', c.activa, 'desde', null, 'hasta', null, 'orden', c.orden)
             order by coalesce(pa.orden, c.orden), coalesce(pa.nombre, c.nombre), pa.id nulls first, c.orden, c.nombre)
      into r from public.categories c left join public.categories pa on pa.id = c.parent_id;
    when 'relacionados' then
      select jsonb_agg(jsonb_build_object(
               'id', p.id, 'titulo', p.nombre,
               'detalle', 'Completá el look: ' || x.look::text || ' · También te puede gustar: ' || x.tambien::text,
               'imagen', (select i.path from public.product_images i where i.product_id = p.id order by i.orden, i.created_at limit 1),
               'activo', null, 'desde', null, 'hasta', null, 'orden', null) order by p.nombre, p.id)
      into r
      from public.products p
      join (select r2.product_id,
                   count(*) filter (where r2.tipo = 'completa_el_look') as look,
                   count(*) filter (where r2.tipo = 'tambien_te_puede_gustar') as tambien
            from public.product_relations r2 group by r2.product_id) x on x.product_id = p.id;
    when 'cupones' then
      select jsonb_agg(jsonb_build_object(
               'id', c.id, 'titulo', c.codigo::text,
               'detalle', case c.tipo when 'porcentaje' then c.valor::text || ' % off'
                                      when 'monto_fijo' then public.texto_precio(c.valor) || ' off'
                                      else 'Envío gratis' end
                          || case when c.minimo_compra > 0 then ' · desde ' || public.texto_precio(c.minimo_compra) else '' end
                          || ' · usado ' || c.usos_count::text || coalesce(' de ' || c.usos_max::text, '') || ' veces',
               'imagen', null, 'activo', c.activo, 'desde', c.desde, 'hasta', c.hasta, 'orden', null)
             order by c.created_at desc, c.id)
      into r from public.coupons c;
    when 'promos' then
      select jsonb_agg(jsonb_build_object(
               'id', p.id, 'titulo', p.nombre,
               'detalle', case p.tipo when 'n_por_precio' then p.cantidad::text || ' x ' || public.texto_precio(p.precio)
                                      else trim_scale(p.porcentaje)::text || ' % off' end
                          || ' · prioridad ' || p.prioridad::text,
               'imagen', null, 'activo', p.activa, 'desde', p.desde, 'hasta', p.hasta, 'orden', null)
             order by p.prioridad desc, p.nombre, p.id)
      into r from public.promotions p;
    else
      raise exception 'Sección desconocida.' using errcode = '22023';
  end case;
  return coalesce(r, '[]'::jsonb);
end;
$$;

-- ---------------------------------------------------------------------
-- admin_contenido: sin p_id → { seccion, items, opciones }; con p_id → { seccion, item (null si no existe), opciones }.
-- ---------------------------------------------------------------------
create or replace function public.admin_contenido(p_seccion text, p_id uuid default null)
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
  if p_id is null then
    return jsonb_build_object('seccion', p_seccion, 'items', public.admin_contenido_lista(p_seccion),
                              'opciones', public.admin_opciones_contenido());
  end if;
  return jsonb_build_object('seccion', p_seccion, 'item', public.admin_contenido_item(p_seccion, p_id),
                            'opciones', public.admin_opciones_contenido());
end;
$$;

-- Cuántos hay en cada sección (la portada de Contenido).
create or replace function public.admin_contenido_resumen()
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
  return jsonb_build_object(
    'banners', (select count(*) from public.banners),
    'anuncios', (select count(*) from public.announcements),
    'looks', (select count(*) from public.looks),
    'instagram', (select count(*) from public.instagram_posts),
    'ustedes', (select count(*) from public.customer_photos),
    'guias', (select count(*) from public.size_guides),
    'colecciones', (select count(*) from public.collections),
    'conjuntos', (select count(*) from public.bundles),
    'categorias', (select count(*) from public.categories),
    'relacionados', (select count(distinct r.product_id) from public.product_relations r),
    'cupones', (select count(*) from public.coupons),
    'promos', (select count(*) from public.promotions)
  );
end;
$$;

-- ---------------------------------------------------------------------
-- admin_guardar_contenido: crea o edita un ítem. p_datos.id lo genera el navegador (un reintento edita).
-- → { ok, id, creado, archivos_borrar: [paths de imágenes que ya nadie usa] }
-- ---------------------------------------------------------------------
create or replace function public.admin_guardar_contenido(p_seccion text, p_datos jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  r jsonb;
  v_creado boolean;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if p_datos is null or jsonb_typeof(p_datos) <> 'object' then
    raise exception 'admin_guardar_contenido: datos inválidos' using errcode = '22023';
  end if;
  v_id := public.admin_leer_uuid(p_datos, case when p_seccion = 'relacionados' then 'product_id' else 'id' end, 'id', true);
  r := case p_seccion
    when 'banners' then public.admin_guardar_banners(v_id, p_datos)
    when 'anuncios' then public.admin_guardar_anuncios(v_id, p_datos)
    when 'looks' then public.admin_guardar_looks(v_id, p_datos)
    when 'instagram' then public.admin_guardar_instagram(v_id, p_datos)
    when 'ustedes' then public.admin_guardar_ustedes(v_id, p_datos)
    when 'guias' then public.admin_guardar_guias(v_id, p_datos)
    when 'colecciones' then public.admin_guardar_colecciones(v_id, p_datos)
    when 'conjuntos' then public.admin_guardar_conjuntos(v_id, p_datos)
    when 'categorias' then public.admin_guardar_categorias(v_id, p_datos)
    when 'relacionados' then public.admin_guardar_relacionados(v_id, p_datos)
    when 'cupones' then public.admin_guardar_cupones(v_id, p_datos)
    when 'promos' then public.admin_guardar_promos(v_id, p_datos)
  end;
  if r is null then
    raise exception 'Sección desconocida.' using errcode = '22023';
  end if;
  v_creado := jsonb_typeof(r -> 'antes') is distinct from 'object' and not coalesce((r ->> 'existia')::boolean, false);
  insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
  values ((select auth.uid()), r ->> 'entidad', v_id, case when v_creado then 'crear' else 'editar' end,
          jsonb_strip_nulls(jsonb_build_object('antes', r -> 'antes', 'despues', r -> 'despues')));
  return jsonb_build_object(
    'ok', true, 'id', v_id, 'creado', v_creado,
    'archivos_borrar', public.admin_archivos_libres(array(select jsonb_array_elements_text(r -> 'viejas')))
  );
end;
$$;

-- Tabla, columna de activo y entidad de cada sección (para mover, activar y borrar).
create or replace function public.admin_tabla_contenido(p_seccion text)
returns text[]
language sql
immutable
set search_path = ''
as $$
  select case p_seccion
    when 'banners' then array['banners', 'activo', 'banner']
    when 'anuncios' then array['announcements', 'activo', 'anuncio']
    when 'looks' then array['looks', 'activo', 'look']
    when 'instagram' then array['instagram_posts', 'activo', 'instagram']
    when 'ustedes' then array['customer_photos', 'activo', 'foto_clienta']
    when 'guias' then array['size_guides', null, 'guia_talles']
    when 'colecciones' then array['collections', 'activa', 'coleccion']
    when 'conjuntos' then array['bundles', 'activo', 'conjunto']
    when 'categorias' then array['categories', 'activa', 'categoria']
    when 'relacionados' then array['product_relations', null, 'relaciones']
    when 'cupones' then array['coupons', 'activo', 'cupon']
    when 'promos' then array['promotions', 'activa', 'promo']
  end;
$$;

-- ---------------------------------------------------------------------
-- admin_mover_contenido: ↑ (−1) o ↓ (+1) dentro de la lista (las categorías, entre hermanas). Renumera 1..n.
-- → { ok, movido } (movido false si ya estaba primero / último).
-- ---------------------------------------------------------------------
create or replace function public.admin_mover_contenido(p_seccion text, p_id uuid, p_direccion integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tabla text;
  v_padre uuid;
  v_actual integer;
  v_destino integer;
  v_n integer;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if p_seccion not in ('banners', 'anuncios', 'looks', 'instagram', 'ustedes', 'colecciones', 'conjuntos', 'categorias')
     or p_direccion not in (-1, 1) or p_id is null then
    raise exception 'admin_mover_contenido: parámetros inválidos' using errcode = '22023';
  end if;
  v_tabla := (public.admin_tabla_contenido(p_seccion))[1];
  if p_seccion = 'categorias' then
    select c.parent_id into v_padre from public.categories c where c.id = p_id;
  end if;
  -- Bloquea la lista entera (dos movimientos a la vez no se pisan) y la renumera.
  execute format('select 1 from public.%I where %s order by id for update', v_tabla,
                 case when p_seccion = 'categorias' then 'parent_id is not distinct from $1' else 'true' end)
    using v_padre;
  execute format(
    'with n as (select id, row_number() over (order by orden, created_at, id) as r from public.%I where %s)
     update public.%I t set orden = n.r from n where t.id = n.id and t.orden is distinct from n.r',
    v_tabla, case when p_seccion = 'categorias' then 'parent_id is not distinct from $1' else 'true' end, v_tabla)
    using v_padre;
  execute format('select orden from public.%I where id = $1', v_tabla) into v_actual using p_id;
  if v_actual is null then
    raise exception 'Eso ya no existe. Recargá la página.' using errcode = '22023';
  end if;
  v_destino := v_actual + p_direccion;
  execute format(
    'update public.%I set orden = case when id = $1 then $2 else $3 end
     where (id = $1 or orden = $2) and %s',
    v_tabla, case when p_seccion = 'categorias' then 'parent_id is not distinct from $4' else 'true' end)
    using p_id, v_destino, v_actual, v_padre;
  get diagnostics v_n = row_count;
  if v_n < 2 then
    -- Ya estaba en la punta: lo deja donde estaba.
    execute format('update public.%I set orden = $2 where id = $1', v_tabla) using p_id, v_actual;
    return jsonb_build_object('ok', true, 'movido', false);
  end if;
  insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
  values ((select auth.uid()), (public.admin_tabla_contenido(p_seccion))[3], p_id, 'mover',
          jsonb_build_object('desde', v_actual, 'hasta', v_destino));
  return jsonb_build_object('ok', true, 'movido', true);
end;
$$;

-- ---------------------------------------------------------------------
-- admin_activar_contenido: activo / inactivo. → { ok, activo }
-- ---------------------------------------------------------------------
create or replace function public.admin_activar_contenido(p_seccion text, p_id uuid, p_activo boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_def text[] := public.admin_tabla_contenido(p_seccion);
  v_n integer;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if v_def is null or v_def[2] is null or p_id is null or p_activo is null then
    raise exception 'admin_activar_contenido: parámetros inválidos' using errcode = '22023';
  end if;
  execute format('update public.%I set %I = $1 where id = $2', v_def[1], v_def[2]) using p_activo, p_id;
  get diagnostics v_n = row_count;
  if v_n = 0 then
    raise exception 'Eso ya no existe. Recargá la página.' using errcode = '22023';
  end if;
  insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
  values ((select auth.uid()), v_def[3], p_id, case when p_activo then 'activar' else 'desactivar' end, '{}'::jsonb);
  return jsonb_build_object('ok', true, 'activo', p_activo);
end;
$$;

-- ---------------------------------------------------------------------
-- admin_borrar_contenido: borra el ítem (relacionados: todas las relaciones del producto).
-- No se borra: una categoría con productos, subcategorías o promos; un cupón ya usado en pedidos (se
-- desactiva); una colección que usa una promo. → { ok, archivos_borrar }
-- ---------------------------------------------------------------------
create or replace function public.admin_borrar_contenido(p_seccion text, p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_def text[] := public.admin_tabla_contenido(p_seccion);
  v_antes jsonb := public.admin_contenido_item(p_seccion, p_id);
  v_paths text[];
  v_n integer;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if v_def is null or p_id is null then
    raise exception 'admin_borrar_contenido: parámetros inválidos' using errcode = '22023';
  end if;
  if v_antes is null then
    raise exception 'Eso ya no existe. Recargá la página.' using errcode = '22023';
  end if;
  if p_seccion = 'categorias' then
    perform 1 from public.categories c where c.id = p_id for update;
    select count(*) into v_n from public.products p where p.category_id = p_id;
    if v_n > 0 then
      raise exception 'No se puede borrar: tiene % producto(s). Pasalos a otra categoría o desactivala (deja de verse en la tienda).', v_n
        using errcode = '22023';
    end if;
    if exists (select 1 from public.categories c where c.parent_id = p_id) then
      raise exception 'No se puede borrar: tiene subcategorías. Borralas o movelas primero.' using errcode = '22023';
    end if;
    if exists (select 1 from public.promotion_targets t where t.category_id = p_id) then
      raise exception 'No se puede borrar: una promo se aplica a esta categoría. Sacala de la promo primero.' using errcode = '22023';
    end if;
  elsif p_seccion = 'cupones' and exists (select 1 from public.orders o where o.coupon_id = p_id) then
    raise exception 'Este cupón ya se usó en pedidos: desactivalo en lugar de borrarlo (así queda el historial).' using errcode = '22023';
  elsif p_seccion = 'colecciones' and exists (select 1 from public.promotion_targets t where t.collection_id = p_id) then
    raise exception 'No se puede borrar: una promo se aplica a esta colección. Sacala de la promo primero.' using errcode = '22023';
  end if;

  v_paths := array_remove(array[v_antes ->> 'imagen_path', v_antes ->> 'imagen_desktop', v_antes ->> 'imagen_mobile'], null);
  if p_seccion = 'relacionados' then
    delete from public.product_relations r where r.product_id = p_id;
  else
    execute format('delete from public.%I where id = $1', v_def[1]) using p_id;
  end if;
  insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
  values ((select auth.uid()), v_def[3], p_id, 'borrar', jsonb_build_object('antes', v_antes));
  return jsonb_build_object('ok', true, 'archivos_borrar', public.admin_archivos_libres(v_paths));
end;
$$;

-- =====================================================================
-- Configuración
-- =====================================================================

-- ---------------------------------------------------------------------
-- admin_configuracion: { version (updated_at), settings (toda la fila), config_precios, cron: estado_cron(),
--   categorias (con cuántos productos tiene cada una), historial: últimos 40 cambios del panel }
-- ---------------------------------------------------------------------
create or replace function public.admin_configuracion()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_settings public.settings;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  select * into strict v_settings from public.settings s where s.id = 1;
  return jsonb_build_object(
    'version', v_settings.updated_at,
    'settings', to_jsonb(v_settings),
    'config_precios', public.config_precios_actual(),
    'cron', public.estado_cron(),
    'categorias', coalesce((
      select jsonb_agg(c.fila || jsonb_build_object('productos', (
               select count(*) from public.products p
               where p.estado <> 'archivado'
                 and (p.category_id = (c.fila ->> 'id')::uuid
                      or p.category_id in (select h.id from public.categories h where h.parent_id = (c.fila ->> 'id')::uuid)))))
      from jsonb_array_elements(public.admin_categorias_json()) as c (fila)
    ), '[]'::jsonb),
    'productos', (select count(*) from public.products p where p.estado <> 'archivado'),
    'historial', coalesce((
      select jsonb_agg(jsonb_build_object('id', e.id, 'quien', u.email, 'entidad', e.entidad, 'entidad_id', e.entidad_id,
                                          'accion', e.accion, 'created_at', e.created_at) order by e.id desc)
      from (select * from public.admin_eventos x order by x.id desc limit 40) e
      left join auth.users u on u.id = e.actor
    ), '[]'::jsonb)
  );
end;
$$;

-- ---------------------------------------------------------------------
-- admin_guardar_configuracion: guarda UNA sección ('pagos', 'banco', 'whatsapp', 'envios', 'plazos'), toda
-- junta y validada. p_version = el updated_at que vio la admin (si cambió: 40001). Sin cambios no escribe.
-- → { ok, version, cambiados: [campos] }
-- ---------------------------------------------------------------------
create or replace function public.admin_guardar_configuracion(p_seccion text, p_valores jsonb, p_version timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  d jsonb := p_valores;
  s public.settings;
  v_nuevo public.settings;
  v_antes jsonb;
  v_despues jsonb;
  v_cambiados text[];
  v_precios jsonb;
  v_banco jsonb;
  v_moneda text;
  v_whatsapp text;
  v_envios jsonb;
  v_retiro jsonb;
  v_mvd jsonb;
  v_agencia jsonb;
  v_modo text;
  v_agencias jsonb;
  v_metodos jsonb;
  v_email text;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if d is null or jsonb_typeof(d) <> 'object' then
    raise exception 'admin_guardar_configuracion: datos inválidos' using errcode = '22023';
  end if;
  select * into strict s from public.settings x where x.id = 1 for update;
  if p_version is null or p_version is distinct from s.updated_at then
    raise exception 'La configuración cambió desde que abriste la página (otra pestaña o un cambio recién hecho). Recargá y volvé a intentar.'
      using errcode = '40001';
  end if;
  v_nuevo := s;

  case p_seccion
    when 'pagos' then
      v_precios := public.admin_leer_config_precios(d);
      v_nuevo.mp_comision_pct := (v_precios ->> 'mp_comision_pct')::numeric;
      v_nuevo.mp_cuotas_sin_interes_pct := (v_precios ->> 'mp_cuotas_sin_interes_pct')::numeric;
      v_nuevo.iva_pct := (v_precios ->> 'iva_pct')::numeric;
      v_nuevo.cuotas_sin_interes_max := (v_precios ->> 'cuotas_sin_interes_max')::smallint;
      v_nuevo.descuento_transferencia_pct_override := (v_precios ->> 'descuento_transferencia_pct_override')::numeric;
      v_nuevo.descuento_efectivo_pct := (v_precios ->> 'descuento_efectivo_pct')::numeric;

    when 'banco' then
      v_moneda := public.admin_leer_texto(d, 'moneda', 'Moneda', 3, true);
      if v_moneda not in ('UYU', 'USD') then
        raise exception 'La moneda de la cuenta tiene que ser pesos (UYU) o dólares (USD).' using errcode = '22023';
      end if;
      v_banco := jsonb_build_object(
        'banco', public.admin_leer_texto(d, 'banco', 'Banco', 60, true),
        'titular', public.admin_leer_texto(d, 'titular', 'Titular', 80, true),
        'tipo_cuenta', public.admin_leer_texto(d, 'tipo_cuenta', 'Tipo de cuenta', 40, true),
        'numero', public.admin_leer_texto(d, 'numero', 'Número de cuenta', 40, true),
        'moneda', v_moneda
      );
      if (v_banco ->> 'numero') !~ '^[0-9][0-9 .-]*[0-9]$' then
        raise exception 'El número de cuenta solo puede tener números, espacios, puntos o guiones.' using errcode = '22023';
      end if;
      v_nuevo.datos_bancarios := v_banco;

    when 'whatsapp' then
      v_whatsapp := public.admin_leer_texto(d, 'whatsapp', 'WhatsApp', 15, true);
      if v_whatsapp !~ '^598[249][0-9]{7}$' then
        raise exception 'El WhatsApp tiene que ser un número uruguayo válido (por ejemplo 099 123 456).' using errcode = '22023';
      end if;
      v_nuevo.whatsapp := v_whatsapp;

    when 'envios' then
      v_retiro := coalesce(d -> 'retiro_salinas', '{}'::jsonb);
      v_mvd := coalesce(d -> 'entrega_montevideo', '{}'::jsonb);
      v_agencia := coalesce(d -> 'agencia_interior', '{}'::jsonb);
      if jsonb_typeof(v_retiro) <> 'object' or jsonb_typeof(v_mvd) <> 'object' or jsonb_typeof(v_agencia) <> 'object' then
        raise exception 'Datos de envío inválidos.' using errcode = '22023';
      end if;
      v_modo := coalesce(public.admin_leer_texto(v_agencia, 'modo', 'Cómo se paga el envío por agencia', 20), 'paga_al_recibir');
      if v_modo not in ('paga_al_recibir', 'precio_fijo') then
        raise exception 'Elegí cómo se paga el envío por agencia.' using errcode = '22023';
      end if;
      v_agencias := coalesce(v_agencia -> 'agencias', '[]'::jsonb);
      if jsonb_typeof(v_agencias) <> 'array' or jsonb_array_length(v_agencias) > 10
         or exists (select 1 from jsonb_array_elements(v_agencias) a
                    where jsonb_typeof(a) <> 'string' or btrim(a #>> '{}') = '' or length(btrim(a #>> '{}')) > 40) then
        raise exception 'Las agencias van una por línea (hasta 10, de hasta 40 caracteres).' using errcode = '22023';
      end if;
      select coalesce(jsonb_agg(to_jsonb(btrim(a #>> '{}')) order by o), '[]'::jsonb) into v_agencias
      from jsonb_array_elements(v_agencias) with ordinality as t (a, o);
      v_envios := jsonb_build_object(
        'retiro_salinas', jsonb_strip_nulls(jsonb_build_object(
          'habilitado', public.admin_leer_booleano(v_retiro, 'habilitado', false),
          'direccion', coalesce(public.admin_leer_texto(v_retiro, 'direccion', 'Dirección del retiro', 160), 'A confirmar'),
          'horarios', coalesce(public.admin_leer_texto(v_retiro, 'horarios', 'Horarios del retiro', 160), 'A confirmar'),
          'precio', 0)),
        'entrega_montevideo', jsonb_build_object(
          'habilitado', public.admin_leer_booleano(v_mvd, 'habilitado', false),
          'precio', coalesce(public.admin_leer_entero(v_mvd, 'precio', 'Precio de la entrega en Montevideo', 0, 100000), 0),
          'dias', coalesce(public.admin_leer_texto(v_mvd, 'dias', 'Días de entrega', 120), ''),
          'zonas', coalesce(s.envios #> '{entrega_montevideo,zonas}', '[]'::jsonb)),
        'agencia_interior', jsonb_build_object(
          'habilitado', public.admin_leer_booleano(v_agencia, 'habilitado', false),
          'modo', v_modo,
          'agencias', v_agencias,
          'precio', public.admin_leer_entero(v_agencia, 'precio', 'Precio del envío por agencia', 0, 100000))
      );
      if (v_envios #>> '{entrega_montevideo,dias}') = '' then
        v_envios := jsonb_set(v_envios, '{entrega_montevideo}', (v_envios -> 'entrega_montevideo') - 'dias');
      end if;
      if v_modo = 'precio_fijo' and (v_envios #> '{agencia_interior,precio}') = 'null'::jsonb then
        raise exception 'Con precio fijo, poné cuánto cuesta el envío por agencia.' using errcode = '22023';
      end if;
      if (v_envios #>> '{agencia_interior,habilitado}')::boolean and jsonb_array_length(v_agencias) = 0 then
        raise exception 'Para enviar por agencia, escribí al menos una agencia.' using errcode = '22023';
      end if;
      if not ((v_envios #>> '{retiro_salinas,habilitado}')::boolean or (v_envios #>> '{entrega_montevideo,habilitado}')::boolean
              or (v_envios #>> '{agencia_interior,habilitado}')::boolean) then
        raise exception 'Dejá al menos una forma de envío habilitada.' using errcode = '22023';
      end if;
      v_metodos := coalesce(d -> 'efectivo_metodos_envio', '[]'::jsonb);
      if jsonb_typeof(v_metodos) <> 'array'
         or exists (select 1 from jsonb_array_elements(v_metodos) m
                    where (m #>> '{}') not in ('retiro_salinas', 'entrega_montevideo', 'agencia_interior')) then
        raise exception 'Métodos de envío con efectivo inválidos.' using errcode = '22023';
      end if;
      v_nuevo.envios := v_envios;
      v_nuevo.envio_gratis_umbral := public.admin_leer_entero(d, 'envio_gratis_umbral', 'Envío gratis desde', 1, 10000000);
      v_nuevo.efectivo_metodos_envio := array(
        select distinct (m #>> '{}')::public.metodo_envio from jsonb_array_elements(v_metodos) m order by 1);

    when 'plazos' then
      v_nuevo.horas_reserva_transferencia_inicial :=
        public.admin_leer_entero(d, 'horas_reserva_transferencia_inicial', 'Transferencia, al hacer el pedido', 1, 168, true);
      v_nuevo.horas_reserva_con_comprobante :=
        public.admin_leer_entero(d, 'horas_reserva_con_comprobante', 'Transferencia, con comprobante', 1, 168, true);
      v_nuevo.horas_reserva_efectivo := public.admin_leer_entero(d, 'horas_reserva_efectivo', 'Efectivo', 1, 168, true);
      v_nuevo.horas_reserva_mercadopago := public.admin_leer_entero(d, 'horas_reserva_mercadopago', 'Mercado Pago', 1, 168, true);
      v_nuevo.horas_reserva_red_compartida :=
        public.admin_leer_entero(d, 'horas_reserva_red_compartida', 'Muchos pedidos desde la misma red', 1, 168, true);
      v_nuevo.horas_reserva_revisar_contacto :=
        public.admin_leer_entero(d, 'horas_reserva_revisar_contacto', 'Muchos pedidos del mismo contacto', 1, 168, true);
      v_nuevo.tope_reserva_pendientes_pct :=
        public.admin_leer_numero(d, 'tope_reserva_pendientes_pct', 'Tope de stock reservado sin pagar', 1, 100);
      v_nuevo.stock_bajo_umbral := public.admin_leer_entero(d, 'stock_bajo_umbral', 'Aviso de stock bajo', 0, 1000, true);
      v_nuevo.max_emails_dia := public.admin_leer_entero(d, 'max_emails_dia', 'Emails por día', 1, 10000, true);
      v_email := lower(public.admin_leer_texto(d, 'email_avisos_admin', 'Email para los avisos', 254));
      if v_email is not null and v_email !~ '^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$' then
        raise exception 'El email para los avisos no es válido.' using errcode = '22023';
      end if;
      v_nuevo.email_avisos_admin := v_email;

    else
      raise exception 'Sección desconocida.' using errcode = '22023';
  end case;

  v_antes := to_jsonb(s) - 'updated_at';
  v_despues := to_jsonb(v_nuevo) - 'updated_at';
  select coalesce(array_agg(k order by k), '{}') into v_cambiados
  from jsonb_object_keys(v_despues) k
  where (v_antes -> k) is distinct from (v_despues -> k);
  if cardinality(v_cambiados) = 0 then
    return jsonb_build_object('ok', true, 'version', s.updated_at, 'cambiados', '[]'::jsonb);
  end if;

  update public.settings x
  set mp_comision_pct = v_nuevo.mp_comision_pct, mp_cuotas_sin_interes_pct = v_nuevo.mp_cuotas_sin_interes_pct,
      iva_pct = v_nuevo.iva_pct, cuotas_sin_interes_max = v_nuevo.cuotas_sin_interes_max,
      descuento_transferencia_pct_override = v_nuevo.descuento_transferencia_pct_override,
      descuento_efectivo_pct = v_nuevo.descuento_efectivo_pct, datos_bancarios = v_nuevo.datos_bancarios,
      whatsapp = v_nuevo.whatsapp, envios = v_nuevo.envios, envio_gratis_umbral = v_nuevo.envio_gratis_umbral,
      efectivo_metodos_envio = v_nuevo.efectivo_metodos_envio,
      horas_reserva_transferencia_inicial = v_nuevo.horas_reserva_transferencia_inicial,
      horas_reserva_con_comprobante = v_nuevo.horas_reserva_con_comprobante,
      horas_reserva_efectivo = v_nuevo.horas_reserva_efectivo, horas_reserva_mercadopago = v_nuevo.horas_reserva_mercadopago,
      horas_reserva_red_compartida = v_nuevo.horas_reserva_red_compartida,
      horas_reserva_revisar_contacto = v_nuevo.horas_reserva_revisar_contacto,
      tope_reserva_pendientes_pct = v_nuevo.tope_reserva_pendientes_pct, stock_bajo_umbral = v_nuevo.stock_bajo_umbral,
      max_emails_dia = v_nuevo.max_emails_dia, email_avisos_admin = v_nuevo.email_avisos_admin
  where x.id = 1
  returning * into v_nuevo;

  insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
  values ((select auth.uid()), 'configuracion', null, 'guardar_' || p_seccion,
          jsonb_build_object(
            'antes', (select jsonb_object_agg(k, v_antes -> k) from unnest(v_cambiados) k),
            'despues', (select jsonb_object_agg(k, v_despues -> k) from unnest(v_cambiados) k)));
  return jsonb_build_object('ok', true, 'version', v_nuevo.updated_at, 'cambiados', to_jsonb(v_cambiados));
end;
$$;

-- ---------------------------------------------------------------------
-- admin_recalcular_precios: guarda los insumos de precios NUEVOS (p_config, los de «Pagos y precios») y
-- recalcula el precio de lista de los productos (no archivados) de p_categorias (null = todos; cada
-- categoría incluye sus subcategorías) MANTENIENDO EL NETO ACTUAL de cada uno:
--   neto    = precio con transferencia con la config guardada = piso(lista × (100 − pct actual) / 100)
--   después = precio_lista_desde_neto(neto, pct nuevo)  (hacia arriba a …90)
-- El tachado (precio_anterior) se queda; si deja de ser mayor que el nuevo, se quita.
-- Sin p_aplicar: solo la vista previa (no escribe nada). Con p_aplicar: p_esperados = { config: insumos
-- guardados que vio, precios: { id: precio_lista que vio } } (los mismos productos); si algo cambió → 40001.
-- → { ok, aplicado, pct_actual, pct_nuevo, config_actual, config_nueva, cambian, productos: [{ id, nombre,
--     categoria, antes, neto, despues, precio_anterior, precio_anterior_despues }], version? }
-- ---------------------------------------------------------------------
create or replace function public.admin_recalcular_precios(
  p_config jsonb,
  p_categorias uuid[] default null,
  p_aplicar boolean default false,
  p_esperados jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := (select auth.uid());
  v_nueva jsonb;
  v_actual jsonb;
  v_pct_actual numeric;
  v_pct_nuevo numeric;
  v_cats uuid[];
  v_filas jsonb;
  v_cambian integer;
  v_version timestamptz;
  c_insumos constant text[] := array['mp_comision_pct', 'mp_cuotas_sin_interes_pct', 'iva_pct', 'cuotas_sin_interes_max',
                                     'descuento_transferencia_pct_override', 'descuento_efectivo_pct'];
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if p_config is null or jsonb_typeof(p_config) <> 'object' then
    raise exception 'admin_recalcular_precios: datos inválidos' using errcode = '22023';
  end if;
  v_nueva := public.admin_leer_config_precios(p_config);
  if p_categorias is not null then
    v_cats := array(select distinct x from unnest(p_categorias) x where x is not null);
    if cardinality(v_cats) = 0 then
      raise exception 'Elegí al menos una categoría (o «Todos los productos»).' using errcode = '22023';
    end if;
    if exists (select 1 from unnest(v_cats) x where not exists (select 1 from public.categories c where c.id = x)) then
      raise exception 'Alguna categoría elegida ya no existe. Recargá la página.' using errcode = '22023';
    end if;
    v_cats := v_cats || array(select c.id from public.categories c where c.parent_id = any (v_cats));
  end if;

  -- Orden de bloqueo: settings → products (por id).
  perform 1 from public.settings s where s.id = 1 for update;
  v_actual := public.config_precios_actual();
  v_pct_actual := (v_actual ->> 'pct_transferencia')::numeric;
  v_pct_nuevo := (v_nueva ->> 'pct_transferencia')::numeric;
  perform 1 from public.products p
  where p.estado <> 'archivado' and (v_cats is null or p.category_id = any (v_cats))
  order by p.id
  for update;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', x.id, 'nombre', x.nombre, 'categoria', x.categoria, 'antes', x.precio_lista, 'neto', x.neto,
           'despues', x.despues, 'precio_anterior', x.precio_anterior,
           'precio_anterior_despues', case when x.precio_anterior > x.despues then x.precio_anterior end
         ) order by (x.despues <> x.precio_lista) desc, x.nombre, x.id), '[]'::jsonb),
         count(*) filter (where x.despues <> x.precio_lista
                            or (x.precio_anterior is not null and x.precio_anterior <= x.despues))
  into v_filas, v_cambian
  from (
    select p.id, p.nombre, p.precio_lista, p.precio_anterior, c.nombre as categoria, n.neto,
           public.precio_lista_desde_neto(n.neto, v_pct_nuevo) as despues
    from public.products p
    left join public.categories c on c.id = p.category_id
    cross join lateral (select greatest(public.precio_con_descuento(p.precio_lista, v_pct_actual), 1) as neto) n
    where p.estado <> 'archivado' and (v_cats is null or p.category_id = any (v_cats))
  ) x;

  if exists (select 1 from jsonb_array_elements(v_filas) f where (f ->> 'despues')::integer > 10000000) then
    raise exception 'Algún precio nuevo pasaría de $ 10.000.000. Revisá las comisiones.' using errcode = '22023';
  end if;

  if not coalesce(p_aplicar, false) then
    return jsonb_build_object(
      'ok', true, 'aplicado', false, 'pct_actual', v_pct_actual, 'pct_nuevo', v_pct_nuevo,
      'config_actual', v_actual - 'pct_transferencia', 'config_nueva', v_nueva - 'pct_transferencia',
      'cambian', v_cambian, 'productos', v_filas
    );
  end if;

  if p_esperados is null or jsonb_typeof(p_esperados) <> 'object'
     or jsonb_typeof(p_esperados -> 'precios') is distinct from 'object'
     or jsonb_typeof(p_esperados -> 'config') is distinct from 'object'
     or exists (select 1 from unnest(c_insumos) k
                where (p_esperados #>> array['config', k])::numeric is distinct from (v_actual ->> k)::numeric)
     or (select count(*) from jsonb_object_keys(p_esperados -> 'precios')) <> jsonb_array_length(v_filas)
     or exists (select 1 from jsonb_array_elements(v_filas) f
                where (p_esperados #>> array['precios', f ->> 'id']) is distinct from (f ->> 'antes')) then
    raise exception 'Los precios o la configuración cambiaron desde la vista previa. Volvé a calcularla antes de confirmar.'
      using errcode = '40001';
  end if;

  update public.settings s
  set mp_comision_pct = (v_nueva ->> 'mp_comision_pct')::numeric,
      mp_cuotas_sin_interes_pct = (v_nueva ->> 'mp_cuotas_sin_interes_pct')::numeric,
      iva_pct = (v_nueva ->> 'iva_pct')::numeric,
      cuotas_sin_interes_max = (v_nueva ->> 'cuotas_sin_interes_max')::smallint,
      descuento_transferencia_pct_override = (v_nueva ->> 'descuento_transferencia_pct_override')::numeric,
      descuento_efectivo_pct = (v_nueva ->> 'descuento_efectivo_pct')::numeric
  where s.id = 1
  returning s.updated_at into v_version;

  update public.products p
  set precio_lista = (f ->> 'despues')::integer,
      precio_anterior = (f ->> 'precio_anterior_despues')::integer
  from jsonb_array_elements(v_filas) f
  where p.id = (f ->> 'id')::uuid
    and (p.precio_lista <> (f ->> 'despues')::integer or p.precio_anterior is distinct from (f ->> 'precio_anterior_despues')::integer);

  insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
  values (v_actor, 'configuracion', null, 'recalcular_precios',
          jsonb_build_object('antes', v_actual - 'pct_transferencia', 'despues', v_nueva - 'pct_transferencia',
                             'categorias', to_jsonb(p_categorias), 'cambian', v_cambian));
  insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
  select v_actor, 'producto', (f ->> 'id')::uuid, 'precio_recalculado',
         jsonb_strip_nulls(jsonb_build_object('antes', f -> 'antes', 'neto', f -> 'neto', 'despues', f -> 'despues',
                                              'precio_anterior_antes', f -> 'precio_anterior',
                                              'precio_anterior_despues', f -> 'precio_anterior_despues'))
  from jsonb_array_elements(v_filas) f
  where (f ->> 'despues') <> (f ->> 'antes') or (f -> 'precio_anterior') is distinct from (f -> 'precio_anterior_despues');

  return jsonb_build_object(
    'ok', true, 'aplicado', true, 'pct_actual', v_pct_actual, 'pct_nuevo', v_pct_nuevo,
    'config_actual', v_actual - 'pct_transferencia', 'config_nueva', v_nueva - 'pct_transferencia',
    'cambian', v_cambian, 'productos', v_filas, 'version', v_version
  );
end;
$$;

-- ---------------------------------------------------------------------
-- catalogo_publico: igual a la de 20261115000004_catalogo_publico.sql salvo la grilla de Instagram, que ahora
-- trae solo las publicaciones activas (instagram_posts.activo).
-- ---------------------------------------------------------------------
create or replace function public.catalogo_publico()
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'generado_at', now(),
    'config', public.obtener_config_publica(),

    'categorias', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', c.id, 'parent_id', c.parent_id, 'slug', c.slug, 'nombre', c.nombre,
        'descripcion', c.descripcion, 'imagen_path', c.imagen_path, 'orden', c.orden
      ) order by c.orden, c.nombre)
      from public.categories c
      where c.activa
    ), '[]'::jsonb),

    'guias_talles', coalesce((
      select jsonb_agg(jsonb_build_object(
        'category_id', g.category_id, 'titulo', g.titulo, 'tabla', g.tabla, 'notas_md', g.notas_md
      ))
      from public.size_guides g
    ), '[]'::jsonb),

    'productos', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', p.id, 'slug', p.slug, 'nombre', p.nombre,
        'descripcion_md', p.descripcion_md, 'composicion_md', p.composicion_md, 'cuidados_md', p.cuidados_md,
        'category_id', p.category_id, 'etiquetas', to_jsonb(p.etiquetas),
        'precio_lista', p.precio_lista, 'precio_anterior', p.precio_anterior,
        'destacado', p.destacado, 'es_nuevo', p.es_nuevo, 'orden', p.orden,
        'ventas_count', p.ventas_count, 'published_at', p.published_at,
        'imagenes', coalesce((
          select jsonb_agg(jsonb_build_object(
            'path', i.path, 'alt', i.alt, 'orden', i.orden, 'color', i.color, 'ancho', i.ancho, 'alto', i.alto
          ) order by i.orden)
          from public.product_images i where i.product_id = p.id
        ), '[]'::jsonb),
        'variantes', coalesce((
          select jsonb_agg(jsonb_build_object(
            'id', v.id, 'talle', v.talle, 'color', v.color, 'color_hex', v.color_hex, 'sku', v.sku,
            'disponible', greatest(v.stock - v.stock_reservado, 0)
          ) order by v.orden, v.sku)
          from public.product_variants v where v.product_id = p.id
        ), '[]'::jsonb)
      ) order by p.orden, p.nombre)
      from public.products p
      where p.estado = 'publicado'
    ), '[]'::jsonb),

    'relaciones', coalesce((
      select jsonb_agg(jsonb_build_object(
        'product_id', r.product_id, 'related_id', r.related_id, 'tipo', r.tipo, 'orden', r.orden
      ) order by r.orden)
      from public.product_relations r
    ), '[]'::jsonb),

    'colecciones', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', c.id, 'slug', c.slug, 'nombre', c.nombre, 'descripcion', c.descripcion,
        'imagen_path', c.imagen_path, 'lanzamiento_at', c.lanzamiento_at,
        'mostrar_cuenta_regresiva', c.mostrar_cuenta_regresiva, 'orden', c.orden,
        'productos', coalesce((
          select jsonb_agg(cp.product_id order by cp.orden)
          from public.collection_products cp where cp.collection_id = c.id
        ), '[]'::jsonb)
      ) order by c.orden)
      from public.collections c
      where c.activa
    ), '[]'::jsonb),

    'conjuntos', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', b.id, 'slug', b.slug, 'nombre', b.nombre, 'descripcion', b.descripcion,
        'imagen_path', b.imagen_path, 'orden', b.orden,
        'productos', coalesce((
          select jsonb_agg(bi.product_id order by bi.orden)
          from public.bundle_items bi where bi.bundle_id = b.id
        ), '[]'::jsonb)
      ) order by b.orden)
      from public.bundles b
      where b.activo
    ), '[]'::jsonb),

    'promociones', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', pr.id, 'nombre', pr.nombre, 'tipo', pr.tipo, 'cantidad', pr.cantidad, 'precio', pr.precio,
        'porcentaje', pr.porcentaje, 'hasta', pr.hasta, 'prioridad', pr.prioridad,
        'aplica_descuento_metodo', pr.aplica_descuento_metodo,
        'productos', coalesce((select jsonb_agg(t.product_id) from public.promotion_targets t
                               where t.promotion_id = pr.id and t.product_id is not null), '[]'::jsonb),
        'categorias', coalesce((select jsonb_agg(t.category_id) from public.promotion_targets t
                                where t.promotion_id = pr.id and t.category_id is not null), '[]'::jsonb),
        'colecciones', coalesce((select jsonb_agg(t.collection_id) from public.promotion_targets t
                                 where t.promotion_id = pr.id and t.collection_id is not null), '[]'::jsonb)
      ) order by pr.prioridad desc, pr.nombre)
      from public.promotions pr
      where pr.activa and public.vigente(pr.desde, pr.hasta)
    ), '[]'::jsonb),

    'banners', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', b.id, 'ubicacion', b.ubicacion, 'imagen_desktop', b.imagen_desktop, 'imagen_mobile', b.imagen_mobile,
        'video_url', b.video_url, 'titulo', b.titulo, 'subtitulo', b.subtitulo,
        'cta_texto', b.cta_texto, 'cta_url', b.cta_url
      ) order by b.orden)
      from public.banners b
      where b.activo and public.vigente(b.desde, b.hasta)
    ), '[]'::jsonb),

    'anuncios', coalesce((
      select jsonb_agg(jsonb_build_object('texto', a.texto, 'url', a.url) order by a.orden)
      from public.announcements a
      where a.activo and public.vigente(a.desde, a.hasta)
    ), '[]'::jsonb),

    'looks', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', l.id, 'imagen_path', l.imagen_path, 'titulo', l.titulo,
        'hotspots', coalesce((
          select jsonb_agg(jsonb_build_object('product_id', h.product_id, 'x_pct', h.x_pct, 'y_pct', h.y_pct))
          from public.look_hotspots h where h.look_id = l.id
        ), '[]'::jsonb)
      ) order by l.orden)
      from public.looks l
      where l.activo
    ), '[]'::jsonb),

    'instagram', coalesce((
      select jsonb_agg(jsonb_build_object('imagen_path', ig.imagen_path, 'url', ig.url) order by ig.orden)
      from public.instagram_posts ig
      where ig.activo
    ), '[]'::jsonb),

    'fotos_clientas', coalesce((
      select jsonb_agg(jsonb_build_object('imagen_path', f.imagen_path, 'product_id', f.product_id) order by f.orden)
      from public.customer_photos f
      where f.activo
    ), '[]'::jsonb)
  );
$$;

-- =====================================================================
-- Permisos: las funciones de la API, solo authenticated; los helpers, nadie.
-- =====================================================================
do $$
declare
  f text;
begin
  foreach f in array array[
    'admin_leer_texto(jsonb, text, text, integer, boolean)',
    'admin_leer_entero(jsonb, text, text, integer, integer, boolean)',
    'admin_leer_numero(jsonb, text, text, numeric, numeric, boolean)',
    'admin_leer_booleano(jsonb, text, boolean)',
    'admin_leer_fecha(jsonb, text, text)',
    'admin_leer_url(jsonb, text, text)',
    'admin_path_contenido(text)',
    'admin_leer_imagen(jsonb, text, text, boolean)',
    'admin_leer_uuid(jsonb, text, text, boolean)',
    'admin_leer_uuids(jsonb, text, text, integer)',
    'admin_verificar_vigencia(timestamptz, timestamptz)',
    'admin_verificar_productos(uuid[])',
    'admin_slug_libre(text, text, uuid, uuid)',
    'admin_slug_para(text, text, text, text, uuid, uuid)',
    'admin_imagen_en_uso(text)',
    'admin_archivos_libres(text[])',
    'pct_transferencia_de(numeric, numeric, numeric, numeric)',
    'precio_con_descuento(integer, numeric)',
    'precio_lista_desde_neto(integer, numeric)',
    'admin_leer_config_precios(jsonb)',
    'config_precios_actual()',
    'admin_guardar_banners(uuid, jsonb)',
    'admin_guardar_anuncios(uuid, jsonb)',
    'admin_guardar_looks(uuid, jsonb)',
    'admin_guardar_instagram(uuid, jsonb)',
    'admin_guardar_ustedes(uuid, jsonb)',
    'admin_guardar_guias(uuid, jsonb)',
    'admin_guardar_colecciones(uuid, jsonb)',
    'admin_guardar_conjuntos(uuid, jsonb)',
    'admin_guardar_categorias(uuid, jsonb)',
    'admin_guardar_relacionados(uuid, jsonb)',
    'admin_guardar_cupones(uuid, jsonb)',
    'admin_guardar_promos(uuid, jsonb)',
    'admin_opciones_contenido()',
    'admin_contenido_item(text, uuid)',
    'admin_contenido_lista(text)',
    'admin_tabla_contenido(text)'
  ]
  loop
    execute format('revoke all on function public.%s from public, anon, authenticated, service_role', f);
  end loop;

  foreach f in array array[
    'admin_contenido(text, uuid)',
    'admin_contenido_resumen()',
    'admin_guardar_contenido(text, jsonb)',
    'admin_mover_contenido(text, uuid, integer)',
    'admin_activar_contenido(text, uuid, boolean)',
    'admin_borrar_contenido(text, uuid)',
    'admin_configuracion()',
    'admin_guardar_configuracion(text, jsonb, timestamptz)',
    'admin_recalcular_precios(jsonb, uuid[], boolean, jsonb)'
  ]
  loop
    execute format('revoke all on function public.%s from public, anon, authenticated, service_role', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end;
$$;
