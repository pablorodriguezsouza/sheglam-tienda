-- =====================================================================
-- SHE GLAM — Esquema base
-- Montos en pesos uruguayos enteros (integer). Ids uuid.
-- =====================================================================

create extension if not exists citext with schema extensions;

-- ---------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------
create type public.estado_producto as enum ('borrador', 'publicado', 'archivado');
create type public.estado_pedido as enum ('pendiente_pago', 'pagado', 'preparando', 'enviado', 'entregado', 'cancelado');
create type public.metodo_pago as enum ('mercadopago', 'transferencia', 'efectivo');
create type public.metodo_envio as enum ('retiro_salinas', 'entrega_montevideo', 'agencia_interior');
create type public.tipo_promo as enum ('n_por_precio', 'porcentaje');
create type public.tipo_cupon as enum ('porcentaje', 'monto_fijo', 'envio_gratis');
create type public.rol as enum ('admin');

-- ---------------------------------------------------------------------
-- Utilidades
-- ---------------------------------------------------------------------
create or replace function public.tocar_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- Slugs: minúsculas, números y guiones simples.
create domain public.slug as text
  check (value ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(value) <= 120);

create domain public.hex_color as text
  check (value ~ '^#[0-9A-Fa-f]{6}$');

-- ---------------------------------------------------------------------
-- Perfiles (rol admin)
-- ---------------------------------------------------------------------
create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  rol public.rol,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------
-- Catálogo
-- ---------------------------------------------------------------------
create table public.categories (
  id uuid primary key default gen_random_uuid(),
  parent_id uuid references public.categories (id) on delete restrict,
  slug public.slug not null,
  nombre text not null check (length(nombre) between 1 and 80),
  descripcion text,
  imagen_path text,
  orden integer not null default 0,
  activa boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint categories_slug_unico unique nulls not distinct (parent_id, slug),
  constraint categories_no_auto_padre check (parent_id is distinct from id)
);
create index categories_parent_idx on public.categories (parent_id);

