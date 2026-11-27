-- =====================================================================
-- SHE GLAM — Panel de administración, fase 5b: productos
--
-- Como en la 5a: las funciones admin_* se llaman por PostgREST CON EL JWT DE LA ADMIN (rol authenticated);
-- SECURITY DEFINER, search_path vacío, public.es_admin() al inicio (42501 si no) y EXECUTE solo para
-- authenticated. Los helpers internos no los ejecuta nadie por API.
--
-- Errores para mostrarle a la admin: SQLSTATE 22023 con el mensaje en castellano (la API lo muestra tal
-- cual); 40001 cuando cambió algo desde la vista previa (hay que recalcular). Cualquier error deshace TODO
-- lo que hizo la función (cada llamada por PostgREST es una transacción).
--
-- Variantes que no se pueden borrar: una variante con pedidos (order_items, de cualquier estado) o con
-- unidades reservadas NO se borra: se ARCHIVA (archivada_at). Una archivada:
--   - no se ve en la tienda (la política de lectura la oculta) ni cuenta en "stock bajo";
--   - no se puede vender: un trigger mantiene stock = stock_reservado (disponible 0) aunque después se
--     pague o venza un pedido, así crear_pedido / datos_checkout / reactivar_pedido la ven sin stock sin
--     tocarlos;
--   - las unidades que ya estaban reservadas siguen reservadas: esos pedidos se pueden pagar y preparar;
--   - el historial de pedidos sigue apuntando a ella (order_items guarda además nombre/talle/color/sku);
--   - si la admin vuelve a cargar el mismo talle × color en el producto, se reactiva (con el stock nuevo).
-- Una variante sin pedidos ni reservas se borra de verdad.
--
-- Stock al guardar (concurrencia): la admin edita con el stock que VIO (stock_visto); se aplica la
-- DIFERENCIA sobre el stock actual, con la variante bloqueada (FOR UPDATE, en orden de id como
-- crear_pedido). Si mientras editaba se vendió una unidad, no se "resucita": vio 5, cargó 8 (+3), se
-- vendió 1 → queda 7 (y la respuesta lo avisa en ajustes_stock). Nunca por debajo de lo reservado.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Variantes archivadas
-- ---------------------------------------------------------------------
alter table public.product_variants add column archivada_at timestamptz;

create or replace function public.product_variants_archivada()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- Archivada = no se vende más: lo único que queda es lo reservado por pedidos en curso.
  if new.archivada_at is not null then
    new.stock := new.stock_reservado;
  end if;
  return new;
end;
$$;
create trigger product_variants_archivada
  before insert or update on public.product_variants
  for each row execute function public.product_variants_archivada();

drop policy "lectura variantes de productos publicados" on public.product_variants;
create policy "lectura variantes de productos publicados" on public.product_variants
  for select to anon, authenticated
  using ((public.producto_visible(product_id) and archivada_at is null) or (select public.es_admin()));

-- ---------------------------------------------------------------------
-- Registro de cambios del panel (quién cambió qué). Solo lo escriben las funciones admin_*; nadie lo lee
-- por API todavía (la 5d puede mostrarlo).
-- ---------------------------------------------------------------------
create table public.admin_eventos (
  id bigint generated always as identity primary key,
  actor uuid references auth.users (id) on delete set null,
  entidad text not null check (entidad in ('producto', 'variante', 'imagen')),
  entidad_id uuid not null,
  accion text not null check (length(accion) between 1 and 40),
  detalle jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index admin_eventos_entidad_idx on public.admin_eventos (entidad_id, created_at desc);
alter table public.admin_eventos enable row level security;
revoke all on public.admin_eventos from public, anon, authenticated;

-- ---------------------------------------------------------------------
-- Helpers internos
-- ---------------------------------------------------------------------

-- Texto → slug: sin tildes, minúsculas, números y guiones simples (como slugTexto de la tienda). Puede
-- devolver '' (texto sin letras ni números).
create or replace function public.slug_desde_texto(p_texto text)
returns text
language sql
immutable
set search_path = ''
as $$
  select rtrim(left(btrim(regexp_replace(lower(translate(coalesce(p_texto, ''),
    'ÁÀÄÂÃáàäâãÉÈËÊéèëêÍÌÏÎíìïîÓÒÖÔÕóòöôõÚÙÜÛúùüûÑñÇç',
    'AAAAAaaaaaEEEEeeeeIIIIiiiiOOOOOoooooUUUUuuuuNnCc')), '[^a-z0-9]+', '-', 'g'), '-'), 100), '-');
$$;

-- Igual que redondearPrecioComercial (src/lib/precios/calcularPrecios.ts): hacia ARRIBA al próximo precio
-- terminado en 90 (1.340 → 1.390; 1.390 → 1.390; 50 → 90). null si el monto no es ≥ 1.
create or replace function public.redondear_precio_comercial(p_monto integer)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case
    when p_monto is null or p_monto < 1 then null
    when p_monto <= 90 then 90
    when (p_monto - 90) % 100 = 0 then p_monto
    else p_monto + 100 - (p_monto - 90) % 100
  end;
$$;

-- Un número JSON entero (sin decimales ni exponente, hasta 9 cifras) → integer; si no, null.
create or replace function public.jsonb_entero(p_valor jsonb)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case when jsonb_typeof(p_valor) = 'number' and (p_valor #>> '{}') ~ '^-?[0-9]{1,9}$'
              then (p_valor #>> '{}')::integer end;
$$;

-- Slug libre para un producto (sufijo -2, -3… si ya está tomado por OTRO producto).
create or replace function public.slug_producto_libre(p_texto text, p_excepto uuid)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  v_base text := rtrim(left(coalesce(nullif(public.slug_desde_texto(p_texto), ''), 'producto'), 110), '-');
  v_slug text := v_base;
  v_n integer := 1;
begin
  while exists (select 1 from public.products p where p.slug = v_slug and p.id is distinct from p_excepto) loop
    v_n := v_n + 1;
    v_slug := v_base || '-' || v_n::text;
  end loop;
  return v_slug;
end;
$$;

-- SKU libre: SLUG-COL-TALLE (como el seed), con sufijo -2, -3… si ya existe.
create or replace function public.sku_libre(p_slug text, p_color text, p_talle text)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  v_color text := upper(left(regexp_replace(public.slug_desde_texto(p_color), '[^a-z0-9]', '', 'g'), 3));
  v_talle text := upper(regexp_replace(public.slug_desde_texto(p_talle), '[^a-z0-9]', '', 'g'));
  v_base text := upper(left(p_slug, 60)) || '-' || coalesce(nullif(v_color, ''), 'X') || '-' || coalesce(nullif(v_talle, ''), 'U');
  v_sku text := v_base;
  v_n integer := 1;
begin
  while exists (select 1 from public.product_variants v where v.sku = v_sku) loop
    v_n := v_n + 1;
    v_sku := v_base || '-' || v_n::text;
  end loop;
  return v_sku;
end;
$$;

-- Por qué no se puede publicar (null = se puede): al menos una variante activa y una foto.
create or replace function public.motivo_no_publicable(p_id uuid)
returns text
language sql
stable
set search_path = ''
as $$
  select case
    when not exists (select 1 from public.product_variants v where v.product_id = p_id and v.archivada_at is null)
      then 'no tiene talles ni colores'
    when not exists (select 1 from public.product_images i where i.product_id = p_id)
      then 'no tiene fotos'
  end;
$$;

-- El producto completo para el formulario del panel (null si no existe).
create or replace function public.admin_producto_json(p_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', p.id, 'slug', p.slug, 'nombre', p.nombre,
    'descripcion_md', p.descripcion_md, 'composicion_md', p.composicion_md, 'cuidados_md', p.cuidados_md,
    'category_id', p.category_id, 'etiquetas', to_jsonb(p.etiquetas),
    'precio_lista', p.precio_lista, 'precio_anterior', p.precio_anterior,
    'destacado', p.destacado, 'es_nuevo', p.es_nuevo, 'estado', p.estado, 'orden', p.orden,
    'ventas_count', p.ventas_count, 'published_at', p.published_at,
    'created_at', p.created_at, 'updated_at', p.updated_at,
    'variantes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', v.id, 'talle', v.talle, 'color', v.color, 'color_hex', v.color_hex, 'sku', v.sku,
        'stock', v.stock, 'stock_reservado', v.stock_reservado, 'disponible', v.stock - v.stock_reservado,
        'orden', v.orden, 'archivada', v.archivada_at is not null,
        'con_pedidos', exists (select 1 from public.order_items i where i.variant_id = v.id)
      ) order by v.orden, v.sku)
      from public.product_variants v where v.product_id = p.id
    ), '[]'::jsonb),
    'imagenes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', i.id, 'path', i.path, 'alt', i.alt, 'orden', i.orden, 'color', i.color, 'ancho', i.ancho, 'alto', i.alto
      ) order by i.orden, i.created_at)
      from public.product_images i where i.product_id = p.id
    ), '[]'::jsonb),
    'relaciones', coalesce((
      select jsonb_agg(jsonb_build_object('related_id', r.related_id, 'tipo', r.tipo, 'orden', r.orden, 'nombre', q.nombre)
                       order by r.tipo, r.orden)
      from public.product_relations r join public.products q on q.id = r.related_id
      where r.product_id = p.id
    ), '[]'::jsonb)
  )
  from public.products p
  where p.id = p_id;