create table public.size_guides (
  id uuid primary key default gen_random_uuid(),
  category_id uuid not null unique references public.categories (id) on delete cascade,
  titulo text not null,
  tabla jsonb not null default '{"columnas": [], "filas": []}'::jsonb,
  notas_md text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.products (
  id uuid primary key default gen_random_uuid(),
  slug public.slug not null unique,
  nombre text not null check (length(nombre) between 1 and 120),
  descripcion_md text not null default '',
  composicion_md text not null default '',
  cuidados_md text not null default '',
  category_id uuid references public.categories (id) on delete set null,
  etiquetas text[] not null default '{}',
  precio_lista integer not null check (precio_lista > 0),
  precio_anterior integer check (precio_anterior is null or precio_anterior > precio_lista),
  destacado boolean not null default false,
  es_nuevo boolean not null default false,
  estado public.estado_producto not null default 'borrador',
  orden integer not null default 0,
  ventas_count integer not null default 0 check (ventas_count >= 0),
  published_at timestamptz,
  busqueda tsvector,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index products_estado_orden_idx on public.products (estado, orden);
create index products_category_idx on public.products (category_id);
create index products_busqueda_idx on public.products using gin (busqueda);
create index products_etiquetas_idx on public.products using gin (etiquetas);

-- Índice de búsqueda y fecha de publicación (trigger: array_to_string no es immutable).
create or replace function public.products_antes_de_guardar()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.busqueda :=
    setweight(to_tsvector('pg_catalog.spanish', coalesce(new.nombre, '')), 'A') ||
    setweight(to_tsvector('pg_catalog.spanish', replace(array_to_string(new.etiquetas, ' '), '-', ' ')), 'B') ||
    setweight(to_tsvector('pg_catalog.spanish', coalesce(new.descripcion_md, '')), 'C');
  if new.estado = 'publicado' and new.published_at is null then
    new.published_at := now();
  end if;
  return new;
end;
$$;
create trigger products_antes_de_guardar
  before insert or update on public.products
  for each row execute function public.products_antes_de_guardar();

create table public.product_images (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete cascade,
  -- Clave en Storage (sin sufijo de tamaño) o ruta absoluta "/..." para placeholders.
  path text not null,
  alt text not null default '',
  orden integer not null default 0,
  color text,
  ancho integer check (ancho > 0),
  alto integer check (alto > 0),
  created_at timestamptz not null default now()
);
create index product_images_product_idx on public.product_images (product_id, orden);

create table public.product_variants (
  id uuid primary key default gen_random_uuid(),
  product_id uuid not null references public.products (id) on delete cascade,
  talle text not null check (length(talle) between 1 and 10),
  color text not null check (length(color) between 1 and 40),
  color_hex public.hex_color,
  sku text not null unique,
  stock integer not null default 0 check (stock >= 0),
  stock_reservado integer not null default 0 check (stock_reservado >= 0),
  -- Orden de presentación (colores y talles) definido en el generador de variantes.
  orden integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint product_variants_reserva_valida check (stock_reservado <= stock),
  constraint product_variants_unica unique (product_id, talle, color)
);
create index product_variants_product_idx on public.product_variants (product_id);

create table public.product_relations (
  product_id uuid not null references public.products (id) on delete cascade,
  related_id uuid not null references public.products (id) on delete cascade,
  tipo text not null check (tipo in ('completa_el_look', 'tambien_te_puede_gustar')),
  orden integer not null default 0,
  primary key (product_id, related_id, tipo),
  check (product_id <> related_id)
);

create table public.collections (
  id uuid primary key default gen_random_uuid(),
  slug public.slug not null unique,
  nombre text not null,
  descripcion text,
  imagen_path text,
  lanzamiento_at timestamptz,
  mostrar_cuenta_regresiva boolean not null default false,
  activa boolean not null default true,
  orden integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.collection_products (
  collection_id uuid not null references public.collections (id) on delete cascade,
  product_id uuid not null references public.products (id) on delete cascade,
  orden integer not null default 0,
  primary key (collection_id, product_id)
);

-- "Conjuntos": top + calza/short que combinan
create table public.bundles (
  id uuid primary key default gen_random_uuid(),
  slug public.slug not null unique,
  nombre text not null,
  descripcion text,
  imagen_path text,
  activo boolean not null default true,
  orden integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.bundle_items (
  bundle_id uuid not null references public.bundles (id) on delete cascade,
  product_id uuid not null references public.products (id) on delete cascade,
  orden integer not null default 0,
  primary key (bundle_id, product_id)
);

-- ---------------------------------------------------------------------
-- Promos y cupones
-- ---------------------------------------------------------------------
create table public.promotions (
  id uuid primary key default gen_random_uuid(),
  nombre text not null,
  tipo public.tipo_promo not null,
  cantidad integer,
  precio integer,
  porcentaje numeric(5, 2),
  desde timestamptz,
  hasta timestamptz,
  activa boolean not null default true,
  prioridad integer not null default 0,
  -- true: el precio promo es precio de lista y la transferencia descuenta sobre él.
  aplica_descuento_metodo boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint promotions_valida check (
    (tipo = 'n_por_precio' and cantidad >= 2 and precio > 0 and porcentaje is null)
    or (tipo = 'porcentaje' and porcentaje > 0 and porcentaje < 100 and precio is null)
  ),
  constraint promotions_vigencia check (desde is null or hasta is null or desde < hasta)
);

create table public.promotion_targets (
  id uuid primary key default gen_random_uuid(),
  promotion_id uuid not null references public.promotions (id) on delete cascade,
  product_id uuid references public.products (id) on delete cascade,
  category_id uuid references public.categories (id) on delete cascade,
  collection_id uuid references public.collections (id) on delete cascade,
  constraint promotion_targets_uno check (num_nonnulls(product_id, category_id, collection_id) = 1)
);
create index promotion_targets_promo_idx on public.promotion_targets (promotion_id);

create table public.coupons (
  id uuid primary key default gen_random_uuid(),
  codigo extensions.citext not null unique check (codigo ~ '^[A-Za-z0-9_-]{3,30}$'),
  tipo public.tipo_cupon not null,
  valor integer not null default 0,
  minimo_compra integer not null default 0 check (minimo_compra >= 0),
  usos_max integer check (usos_max > 0),
  usos_count integer not null default 0 check (usos_count >= 0),
  desde timestamptz,
  hasta timestamptz,
  activo boolean not null default true,
  combinable_con_promos boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint coupons_valor check (
    (tipo = 'porcentaje' and valor between 1 and 100)
    or (tipo = 'monto_fijo' and valor > 0)
    or (tipo = 'envio_gratis' and valor = 0)
  ),
  constraint coupons_usos check (usos_max is null or usos_count <= usos_max)
);

-- ---------------------------------------------------------------------
-- Pedidos
-- ---------------------------------------------------------------------
create table public.orders (
  id uuid primary key default gen_random_uuid(),
  numero bigint generated always as identity unique,
  email extensions.citext not null,
  nombre text not null,
  telefono text not null,
  cedula text,
  departamento text,
  localidad text,
  direccion text,
  notas_cliente text,
  metodo_envio public.metodo_envio not null,
  agencia text,
  metodo_pago public.metodo_pago not null,
  subtotal integer not null check (subtotal >= 0),
  descuento_promos integer not null default 0 check (descuento_promos >= 0),
  descuento_cupon integer not null default 0 check (descuento_cupon >= 0),
  coupon_id uuid references public.coupons (id) on delete set null,
  descuento_metodo_pago integer not null default 0 check (descuento_metodo_pago >= 0),
  costo_envio integer not null default 0 check (costo_envio >= 0),
  total integer not null check (total >= 0),
  estado public.estado_pedido not null default 'pendiente_pago',
  reserva_vence_at timestamptz,
  mp_preference_id text,
  mp_payment_id text unique,
  comprobante_path text,
  precios_snapshot jsonb not null default '{}'::jsonb,
  token_consulta_hash text,
  notas_admin text,
  paid_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- El total siempre cuadra con sus componentes.
  constraint orders_total_cuadra check (
    total = subtotal - descuento_promos - descuento_cupon - descuento_metodo_pago + costo_envio
  )
);
create index orders_estado_idx on public.orders (estado, created_at desc);
create index orders_email_idx on public.orders (email);
create index orders_reserva_idx on public.orders (reserva_vence_at) where estado = 'pendiente_pago';

create table public.order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders (id) on delete cascade,
  variant_id uuid references public.product_variants (id) on delete set null,
  product_id uuid references public.products (id) on delete set null,
  nombre text not null,
  talle text not null,
  color text not null,
  sku text not null,
  precio_unitario integer not null check (precio_unitario >= 0),
  cantidad integer not null check (cantidad > 0),
  subtotal integer not null,
  constraint order_items_subtotal check (subtotal = precio_unitario * cantidad)
);
create index order_items_order_idx on public.order_items (order_id);

create table public.order_events (
  id bigint generated always as identity primary key,
  order_id uuid not null references public.orders (id) on delete cascade,
  estado public.estado_pedido not null,
  nota text,
  actor text not null check (actor in ('sistema', 'admin', 'mp', 'cliente')),
  created_at timestamptz not null default now()
);
create index order_events_order_idx on public.order_events (order_id, created_at);

-- Idempotencia del webhook de Mercado Pago
create table public.mp_events (
  id uuid primary key default gen_random_uuid(),
  mp_payment_id text not null,
  status text not null,
  payload jsonb not null default '{}'::jsonb,
  procesado_at timestamptz,
  created_at timestamptz not null default now(),
  constraint mp_events_unico unique (mp_payment_id, status)
);

-- ---------------------------------------------------------------------
-- Configuración (fila única)
-- ---------------------------------------------------------------------
create table public.settings (
  id smallint primary key default 1 check (id = 1),
  mp_comision_pct numeric(5, 2) not null default 5.99 check (mp_comision_pct between 0 and 50),
  mp_cuotas_sin_interes_pct numeric(5, 2) not null default 2.49 check (mp_cuotas_sin_interes_pct between 0 and 50),
  iva_pct numeric(5, 2) not null default 22 check (iva_pct between 0 and 50),
  cuotas_sin_interes_max smallint not null default 6 check (cuotas_sin_interes_max in (1, 3, 6, 9, 12)),
  descuento_transferencia_pct_override numeric(5, 2) check (descuento_transferencia_pct_override between 0 and 50),
  descuento_efectivo_pct numeric(5, 2) check (descuento_efectivo_pct between 0 and 50),
  datos_bancarios jsonb not null default '{}'::jsonb,
  whatsapp text,
  envios jsonb not null default '{}'::jsonb,
  envio_gratis_umbral integer check (envio_gratis_umbral > 0),
  horas_reserva_transferencia integer not null default 48 check (horas_reserva_transferencia between 1 and 168),
  stock_bajo_umbral integer not null default 3 check (stock_bajo_umbral >= 0),
  efectivo_metodos_envio public.metodo_envio[] not null default '{retiro_salinas,entrega_montevideo}',
  updated_at timestamptz not null default now()
);
insert into public.settings (id) values (1);

-- ---------------------------------------------------------------------
-- Contenido editable
-- ---------------------------------------------------------------------
create table public.banners (
  id uuid primary key default gen_random_uuid(),
  ubicacion text not null check (ubicacion in ('hero', 'secundario', 'promo')),
  imagen_desktop text,
  imagen_mobile text,
  video_url text,
  titulo text,
  subtitulo text,
  cta_texto text,
  cta_url text,
  desde timestamptz,
  hasta timestamptz,
  activo boolean not null default true,
  orden integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.announcements (
  id uuid primary key default gen_random_uuid(),
  texto text not null check (length(texto) between 1 and 140),
  url text,
  desde timestamptz,
  hasta timestamptz,
  activo boolean not null default true,
  orden integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.looks (
  id uuid primary key default gen_random_uuid(),
  imagen_path text not null,
  titulo text,
  activo boolean not null default true,
  orden integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.look_hotspots (
  look_id uuid not null references public.looks (id) on delete cascade,
  product_id uuid not null references public.products (id) on delete cascade,
  x_pct numeric(5, 2) not null check (x_pct between 0 and 100),
  y_pct numeric(5, 2) not null check (y_pct between 0 and 100),
  primary key (look_id, product_id)
);

create table public.instagram_posts (
  id uuid primary key default gen_random_uuid(),
  imagen_path text not null,
  url text,
  orden integer not null default 0,
  created_at timestamptz not null default now()
);

create table public.customer_photos (
  id uuid primary key default gen_random_uuid(),
  imagen_path text not null,
  product_id uuid references public.products (id) on delete set null,
  activo boolean not null default true,
  orden integer not null default 0,
  created_at timestamptz not null default now()
);

create table public.newsletter_subscribers (
  id uuid primary key default gen_random_uuid(),
  email extensions.citext not null unique,
  consentimiento_at timestamptz not null default now(),
  baja_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.stock_alerts (
  id uuid primary key default gen_random_uuid(),
  variant_id uuid not null references public.product_variants (id) on delete cascade,
  email extensions.citext not null,
  notificado_at timestamptz,
  created_at timestamptz not null default now(),
  constraint stock_alerts_unica unique (variant_id, email)
);

create table public.rate_limits (
  clave text not null,
  ventana_inicio timestamptz not null,
  contador integer not null default 0,
  primary key (clave, ventana_inicio)
);

-- ---------------------------------------------------------------------
-- Triggers updated_at
-- ---------------------------------------------------------------------
do $$
declare
  t text;
begin
  foreach t in array array[
    'categories', 'size_guides', 'products', 'product_variants', 'collections', 'bundles',
    'promotions', 'coupons', 'orders', 'settings', 'banners', 'announcements', 'looks'
  ]
  loop
    execute format(
      'create trigger %I before update on public.%I for each row execute function public.tocar_updated_at()',
      t || '_updated_at', t
    );
  end loop;
end;
$$;