$$;

-- Categorías para filtros y formulario ("Calzas › Largas"), padres seguidos de sus hijas.
create or replace function public.admin_categorias_json()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', c.id,
           'nombre', case when pa.id is null then c.nombre else pa.nombre || ' › ' || c.nombre end,
           'parent_id', c.parent_id,
           'activa', c.activa
         ) order by coalesce(pa.orden, c.orden), coalesce(pa.nombre, c.nombre), pa.id nulls first, c.orden, c.nombre),
         '[]'::jsonb)
  from public.categories c
  left join public.categories pa on pa.id = c.parent_id;
$$;

-- Quita una variante con el criterio de arriba: con pedidos o reservas → archivada; si no → borrada.
-- Devuelve { id, sku, talle, color, resultado: 'borrada' | 'archivada', reservado } (null si no existe).
create or replace function public.admin_quitar_variante(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.product_variants;
begin
  select * into v from public.product_variants x where x.id = p_id for update;
  if not found then
    return null;
  end if;
  if v.stock_reservado > 0 or exists (select 1 from public.order_items i where i.variant_id = p_id) then
    update public.product_variants x set archivada_at = coalesce(x.archivada_at, now()) where x.id = p_id;
    return jsonb_build_object('id', v.id, 'sku', v.sku, 'talle', v.talle, 'color', v.color,
                              'resultado', 'archivada', 'reservado', v.stock_reservado);
  end if;
  delete from public.product_variants x where x.id = p_id;
  return jsonb_build_object('id', v.id, 'sku', v.sku, 'talle', v.talle, 'color', v.color,
                            'resultado', 'borrada', 'reservado', 0);
end;
$$;

-- ---------------------------------------------------------------------
-- admin_listar_productos: el listado del panel.
--   p_busqueda: nombre, slug o SKU (sin importar tildes ni mayúsculas).
--   p_estado: null/'activos' (todo menos archivados), 'borrador', 'publicado', 'archivado', 'todos'.
--   p_categoria: la categoría o sus subcategorías.  p_stock: null, 'agotado' o 'bajo'.
-- { total, pagina, por_pagina, umbral, productos: [{ id, slug, nombre, estado, precio_lista, precio_anterior,
--   category_id, categoria, variantes, stock_total, reservado_total, disponible_total, agotadas, bajas,
--   agotado, stock_bajo, foto: { path, alt } | null, updated_at }], categorias, config }
-- Stock: solo variantes no archivadas. agotado = disponible total 0; stock_bajo = no agotado y algún
-- talle con disponible ≤ settings.stock_bajo_umbral (incluidos los agotados).
-- ---------------------------------------------------------------------
create or replace function public.admin_listar_productos(
  p_busqueda text default null,
  p_estado text default null,
  p_categoria uuid default null,
  p_stock text default null,
  p_pagina integer default 1,
  p_por_pagina integer default 24
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_q text := nullif(public.slug_desde_texto(left(coalesce(p_busqueda, ''), 100)), '');
  v_estado text := coalesce(p_estado, 'activos');
  v_pagina integer := coalesce(p_pagina, 1);
  v_por integer := coalesce(p_por_pagina, 24);
  v_umbral integer;
  v_total integer;
  v_filas jsonb;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if v_pagina < 1 or v_pagina > 10000 or v_por < 1 or v_por > 100
     or v_estado not in ('activos', 'borrador', 'publicado', 'archivado', 'todos')
     or (p_stock is not null and p_stock not in ('agotado', 'bajo')) then
    raise exception 'admin_listar_productos: parámetros inválidos' using errcode = '22023';
  end if;
  select coalesce(max(s.stock_bajo_umbral), 3) into v_umbral from public.settings s where s.id = 1;

  with filtrados as (
    select p.*, st.*
    from public.products p
    cross join lateral (
      select count(*)::integer as variantes,
             coalesce(sum(v.stock), 0)::integer as stock_total,
             coalesce(sum(v.stock_reservado), 0)::integer as reservado_total,
             coalesce(sum(v.stock - v.stock_reservado), 0)::integer as disponible_total,
             count(*) filter (where v.stock - v.stock_reservado <= 0)::integer as agotadas,
             count(*) filter (where v.stock - v.stock_reservado > 0
                                and v.stock - v.stock_reservado <= v_umbral)::integer as bajas
      from public.product_variants v
      where v.product_id = p.id and v.archivada_at is null
    ) st
    where (case v_estado
             when 'activos' then p.estado <> 'archivado'
             when 'todos' then true
             else p.estado::text = v_estado
           end)
      and (p_categoria is null or p.category_id = p_categoria
           or p.category_id in (select c.id from public.categories c where c.parent_id = p_categoria))
      and (v_q is null
           or public.slug_desde_texto(p.nombre) like '%' || v_q || '%'
           or p.slug like '%' || v_q || '%'
           or exists (select 1 from public.product_variants v
                      where v.product_id = p.id and public.slug_desde_texto(v.sku) like '%' || v_q || '%'))
      and (p_stock is null
           or (p_stock = 'agotado' and st.disponible_total <= 0)
           or (p_stock = 'bajo' and st.disponible_total > 0 and st.agotadas + st.bajas > 0))
  ),
  numerados as (
    select f.*, row_number() over (order by f.updated_at desc, f.id) as n, count(*) over () as total
    from filtrados f
  )
  select
    coalesce((select max(x.total) from numerados x), 0)::integer,
    coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', x.id, 'slug', x.slug, 'nombre', x.nombre, 'estado', x.estado,
        'precio_lista', x.precio_lista, 'precio_anterior', x.precio_anterior,
        'category_id', x.category_id,
        'categoria', (select c.nombre from public.categories c where c.id = x.category_id),
        'variantes', x.variantes, 'stock_total', x.stock_total, 'reservado_total', x.reservado_total,
        'disponible_total', x.disponible_total, 'agotadas', x.agotadas, 'bajas', x.bajas,
        'agotado', x.disponible_total <= 0,
        'stock_bajo', x.disponible_total > 0 and x.agotadas + x.bajas > 0,
        'foto', (select jsonb_build_object('path', i.path, 'alt', i.alt) from public.product_images i
                 where i.product_id = x.id order by i.orden, i.created_at limit 1),
        'updated_at', x.updated_at
      ) order by x.n)
      from numerados x
      where x.n > (v_pagina - 1) * v_por and x.n <= v_pagina * v_por
    ), '[]'::jsonb)
  into v_total, v_filas;

  return jsonb_build_object(
    'total', v_total, 'pagina', v_pagina, 'por_pagina', v_por, 'umbral', v_umbral,
    'productos', v_filas,
    'categorias', public.admin_categorias_json(),
    'config', public.obtener_config_publica()
  );
end;
$$;

-- ---------------------------------------------------------------------
-- admin_obtener_producto: datos del formulario. p_id null = producto nuevo.
-- { producto: admin_producto_json | null, categorias, config, umbral_stock_bajo }
-- ---------------------------------------------------------------------
create or replace function public.admin_obtener_producto(p_id uuid default null)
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
    'producto', case when p_id is null then null else public.admin_producto_json(p_id) end,
    'categorias', public.admin_categorias_json(),
    'config', public.obtener_config_publica(),
    'umbral_stock_bajo', (select s.stock_bajo_umbral from public.settings s where s.id = 1)
  );
end;
$$;

-- ---------------------------------------------------------------------
-- admin_guardar_producto: crea o edita un producto con sus variantes y sus fotos, TODO en una transacción.
--
-- p_producto = { id (uuid; si no existe, se crea con ese id: un reintento del mismo "crear" edita en vez de
--   duplicar), nombre, slug? ('' o ausente = el actual o uno generado desde el nombre), category_id?,
--   descripcion_md?, composicion_md?, cuidados_md?, etiquetas?: [slug], precio_lista, precio_anterior?,
--   destacado?, es_nuevo?, orden?, estado,
--   variantes: [{ id?, talle, color, color_hex?, stock, stock_visto? }]  (en el orden en que se muestran),
--   imagenes: [{ id?, path, alt, color?, ancho?, alto? }]               (en orden; la primera es la principal) }
-- Las variantes y fotos que ya existían y no vienen se quitan (variantes: criterio de arriba; fotos: se
-- borra la fila y, si ningún otro producto usa el archivo, su path va en archivos_borrar para que el
-- servidor lo borre de Storage). Una variante sin id con el mismo talle × color que una existente (incluso
-- archivada) es esa misma. El SKU lo genera la base (nunca viene del navegador).
-- Fotos nuevas: path '<id del producto>/<uuid>' (lo arma el servidor al subir los 3 tamaños).
-- Para publicar: al menos una variante y una foto.
-- Devuelve { ok, creado, producto: admin_producto_json, archivos_borrar: [path], ajustes_stock:
--   [{ sku, talle, color, pedido, quedo }], variantes_quitadas: [admin_quitar_variante] }.
-- ---------------------------------------------------------------------
create or replace function public.admin_guardar_producto(p_producto jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  c_max_variantes constant integer := 200;
  c_max_imagenes constant integer := 30;
  c_max_texto constant integer := 5000;
  c_precio_max constant integer := 10000000;
  c_stock_max constant integer := 100000;
  v_actor uuid := (select auth.uid());
  v_id uuid;
  v_antes public.products;
  v_nuevo boolean;
  v_nombre text;
  v_slug text;
  v_categoria uuid;
  v_precio integer;
  v_anterior integer;
  v_estado public.estado_producto;
  v_etiquetas text[] := '{}';
  v_orden integer;
  v_destacado boolean;
  v_es_nuevo boolean;
  v_textos jsonb := '{}'::jsonb;
  v_vars jsonb := '[]'::jsonb;
  v_imgs jsonb := '[]'::jsonb;
  v_ids_vistos uuid[] := '{}';
  v_img_ids uuid[] := '{}';
  v_ajustes jsonb := '[]'::jsonb;
  v_cambios_stock jsonb := '[]'::jsonb;
  v_quitadas jsonb := '[]'::jsonb;
  v_borrar jsonb := '[]'::jsonb;
  v_motivo text;
  v_campo text;
  v_texto text;
  v_elem jsonb;
  v_n bigint;
  v_talle text;
  v_color text;
  v_hex text;
  v_stock integer;
  v_visto integer;
  v_var public.product_variants;
  v_nuevo_stock integer;
  v_nuevo_id uuid;
  v_alt text;
  v_path text;
  v_img_color text;
  v_ancho integer;
  v_alto integer;
  r record;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if p_producto is null or jsonb_typeof(p_producto) <> 'object' then
    raise exception 'Los datos del producto no son válidos.' using errcode = '22023';
  end if;

  -- 1) Validación de TODO antes de escribir nada.
  if jsonb_typeof(p_producto -> 'id') is distinct from 'string' or (p_producto ->> 'id') !~ c_uuid then
    raise exception 'Falta el identificador del producto.' using errcode = '22023';
  end if;
  v_id := (p_producto ->> 'id')::uuid;

  v_nombre := btrim(coalesce(p_producto ->> 'nombre', ''));
  if jsonb_typeof(p_producto -> 'nombre') is distinct from 'string' or length(v_nombre) < 1 then
    raise exception 'Poné el nombre del producto.' using errcode = '22023';
  end if;
  if length(v_nombre) > 120 then
    raise exception 'El nombre puede tener hasta 120 caracteres.' using errcode = '22023';
  end if;

  v_precio := public.jsonb_entero(p_producto -> 'precio_lista');
  if v_precio is null or v_precio < 1 or v_precio > c_precio_max then
    raise exception 'El precio de lista tiene que ser un número entero de pesos mayor que 0.' using errcode = '22023';
  end if;
  if coalesce(jsonb_typeof(p_producto -> 'precio_anterior'), 'null') <> 'null' then
    v_anterior := public.jsonb_entero(p_producto -> 'precio_anterior');
    if v_anterior is null or v_anterior > c_precio_max then
      raise exception 'El precio anterior tiene que ser un número entero de pesos.' using errcode = '22023';
    end if;
    if v_anterior <= v_precio then
      raise exception 'El precio anterior (el tachado) tiene que ser mayor que el precio de lista.' using errcode = '22023';
    end if;
  end if;

  if coalesce(p_producto ->> 'estado', '') not in ('borrador', 'publicado', 'archivado') then
    raise exception 'El estado del producto no es válido.' using errcode = '22023';
  end if;
  v_estado := (p_producto ->> 'estado')::public.estado_producto;

  if coalesce(jsonb_typeof(p_producto -> 'category_id'), 'null') <> 'null' then
    if jsonb_typeof(p_producto -> 'category_id') <> 'string' or (p_producto ->> 'category_id') !~ c_uuid
       or not exists (select 1 from public.categories c where c.id = (p_producto ->> 'category_id')::uuid) then
      raise exception 'La categoría elegida no existe.' using errcode = '22023';
    end if;
    v_categoria := (p_producto ->> 'category_id')::uuid;
  end if;

  foreach v_campo in array array['descripcion_md', 'composicion_md', 'cuidados_md'] loop
    v_elem := p_producto -> v_campo;
    if coalesce(jsonb_typeof(v_elem), 'null') not in ('null', 'string') then
      raise exception 'El texto % no es válido.', v_campo using errcode = '22023';
    end if;
    v_texto := coalesce(v_elem #>> '{}', '');
    if length(v_texto) > c_max_texto then
      raise exception 'Los textos pueden tener hasta % caracteres.', c_max_texto using errcode = '22023';
    end if;
    v_textos := v_textos || jsonb_build_object(v_campo, v_texto);
  end loop;

  if coalesce(jsonb_typeof(p_producto -> 'etiquetas'), 'null') not in ('null', 'array') then
    raise exception 'Las etiquetas no son válidas.' using errcode = '22023';
  end if;
  for v_elem in select e from jsonb_array_elements(coalesce(p_producto -> 'etiquetas', '[]'::jsonb)) as e loop
    if jsonb_typeof(v_elem) <> 'string' or (v_elem #>> '{}') !~ '^[a-z0-9]+(-[a-z0-9]+)*$' or length(v_elem #>> '{}') > 40 then
      raise exception 'Las etiquetas solo pueden tener minúsculas, números y guiones.' using errcode = '22023';
    end if;
    if not ((v_elem #>> '{}') = any (v_etiquetas)) then
      v_etiquetas := v_etiquetas || (v_elem #>> '{}');
    end if;
  end loop;
  if cardinality(v_etiquetas) > 20 then
    raise exception 'Hasta 20 etiquetas por producto.' using errcode = '22023';
  end if;

  if coalesce(jsonb_typeof(p_producto -> 'orden'), 'null') = 'null' then
    v_orden := 0;
  else
    v_orden := public.jsonb_entero(p_producto -> 'orden');
    if v_orden is null or abs(v_orden) > 100000 then
      raise exception 'El orden tiene que ser un número entero.' using errcode = '22023';
    end if;
  end if;
  foreach v_campo in array array['destacado', 'es_nuevo'] loop
    if coalesce(jsonb_typeof(p_producto -> v_campo), 'null') not in ('null', 'boolean') then
      raise exception 'El campo % no es válido.', v_campo using errcode = '22023';
    end if;
  end loop;
  v_destacado := coalesce((p_producto ->> 'destacado')::boolean, false);
  v_es_nuevo := coalesce((p_producto ->> 'es_nuevo')::boolean, false);

  -- Variantes
  if jsonb_typeof(p_producto -> 'variantes') is distinct from 'array' then
    raise exception 'Faltan las variantes (talles y colores).' using errcode = '22023';
  end if;
  if jsonb_array_length(p_producto -> 'variantes') > c_max_variantes then
    raise exception 'Hasta % variantes por producto.', c_max_variantes using errcode = '22023';
  end if;
  for v_elem, v_n in select e, n from jsonb_array_elements(p_producto -> 'variantes') with ordinality as t (e, n) loop
    if jsonb_typeof(v_elem) <> 'object' or jsonb_typeof(v_elem -> 'talle') is distinct from 'string'
       or jsonb_typeof(v_elem -> 'color') is distinct from 'string' then
      raise exception 'Una de las variantes no es válida.' using errcode = '22023';
    end if;
    v_talle := btrim(v_elem ->> 'talle');
    v_color := btrim(v_elem ->> 'color');
    if length(v_talle) not between 1 and 10 then
      raise exception 'El talle «%» no es válido (de 1 a 10 caracteres).', v_talle using errcode = '22023';
    end if;
    if length(v_color) not between 1 and 40 then
      raise exception 'El color «%» no es válido (de 1 a 40 caracteres).', v_color using errcode = '22023';
    end if;
    v_hex := null;
    if coalesce(jsonb_typeof(v_elem -> 'color_hex'), 'null') <> 'null' then
      v_hex := v_elem ->> 'color_hex';
      if jsonb_typeof(v_elem -> 'color_hex') <> 'string' or v_hex !~ '^#[0-9A-Fa-f]{6}$' then
        raise exception 'El color de «%» tiene que ser un hex como #1C1C1C.', v_color using errcode = '22023';
      end if;
    end if;
    v_stock := public.jsonb_entero(v_elem -> 'stock');
    if v_stock is null or v_stock < 0 or v_stock > c_stock_max then
      raise exception 'El stock de % % tiene que ser un número entero desde 0.', v_color, v_talle using errcode = '22023';
    end if;
    v_visto := null;
    if coalesce(jsonb_typeof(v_elem -> 'stock_visto'), 'null') <> 'null' then
      v_visto := public.jsonb_entero(v_elem -> 'stock_visto');
      if v_visto is null or v_visto < 0 then
        raise exception 'Una de las variantes no es válida.' using errcode = '22023';
      end if;
    end if;
    if coalesce(jsonb_typeof(v_elem -> 'id'), 'null') <> 'null'
       and (jsonb_typeof(v_elem -> 'id') <> 'string' or (v_elem ->> 'id') !~ c_uuid) then
      raise exception 'Una de las variantes no es válida.' using errcode = '22023';
    end if;
    if exists (select 1 from jsonb_array_elements(v_vars) x
               where lower(x ->> 'talle') = lower(v_talle) and lower(x ->> 'color') = lower(v_color)) then
      raise exception 'Hay dos variantes % %: dejá una sola.', v_color, v_talle using errcode = '22023';
    end if;
    if (v_elem ->> 'id') is not null and exists (select 1 from jsonb_array_elements(v_vars) x where x ->> 'id' = v_elem ->> 'id') then
      raise exception 'Una de las variantes está repetida.' using errcode = '22023';
    end if;
    v_vars := v_vars || jsonb_build_object('id', v_elem ->> 'id', 'talle', v_talle, 'color', v_color, 'color_hex', v_hex,
                                           'stock', v_stock, 'stock_visto', v_visto, 'orden', v_n * 10);
  end loop;

  -- Fotos
  if jsonb_typeof(p_producto -> 'imagenes') is distinct from 'array' then
    raise exception 'Faltan las fotos.' using errcode = '22023';
  end if;
  if jsonb_array_length(p_producto -> 'imagenes') > c_max_imagenes then
    raise exception 'Hasta % fotos por producto.', c_max_imagenes using errcode = '22023';
  end if;
  for v_elem, v_n in select e, n from jsonb_array_elements(p_producto -> 'imagenes') with ordinality as t (e, n) loop
    if jsonb_typeof(v_elem) <> 'object' or jsonb_typeof(v_elem -> 'path') is distinct from 'string' then
      raise exception 'La foto % no es válida.', v_n using errcode = '22023';
    end if;
    if coalesce(jsonb_typeof(v_elem -> 'id'), 'null') <> 'null'
       and (jsonb_typeof(v_elem -> 'id') <> 'string' or (v_elem ->> 'id') !~ c_uuid) then
      raise exception 'La foto % no es válida.', v_n using errcode = '22023';
    end if;
    v_alt := btrim(coalesce(v_elem ->> 'alt', ''));
    if jsonb_typeof(v_elem -> 'alt') is distinct from 'string' or length(v_alt) < 1 then
      raise exception 'Falta el texto alternativo de la foto % (describí qué se ve, para quien no puede verla).', v_n using errcode = '22023';
    end if;
    if length(v_alt) > 200 then
      raise exception 'El texto alternativo de la foto % puede tener hasta 200 caracteres.', v_n using errcode = '22023';
    end if;
    v_img_color := null;
    if coalesce(jsonb_typeof(v_elem -> 'color'), 'null') <> 'null' then
      v_img_color := btrim(v_elem ->> 'color');
      if jsonb_typeof(v_elem -> 'color') <> 'string'
         or not exists (select 1 from jsonb_array_elements(v_vars) x where x ->> 'color' = v_img_color) then
        raise exception 'La foto % está asociada a un color que no está en las variantes.', v_n using errcode = '22023';
      end if;
    end if;
    v_ancho := null;
    v_alto := null;
    if coalesce(jsonb_typeof(v_elem -> 'ancho'), 'null') <> 'null' or coalesce(jsonb_typeof(v_elem -> 'alto'), 'null') <> 'null' then
      v_ancho := public.jsonb_entero(v_elem -> 'ancho');
      v_alto := public.jsonb_entero(v_elem -> 'alto');
      if v_ancho is null or v_alto is null or v_ancho not between 1 and 10000 or v_alto not between 1 and 10000 then
        raise exception 'Las medidas de la foto % no son válidas.', v_n using errcode = '22023';
      end if;
    end if;
    if (v_elem ->> 'id') is not null and exists (select 1 from jsonb_array_elements(v_imgs) x where x ->> 'id' = v_elem ->> 'id') then
      raise exception 'La foto % está repetida.', v_n using errcode = '22023';
    end if;
    v_imgs := v_imgs || jsonb_build_object('id', v_elem ->> 'id', 'path', v_elem ->> 'path', 'alt', v_alt,
                                           'color', v_img_color, 'ancho', v_ancho, 'alto', v_alto, 'n', v_n);
  end loop;

  -- 2) Bloqueos: el producto y después sus variantes en orden de id (el mismo orden que crear_pedido).
  select * into v_antes from public.products p where p.id = v_id for update;
  v_nuevo := not found;
  perform 1 from public.product_variants v where v.product_id = v_id order by v.id for update;

  -- Slug: el pedido (validado), o el actual, o uno generado desde el nombre (producto nuevo).
  v_texto := nullif(btrim(coalesce(p_producto ->> 'slug', '')), '');
  if v_texto is not null then
    if v_texto !~ '^[a-z0-9]+(-[a-z0-9]+)*$' or length(v_texto) > 120 then
      raise exception 'La dirección del producto solo puede tener minúsculas, números y guiones (sin tildes ni espacios).' using errcode = '22023';
    end if;
    if exists (select 1 from public.products p where p.slug = v_texto and p.id <> v_id) then
      raise exception 'Ya hay otro producto con la dirección «%». Elegí otra.', v_texto using errcode = '22023';
    end if;
    v_slug := v_texto;
  elsif v_nuevo then
    v_slug := public.slug_producto_libre(v_nombre, v_id);
  else
    v_slug := v_antes.slug;
  end if;

  -- 3) Escrituras.
  if v_nuevo then
    insert into public.products (
      id, slug, nombre, descripcion_md, composicion_md, cuidados_md, category_id, etiquetas,
      precio_lista, precio_anterior, destacado, es_nuevo, estado, orden
    ) values (
      v_id, v_slug, v_nombre, v_textos ->> 'descripcion_md', v_textos ->> 'composicion_md', v_textos ->> 'cuidados_md',
      v_categoria, v_etiquetas, v_precio, v_anterior, v_destacado, v_es_nuevo, v_estado, v_orden
    );
  else
    update public.products p set
      slug = v_slug, nombre = v_nombre,
      descripcion_md = v_textos ->> 'descripcion_md', composicion_md = v_textos ->> 'composicion_md',
      cuidados_md = v_textos ->> 'cuidados_md', category_id = v_categoria, etiquetas = v_etiquetas,
      precio_lista = v_precio, precio_anterior = v_anterior, destacado = v_destacado, es_nuevo = v_es_nuevo,
      estado = v_estado, orden = v_orden
    where p.id = v_id;
  end if;

  -- Variantes: las que vienen (actualizar / reactivar / crear).
  for r in
    select x.id, x.talle, x.color, x.color_hex, x.stock, x.stock_visto, x.orden
    from jsonb_to_recordset(v_vars) as x (id uuid, talle text, color text, color_hex text, stock integer,
                                          stock_visto integer, orden integer)
  loop
    v_var := null;
    if r.id is not null then
      select * into v_var from public.product_variants v where v.id = r.id;
      if not found or v_var.product_id <> v_id then
        raise exception 'Una de las variantes no es de este producto. Recargá la página.' using errcode = '22023';
      end if;
    else
      select * into v_var from public.product_variants v
      where v.product_id = v_id and lower(v.talle) = lower(r.talle) and lower(v.color) = lower(r.color)
        and not (v.id = any (v_ids_vistos));
    end if;

    if v_var.id is null then
      insert into public.product_variants (product_id, talle, color, color_hex, sku, stock, orden)
      values (v_id, r.talle, r.color, r.color_hex, public.sku_libre(v_slug, r.color, r.talle), r.stock, r.orden)
      returning id into v_nuevo_id;
      v_ids_vistos := v_ids_vistos || v_nuevo_id;
      if r.stock > 0 then
        v_cambios_stock := v_cambios_stock || jsonb_build_object('talle', r.talle, 'color', r.color, 'antes', 0, 'despues', r.stock);
      end if;
    else
      -- Diferencia sobre lo que vio (si lo mandó y la variante estaba activa); si no, el valor cargado.
      v_nuevo_stock := case when r.stock_visto is not null and v_var.archivada_at is null
                            then v_var.stock + (r.stock - r.stock_visto) else r.stock end;
      if v_nuevo_stock < v_var.stock_reservado then
        raise exception 'No podés dejar el stock de % % en %: hay % reservadas en pedidos pendientes.',
          r.color, r.talle, greatest(v_nuevo_stock, 0), v_var.stock_reservado using errcode = '22023';
      end if;
      if v_nuevo_stock > c_stock_max then
        raise exception 'El stock de % % es demasiado grande.', r.color, r.talle using errcode = '22023';
      end if;
      if v_nuevo_stock <> r.stock then
        v_ajustes := v_ajustes || jsonb_build_object('sku', v_var.sku, 'talle', r.talle, 'color', r.color,
                                                     'pedido', r.stock, 'quedo', v_nuevo_stock);
      end if;
      if v_nuevo_stock <> v_var.stock or v_var.archivada_at is not null then
        v_cambios_stock := v_cambios_stock || jsonb_build_object('sku', v_var.sku, 'antes', v_var.stock, 'despues', v_nuevo_stock,
                                                                 'reactivada', v_var.archivada_at is not null);
      end if;
      update public.product_variants v set
        talle = r.talle, color = r.color, color_hex = r.color_hex, orden = r.orden,
        archivada_at = null, stock = v_nuevo_stock
      where v.id = v_var.id;
      v_ids_vistos := v_ids_vistos || v_var.id;
    end if;
  end loop;

  -- Variantes activas que ya no vienen: se quitan (borradas o archivadas).
  for r in
    select v.id from public.product_variants v
    where v.product_id = v_id and v.archivada_at is null and not (v.id = any (v_ids_vistos))
    order by v.id
  loop
    v_quitadas := v_quitadas || public.admin_quitar_variante(r.id);
  end loop;

  -- Fotos: las que ya no vienen se borran.
  -- Se conservan las que vienen con id y las nuevas que ya estaban guardadas con ese path (reintento).
  v_img_ids := array(
    select (x ->> 'id')::uuid from jsonb_array_elements(v_imgs) x where x ->> 'id' is not null
    union
    select i.id from public.product_images i
    where i.product_id = v_id
      and i.path in (select x ->> 'path' from jsonb_array_elements(v_imgs) x where x ->> 'id' is null)
  );
  for r in
    delete from public.product_images i
    where i.product_id = v_id and not (i.id = any (v_img_ids))
    returning i.path
  loop
    if r.path !~ '^/' and not exists (select 1 from public.product_images i where i.path = r.path)
       and not (v_borrar @> to_jsonb(r.path)) then
      v_borrar := v_borrar || to_jsonb(r.path);
    end if;
  end loop;
  -- Y las que vienen, en orden (orden = posición).
  for r in
    select x.id, x.path, x.alt, x.color, x.ancho, x.alto, x.n
    from jsonb_to_recordset(v_imgs) as x (id uuid, path text, alt text, color text, ancho integer, alto integer, n integer)
    order by x.n
  loop
    if r.id is not null then
      update public.product_images i set orden = r.n - 1, alt = r.alt, color = r.color
      where i.id = r.id and i.product_id = v_id;
      if not found then
        raise exception 'Una de las fotos no es de este producto. Recargá la página.' using errcode = '22023';
      end if;
    else
      if r.path !~ ('^' || v_id::text || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') then
        raise exception 'La foto % no se subió bien. Volvé a subirla.', r.n using errcode = '22023';
      end if;
      -- Reintento (la respuesta anterior se perdió): la misma foto ya está guardada → se actualiza.
      update public.product_images i set orden = r.n - 1, alt = r.alt, color = r.color
      where i.product_id = v_id and i.path = r.path;
      if not found then
        insert into public.product_images (product_id, path, alt, orden, color, ancho, alto)
        values (v_id, r.path, r.alt, r.n - 1, r.color, r.ancho, r.alto);
      end if;
    end if;
  end loop;

  -- 4) Para publicar: variantes y fotos (si no, se deshace todo).
  if v_estado = 'publicado' then
    v_motivo := public.motivo_no_publicable(v_id);
    if v_motivo is not null then
      raise exception 'No se puede publicar: el producto %. Guardalo como borrador.', v_motivo using errcode = '22023';
    end if;
  end if;

  insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
  values (v_actor, 'producto', v_id, case when v_nuevo then 'crear' else 'editar' end,
          jsonb_strip_nulls(jsonb_build_object(
            'nombre', v_nombre, 'estado', v_estado, 'precio_lista', v_precio, 'precio_anterior', v_anterior,
            'antes', case when v_nuevo then null else jsonb_build_object(
              'estado', v_antes.estado, 'precio_lista', v_antes.precio_lista, 'precio_anterior', v_antes.precio_anterior,
              'slug', v_antes.slug) end,
            'stock', nullif(v_cambios_stock, '[]'::jsonb),
            'ajustes_stock', nullif(v_ajustes, '[]'::jsonb),
            'variantes_quitadas', nullif(v_quitadas, '[]'::jsonb),
            'fotos_borradas', nullif(v_borrar, '[]'::jsonb)
          )));

  return jsonb_build_object(
    'ok', true,
    'creado', v_nuevo,
    'producto', public.admin_producto_json(v_id),
    'archivos_borrar', v_borrar,
    'ajustes_stock', v_ajustes,
    'variantes_quitadas', v_quitadas
  );
end;
$$;

-- ---------------------------------------------------------------------
-- admin_duplicar_producto: copia como BORRADOR con slug "<slug>-copia" (o -copia-2…) y nombre "… (copia)".
-- Copia textos, precios, etiquetas, fotos (mismos archivos: no se borran mientras otro producto los use) y
-- relaciones; las variantes activas con SKU nuevo y stock 0 (el stock es mercadería física: duplicarlo la
-- contaría dos veces). No copia colecciones ni ventas. → { id, slug }
-- ---------------------------------------------------------------------
create or replace function public.admin_duplicar_producto(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_orig public.products;
  v_nuevo uuid := gen_random_uuid();
  v_slug text;
  v public.product_variants;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  select * into v_orig from public.products p where p.id = p_id;
  if not found then
    raise exception 'El producto que querés duplicar ya no existe.' using errcode = '22023';
  end if;
  v_slug := public.slug_producto_libre(left(v_orig.slug, 100) || '-copia', null);
  insert into public.products (
    id, slug, nombre, descripcion_md, composicion_md, cuidados_md, category_id, etiquetas,
    precio_lista, precio_anterior, destacado, es_nuevo, estado, orden
  ) values (
    v_nuevo, v_slug, left(v_orig.nombre, 112) || ' (copia)', v_orig.descripcion_md, v_orig.composicion_md,
    v_orig.cuidados_md, v_orig.category_id, v_orig.etiquetas, v_orig.precio_lista, v_orig.precio_anterior,
    v_orig.destacado, v_orig.es_nuevo, 'borrador', v_orig.orden
  );
  for v in
    select * from public.product_variants x where x.product_id = p_id and x.archivada_at is null order by x.orden, x.sku
  loop
    insert into public.product_variants (product_id, talle, color, color_hex, sku, stock, orden)
    values (v_nuevo, v.talle, v.color, v.color_hex, public.sku_libre(v_slug, v.color, v.talle), 0, v.orden);
  end loop;
  insert into public.product_images (product_id, path, alt, orden, color, ancho, alto)
  select v_nuevo, i.path, i.alt, i.orden, i.color, i.ancho, i.alto
  from public.product_images i where i.product_id = p_id;
  insert into public.product_relations (product_id, related_id, tipo, orden)
  select v_nuevo, r.related_id, r.tipo, r.orden
  from public.product_relations r where r.product_id = p_id and r.related_id <> v_nuevo;

  insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
  values ((select auth.uid()), 'producto', v_nuevo, 'duplicar', jsonb_build_object('desde', p_id, 'slug', v_slug));
  return jsonb_build_object('id', v_nuevo, 'slug', v_slug);
end;
$$;

-- ---------------------------------------------------------------------
-- admin_productos_masivo: acciones sobre varios productos (1 a 200), todo o nada.
--   'publicar' | 'borrador' | 'archivar' → cambia el estado. Publicar exige variantes y fotos en TODOS
--     (si alguno no puede, no se publica ninguno y el mensaje dice cuáles).
--     → { ok, accion, cambiados }
--   'precio' con p_porcentaje (−90 a 300, hasta 2 decimales, ≠ 0): precio nuevo =
--     redondear_precio_comercial(techo(lista × (100 + %) / 100)) — hacia arriba a …90, también al bajar.
--     El precio anterior (tachado) NO se toca (era el precio real de antes): si deja de ser mayor que el
--     nuevo, se quita. Sin p_aplicar: solo la vista previa. Con p_aplicar: p_esperados = { id: precio_lista
--     que se vio en la vista previa }; si alguno cambió, 40001 (hay que recalcular).
--     → { ok, accion, aplicado, porcentaje, productos: [{ id, nombre, antes, despues, precio_anterior,
--         precio_anterior_despues }] }
-- ---------------------------------------------------------------------
create or replace function public.admin_productos_masivo(
  p_ids uuid[],
  p_accion text,
  p_porcentaje numeric default null,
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
  v_ids uuid[];
  v_estado public.estado_producto;
  v_filas jsonb;
  v_faltan text;
  v_n integer;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  v_ids := array(select distinct x from unnest(coalesce(p_ids, '{}')) as x where x is not null);
  if cardinality(v_ids) < 1 or cardinality(v_ids) > 200 then
    raise exception 'Elegí entre 1 y 200 productos.' using errcode = '22023';
  end if;
  if p_accion is null or p_accion not in ('publicar', 'borrador', 'archivar', 'precio') then
    raise exception 'Acción desconocida.' using errcode = '22023';
  end if;

  perform 1 from public.products p where p.id = any (v_ids) order by p.id for update;
  if (select count(*) from public.products p where p.id = any (v_ids)) <> cardinality(v_ids) then
    raise exception 'Alguno de los productos elegidos ya no existe. Recargá la página.' using errcode = '22023';
  end if;

  if p_accion = 'precio' then
    if p_porcentaje is null or p_porcentaje = 0 or p_porcentaje < -90 or p_porcentaje > 300
       or p_porcentaje <> round(p_porcentaje, 2) then
      raise exception 'El porcentaje tiene que estar entre −90 y 300 (sin contar el 0), con hasta 2 decimales.' using errcode = '22023';
    end if;
    select jsonb_agg(jsonb_build_object(
             'id', p.id, 'nombre', p.nombre, 'antes', p.precio_lista, 'despues', x.nuevo,
             'precio_anterior', p.precio_anterior,
             'precio_anterior_despues', case when p.precio_anterior > x.nuevo then p.precio_anterior end
           ) order by p.nombre, p.id)
    into v_filas
    from public.products p
    cross join lateral (
      select public.redondear_precio_comercial(ceil(p.precio_lista::numeric * (100 + p_porcentaje) / 100)::integer) as nuevo
    ) x
    where p.id = any (v_ids);

    if not coalesce(p_aplicar, false) then
      return jsonb_build_object('ok', true, 'accion', p_accion, 'aplicado', false, 'porcentaje', p_porcentaje, 'productos', v_filas);
    end if;
    if p_esperados is null or jsonb_typeof(p_esperados) <> 'object' or exists (
      select 1 from public.products p
      where p.id = any (v_ids) and (p_esperados ->> p.id::text) is distinct from p.precio_lista::text
    ) then
      raise exception 'Los precios cambiaron desde la vista previa. Volvé a calcularla antes de confirmar.' using errcode = '40001';
    end if;

    update public.products p
    set precio_lista = (f ->> 'despues')::integer,
        precio_anterior = (f ->> 'precio_anterior_despues')::integer
    from jsonb_array_elements(v_filas) f
    where p.id = (f ->> 'id')::uuid;

    insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
    select v_actor, 'producto', (f ->> 'id')::uuid, 'precio_masivo',
           jsonb_strip_nulls(jsonb_build_object('porcentaje', p_porcentaje, 'antes', f -> 'antes', 'despues', f -> 'despues',
                                                'precio_anterior_antes', f -> 'precio_anterior',
                                                'precio_anterior_despues', f -> 'precio_anterior_despues'))
    from jsonb_array_elements(v_filas) f;

    return jsonb_build_object('ok', true, 'accion', p_accion, 'aplicado', true, 'porcentaje', p_porcentaje, 'productos', v_filas);
  end if;

  v_estado := case p_accion when 'publicar' then 'publicado' when 'borrador' then 'borrador' else 'archivado' end::public.estado_producto;
  if v_estado = 'publicado' then
    select string_agg(p.nombre || ' (' || m.motivo || ')', ', ' order by p.nombre)
    into v_faltan
    from public.products p
    cross join lateral (select public.motivo_no_publicable(p.id) as motivo) m
    where p.id = any (v_ids) and m.motivo is not null;
    if v_faltan is not null then
      raise exception 'No se publicó ninguno. Les falta completar: %.', left(v_faltan, 400) using errcode = '22023';
    end if;
  end if;

  insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
  select v_actor, 'producto', p.id, 'estado', jsonb_build_object('antes', p.estado, 'despues', v_estado, 'masivo', true)
  from public.products p
  where p.id = any (v_ids) and p.estado <> v_estado;

  update public.products p set estado = v_estado where p.id = any (v_ids) and p.estado <> v_estado;
  get diagnostics v_n = row_count;
  return jsonb_build_object('ok', true, 'accion', p_accion, 'cambiados', v_n);
end;
$$;

-- ---------------------------------------------------------------------
-- admin_borrar_imagen: borra la foto (p_imagen_id) o, para una subida que todavía no se guardó en ningún
-- producto, solo confirma el path (p_path, '<uuid>/<uuid>'). Devuelve { path, borrar_archivos }:
-- borrar_archivos = ningún producto usa ese archivo (el servidor borra entonces los 3 tamaños de Storage).
-- ---------------------------------------------------------------------
create or replace function public.admin_borrar_imagen(p_imagen_id uuid default null, p_path text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_img public.product_images;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if (p_imagen_id is null) = (p_path is null) then
    raise exception 'admin_borrar_imagen: pasá la foto o el path' using errcode = '22023';
  end if;
  if p_imagen_id is not null then
    -- Con el producto bloqueado (como al guardar).
    perform 1 from public.products p where p.id = (select i.product_id from public.product_images i where i.id = p_imagen_id) for update;
    delete from public.product_images i where i.id = p_imagen_id returning * into v_img;
    if not found then
      raise exception 'Esa foto ya no existe.' using errcode = '22023';
    end if;
    insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
    values ((select auth.uid()), 'imagen', v_img.id, 'borrar', jsonb_build_object('producto', v_img.product_id, 'path', v_img.path));
    return jsonb_build_object(
      'path', v_img.path,
      'borrar_archivos', v_img.path !~ '^/' and not exists (select 1 from public.product_images i where i.path = v_img.path)
    );
  end if;
  if p_path !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'admin_borrar_imagen: path inválido' using errcode = '22023';
  end if;
  return jsonb_build_object(
    'path', p_path,
    'borrar_archivos', not exists (select 1 from public.product_images i where i.path = p_path)
  );
end;
$$;

-- ---------------------------------------------------------------------
-- admin_borrar_variante: con pedidos o reservas → archivada; si no → borrada (criterio arriba).
-- → admin_quitar_variante (resultado 'borrada' | 'archivada').
-- ---------------------------------------------------------------------
create or replace function public.admin_borrar_variante(p_variante_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_producto uuid;
  v_resultado jsonb;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  select v.product_id into v_producto from public.product_variants v where v.id = p_variante_id;
  if v_producto is null then
    raise exception 'Esa variante ya no existe.' using errcode = '22023';
  end if;
  perform 1 from public.products p where p.id = v_producto for update;
  v_resultado := public.admin_quitar_variante(p_variante_id);
  if v_resultado is null then
    raise exception 'Esa variante ya no existe.' using errcode = '22023';
  end if;
  insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
  values ((select auth.uid()), 'variante', p_variante_id, v_resultado ->> 'resultado',
          v_resultado || jsonb_build_object('producto', v_producto));
  return v_resultado;
end;
$$;

-- ---------------------------------------------------------------------
-- admin_resumen_en (5a): "stock bajo" sin las variantes archivadas (tienen disponible 0 para siempre).
-- Igual a la de 20261127000001_admin.sql salvo el filtro v.archivada_at is null.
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
    where p.estado <> 'archivado' and v.archivada_at is null and v.stock - v.stock_reservado <= v_umbral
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

-- ---------------------------------------------------------------------
-- Permisos: las funciones de la API, solo authenticated; los helpers, nadie (los usan las de arriba como
-- dueñas). Ni anon, ni service_role, ni PUBLIC.
-- ---------------------------------------------------------------------
revoke all on function public.product_variants_archivada() from public, anon, authenticated, service_role;
revoke all on function public.slug_desde_texto(text) from public, anon, authenticated, service_role;
revoke all on function public.redondear_precio_comercial(integer) from public, anon, authenticated, service_role;
revoke all on function public.jsonb_entero(jsonb) from public, anon, authenticated, service_role;
revoke all on function public.slug_producto_libre(text, uuid) from public, anon, authenticated, service_role;
revoke all on function public.sku_libre(text, text, text) from public, anon, authenticated, service_role;
revoke all on function public.motivo_no_publicable(uuid) from public, anon, authenticated, service_role;
revoke all on function public.admin_producto_json(uuid) from public, anon, authenticated, service_role;
revoke all on function public.admin_categorias_json() from public, anon, authenticated, service_role;
revoke all on function public.admin_quitar_variante(uuid) from public, anon, authenticated, service_role;
revoke all on function public.admin_resumen_en(timestamptz) from public, anon, authenticated, service_role;

revoke all on function public.admin_listar_productos(text, text, uuid, text, integer, integer) from public, anon, authenticated, service_role;
revoke all on function public.admin_obtener_producto(uuid) from public, anon, authenticated, service_role;
revoke all on function public.admin_guardar_producto(jsonb) from public, anon, authenticated, service_role;
revoke all on function public.admin_duplicar_producto(uuid) from public, anon, authenticated, service_role;
revoke all on function public.admin_productos_masivo(uuid[], text, numeric, boolean, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.admin_borrar_imagen(uuid, text) from public, anon, authenticated, service_role;
revoke all on function public.admin_borrar_variante(uuid) from public, anon, authenticated, service_role;
grant execute on function public.admin_listar_productos(text, text, uuid, text, integer, integer) to authenticated;
grant execute on function public.admin_obtener_producto(uuid) to authenticated;
grant execute on function public.admin_guardar_producto(jsonb) to authenticated;
grant execute on function public.admin_duplicar_producto(uuid) to authenticated;
grant execute on function public.admin_productos_masivo(uuid[], text, numeric, boolean, jsonb) to authenticated;
grant execute on function public.admin_borrar_imagen(uuid, text) to authenticated;
grant execute on function public.admin_borrar_variante(uuid) to authenticated;
