-- =====================================================================
-- SHE GLAM — Pedidos: datos para el checkout, creación con reserva de stock,
-- liberación/expiración/reactivación de reservas, pago manual, consulta de la
-- clienta, comprobantes, cupones y rate limiting.
--
-- Todas las funciones son SECURITY DEFINER con search_path vacío y SOLO las
-- ejecuta service_role (el servidor, después de validar con Zod y recalcular
-- los totales en TypeScript). anon y authenticated no pueden llamarlas.
--
-- Orden de bloqueo (para no generar deadlocks entre funciones):
--   advisory locks (clave de idempotencia → conexión individual de la IP, en orden de clave; 'sg-email'
--   global en registrar_email_pedido)
--   → orders → product_variants (por id) → products / coupons
--   → bytes_comprobantes (registrar_comprobante: después del pedido)
--   avisos_admin → emails_dia (la cuota diaria de emails es siempre lo último que se bloquea)
-- crear_pedido no bloquea filas de orders (el pedido todavía no existe): usa
-- advisory locks para la idempotencia y el límite de pendientes, y después
-- variantes → cupón. Las tareas por lote (expirar_reservas) bloquean TODAS las
-- variantes del lote en orden de id antes de liberar, o procesan un pedido por
-- transacción (expirar_reservas_proc, la que corre pg_cron).
--
-- Topes (se validan también con Zod en src/lib/checkout/contrato.ts; los de IP
-- salen de src/lib/checkout/limites.ts → NIVELES_IP):
--   10 unidades por variante, 20 por pedido, sin variantes repetidas;
--   pedidos esperando el pago (sin comprobante y con la reserva vigente) por conexión:
--     * nivel más específico (IPv6 /64: 4 · IPv4 /32: 10, alto por CGNAT) → RECHAZA; ahí cuentan además
--       TODOS los pendientes con la reserva vigente (con o sin comprobante) con un tope aparte (8 · 20):
--       un comprobante falso no saca al pedido de la cuenta;
--     * niveles amplios (IPv6 /56: 8, /48: 16 · IPv4 /24: 20; y TODOS sus pendientes, con o sin
--       comprobante, contra 2× ese tope: 16, 32 · 40) → NO rechaza (redes compartidas): un PDF falso no
--       esquiva la marca. El pedido sale con reserva corta (settings.horas_reserva_red_compartida) y un evento
--       'revisar: muchos pendientes desde la misma red' para la admin.
--   El email y el teléfono NO rechazan: con 3+ pendientes del mismo contacto el pedido se crea con
--   reserva corta (settings.horas_reserva_revisar_contacto) y un evento 'revisar: …' para la admin.
--
-- Plazos de reserva (settings, editables desde el panel en la fase 5):
--   transferencia: horas_reserva_transferencia_inicial (12 h) al crear el pedido; al subir el PRIMER
--   comprobante, horas_reserva_con_comprobante (48 h) desde la subida (nunca acorta una vigente; las
--   subidas siguientes no la tocan; techo: created_at + inicial + con comprobante);
--   efectivo: horas_reserva_efectivo (72 h). Tope opcional por variante:
--   tope_reserva_pendientes_pct (NULL = sin tope; cuenta TODOS los pendientes con la reserva vigente).
--
-- DEPLOY: esta migración y el código de la fase 3 van JUNTOS (o primero la migración con el sitio en
-- mantenimiento): renombra settings.horas_reserva_transferencia y cambia la forma de
-- obtener_config_publica() (que lee el catálogo público), así que el código viejo no anda con la base
-- nueva ni al revés. Ver README → Pedidos → Deploy.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Email normalizado (tope de emails por destinatario y señal "revisar contacto"): minúsculas, sin
-- "+etiqueta" y, en gmail.com / googlemail.com, sin puntos y googlemail → gmail. Así
-- Ana.Perez+promo@GoogleMail.com y anaperez@gmail.com son el mismo destinatario.
-- (Va antes de las tablas: la usa la columna generada orders.email_normalizado.)
-- ---------------------------------------------------------------------
create or replace function public.normalizar_email(p_email text)
returns text
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_email text := lower(trim(coalesce(p_email, '')));
  -- Posición de la ÚLTIMA @ (el dominio es lo que viene después).
  v_arroba integer := length(v_email) - strpos(reverse(v_email), '@') + 1;
  v_local text;
  v_dominio text;
begin
  if strpos(v_email, '@') = 0 then
    return v_email;
  end if;
  v_local := left(v_email, v_arroba - 1);
  v_dominio := substr(v_email, v_arroba + 1);
  -- "ana+promo" → "ana" (si quedara vacío, "+ana@…", se deja como estaba).
  v_local := coalesce(nullif(split_part(v_local, '+', 1), ''), v_local);
  if v_dominio = 'googlemail.com' then
    v_dominio := 'gmail.com';
  end if;
  if v_dominio = 'gmail.com' then
    v_local := replace(v_local, '.', '');
  end if;
  return v_local || '@' || v_dominio;
end;
$$;

-- ---------------------------------------------------------------------
-- Cambios sobre tablas de 20261115000001_esquema.sql (ya aplicada)
-- ---------------------------------------------------------------------
alter table public.orders
  -- HMAC (hex) de la clave de idempotencia que manda el navegador: un reintento no crea otro pedido.
  add column clave_idempotencia_hash text,
  -- SHA-256 (hex) de la solicitud normalizada: misma clave con OTRO contenido → conflicto.
  add column solicitud_hash text,
  -- HMAC (hex) de la IP en cada nivel (IPv6 /64, /56, /48; IPv4 /32, /24), del más específico al
  -- menos. Solo para el límite de pedidos pendientes por conexión.
  add column ip_hashes text[] not null default '{}',
  -- Comprobantes subidos por la clienta (paths en el bucket privado, en orden; máx. 3). Se conservan
  -- todos: el vigente es el último (= comprobante_path).
  add column comprobantes text[] not null default '{}',
  -- Cuándo lo canceló expirar_reservas (solo esos se pueden reactivar por pago tardío).
  add column vencido_at timestamptz,
  -- Cuándo se mandó el email "Recibimos tu pedido" (tope de 1 por destinatario cada 10 minutos).
  add column email_enviado_at timestamptz,
  -- Cuándo lo canceló la clienta desde su link: durante 24 h sigue contando para el tope de pendientes
  -- de su conexión (/64 o /32), así cancelar no "libera lugar" para crear más pedidos (y mandar más emails).
  add column cancelado_por_cliente_at timestamptz,
  -- normalizar_email(email): clave del tope de emails por destinatario y de la señal "revisar contacto".
  add column email_normalizado text generated always as (public.normalizar_email(email::text)) stored,
  -- Creado con muchos pendientes del mismo contacto o desde la misma red amplia (también hay un evento
  -- 'revisar: …'). Queda marcado aunque después suba el comprobante (que igual le extiende la reserva):
  -- la admin verifica el pago antes de prepararlo. Lo lee el panel (fase 5) y el aviso de comprobante.
  add column para_revisar boolean not null default false;

alter table public.orders
  add constraint orders_clave_idempotencia_unica unique (clave_idempotencia_hash),
  add constraint orders_hashes_formato check (
    (clave_idempotencia_hash is null or clave_idempotencia_hash ~ '^[0-9a-f]{64}$')
    and (solicitud_hash is null or solicitud_hash ~ '^[0-9a-f]{64}$')
    and cardinality(ip_hashes) <= 3
    and array_to_string(ip_hashes, ',') ~ '^([0-9a-f]{64}(,|$))*$'
  ),
  add constraint orders_comprobantes_max check (cardinality(comprobantes) <= 3);

-- Conteo de pedidos pendientes por IP / email / teléfono / cupón (crear_pedido y cupones). Todos los
-- conteos filtran además reserva_vence_at > now(): si pg_cron no corrió, una reserva vencida no cuenta.
-- (Por IP se cuentan los pendientes sin comprobante y, en la conexión individual, todos: un solo índice.)
create index orders_pendientes_ip_idx on public.orders using gin (ip_hashes) where estado = 'pendiente_pago';
create index orders_cancelados_cliente_ip_idx on public.orders using gin (ip_hashes) where cancelado_por_cliente_at is not null;
create index orders_pendientes_email_idx on public.orders (email_normalizado) where estado = 'pendiente_pago';
create index orders_pendientes_telefono_idx on public.orders (telefono) where estado = 'pendiente_pago';
create index orders_pendientes_cupon_idx on public.orders (coupon_id) where estado = 'pendiente_pago' and coupon_id is not null;
-- Presupuesto de emails de confirmación (registrar_email_pedido): por destinatario, por conexión y global.
create index orders_email_enviado_idx on public.orders (email_normalizado, email_enviado_at) where email_enviado_at is not null;
create index orders_email_enviado_ip_idx on public.orders ((ip_hashes[1]), email_enviado_at) where email_enviado_at is not null;
create index orders_email_enviado_at_idx on public.orders (email_enviado_at) where email_enviado_at is not null;

-- rate_limits: la limpieza de ventanas viejas la hace limpiar_rate_limits() (pg_cron), por fecha.
create index rate_limits_ventana_idx on public.rate_limits (ventana_inicio);

-- Bytes de comprobantes REGISTRADOS por conexión individual (HMAC del /64 o /32) y por día de Montevideo:
-- los suma registrar_comprobante (bajo el lock del pedido) y los mira consultar_bytes_comprobante antes de
-- subir. Lo viejo lo borra limpiar_rate_limits().
create table public.bytes_comprobantes (
  clave text not null check (clave ~ '^[a-z0-9-]{1,60}:[0-9a-f]{32}$'),
  dia date not null,
  bytes bigint not null default 0 check (bytes >= 0),
  primary key (clave, dia)
);

-- Avisos por email a la admin (registrar_aviso_admin): una fila por tipo con las fechas de los enviados en
-- la última hora (ventana deslizante exacta, como mucho p_max_hora fechas), cuántos se omitieron desde el
-- último que salió y los números de pedido de los omitidos (como mucho 50, sin repetir): van listados en el
-- próximo (así un aviso real tapado por muchos falsos no se pierde).
create table public.avisos_admin (
  tipo text primary key check (tipo ~ '^[a-z][a-z0-9-]{1,40}$'),
  enviados timestamptz[] not null default '{}' check (cardinality(enviados) <= 100),
  omitidos integer not null default 0 check (omitidos >= 0),
  omitidos_numeros bigint[] not null default '{}' check (cardinality(omitidos_numeros) <= 50)
);

-- Cuota diaria de emails de la tienda, por día UTC: settings.max_emails_dia (el plan gratis de Resend manda
-- 100 por día) para confirmaciones y avisos de comprobante (`enviados`); las alertas críticas a la admin van
-- aparte (`criticos`, hasta c_reserva_criticos) y no gastan la cuota normal. La lleva reservar_email_dia.
create table public.emails_dia (
  dia date primary key,
  enviados integer not null default 0 check (enviados >= 0),
  criticos integer not null default 0 check (criticos >= 0),
  -- Ya salió (hoy) la alerta del 80 %: es UNA por día.
  alerta_enviada boolean not null default false
);

-- Solo service role (por las funciones de abajo): ni anon ni authenticated, y RLS sin políticas.
alter table public.bytes_comprobantes enable row level security;
alter table public.avisos_admin enable row level security;
alter table public.emails_dia enable row level security;
revoke all on public.bytes_comprobantes, public.avisos_admin, public.emails_dia from public, anon, authenticated;

-- Plazos de reserva y tope por variante: TODO en settings (el panel de la fase 5 los edita sin tocar código).
--   horas_reserva_transferencia_inicial  al crear un pedido por transferencia (antes horas_reserva_transferencia, 48 h)
--   horas_reserva_con_comprobante        al subir el PRIMER comprobante, contadas desde la subida (nunca acorta una
--                                        vigente; las siguientes subidas no la tocan; nunca pasa de
--                                        created_at + horas_reserva_transferencia_inicial + horas_reserva_con_comprobante)
--   horas_reserva_efectivo               pago en efectivo (al retirar o contra entrega)
--   horas_reserva_red_compartida         muchos pendientes desde la misma red amplia (/56, /48, /24): no se rechaza
--   horas_reserva_revisar_contacto       3+ pendientes con el mismo email o teléfono: no se rechaza
--   tope_reserva_pendientes_pct          % del stock de una variante que pueden retener los pedidos pendientes con
--                                        la reserva vigente, CON o SIN comprobante (un comprobante falso no lo
--                                        esquiva; mínimo 1 unidad). NULL = sin tope (lo que decidió la dueña).
--   email_avisos_admin                   a quién avisar por email de cada comprobante subido y de las alertas
--                                        (fuerza bruta de cupones, presupuesto de emails). NULL = no se avisa.
--   max_emails_dia                       cuota diaria de los emails de la tienda (confirmaciones y avisos; las
--                                        alertas van aparte, hasta 10 por día). 90 de fábrica: el plan gratis de
--                                        Resend manda 100 por día; con un plan mayor, subirlo. Al 80 %, UNA alerta
--                                        a la admin; al llegar, solo salen las alertas y el resto se omite con un log.
-- Cada plazo especial es un máximo: si el plazo normal es más corto, queda el normal.
alter table public.settings rename column horas_reserva_transferencia to horas_reserva_transferencia_inicial;
alter table public.settings rename constraint settings_horas_reserva_transferencia_check
  to settings_horas_reserva_transferencia_inicial_check;
alter table public.settings alter column horas_reserva_transferencia_inicial set default 12;
-- El valor de fábrica anterior (48 h) pasa al nuevo de fábrica (12 h); uno elegido a mano se respeta.
update public.settings set horas_reserva_transferencia_inicial = 12 where id = 1 and horas_reserva_transferencia_inicial = 48;
alter table public.settings
  add column horas_reserva_con_comprobante integer not null default 48
    check (horas_reserva_con_comprobante between 1 and 168),
  add column horas_reserva_efectivo integer not null default 72
    check (horas_reserva_efectivo between 1 and 168),
  add column horas_reserva_red_compartida integer not null default 6
    check (horas_reserva_red_compartida between 1 and 168),
  add column horas_reserva_revisar_contacto integer not null default 12
    check (horas_reserva_revisar_contacto between 1 and 168),
  add column tope_reserva_pendientes_pct numeric(5, 2)
    check (tope_reserva_pendientes_pct between 1 and 100),
  add column email_avisos_admin text
    check (email_avisos_admin ~ '^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$' and length(email_avisos_admin) <= 254),
  add column max_emails_dia integer not null default 90
    check (max_emails_dia between 1 and 10000);

-- usos_count ahora cuenta solo pedidos PAGADOS (lo suma marcar_pagado). La disponibilidad se calcula como
-- usos_count + pendientes < usos_max. Un pago real nunca puede fallar por este CHECK (p. ej. si la admin
-- baja usos_max después de vender, o reactiva un pedido vencido), así que se quita.
alter table public.coupons drop constraint coupons_usos;

-- ---------------------------------------------------------------------
-- Helpers internos (no se exponen por la API)
-- ---------------------------------------------------------------------

-- Categoría del producto + ancestras ACTIVAS (igual que rutaDeCategoria sobre el catálogo público:
-- la cadena se corta en la primera categoría inactiva).
create or replace function public.categorias_con_ancestras(p_category_id uuid)
returns uuid[]
language sql
stable
security definer
set search_path = ''
as $$
  with recursive ruta as (
    select c.id, c.parent_id, 1 as nivel
    from public.categories c
    where c.id = p_category_id and c.activa
    union all
    select c.id, c.parent_id, r.nivel + 1
    from public.categories c
    join ruta r on c.id = r.parent_id
    where c.activa and r.nivel < 20 -- corta ciclos accidentales
  )
  select coalesce(array_agg(id order by nivel), '{}'::uuid[]) from ruta;
$$;

-- ¿Se puede usar el cupón ahora? Activo, vigente y con lugar: usos_count (pagados) + pedidos pendientes
-- con la reserva vigente que lo usan < usos_max (una reserva vencida que pg_cron todavía no canceló no
-- ocupa lugar). Un registro vacío (cupón inexistente) da false.
create or replace function public.cupon_disponible(p_cupon public.coupons)
returns boolean
language sql
stable
set search_path = ''
as $$
  select p_cupon.id is not null
    and p_cupon.activo
    and public.vigente(p_cupon.desde, p_cupon.hasta)
    and (
      p_cupon.usos_max is null
      or p_cupon.usos_count + (
        select count(*) from public.orders o
        where o.coupon_id = p_cupon.id and o.estado = 'pendiente_pago' and o.reserva_vence_at > now()
      ) < p_cupon.usos_max
    );
$$;

-- Motivo por el que un cupón no se puede usar ahora, o null si se puede. Es SIEMPRE el mismo texto
-- (inexistente, inactivo, todavía no vigente, vencido o agotado): no revela si el código existe.
-- El único mensaje distinto es el de compra mínima, que calcula calcularTotales con un cupón vigente.
create or replace function public.motivo_cupon(p_cupon public.coupons)
returns text
language sql
stable
set search_path = ''
as $$
  select case when not public.cupon_disponible(p_cupon) then 'Ese cupón no es válido o ya no está disponible' end;
$$;

-- Forma CuponTotales (src/lib/checkout/contrato.ts).
create or replace function public.cupon_json(p_cupon public.coupons)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'codigo', p_cupon.codigo::text,
    'tipo', p_cupon.tipo,
    'valor', p_cupon.valor,
    'minimo_compra', p_cupon.minimo_compra,
    'combinable_con_promos', p_cupon.combinable_con_promos
  );
$$;

-- 'SG-000123' (sin truncar números de más de 6 cifras).
create or replace function public.formato_numero_pedido(p_numero bigint)
returns text
language sql
immutable
set search_path = ''
as $$
  select 'SG-' || lpad(p_numero::text, greatest(6, length(p_numero::text)), '0');
$$;

-- Horas de reserva al crear (o reactivar) un pedido según el método de pago. La transferencia arranca con
-- el plazo inicial; al subir el comprobante registrar_comprobante lo extiende (horas_reserva_con_comprobante).
create or replace function public.horas_reserva(p_metodo public.metodo_pago)
returns integer
language sql
stable
set search_path = ''
as $$
  select case when p_metodo = 'efectivo' then s.horas_reserva_efectivo else s.horas_reserva_transferencia_inicial end
  from public.settings s
  where s.id = 1;
$$;

-- ---------------------------------------------------------------------
-- datos_checkout: todo lo que el servidor necesita para recalcular, leído
-- FRESCO de la base (nunca del cache del catálogo).
-- ---------------------------------------------------------------------
create or replace function public.datos_checkout(p_variantes uuid[], p_cupon text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_settings public.settings;
  v_cupon public.coupons;
  v_cupon_json jsonb := null;
  v_motivo text := null;
  v_codigo text := nullif(trim(coalesce(p_cupon, '')), '');
begin
  if p_variantes is null or cardinality(p_variantes) > 100 then
    raise exception 'datos_checkout: lista de variantes inválida' using errcode = '22023';
  end if;

  select * into strict v_settings from public.settings where id = 1;

  if v_codigo is not null then
    -- Si no existe, v_cupon queda vacío y motivo_cupon da el mismo mensaje que para uno vencido.
    select * into v_cupon from public.coupons c where lower(c.codigo::text) = lower(v_codigo);
    v_motivo := public.motivo_cupon(v_cupon);
    if v_motivo is null then
      v_cupon_json := public.cupon_json(v_cupon);
    end if;
  end if;

  return jsonb_build_object(
    'variantes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'varianteId', v.id,
        'productoId', p.id,
        'nombre', p.nombre,
        'talle', v.talle,
        'color', v.color,
        'sku', v.sku,
        'precioLista', p.precio_lista,
        'disponible', greatest(v.stock - v.stock_reservado, 0),
        'publicado', p.estado = 'publicado',
        'categoriaIds', to_jsonb(public.categorias_con_ancestras(p.category_id)),
        'coleccionIds', coalesce((
          select jsonb_agg(cp.collection_id order by cp.collection_id)
          from public.collection_products cp
          join public.collections col on col.id = cp.collection_id
          where cp.product_id = p.id and col.activa
        ), '[]'::jsonb)
      ) order by v.id)
      from public.product_variants v
      join public.products p on p.id = v.product_id
      where v.id = any (p_variantes)
    ), '[]'::jsonb),

    'promos', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', pr.id, 'nombre', pr.nombre, 'tipo', pr.tipo, 'cantidad', pr.cantidad, 'precio', pr.precio,
        'porcentaje', pr.porcentaje, 'prioridad', pr.prioridad,
        'aplica_descuento_metodo', pr.aplica_descuento_metodo,
        'productos', coalesce((select jsonb_agg(t.product_id order by t.product_id) from public.promotion_targets t
                               where t.promotion_id = pr.id and t.product_id is not null), '[]'::jsonb),
        'categorias', coalesce((select jsonb_agg(t.category_id order by t.category_id) from public.promotion_targets t
                                where t.promotion_id = pr.id and t.category_id is not null), '[]'::jsonb),
        'colecciones', coalesce((select jsonb_agg(t.collection_id order by t.collection_id) from public.promotion_targets t
                                 where t.promotion_id = pr.id and t.collection_id is not null), '[]'::jsonb)
      ) order by pr.prioridad desc, pr.id)
      from public.promotions pr
      where pr.activa and public.vigente(pr.desde, pr.hasta)
    ), '[]'::jsonb),

    'cupon', v_cupon_json,
    'cupon_motivo', v_motivo,

    'config', jsonb_build_object(
      'mp_comision_pct', v_settings.mp_comision_pct,
      'mp_cuotas_sin_interes_pct', v_settings.mp_cuotas_sin_interes_pct,
      'iva_pct', v_settings.iva_pct,
      'cuotas_sin_interes_max', v_settings.cuotas_sin_interes_max,
      'descuento_transferencia_pct_override', v_settings.descuento_transferencia_pct_override,
      'descuento_efectivo_pct', v_settings.descuento_efectivo_pct
    ),
    'envios', v_settings.envios,
    'envio_gratis_umbral', v_settings.envio_gratis_umbral,
    'horas_reserva_transferencia_inicial', v_settings.horas_reserva_transferencia_inicial,
    'horas_reserva_con_comprobante', v_settings.horas_reserva_con_comprobante,
    'horas_reserva_efectivo', v_settings.horas_reserva_efectivo,
    'efectivo_metodos_envio', to_jsonb(v_settings.efectivo_metodos_envio),
    'whatsapp', v_settings.whatsapp
  );
end;
$$;

-- ---------------------------------------------------------------------
-- pedido_idempotente: el pedido que ya se creó con esta clave de idempotencia (HMAC hex), o null.
-- El servidor lo consulta ANTES de recalcular: un reintento de un pedido que ya reservó la última
-- unidad tiene que devolver ese pedido, no un error de stock.
-- ---------------------------------------------------------------------
create or replace function public.pedido_idempotente(p_clave_hash text)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'id', o.id,
    'numero', o.numero,
    'solicitud_hash', o.solicitud_hash,
    'total', o.total,
    'metodo_pago', o.metodo_pago
  )
  from public.orders o
  where p_clave_hash ~ '^[0-9a-f]{64}$'
    and o.clave_idempotencia_hash = p_clave_hash;
$$;

-- ---------------------------------------------------------------------
-- crear_pedido: en UNA transacción bloquea, revalida, reserva e inserta.
--
-- p_pedido: { email, nombre, telefono, cedula, departamento, localidad, direccion, notas_cliente,
--             metodo_envio, agencia, metodo_pago, subtotal, descuento_promos, descuento_cupon,
--             descuento_metodo_pago, costo_envio, total, cupon_codigo, cupon (CuponTotales usado
--             para calcular), precios_snapshot, token_consulta_hash (sha-256 hex),
--             clave_idempotencia_hash, solicitud_hash (hex de 64),
--             ip_niveles: [{ hash (HMAC hex de 64 de un nivel de la IP), max (pendientes sin comprobante),
--             rechaza (boolean), max_total (tope de TODOS los pendientes, con o sin comprobante, >= max) }]
--             del nivel más específico al menos (1 a 3: siempre hay al menos la conexión individual) }
-- p_items:  [{ variante_id, cantidad, precio_unitario (= precio_lista que usó el servidor) }]
--
-- Pedidos pendientes por nivel de IP: cuentan los pendiente_pago SIN comprobante y con la reserva vigente
-- (reserva_vence_at > now()). Al llegar a `max`:
--   rechaza = true  (conexión individual: IPv6 /64, IPv4 /32) → { error: 'pendientes', motivo: 'ip' }. Ahí
--                   cuentan también los que la clienta canceló desde su link en las últimas 24 h. Y además
--                   TODOS los pendientes con la reserva vigente (con o sin comprobante, más esos cancelados)
--                   contra `max_total` → { error: 'pendientes', motivo: 'ip_total' }: subir un comprobante
--                   (aunque sea falso) no "libera lugar" en la conexión.
--   rechaza = false (red compartida: /56, /48, /24) → el pedido se crea igual, con reserva de
--                   settings.horas_reserva_red_compartida (o la normal si es menor) y un evento para revisar.
--                   También si TODOS los pendientes vigentes de esa red (con o sin comprobante; sin los
--                   cancelados) llegan a `max_total`: si no, subir PDFs falsos esquivaba la marca.
--
-- Respuestas:
--   { ok: true, id, numero, total, repetido, revisar, red_compartida }
--       repetido: la clave ya tenía este mismo pedido;
--       revisar: el email o el teléfono ya tenían 3+ pendientes → reserva corta y evento para la admin;
--       red_compartida: muchos pendientes desde la misma red amplia → reserva corta y evento para la admin
--       (con cualquiera de los dos queda orders.para_revisar)
--   { ok: false, error: 'idempotencia' }                                       -- misma clave, OTRA solicitud
--   { ok: false, error: 'pendientes', motivo: 'ip' | 'ip_total', nivel }       -- demasiados pendientes en la conexión
--   { ok: false, error: 'stock',  variantes: [{ varianteId, disponible }] }   -- no alcanza / no existe / no publicado
--   { ok: false, error: 'stock',  variantes, motivo: 'reservado_pendientes' }
--                                    -- tope_reserva_pendientes_pct: el talle está retenido por pedidos sin pagar
--   { ok: false, error: 'precio', variantes: [{ varianteId, precioLista }] }  -- cambió un precio o el cupón: recalcular
--   { ok: false, error: 'cupon',  motivo }                                     -- cupón agotado / vencido en el medio
-- Las respuestas ok:false se devuelven ANTES de escribir nada (devolver no hace rollback).
-- Datos mal formados (ítems repetidos, topes superados, hashes inválidos) o totales que no cuadran
-- → excepción (rollback de todo). El servidor ya los rechaza antes con Zod: esto es defensa en profundidad.
-- ---------------------------------------------------------------------
create or replace function public.crear_pedido(p_pedido jsonb, p_items jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_max_por_variante constant integer := 10;
  c_max_por_pedido constant integer := 20;
  -- Señales (no rechazan): pendientes del mismo email o teléfono, y de la misma red amplia
  -- (src/lib/checkout/limites.ts: UMBRAL_REVISAR_CONTACTO, NOTA_REVISAR_CONTACTO, NOTA_REVISAR_RED).
  c_umbral_revisar constant integer := 3;
  c_nota_revisar constant text := 'revisar: muchos pendientes con este contacto';
  c_nota_red constant text := 'revisar: muchos pendientes desde la misma red';
  c_hex64 constant text := '^[0-9a-f]{64}$';

  v_settings public.settings;
  v_clave text := p_pedido ->> 'clave_idempotencia_hash';
  v_solicitud text := p_pedido ->> 'solicitud_hash';
  v_niveles jsonb := p_pedido -> 'ip_niveles';
  v_ip_hashes text[];
  v_email text := lower(trim(coalesce(p_pedido ->> 'email', '')));
  v_telefono text := trim(coalesce(p_pedido ->> 'telefono', ''));
  v_revisar boolean;
  v_red_compartida boolean := false;
  v_pendientes bigint;
  v_cancelados bigint;
  v_todos bigint;
  v_horas integer;
  v_existente public.orders;
  v_lock bigint;
  v_tope jsonb;
  n record;

  v_items jsonb;
  v_ids uuid[];
  v_validos boolean;
  v_lineas integer;
  v_distintas integer;
  v_unidades bigint;
  v_stock jsonb := '[]'::jsonb;
  v_precio jsonb := '[]'::jsonb;
  v_subtotal bigint;
  v_codigo text := nullif(trim(coalesce(p_pedido ->> 'cupon_codigo', '')), '');
  v_cupon public.coupons;
  v_motivo text;
  v_metodo_pago public.metodo_pago;
  v_order_id uuid;
  v_numero bigint;
  r record;
begin
  -- 0) Forma general.
  if jsonb_typeof(p_pedido) is distinct from 'object' then
    raise exception 'crear_pedido: pedido inválido' using errcode = '22023';
  end if;
  -- (CASE y no OR: SQL no garantiza el orden de evaluación y jsonb_array_length falla si no es array)
  if (case when jsonb_typeof(p_items) = 'array' then jsonb_array_length(p_items) not between 1 and c_max_por_pedido else true end) then
    raise exception 'crear_pedido: ítems inválidos' using errcode = '22023';
  end if;
  if coalesce(p_pedido ->> 'token_consulta_hash', '') !~ c_hex64 then
    raise exception 'crear_pedido: token_consulta_hash inválido' using errcode = '22023';
  end if;
  if coalesce(v_clave, '') !~ c_hex64 or coalesce(v_solicitud, '') !~ c_hex64 then
    raise exception 'crear_pedido: clave de idempotencia inválida' using errcode = '22023';
  end if;
  -- Niveles de la IP: array de 1 a 3 { hash hex64, max 1..100, rechaza boolean, max_total max..200 }, sin
  -- hashes repetidos (max_total en TODOS los niveles: también las redes amplias miran todos sus pendientes).
  -- Siempre hay al menos uno (la conexión individual): un pedido sin IP no se puede limitar.
  -- (CASE y no OR: SQL no garantiza el orden de evaluación y el cast falla si max no es un número)
  if (case when jsonb_typeof(v_niveles) = 'array' then jsonb_array_length(v_niveles) not between 1 and 3 else true end) then
    raise exception 'crear_pedido: ip_niveles inválido' using errcode = '22023';
  end if;
  if exists (
       select 1 from jsonb_array_elements(v_niveles) as e
       where case
               when jsonb_typeof(e) = 'object' and jsonb_typeof(e -> 'max') = 'number'
                    and jsonb_typeof(e -> 'rechaza') = 'boolean'
                    and jsonb_typeof(e -> 'max_total') = 'number'
                 then coalesce(e ->> 'hash', '') !~ c_hex64
                      or (e ->> 'max')::numeric not between 1 and 100
                      or (e ->> 'max')::numeric <> floor((e ->> 'max')::numeric)
                      or (e ->> 'max_total')::numeric not between (e ->> 'max')::numeric and 200
                      or (e ->> 'max_total')::numeric <> floor((e ->> 'max_total')::numeric)
               else true
             end
     )
     or (select count(distinct e ->> 'hash') from jsonb_array_elements(v_niveles) as e) <> jsonb_array_length(v_niveles)
  then
    raise exception 'crear_pedido: ip_niveles inválido' using errcode = '22023';
  end if;
  select coalesce(array_agg(e ->> 'hash' order by i), '{}') into v_ip_hashes
  from jsonb_array_elements(v_niveles) with ordinality as x (e, i);
  if v_email = '' or v_telefono = '' then
    raise exception 'crear_pedido: faltan email o teléfono' using errcode = '22023';
  end if;
  v_metodo_pago := (p_pedido ->> 'metodo_pago')::public.metodo_pago;
  select * into strict v_settings from public.settings where id = 1;

  -- 1) Idempotencia. El advisory lock serializa dos reintentos simultáneos con la misma clave: el
  --    segundo espera a que el primero termine y ve su pedido (READ COMMITTED: cada sentencia ve lo
  --    que ya se confirmó).
  perform pg_advisory_xact_lock(hashtextextended('sg-idempotencia:' || v_clave, 0));
  select * into v_existente from public.orders o where o.clave_idempotencia_hash = v_clave;
  if found then
    if v_existente.solicitud_hash is distinct from v_solicitud then
      return jsonb_build_object('ok', false, 'error', 'idempotencia');
    end if;
    return jsonb_build_object(
      'ok', true, 'id', v_existente.id, 'numero', v_existente.numero, 'total', v_existente.total,
      'repetido', true, 'revisar', false, 'red_compartida', false
    );
  end if;

  -- 2) Ítems: sin variantes repetidas, 1..10 unidades por variante y hasta 20 por pedido.
  select
    jsonb_agg(jsonb_build_object('variante_id', x.variante_id, 'cantidad', x.cantidad, 'precio', x.precio)
              order by x.variante_id),
    array_agg(x.variante_id order by x.variante_id),
    bool_and(x.variante_id is not null
             and x.cantidad between 1 and c_max_por_variante
             and x.precio is not null and x.precio > 0),
    count(*),
    count(distinct x.variante_id),
    sum(x.cantidad)
  into v_items, v_ids, v_validos, v_lineas, v_distintas, v_unidades
  from (
    select (i ->> 'variante_id')::uuid as variante_id,
           (i ->> 'cantidad')::integer as cantidad,
           (i ->> 'precio_unitario')::integer as precio
    from jsonb_array_elements(p_items) as i
  ) x;
  if not coalesce(v_validos, false) then
    raise exception 'crear_pedido: ítems inválidos' using errcode = '22023';
  end if;
  if v_distintas <> v_lineas then
    raise exception 'crear_pedido: ítems repetidos' using errcode = '22023';
  end if;
  if v_unidades > c_max_por_pedido then
    raise exception 'crear_pedido: demasiadas unidades en el pedido' using errcode = '22023';
  end if;

  -- 3) Pedidos esperando el pago por conexión (DoS de inventario: nadie retiene stock con pedidos que
  --    no paga). Cuentan los pendientes SIN comprobante y con la reserva vigente; en la conexión
  --    individual, además, TODOS sus pendientes vigentes contra max_total (un PDF falso no la libera).
  --    Solo la conexión individual (rechaza = true) RECHAZA, y bajo advisory locks en orden de clave: dos
  --    compras simultáneas de la misma conexión se ordenan acá y la segunda cuenta el pedido de la primera.
  --    Las redes amplias (rechaza = false) NUNCA bloquean a nadie (CGNAT, oficinas, universidades): si se
  --    pasan del tope (sin comprobante, o todos contra max_total: un PDF falso no esquiva la marca), el
  --    pedido sale con reserva corta y marcado para revisar. Sin lock (un conteo aproximado ahí solo cambia
  --    el plazo, y no se serializan las compras de una red entera).
  foreach v_lock in array (
    select coalesce(array_agg(k order by k), '{}')
    from (
      select hashtextextended('sg-pendientes:ip:' || (e ->> 'hash'), 0) as k
      from jsonb_array_elements(v_niveles) as e
      where (e ->> 'rechaza')::boolean
    ) x
  )
  loop
    perform pg_advisory_xact_lock(v_lock);
  end loop;

  for n in
    select e ->> 'hash' as hash, (e ->> 'max')::integer as max, (e ->> 'max_total')::integer as max_total,
           (e ->> 'rechaza')::boolean as rechaza, i - 1 as nivel
    from jsonb_array_elements(v_niveles) with ordinality as x (e, i)
    order by i
  loop
    v_pendientes := (select count(*) from public.orders o
                     where o.estado = 'pendiente_pago' and o.comprobante_path is null
                       and o.reserva_vence_at > now() and o.ip_hashes @> array[n.hash]);
    if n.rechaza then
      -- Cancelar desde el link no "libera lugar" durante 24 h (si no, crear y cancelar en loop manda
      -- emails sin límite).
      v_cancelados := (select count(*) from public.orders o
                       where o.cancelado_por_cliente_at > now() - interval '24 hours'
                         and o.ip_hashes @> array[n.hash]);
      if v_pendientes + v_cancelados >= n.max then
        return jsonb_build_object('ok', false, 'error', 'pendientes', 'motivo', 'ip', 'nivel', n.nivel);
      end if;
      -- Con comprobante también cuentan acá (tope aparte, más generoso): si no, un PDF cualquiera sacaba
      -- al pedido de la cuenta y la conexión podía retener stock sin límite.
      v_todos := (select count(*) from public.orders o
                  where o.estado = 'pendiente_pago' and o.reserva_vence_at > now()
                    and o.ip_hashes @> array[n.hash]) + v_cancelados;
      if v_todos >= n.max_total then
        return jsonb_build_object('ok', false, 'error', 'pendientes', 'motivo', 'ip_total', 'nivel', n.nivel);
      end if;
    elsif v_pendientes >= n.max
       or (select count(*) from public.orders o
           where o.estado = 'pendiente_pago' and o.reserva_vence_at > now()
             and o.ip_hashes @> array[n.hash]) >= n.max_total then
      -- Red compartida: no se rechaza. Con o sin comprobante (contra el tope total, 2×): subir PDFs falsos
      -- no saca a los pedidos de la cuenta ni esquiva la reserva corta y la marca para revisar.
      v_red_compartida := true;
    end if;
  end loop;

  -- El email y el teléfono NO rechazan (cualquiera puede escribir los de otra persona y bloquearla):
  -- con muchos pendientes, el pedido sale igual pero con reserva corta y marcado para revisar. El email
  -- se compara normalizado (sin "+etiqueta", y en Gmail sin puntos).
  v_revisar := (select count(*) from public.orders o
                where o.estado = 'pendiente_pago' and o.reserva_vence_at > now()
                  and o.email_normalizado = public.normalizar_email(v_email)) >= c_umbral_revisar
            or (select count(*) from public.orders o
                where o.estado = 'pendiente_pago' and o.reserva_vence_at > now()
                  and o.telefono = v_telefono) >= c_umbral_revisar;

  -- 4) Bloqueo de las variantes en orden de id: dos compras simultáneas de la misma variante
  --    se ordenan acá y la segunda ve el stock_reservado que dejó la primera.
  perform 1 from public.product_variants v where v.id = any (v_ids) order by v.id for update;

  -- 5) Revalidación con los datos bloqueados.
  for r in
    select x.variante_id, x.cantidad, x.precio,
           v.id is not null as existe,
           coalesce(p.estado = 'publicado', false) as publicado,
           p.precio_lista,
           greatest(coalesce(v.stock - v.stock_reservado, 0), 0) as disponible
    from jsonb_to_recordset(v_items) as x (variante_id uuid, cantidad integer, precio integer)
    left join public.product_variants v on v.id = x.variante_id
    left join public.products p on p.id = v.product_id
    order by x.variante_id
  loop
    if not r.existe or not r.publicado then
      v_stock := v_stock || jsonb_build_object('varianteId', r.variante_id, 'disponible', 0);
    elsif r.disponible < r.cantidad then
      v_stock := v_stock || jsonb_build_object('varianteId', r.variante_id, 'disponible', r.disponible);
    elsif r.precio_lista <> r.precio then
      v_precio := v_precio || jsonb_build_object('varianteId', r.variante_id, 'precioLista', r.precio_lista);
    end if;
  end loop;

  if jsonb_array_length(v_stock) > 0 then
    return jsonb_build_object('ok', false, 'error', 'stock', 'variantes', v_stock);
  end if;

  -- Tope opcional (settings.tope_reserva_pendientes_pct): los pedidos pendientes con la reserva vigente,
  -- CON o SIN comprobante (un comprobante falso no lo esquiva), no pueden retener más de ese % del stock
  -- de una variante (mínimo 1 unidad). Las variantes ya están bloqueadas: dos compras del mismo talle se
  -- ordenan y la segunda ve a la primera.
  if v_settings.tope_reserva_pendientes_pct is not null then
    select coalesce(jsonb_agg(jsonb_build_object('varianteId', y.variante_id, 'disponible', y.disponible)
                              order by y.variante_id), '[]'::jsonb)
    into v_tope
    from (
      select x.variante_id,
             greatest(0, least(v.stock - v.stock_reservado, t.limite - sc.reservado)) as disponible,
             sc.reservado + x.cantidad > t.limite as supera
      from jsonb_to_recordset(v_items) as x (variante_id uuid, cantidad integer, precio integer)
      join public.product_variants v on v.id = x.variante_id
      cross join lateral (
        select greatest(1, floor(v.stock * v_settings.tope_reserva_pendientes_pct / 100))::integer as limite
      ) t
      cross join lateral (
        select coalesce(sum(i.cantidad), 0)::integer as reservado
        from public.order_items i
        join public.orders o on o.id = i.order_id
        where i.variant_id = x.variante_id
          and o.estado = 'pendiente_pago' and o.reserva_vence_at > now()
      ) sc
    ) y
    where y.supera;
    if jsonb_array_length(v_tope) > 0 then
      return jsonb_build_object('ok', false, 'error', 'stock', 'variantes', v_tope, 'motivo', 'reservado_pendientes');
    end if;
  end if;

  if jsonb_array_length(v_precio) > 0 then
    return jsonb_build_object('ok', false, 'error', 'precio', 'variantes', v_precio);
  end if;

  -- El subtotal tiene que salir de los mismos ítems (si no, es un error del servidor, no de la clienta).
  select sum(x.cantidad::bigint * x.precio) into v_subtotal
  from jsonb_to_recordset(v_items) as x (variante_id uuid, cantidad integer, precio integer);
  if v_subtotal is distinct from (p_pedido ->> 'subtotal')::bigint then
    raise exception 'crear_pedido: el subtotal no coincide con los ítems' using errcode = '22023';
  end if;

  -- 6) Cupón: se bloquea y se revalida (pudo agotarse entre el cálculo y ahora). Los pendientes que lo
  --    usan cuentan como usos (bajo el lock del cupón, así dos compras no se llevan el último lugar).
  if v_codigo is not null then
    select * into v_cupon from public.coupons c where lower(c.codigo::text) = lower(v_codigo) for update;
    v_motivo := public.motivo_cupon(v_cupon);
    if v_motivo is not null then
      return jsonb_build_object('ok', false, 'error', 'cupon', 'motivo', v_motivo);
    end if;
    -- Si cambiaron las condiciones del cupón desde que se calculó, hay que recalcular.
    if (public.cupon_json(v_cupon) - 'codigo') is distinct from (coalesce(p_pedido -> 'cupon', '{}'::jsonb) - 'codigo') then
      return jsonb_build_object('ok', false, 'error', 'precio', 'variantes', '[]'::jsonb);
    end if;
  end if;

  -- 7) Escrituras (a partir de acá cualquier error deshace todo). usos_count NO se toca: lo suma marcar_pagado.
  update public.product_variants v
  set stock_reservado = v.stock_reservado + x.cantidad
  from jsonb_to_recordset(v_items) as x (variante_id uuid, cantidad integer, precio integer)
  where v.id = x.variante_id;

  v_horas := public.horas_reserva(v_metodo_pago);
  if v_revisar then
    v_horas := least(v_horas, v_settings.horas_reserva_revisar_contacto);
  end if;
  if v_red_compartida then
    v_horas := least(v_horas, v_settings.horas_reserva_red_compartida);
  end if;

  insert into public.orders (
    email, nombre, telefono, cedula, departamento, localidad, direccion, notas_cliente,
    metodo_envio, agencia, metodo_pago,
    subtotal, descuento_promos, descuento_cupon, coupon_id, descuento_metodo_pago, costo_envio, total,
    estado, reserva_vence_at, precios_snapshot, token_consulta_hash,
    clave_idempotencia_hash, solicitud_hash, ip_hashes, para_revisar
  ) values (
    p_pedido ->> 'email', p_pedido ->> 'nombre', v_telefono, p_pedido ->> 'cedula',
    p_pedido ->> 'departamento', p_pedido ->> 'localidad', p_pedido ->> 'direccion', p_pedido ->> 'notas_cliente',
    (p_pedido ->> 'metodo_envio')::public.metodo_envio, p_pedido ->> 'agencia',
    v_metodo_pago,
    (p_pedido ->> 'subtotal')::integer,
    (p_pedido ->> 'descuento_promos')::integer,
    (p_pedido ->> 'descuento_cupon')::integer,
    v_cupon.id,
    (p_pedido ->> 'descuento_metodo_pago')::integer,
    (p_pedido ->> 'costo_envio')::integer,
    (p_pedido ->> 'total')::integer,
    'pendiente_pago',
    now() + make_interval(hours => v_horas),
    coalesce(p_pedido -> 'precios_snapshot', '{}'::jsonb),
    p_pedido ->> 'token_consulta_hash',
    v_clave, v_solicitud, v_ip_hashes, v_revisar or v_red_compartida
  )
  returning id, numero into v_order_id, v_numero;

  insert into public.order_items (order_id, variant_id, product_id, nombre, talle, color, sku, precio_unitario, cantidad, subtotal)
  select v_order_id, v.id, p.id, p.nombre, v.talle, v.color, v.sku, x.precio, x.cantidad, x.precio * x.cantidad
  from jsonb_to_recordset(v_items) as x (variante_id uuid, cantidad integer, precio integer)
  join public.product_variants v on v.id = x.variante_id
  join public.products p on p.id = v.product_id
  order by p.nombre, v.orden, v.sku;

  insert into public.order_events (order_id, estado, nota, actor)
  values (v_order_id, 'pendiente_pago', 'Pedido creado (' || v_metodo_pago::text || ')', 'sistema');
  if v_revisar then
    insert into public.order_events (order_id, estado, nota, actor)
    values (v_order_id, 'pendiente_pago', c_nota_revisar, 'sistema');
  end if;
  if v_red_compartida then
    insert into public.order_events (order_id, estado, nota, actor)
    values (v_order_id, 'pendiente_pago', c_nota_red, 'sistema');
  end if;

  return jsonb_build_object(
    'ok', true, 'id', v_order_id, 'numero', v_numero, 'total', (p_pedido ->> 'total')::integer,
    'repetido', false, 'revisar', v_revisar, 'red_compartida', v_red_compartida
  );
end;
$$;

-- ---------------------------------------------------------------------
-- liberar_reserva: idempotente. Solo actúa si el pedido sigue pendiente_pago.
-- Devuelve true si liberó, false si no había nada que liberar.
-- El cupón no se toca: un pendiente "ocupa" un uso solo mientras está pendiente (ver cupon_disponible).
-- ---------------------------------------------------------------------
create or replace function public.liberar_reserva(p_order_id uuid, p_motivo text, p_actor text default 'sistema')
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_order public.orders;
begin
  select * into v_order from public.orders where id = p_order_id for update;
  if not found or v_order.estado <> 'pendiente_pago' then
    return false;
  end if;

  perform 1 from public.product_variants v
  where v.id in (select i.variant_id from public.order_items i where i.order_id = p_order_id)
  order by v.id
  for update;

  -- greatest(…, 0): si alguien tocó la reserva a mano, no se traba la liberación (ni el cron entero).
  update public.product_variants v
  set stock_reservado = greatest(v.stock_reservado - i.cantidad, 0)
  from (
    select variant_id, sum(cantidad)::integer as cantidad
    from public.order_items
    where order_id = p_order_id and variant_id is not null
    group by variant_id
  ) i
  where v.id = i.variant_id;

  update public.orders set estado = 'cancelado' where id = p_order_id;

  insert into public.order_events (order_id, estado, nota, actor)
  values (p_order_id, 'cancelado', left(coalesce(nullif(trim(p_motivo), ''), 'Reserva liberada'), 300), coalesce(p_actor, 'sistema'));

  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- Vencimiento de reservas: cancela las vencidas de transferencia y efectivo y devuelve el stock.
--
--  * Plazos (settings): transferencia horas_reserva_transferencia_inicial (12 h), extendido UNA vez (el
--    primer comprobante) por registrar_comprobante a horas_reserva_con_comprobante (48 h desde la subida,
--    con techo created_at + inicial + con comprobante); efectivo
--    horas_reserva_efectivo (72 h); más cortos si quedó para revisar (contacto o red compartida).
--    Quedan en orders.reserva_vence_at.
--  * La corre pg_cron cada 15 minutos con  call public.expirar_reservas_proc()  (ver el final de esta
--    migración; estado_cron() dice si está programado y cómo le fue). Sin pg_cron, NADIE libera las
--    reservas vencidas: el stock queda retenido hasta que la admin cancele a mano (aunque los límites
--    por conexión, contacto, cupón y tope por variante ya no cuentan las reservas vencidas).
--  * Sin deadlocks: una transacción que bloquea variantes de VARIOS pedidos de a un pedido por vez (en
--    el orden de los pedidos, no de las variantes) se puede cruzar con crear_pedido, que las bloquea en
--    orden de id. Por eso:
--      - expirar_reservas_proc (la del cron) hace COMMIT después de cada pedido: cada transacción
--        bloquea un solo pedido y sus variantes en orden de id.
--      - expirar_reservas() (una sola transacción: tests y uso manual) bloquea al principio TODAS las
--        variantes del lote, en orden de id, antes de liberar.
--  * Hasta 500 pedidos por corrida (los que no entran quedan para la siguiente) y FOR UPDATE SKIP LOCKED:
--    si la admin está marcando uno como pagado justo ahora, se saltea.
--  * Marca orders.vencido_at: solo esos pedidos se pueden reactivar (reactivar_pedido) si el pago llega tarde.
--  * Mercado Pago NO: eso lo resuelve el webhook (fase 4).
-- ---------------------------------------------------------------------

-- Un pedido: true si estaba vencido (y sin bloquear por otra transacción) y lo liberó. Helper interno.
create or replace function public.expirar_reserva(p_order_id uuid)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform 1
  from public.orders o
  where o.id = p_order_id
    and o.estado = 'pendiente_pago'
    and o.reserva_vence_at < now()
    and o.metodo_pago in ('transferencia', 'efectivo')
  for update skip locked;
  if not found then
    return false;
  end if;
  if not public.liberar_reserva(p_order_id, 'Se venció el plazo de la reserva') then
    return false;
  end if;
  update public.orders set vencido_at = now() where id = p_order_id;
  return true;
end;
$$;

-- Lote en UNA transacción (tests, uso manual). Devuelve cuántos pedidos liberó.
create or replace function public.expirar_reservas()
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_ids uuid[];
  v_id uuid;
  v_liberadas integer := 0;
begin
  select array_agg(x.id order by x.reserva_vence_at, x.id) into v_ids
  from (
    select o.id, o.reserva_vence_at
    from public.orders o
    where o.estado = 'pendiente_pago'
      and o.reserva_vence_at < now()
      and o.metodo_pago in ('transferencia', 'efectivo')
    order by o.reserva_vence_at
    limit 500
    for update skip locked
  ) x;
  if v_ids is null then
    return 0;
  end if;

  -- TODAS las variantes del lote, en orden de id (el mismo orden que crear_pedido y marcar_pagado),
  -- antes de liberar: después, liberar_reserva las vuelve a pedir pero ya las tiene.
  perform 1 from public.product_variants v
  where v.id in (select i.variant_id from public.order_items i where i.order_id = any (v_ids))
  order by v.id
  for update;

  foreach v_id in array v_ids loop
    if public.expirar_reserva(v_id) then
      v_liberadas := v_liberadas + 1;
    end if;
  end loop;
  return v_liberadas;
end;
$$;

-- La que corre pg_cron: un pedido por transacción (COMMIT después de cada uno). Si uno falla, se
-- registra un WARNING y sigue con el resto. Procedimiento SIN security definer ni SET search_path
-- (Postgres no permite COMMIT en procedimientos con alguno de los dos): la PRIMERA sentencia vacía el
-- search_path de la sesión (no local: un SET LOCAL se perdería en el primer COMMIT), todo va calificado
-- con el esquema y lo ejecuta solo el dueño (pg_cron corre como postgres, en su propia conexión);
-- anon/authenticated/service_role no. Si en Supabase falla con "invalid transaction termination", el job
-- tiene que llamar a  select public.expirar_reservas()  (ver README).
create or replace procedure public.expirar_reservas_proc(p_limite integer default 500)
language plpgsql
as $$
declare
  v_ids uuid[];
  v_id uuid;
  v_liberadas integer := 0;
  v_fallidas integer := 0;
begin
  perform pg_catalog.set_config('search_path', '', false);
  select pg_catalog.array_agg(x.id order by x.reserva_vence_at, x.id) into v_ids
  from (
    select o.id, o.reserva_vence_at
    from public.orders o
    where o.estado = 'pendiente_pago'
      and o.reserva_vence_at < pg_catalog.now()
      and o.metodo_pago in ('transferencia', 'efectivo')
    order by o.reserva_vence_at
    limit greatest(1, least(coalesce(p_limite, 500), 5000)) -- (greatest/least/coalesce son sintaxis, no funciones)
  ) x;
  commit;

  foreach v_id in array coalesce(v_ids, '{}'::uuid[]) loop
    begin
      if public.expirar_reserva(v_id) then
        v_liberadas := v_liberadas + 1;
      end if;
    exception when others then
      v_fallidas := v_fallidas + 1;
      raise warning 'expirar_reservas_proc: no se pudo liberar el pedido % (%)', v_id, sqlerrm;
    end;
    commit;
  end loop;

  if v_liberadas > 0 or v_fallidas > 0 then
    raise notice 'expirar_reservas_proc: % liberados, % con error', v_liberadas, v_fallidas;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- marcar_pagado: idempotente. pendiente_pago → pagado; descuenta stock definitivo y suma el uso del cupón.
-- La usan el panel (fase 5, actor 'admin') y el webhook de Mercado Pago (fase 4, actor 'mp').
-- Un pedido CANCELADO por vencimiento no se paga directo: primero reactivar_pedido (si hay stock).
-- ---------------------------------------------------------------------
create or replace function public.marcar_pagado(p_order_id uuid, p_actor text)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_order public.orders;
begin
  if p_actor is null or p_actor not in ('admin', 'mp', 'sistema') then
    raise exception 'marcar_pagado: actor inválido' using errcode = '22023';
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if not found or v_order.estado <> 'pendiente_pago' then
    return false;
  end if;

  perform 1 from public.product_variants v
  where v.id in (select i.variant_id from public.order_items i where i.order_id = p_order_id)
  order by v.id
  for update;

  -- La plata ya entró: nunca falla por un ajuste manual de stock (greatest evita violar los CHECK).
  update public.product_variants v
  set stock = greatest(v.stock - i.cantidad, 0),
      stock_reservado = greatest(v.stock_reservado - i.cantidad, 0)
  from (
    select variant_id, sum(cantidad)::integer as cantidad
    from public.order_items
    where order_id = p_order_id and variant_id is not null
    group by variant_id
  ) i
  where v.id = i.variant_id;

  update public.products p
  set ventas_count = p.ventas_count + i.cantidad
  from (
    select product_id, sum(cantidad)::integer as cantidad
    from public.order_items
    where order_id = p_order_id and product_id is not null
    group by product_id
  ) i
  where p.id = i.product_id;

  -- El cupón suma un uso recién cuando se paga (mientras estaba pendiente ya ocupaba su lugar).
  if v_order.coupon_id is not null then
    update public.coupons set usos_count = usos_count + 1 where id = v_order.coupon_id;
  end if;

  update public.orders set estado = 'pagado', paid_at = now() where id = p_order_id;

  insert into public.order_events (order_id, estado, nota, actor)
  values (p_order_id, 'pagado', 'Pago confirmado', p_actor);

  return true;
end;
$$;

-- ---------------------------------------------------------------------
-- reactivar_pedido: pago tardío de un pedido que expirar_reservas canceló. Si hay stock para TODO el
-- pedido, lo vuelve a reservar y lo pasa a pendiente_pago con un plazo nuevo (después, marcar_pagado).
-- Solo service_role (panel de la fase 5). No revalida precios ni cupón: es el pedido que la clienta ya pagó.
--
--   { ok: true, reservaVenceAt }
--   { ok: false, error: 'no_encontrado' }
--   { ok: false, error: 'estado', estado }                              -- no está cancelado por vencimiento
--   { ok: false, error: 'stock', variantes: [{ varianteId, cantidad, disponible }] }   -- no alcanza (no cambia nada)
-- ---------------------------------------------------------------------
create or replace function public.reactivar_pedido(p_order_id uuid, p_actor text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_order public.orders;
  v_faltan jsonb;
  v_vence timestamptz;
begin
  if p_actor is null or p_actor not in ('admin', 'sistema') then
    raise exception 'reactivar_pedido: actor inválido' using errcode = '22023';
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'no_encontrado');
  end if;
  if v_order.estado <> 'cancelado' or v_order.vencido_at is null then
    return jsonb_build_object('ok', false, 'error', 'estado', 'estado', v_order.estado);
  end if;

  perform 1 from public.product_variants v
  where v.id in (select i.variant_id from public.order_items i where i.order_id = p_order_id)
  order by v.id
  for update;

  select coalesce(jsonb_agg(jsonb_build_object(
           'varianteId', i.variant_id,
           'cantidad', i.cantidad,
           'disponible', coalesce(greatest(v.stock - v.stock_reservado, 0), 0)
         ) order by i.variant_id), '[]'::jsonb)
  into v_faltan
  from (
    select variant_id, sum(cantidad)::integer as cantidad
    from public.order_items
    where order_id = p_order_id
    group by variant_id
  ) i
  left join public.product_variants v on v.id = i.variant_id
  where v.id is null or v.stock - v.stock_reservado < i.cantidad;

  if jsonb_array_length(v_faltan) > 0 then
    return jsonb_build_object('ok', false, 'error', 'stock', 'variantes', v_faltan);
  end if;

  update public.product_variants v
  set stock_reservado = v.stock_reservado + i.cantidad
  from (
    select variant_id, sum(cantidad)::integer as cantidad
    from public.order_items
    where order_id = p_order_id and variant_id is not null
    group by variant_id
  ) i
  where v.id = i.variant_id;

  -- Una transferencia que ya tenía comprobante vuelve con el plazo de "con comprobante".
  v_vence := now() + make_interval(hours => case
    when v_order.metodo_pago = 'transferencia' and v_order.comprobante_path is not null
      then (select s.horas_reserva_con_comprobante from public.settings s where s.id = 1)
    else public.horas_reserva(v_order.metodo_pago)
  end);
  update public.orders
  set estado = 'pendiente_pago', reserva_vence_at = v_vence, vencido_at = null
  where id = p_order_id;

  insert into public.order_events (order_id, estado, nota, actor)
  values (p_order_id, 'pendiente_pago', 'Pedido reactivado: el pago llegó después del vencimiento', p_actor);

  return jsonb_build_object('ok', true, 'reservaVenceAt', v_vence);
end;
$$;

-- ---------------------------------------------------------------------
-- pedido_cliente: forma PedidoCliente (contrato) si el hash del token coincide; si no, null.
-- Datos bancarios solo si es transferencia y sigue pendiente de pago.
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
    -- Para "Cuando lo subas, te guardamos el pedido 48 h más" (página y email).
    'horasReservaConComprobante', s.horas_reserva_con_comprobante,
    'whatsapp', s.whatsapp
  )
  from public.orders o
  cross join public.settings s
  where o.numero = p_numero
    and s.id = 1
    and o.token_consulta_hash is not null
    and p_token_hash is not null
    and o.token_consulta_hash = p_token_hash;
$$;

-- ---------------------------------------------------------------------
-- registrar_comprobante: guarda el path del comprobante (ya subido a Storage por el servidor).
-- Solo transferencias pendientes de pago, con el token correcto y hasta 3 comprobantes por pedido.
-- NO se borra ninguno: si la clienta "reemplaza" el comprobante, los anteriores quedan en
-- orders.comprobantes (la admin puede ver todos) y el vigente es el último (orders.comprobante_path).
-- Reserva: SOLO la PRIMERA subida la extiende, a settings.horas_reserva_con_comprobante (48 h) contadas
-- desde la subida, con un techo absoluto de created_at + horas_reserva_transferencia_inicial +
-- horas_reserva_con_comprobante y sin acortar nunca una reserva vigente más larga (p. ej. si la admin la
-- extendió a mano). Las siguientes (reemplazos, hasta 3) NO tocan reserva_vence_at: un PDF falso subido
-- una y otra vez no retiene el stock más tiempo. Los pedidos que salieron con reserva corta (red
-- compartida, contacto para revisar) se extienden igual (la clienta real tiene que poder pagar), pero
-- siguen con orders.para_revisar y su evento 'revisar: …'.
-- Presupuesto de bytes por conexión individual (p_clave_bytes: HMAC del /64 o /32; null = sin presupuesto,
-- p. ej. sin IP): el archivo (p_bytes) se DESCUENTA ACÁ, atómico y bajo el lock del pedido, recién cuando el
-- registro sale bien. Antes de subir, el servidor solo MIRA (consultar_bytes_comprobante, sin escribir): diez
-- subidas simultáneas al mismo pedido descuentan solo las que quedan registradas (como mucho 3), no diez.
--   { ok: true, cantidad, reservaVenceAt, extendida, total, revisar }
--       cantidad: comprobantes guardados en el pedido; extendida: esta subida extendió la reserva (la
--       primera); total y revisar (para_revisar): para el aviso a la admin
--   { ok: false, error: 'invalido' | 'no_encontrado' | 'estado' | 'limite' | 'bytes' }
--       'bytes': el archivo no entra en el presupuesto del día de esa conexión (no se registra ni descuenta)
-- Con ok:false no se escribe nada (ni se descuentan bytes) y el servidor borra el archivo recién subido (no
-- quedan huérfanos). Si la llamada falla sin respuesta, el archivo se conserva (pudo quedar registrado).
-- ---------------------------------------------------------------------
create or replace function public.registrar_comprobante(
  p_numero bigint,
  p_token_hash text,
  p_path text,
  p_clave_bytes text default null,
  p_bytes bigint default null,
  p_max_bytes bigint default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_order public.orders;
  v_settings public.settings;
  v_vence timestamptz;
  v_primero boolean;
  v_dia date := (now() at time zone 'America/Montevideo')::date;
  v_usados bigint;
begin
  if p_clave_bytes is not null and (
       p_clave_bytes !~ '^[a-z0-9-]{1,60}:[0-9a-f]{32}$'
       or p_bytes is null or p_bytes not between 1 and 100 * 1024 * 1024
       or p_max_bytes is null or p_max_bytes not between 1 and 1024 * 1024 * 1024) then
    raise exception 'registrar_comprobante: presupuesto de bytes inválido' using errcode = '22023';
  end if;
  if p_numero is null or p_token_hash is null or p_path is null
     or p_path !~ ('^pedidos/' || p_numero::text
                   || '/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|pdf)$') then
    return jsonb_build_object('ok', false, 'error', 'invalido');
  end if;

  select * into v_order
  from public.orders
  where numero = p_numero and token_consulta_hash = p_token_hash
  for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'no_encontrado');
  end if;
  if v_order.metodo_pago <> 'transferencia' or v_order.estado <> 'pendiente_pago' then
    return jsonb_build_object('ok', false, 'error', 'estado');
  end if;
  if cardinality(v_order.comprobantes) >= 3 then
    return jsonb_build_object('ok', false, 'error', 'limite');
  end if;
  if p_path = any (v_order.comprobantes) then
    return jsonb_build_object('ok', false, 'error', 'invalido');
  end if;

  -- Bytes del día de la conexión, bajo el lock de su fila (DESPUÉS del pedido: ver el orden de bloqueo
  -- arriba). Primero la fila (vacía si no existía) y después el lock: dos pedidos distintos de la misma
  -- conexión que suben a la vez se ordenan acá y el segundo ve los bytes del primero.
  if p_clave_bytes is not null then
    insert into public.bytes_comprobantes (clave, dia) values (p_clave_bytes, v_dia) on conflict (clave, dia) do nothing;
    select b.bytes into strict v_usados
    from public.bytes_comprobantes b
    where b.clave = p_clave_bytes and b.dia = v_dia
    for update;
    if v_usados + p_bytes > p_max_bytes then
      return jsonb_build_object('ok', false, 'error', 'bytes');
    end if;
    update public.bytes_comprobantes b set bytes = b.bytes + p_bytes where b.clave = p_clave_bytes and b.dia = v_dia;
  end if;

  select * into strict v_settings from public.settings where id = 1;
  v_primero := cardinality(v_order.comprobantes) = 0;

  update public.orders o
  set comprobante_path = p_path,
      comprobantes = o.comprobantes || p_path,
      reserva_vence_at = case
        when v_primero then greatest(
          coalesce(o.reserva_vence_at, now()),
          least(
            now() + make_interval(hours => v_settings.horas_reserva_con_comprobante),
            o.created_at + make_interval(hours => v_settings.horas_reserva_transferencia_inicial
                                                  + v_settings.horas_reserva_con_comprobante)
          )
        )
        else o.reserva_vence_at
      end
  where o.id = v_order.id
  returning o.reserva_vence_at into v_vence;

  insert into public.order_events (order_id, estado, nota, actor)
  values (
    v_order.id, v_order.estado,
    case when v_primero then 'La clienta subió el comprobante'
         else 'La clienta subió otro comprobante (queda como vigente; los anteriores se conservan; la reserva no se extiende)' end,
    'cliente'
  );
  return jsonb_build_object(
    'ok', true, 'cantidad', cardinality(v_order.comprobantes) + 1, 'reservaVenceAt', v_vence,
    'extendida', v_primero, 'total', v_order.total, 'revisar', v_order.para_revisar
  );
end;
$$;

-- ---------------------------------------------------------------------
-- cancelar_pedido_cliente: "¿No hiciste este pedido? Cancelalo" (link del email y página del pedido).
-- Con el token correcto y solo si sigue pendiente_pago por transferencia o efectivo (Mercado Pago lo
-- resuelve su webhook: cancelar con un pago en vuelo dejaría la plata sin pedido). Libera la reserva con
-- liberar_reserva (actor 'cliente'). Bloqueo: orders → variantes (dentro de liberar_reserva).
-- Marca cancelado_por_cliente_at: 24 h más sigue contando para el tope de pendientes de su conexión.
--   { ok: true } | { ok: false, error: 'no_encontrado' } | { ok: false, error: 'estado', estado }
-- ---------------------------------------------------------------------
create or replace function public.cancelar_pedido_cliente(p_numero bigint, p_token_hash text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_order public.orders;
begin
  if p_numero is null or coalesce(p_token_hash, '') !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('ok', false, 'error', 'no_encontrado');
  end if;
  select * into v_order
  from public.orders
  where numero = p_numero and token_consulta_hash = p_token_hash
  for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'no_encontrado');
  end if;
  if v_order.estado <> 'pendiente_pago' or v_order.metodo_pago not in ('transferencia', 'efectivo') then
    return jsonb_build_object('ok', false, 'error', 'estado', 'estado', v_order.estado);
  end if;
  if not public.liberar_reserva(v_order.id, 'La clienta canceló el pedido desde su link', 'cliente') then
    return jsonb_build_object('ok', false, 'error', 'estado', 'estado', v_order.estado);
  end if;
  update public.orders set cancelado_por_cliente_at = now() where id = v_order.id;
  return jsonb_build_object('ok', true);
end;
$$;

-- ---------------------------------------------------------------------
-- reservar_email_dia: cuota diaria de los emails de la tienda (día UTC).
-- Helper interno: lo llaman registrar_email_pedido y registrar_aviso_admin justo antes de dar el ok, así cada
-- email que sale queda contado. Bajo el lock de la fila del día (lo último que se bloquea).
--   p_critico = false (confirmaciones, avisos de comprobante): `enviados`, mientras sea < max_emails_dia.
--   p_critico = true  (alertas a la admin): un contador APARTE (`criticos`), hasta c_reserva_criticos por día
--                     (la diferencia entre los 90 de fábrica y los 100 por día del plan gratis de Resend). NO
--                     suman en `enviados`: un día de alertas no le quita cupo a las confirmaciones, y con la
--                     cuota normal agotada (abuso) las alertas igual salen.
--   { ok, alerta }  alerta: esta reserva (no crítica) llegó al c_umbral_pct % de la cuota; es true UNA sola vez
--                   por día (quien la recibe le manda la alerta a la admin).
-- Las constantes coinciden con src/lib/checkout/limites.ts (UMBRAL_ALERTA_EMAILS_DIA_PCT,
-- RESERVA_EMAILS_CRITICOS_DIA): un test lo verifica.
-- ---------------------------------------------------------------------
create or replace function public.reservar_email_dia(p_critico boolean)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_umbral_pct constant integer := 80;
  c_reserva_criticos constant integer := 10;
  v_dia date := (now() at time zone 'UTC')::date;
  v_max integer;
  v_fila public.emails_dia;
  v_alerta boolean;
begin
  if p_critico is null then
    raise exception 'reservar_email_dia: parámetros inválidos' using errcode = '22023';
  end if;
  select s.max_emails_dia into strict v_max from public.settings s where s.id = 1;
  insert into public.emails_dia (dia) values (v_dia) on conflict (dia) do nothing;
  select * into strict v_fila from public.emails_dia e where e.dia = v_dia for update;
  if p_critico then
    if v_fila.criticos >= c_reserva_criticos then
      return jsonb_build_object('ok', false, 'alerta', false);
    end if;
    update public.emails_dia e set criticos = e.criticos + 1 where e.dia = v_dia;
    return jsonb_build_object('ok', true, 'alerta', false);
  end if;
  if v_fila.enviados >= v_max then
    return jsonb_build_object('ok', false, 'alerta', false);
  end if;
  v_alerta := not v_fila.alerta_enviada and (v_fila.enviados + 1) * 100 >= v_max * c_umbral_pct;
  update public.emails_dia e
  set enviados = e.enviados + 1, alerta_enviada = e.alerta_enviada or v_alerta
  where e.dia = v_dia;
  return jsonb_build_object('ok', true, 'alerta', v_alerta);
end;
$$;

-- ---------------------------------------------------------------------
-- registrar_email_pedido: ¿se puede mandar el email "Recibimos tu pedido" de este pedido? Como el
-- checkout no verifica el email (cualquiera puede escribir el de otra persona), hay presupuestos:
--   * por destinatario (email NORMALIZADO: sin "+etiqueta", Gmail sin puntos): uno cada p_intervalo_segundos
--     y como mucho p_max_por_destinatario_dia en las últimas 24 h (así nadie le llena la casilla a otra
--     persona con un pedido cada 10 minutos);
--   * por conexión (el nivel más específico de la IP del pedido, ip_hashes[1]: /64 o /32):
--     p_max_por_ip_hora en la última hora;
--   * global: p_max_global_hora en la última hora (el servidor deja un ERROR en el log: es una alerta);
--   * cuota diaria de la tienda (reservar_email_dia, settings.max_emails_dia): una confirmación no es crítica,
--     así que con la cuota agotada se omite (el servidor lo loguea) y quedan las últimas para las alertas.
-- Si se puede, lo deja registrado (email_enviado_at) y contado en la cuota del día. Un solo advisory lock
-- para todos los emails: dos pedidos simultáneos no se pasan los topes (es una consulta corta y hay pocos
-- emails por minuto).
--   { ok: true, alerta_cuota }   alerta_cuota: este email llegó al 80 % de la cuota del día (una vez por día:
--                                el servidor le avisa a la admin)
--   { ok: false, motivo: 'no_encontrado' | 'ya_enviado' | 'destinatario' | 'destinatario_dia' | 'ip' | 'global'
--                        | 'cuota_dia' }
-- ---------------------------------------------------------------------
create or replace function public.registrar_email_pedido(
  p_order_id uuid,
  p_intervalo_segundos integer,
  p_max_por_destinatario_dia integer,
  p_max_por_ip_hora integer,
  p_max_global_hora integer
)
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
  if p_intervalo_segundos is null or p_intervalo_segundos not between 60 and 86400
     or p_max_por_destinatario_dia is null or p_max_por_destinatario_dia not between 1 and 100
     or p_max_por_ip_hora is null or p_max_por_ip_hora not between 1 and 1000
     or p_max_global_hora is null or p_max_global_hora not between 1 and 100000 then
    raise exception 'registrar_email_pedido: parámetros inválidos' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('sg-email', 0));

  select * into v_order from public.orders o where o.id = p_order_id;
  if not found then
    return jsonb_build_object('ok', false, 'motivo', 'no_encontrado');
  end if;
  if v_order.email_enviado_at is not null then
    return jsonb_build_object('ok', false, 'motivo', 'ya_enviado');
  end if;
  if exists (
    select 1 from public.orders o
    where o.email_normalizado = v_order.email_normalizado
      and o.email_enviado_at is not null
      and o.email_enviado_at > now() - make_interval(secs => p_intervalo_segundos)
  ) then
    return jsonb_build_object('ok', false, 'motivo', 'destinatario');
  end if;
  if (
    select count(*) from public.orders o
    where o.email_normalizado = v_order.email_normalizado
      and o.email_enviado_at is not null
      and o.email_enviado_at > now() - interval '24 hours'
  ) >= p_max_por_destinatario_dia then
    return jsonb_build_object('ok', false, 'motivo', 'destinatario_dia');
  end if;
  if v_order.ip_hashes[1] is not null and (
    select count(*) from public.orders o
    where o.ip_hashes[1] = v_order.ip_hashes[1]
      and o.email_enviado_at is not null
      and o.email_enviado_at > now() - interval '1 hour'
  ) >= p_max_por_ip_hora then
    return jsonb_build_object('ok', false, 'motivo', 'ip');
  end if;
  if (
    select count(*) from public.orders o
    where o.email_enviado_at is not null and o.email_enviado_at > now() - interval '1 hour'
  ) >= p_max_global_hora then
    return jsonb_build_object('ok', false, 'motivo', 'global');
  end if;
  -- Lo último (y solo si todo lo demás dio ok): así la cuota cuenta solo los emails que salen.
  v_cuota := public.reservar_email_dia(false);
  if not (v_cuota ->> 'ok')::boolean then
    return jsonb_build_object('ok', false, 'motivo', 'cuota_dia');
  end if;
  update public.orders set email_enviado_at = now() where id = p_order_id;
  return jsonb_build_object('ok', true, 'alerta_cuota', (v_cuota ->> 'alerta')::boolean);
end;
$$;

-- ---------------------------------------------------------------------
-- limitar_tasa: ventana deslizante aproximada con dos ventanas fijas (la actual + la anterior
-- ponderada por cuánto de ella todavía cae dentro de los últimos p_ventana_segundos):
--   estimado = anterior × (1 − transcurrido / ventana) + actual
-- Cada llamada cuenta (también las rechazadas). Atómica (insert … on conflict … returning).
-- Devuelve 0 si está permitido; si no, los segundos aproximados hasta que vuelva a haber lugar.
-- limitar_tasa_en es la misma cuenta con el "ahora" explícito (para tests deterministas).
-- Ventanas de hasta 1 hora: así limpiar_rate_limits (pg_cron) puede borrar todo lo de más de 2 horas
-- (la ventana actual y la anterior de cualquier clave caen siempre en las últimas 2 horas).
-- ---------------------------------------------------------------------

-- Inicio de la ventana fija de p_ventana_segundos que contiene a p_ahora. Helper interno.
create or replace function public.inicio_ventana(p_ahora timestamptz, p_ventana_segundos integer)
returns timestamptz
language sql
immutable
set search_path = ''
as $$
  select to_timestamp(floor(extract(epoch from p_ahora) / p_ventana_segundos) * p_ventana_segundos);
$$;

-- Segundos hasta que entre UNA llamada más (0 si entra ya), con p_actual llamadas ya contadas en la ventana
-- actual y p_anterior en la anterior, a p_transcurrido segundos del inicio de la actual. Helper interno.
create or replace function public.espera_tasa(
  p_actual integer, p_anterior integer, p_max integer, p_ventana_segundos integer, p_transcurrido numeric
)
returns integer
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_espera numeric;
begin
  if p_anterior * (1 - p_transcurrido / p_ventana_segundos) + p_actual + 1 <= p_max then
    return 0;
  end if;
  if p_actual < p_max and p_anterior > 0 then
    -- Alcanza con que la ventana anterior pese menos: anterior × (1 − (t + espera) / ventana) + actual + 1 ≤ max.
    v_espera := p_ventana_segundos * (1 - (p_max - p_actual - 1)::numeric / p_anterior) - p_transcurrido;
  else
    -- Hay que esperar a la próxima ventana y a que esta (que pasa a ser "la anterior") pese lo suficiente.
    v_espera := (p_ventana_segundos - p_transcurrido)
                + p_ventana_segundos * (1 - (p_max - 1)::numeric / p_actual);
  end if;
  return least(2 * p_ventana_segundos, greatest(1, ceil(v_espera)))::integer;
end;
$$;

-- Contadores (ventana actual y anterior) de una clave en p_ahora, sin tocar nada. Helper interno.
create or replace function public.contadores_tasa(p_clave text, p_ventana_segundos integer, p_ahora timestamptz)
returns table (actual integer, anterior integer, transcurrido numeric)
language sql
stable
set search_path = ''
as $$
  with v as (select public.inicio_ventana(p_ahora, p_ventana_segundos) as inicio)
  select
    coalesce((select max(r.contador) from public.rate_limits r where r.clave = p_clave and r.ventana_inicio = v.inicio), 0),
    coalesce((select max(r.contador) from public.rate_limits r
              where r.clave = p_clave and r.ventana_inicio = v.inicio - make_interval(secs => p_ventana_segundos)), 0),
    extract(epoch from p_ahora) - extract(epoch from v.inicio)
  from v;
$$;

create or replace function public.limitar_tasa_en(p_clave text, p_max integer, p_ventana_segundos integer, p_ahora timestamptz)
returns integer
language plpgsql
volatile
set search_path = ''
as $$
declare
  v_inicio timestamptz;
  v_transcurrido numeric;
  v_actual integer;
  v_anterior integer;
begin
  if p_clave is null or length(p_clave) not between 1 and 200
     or p_max is null or p_max < 1
     or p_ventana_segundos is null or p_ventana_segundos not between 1 and 3600
     or p_ahora is null then
    raise exception 'limitar_tasa: parámetros inválidos' using errcode = '22023';
  end if;

  v_inicio := public.inicio_ventana(p_ahora, p_ventana_segundos);
  v_transcurrido := extract(epoch from p_ahora) - extract(epoch from v_inicio);

  insert into public.rate_limits as rl (clave, ventana_inicio, contador)
  values (p_clave, v_inicio, 1)
  on conflict (clave, ventana_inicio) do update set contador = rl.contador + 1
  returning rl.contador into v_actual;

  select coalesce(max(contador), 0) into v_anterior
  from public.rate_limits
  where clave = p_clave and ventana_inicio = v_inicio - make_interval(secs => p_ventana_segundos);

  -- Esta llamada (ya contada en v_actual) entra si el estimado no pasa el máximo.
  if v_anterior * (1 - v_transcurrido / p_ventana_segundos) + v_actual <= p_max then
    return 0;
  end if;
  return greatest(1, public.espera_tasa(v_actual, v_anterior, p_max, p_ventana_segundos, v_transcurrido));
end;
$$;

create or replace function public.limitar_tasa(p_clave text, p_max integer, p_ventana_segundos integer)
returns integer
language sql
volatile
security definer
set search_path = ''
as $$
  select public.limitar_tasa_en(p_clave, p_max, p_ventana_segundos, now());
$$;

-- La misma estimación que limitar_tasa_en, SIN contar (para mirar un contador sin sumarle). Helper interno.
create or replace function public.estimar_tasa_en(p_clave text, p_ventana_segundos integer, p_ahora timestamptz)
returns numeric
language sql
stable
set search_path = ''
as $$
  select c.actual + c.anterior * (1 - c.transcurrido / p_ventana_segundos)
  from public.contadores_tasa(p_clave, p_ventana_segundos, p_ahora) as c;
$$;

-- consultar_tasa: 0 si una llamada más entraría en el límite; si no, los segundos hasta que entre. NO cuenta
-- ni crea nada (para mirar antes de hacer algo que solo cuenta si falla: cupones del checkout).
create or replace function public.consultar_tasa(p_clave text, p_max integer, p_ventana_segundos integer)
returns integer
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  c record;
begin
  if p_clave is null or length(p_clave) not between 1 and 200
     or p_max is null or p_max < 1
     or p_ventana_segundos is null or p_ventana_segundos not between 1 and 3600 then
    raise exception 'limitar_tasa: parámetros inválidos' using errcode = '22023';
  end if;
  select * into c from public.contadores_tasa(p_clave, p_ventana_segundos, now());
  return public.espera_tasa(c.actual, c.anterior, p_max, p_ventana_segundos, c.transcurrido);
end;
$$;

-- Varios límites en un solo viaje a la base (los niveles de la IP de una request).
-- p_limites: [{ clave, max, ventana_segundos, amplio? }] (1 a 10), del nivel MÁS ESPECÍFICO al menos.
--   amplio (de fábrica false): una red compartida (IPv6 /56, /48; IPv4 /24) o un contador global. Lo que no es
--   amplio es la conexión individual de quien llama (/64, /32).
--   1) Primero se MIRA (sin contar ni crear nada) si alguno ya está bloqueado (esta llamada lo pasaría), en
--      orden. En el primero bloqueado:
--        * si NO es amplio (la conexión de quien llama): se cuenta en él (quien martilla alarga su propio
--          bloqueo) y en nada más;
--        * si ES amplio: NO se le suma (si no, una sola IP que insiste mantiene bloqueada a toda su red sin
--          bloquearse ella); se suma en los anteriores NO amplios (su conexión individual) que ya tienen fila
--          en la ventana actual: UPDATE sin INSERT, así rotar /64 dentro de un /48 bloqueado no crea filas
--          nuevas (rate_limits no crece). Quien martilla se bloquea a sí misma y el bloqueo amplio, que no
--          crece más, se libera solo en ≤ 2 ventanas. Mientras un nivel amplio está bloqueado, ningún nivel
--          amplio crece (también un /56 puede ser compartido: el pool de /64 de un operador móvil).
--   2) Si ninguno está bloqueado, se cuentan EN ORDEN y se corta en el primero que se pase (por si otra
--      request ganó la carrera entre 1 y 2), sin contar ni crear las claves siguientes.
-- Los niveles amplios, entonces, solo crecen con requests ACEPTADAS; y el servidor solo se los manda para
-- requests que ya costaron algo (un captcha válido o un token de pedido válido: ver LIMITES_IP).
-- Sin deadlocks: cada clave pertenece a un solo nivel y todas las llamadas recorren los niveles en el
-- mismo orden (también los UPDATE del paso 1), así que dos transacciones nunca piden las mismas filas en
-- orden inverso.
-- limitar_tasas_en es lo mismo con el "ahora" explícito (tests deterministas). Helper interno.
create or replace function public.limitar_tasas_en(p_limites jsonb, p_ahora timestamptz)
returns integer
language plpgsql
volatile
set search_path = ''
as $$
declare
  r record;
  a record;
  c record;
  v_espera integer;
begin
  if p_ahora is null
     or (case when jsonb_typeof(p_limites) = 'array' then jsonb_array_length(p_limites) not between 1 and 10 else true end) then
    raise exception 'limitar_tasa: parámetros inválidos' using errcode = '22023';
  end if;
  -- (CASE y no OR: el orden de evaluación no está garantizado y los casts fallan con otro tipo)
  if exists (
    select 1 from jsonb_array_elements(p_limites) as e
    where case
            when jsonb_typeof(e) = 'object' and jsonb_typeof(e -> 'clave') = 'string'
                 and jsonb_typeof(e -> 'max') = 'number' and jsonb_typeof(e -> 'ventana_segundos') = 'number'
                 and coalesce(jsonb_typeof(e -> 'amplio'), 'boolean') = 'boolean'
              then length(e ->> 'clave') not between 1 and 200
                   or (e ->> 'max')::numeric < 1
                   or (e ->> 'ventana_segundos')::numeric not between 1 and 3600
            else true
          end
  ) then
    raise exception 'limitar_tasa: parámetros inválidos' using errcode = '22023';
  end if;

  -- 1) ¿Alguno ya está bloqueado? Solo se mira.
  for r in
    select e ->> 'clave' as clave, (e ->> 'max')::integer as max, (e ->> 'ventana_segundos')::integer as ventana_segundos,
           coalesce((e ->> 'amplio')::boolean, false) as amplio, x.i
    from jsonb_array_elements(p_limites) with ordinality as x (e, i)
    order by x.i
  loop
    select * into c from public.contadores_tasa(r.clave, r.ventana_segundos, p_ahora);
    if c.actual + c.anterior * (1 - c.transcurrido / r.ventana_segundos) + 1 > r.max then
      if not r.amplio then
        return greatest(1, public.limitar_tasa_en(r.clave, r.max, r.ventana_segundos, p_ahora));
      end if;
      for a in
        select e ->> 'clave' as clave, (e ->> 'ventana_segundos')::integer as ventana_segundos
        from jsonb_array_elements(p_limites) with ordinality as y (e, j)
        where y.j < r.i and not coalesce((e ->> 'amplio')::boolean, false)
        order by y.j
      loop
        update public.rate_limits rl
        set contador = rl.contador + 1
        where rl.clave = a.clave and rl.ventana_inicio = public.inicio_ventana(p_ahora, a.ventana_segundos);
      end loop;
      return greatest(1, public.espera_tasa(c.actual, c.anterior, r.max, r.ventana_segundos, c.transcurrido));
    end if;
  end loop;

  -- 2) Ninguno bloqueado: se cuentan todos, en orden.
  for r in
    select e ->> 'clave' as clave, (e ->> 'max')::integer as max, (e ->> 'ventana_segundos')::integer as ventana_segundos
    from jsonb_array_elements(p_limites) with ordinality as x (e, i)
    order by x.i
  loop
    v_espera := public.limitar_tasa_en(r.clave, r.max, r.ventana_segundos, p_ahora);
    if v_espera > 0 then
      return v_espera;
    end if;
  end loop;
  return 0;
end;
$$;

create or replace function public.limitar_tasas(p_limites jsonb)
returns integer
language sql
volatile
security definer
set search_path = ''
as $$
  select public.limitar_tasas_en(p_limites, now());
$$;

-- ---------------------------------------------------------------------
-- registrar_cupon_fallido: el checkout recibió un cupón que no sirve (B3: que el checkout no sea un oráculo
-- de códigos). Suma en el contador de la conexión individual (p_clave: HMAC del /64 o /32; el servidor lo
-- mira con consultar_tasa ANTES de validar el próximo código y, si se pasó, responde el 422 genérico sin
-- validar) y en el contador GLOBAL de fallidas de la vista previa ('cupon-fallidos:global', 1 hora, el
-- mismo de validar_cupon), sin cortar el checkout.
--   { conexion_superada, global_superado }   global_superado: el servidor deja un ERROR y avisa a la admin
-- ---------------------------------------------------------------------
create or replace function public.registrar_cupon_fallido(
  p_clave text, p_max integer, p_ventana_segundos integer, p_max_global_hora integer
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_clave_global constant text := 'cupon-fallidos:global';
begin
  if p_clave is null or p_clave = c_clave_global or p_max_global_hora is null or p_max_global_hora < 1 then
    raise exception 'registrar_cupon_fallido: parámetros inválidos' using errcode = '22023';
  end if;
  return jsonb_build_object(
    'conexion_superada', public.limitar_tasa_en(p_clave, p_max, p_ventana_segundos, now()) > 0,
    'global_superado', public.limitar_tasa_en(c_clave_global, p_max_global_hora, 3600, now()) > 0
  );
end;
$$;

-- Limpieza de rate_limits (la programa pg_cron cada 10 minutos; ya no se hace en las requests).
-- Las ventanas duran hasta 1 hora: lo de más de 2 horas ya no cuenta para ninguna clave. También borra los
-- presupuestos diarios de bytes de comprobantes y la cuota diaria de emails de antes de ayer (ya no cuentan).
create or replace function public.limpiar_rate_limits()
returns integer
language sql
volatile
security definer
set search_path = ''
as $$
  with borradas as (
    delete from public.rate_limits where ventana_inicio < now() - interval '2 hours' returning 1
  ), dias as (
    delete from public.bytes_comprobantes
    where dia < (now() at time zone 'America/Montevideo')::date - 1
    returning 1
  ), emails as (
    delete from public.emails_dia where dia < (now() at time zone 'UTC')::date - 1 returning 1
  )
  select ((select count(*) from borradas) + (select count(*) from dias) + (select count(*) from emails))::integer;
$$;

-- ---------------------------------------------------------------------
-- limpiar_comprobantes_viejos (B8): para que Storage no se llene con comprobantes de pedidos que ya no
-- sirven. Toma los pedidos CANCELADOS (por la admin, la clienta o por vencimiento) hace más de p_dias días
-- (desde su último evento 'cancelado'; si no tiene, desde updated_at) que todavía tienen comprobantes, los
-- DESVINCULA del pedido (comprobantes = '{}', comprobante_path = null, con un evento) y devuelve sus paths
-- (sin repetir) para que quien la llama los borre del bucket `comprobantes`. Hasta 500 pedidos por llamada
-- (se llama de nuevo mientras devuelva algo); FOR UPDATE SKIP LOCKED: un pedido que se está tocando justo
-- ahora queda para la próxima. Un pedido reactivado (pago tardío) ya no está cancelado: no se toca.
-- El endpoint/cron que borra los archivos de Storage es de la fase 5/8 (README). Solo service role.
-- ---------------------------------------------------------------------
create or replace function public.limpiar_comprobantes_viejos(p_dias integer default 30)
returns text[]
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_paths text[];
begin
  if p_dias is null or p_dias not between 1 and 3650 then
    raise exception 'limpiar_comprobantes_viejos: parámetros inválidos' using errcode = '22023';
  end if;
  with viejos as (
    select o.id, o.comprobantes, o.comprobante_path
    from public.orders o
    where o.estado = 'cancelado'
      and (cardinality(o.comprobantes) > 0 or o.comprobante_path is not null)
      and coalesce(
            (select max(e.created_at) from public.order_events e where e.order_id = o.id and e.estado = 'cancelado'),
            o.updated_at
          ) < now() - make_interval(days => p_dias)
    order by o.id
    limit 500
    for update of o skip locked
  ), limpiados as (
    update public.orders o
    set comprobantes = '{}', comprobante_path = null
    from viejos v
    where o.id = v.id
    returning o.id, v.comprobantes, v.comprobante_path
  ), eventos as (
    -- (Un WITH que modifica se ejecuta entero aunque la consulta principal no lo lea.)
    insert into public.order_events (order_id, estado, nota, actor)
    select l.id, 'cancelado', 'Comprobantes desvinculados por antigüedad (se borran de Storage)', 'sistema'
    from limpiados l
  )
  select coalesce(array_agg(distinct p.path order by p.path), '{}')
  into v_paths
  from limpiados l
  cross join lateral unnest(l.comprobantes || l.comprobante_path) as p (path)
  where p.path is not null;
  return v_paths;
end;
$$;

-- ---------------------------------------------------------------------
-- consultar_bytes_comprobante: ¿entra un archivo de p_bytes en el presupuesto diario de bytes de
-- comprobantes de esta conexión individual (p_clave: HMAC del /64 o /32, nunca la IP; día de Montevideo)?
-- SOLO MIRA (un SELECT, sin crear ni sumar nada): lo que se descuenta lo descuenta registrar_comprobante,
-- atómico y solo si el comprobante queda registrado. El servidor lo usa con el pedido ya identificado por su
-- token: antes de leer el cuerpo (p_bytes = 0: ¿queda algo?) y antes de subir el archivo (su tamaño).
--   p_bytes = 0 → ok si todavía queda algo;  p_bytes > 0 → ok si usados + p_bytes <= p_max_bytes.
--   { ok, usados }
-- ---------------------------------------------------------------------
create or replace function public.consultar_bytes_comprobante(p_clave text, p_bytes bigint, p_max_bytes bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_usados bigint;
begin
  if p_clave is null or p_clave !~ '^[a-z0-9-]{1,60}:[0-9a-f]{32}$'
     or p_bytes is null or p_bytes not between 0 and 100 * 1024 * 1024
     or p_max_bytes is null or p_max_bytes not between 1 and 1024 * 1024 * 1024 then
    raise exception 'consultar_bytes_comprobante: parámetros inválidos' using errcode = '22023';
  end if;
  v_usados := coalesce((
    select b.bytes from public.bytes_comprobantes b
    where b.clave = p_clave and b.dia = (now() at time zone 'America/Montevideo')::date
  ), 0);
  return jsonb_build_object(
    'ok', case when p_bytes = 0 then v_usados < p_max_bytes else v_usados + p_bytes <= p_max_bytes end,
    'usados', v_usados
  );
end;
$$;

-- ---------------------------------------------------------------------
-- registrar_aviso_admin: ¿se puede mandar ahora un aviso por email a la admin de este tipo
-- ('comprobante', 'alerta-cupones', 'alerta-emails', 'alerta-cuota-emails', 'alerta-turnstile')? Lee
-- settings.email_avisos_admin (NULL → no se avisa y no cuenta nada) y aplica:
--   * un presupuesto de p_max_hora por hora y por tipo (ventana deslizante exacta: las fechas de los
--     enviados de la última hora);
--   * los tipos 'alerta-…', además, como mucho c_max_alertas_dia por tipo en las últimas 24 h (de ellos se
--     guardan las fechas de 24 h);
--   * la cuota diaria de emails de la tienda (reservar_email_dia): los tipos 'alerta-…' son críticos (van
--     por su propio cupo, sin gastar la cuota normal); los demás (comprobante), no.
-- Lo que no entra se cuenta en `omitidos` y, si trae p_numero (el pedido del aviso), se guarda en
-- `omitidos_numeros` (sin repetir, como mucho 50): el próximo que sale los lista (un aviso real tapado por
-- muchos falsos no se pierde). Bajo el lock de la fila del tipo (y después, el de la cuota del día).
--   { ok: true, email, omitidos, omitidos_numeros, alerta_cuota }
--       alerta_cuota: este aviso llegó al 80 % de la cuota del día (una vez por día)
--   { ok: false, motivo: 'sin_email' | 'presupuesto' | 'cuota_dia' }
-- ---------------------------------------------------------------------
create or replace function public.registrar_aviso_admin(p_tipo text, p_max_hora integer, p_numero bigint default null)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_max_listados constant integer := 50;
  c_max_alertas_dia constant integer := 3;
  v_email text;
  v_fila public.avisos_admin;
  v_enviados timestamptz[];
  v_cuota jsonb;
  v_motivo text;
  v_alerta boolean := p_tipo like 'alerta-%';
begin
  if p_tipo is null or p_tipo !~ '^[a-z][a-z0-9-]{1,40}$' or p_max_hora is null or p_max_hora not between 1 and 100
     or p_numero <= 0 then
    raise exception 'registrar_aviso_admin: parámetros inválidos' using errcode = '22023';
  end if;
  select s.email_avisos_admin into v_email from public.settings s where s.id = 1;
  if v_email is null then
    return jsonb_build_object('ok', false, 'motivo', 'sin_email');
  end if;
  insert into public.avisos_admin (tipo) values (p_tipo) on conflict (tipo) do nothing;
  select * into strict v_fila from public.avisos_admin a where a.tipo = p_tipo for update;
  -- Las alertas guardan las fechas de 24 h (para su tope diario); los demás, las de la última hora.
  select coalesce(array_agg(x order by x), '{}') into v_enviados
  from unnest(v_fila.enviados) as x
  where x > now() - (case when v_alerta then interval '24 hours' else interval '1 hour' end);

  if (select count(*) from unnest(v_enviados) as x where x > now() - interval '1 hour') >= p_max_hora
     or (v_alerta and cardinality(v_enviados) >= c_max_alertas_dia) then
    v_motivo := 'presupuesto';
  else
    v_cuota := public.reservar_email_dia(v_alerta);
    if not (v_cuota ->> 'ok')::boolean then
      v_motivo := 'cuota_dia';
    end if;
  end if;
  if v_motivo is not null then
    update public.avisos_admin a
    set enviados = v_enviados,
        omitidos = a.omitidos + 1,
        omitidos_numeros = case
          when p_numero is null or p_numero = any (a.omitidos_numeros) or cardinality(a.omitidos_numeros) >= c_max_listados
            then a.omitidos_numeros
          else a.omitidos_numeros || p_numero
        end
    where a.tipo = p_tipo;
    return jsonb_build_object('ok', false, 'motivo', v_motivo);
  end if;

  update public.avisos_admin a set enviados = v_enviados || now(), omitidos = 0, omitidos_numeros = '{}' where a.tipo = p_tipo;
  return jsonb_build_object(
    'ok', true, 'email', v_email, 'omitidos', v_fila.omitidos, 'omitidos_numeros', to_jsonb(v_fila.omitidos_numeros),
    'alerta_cuota', (v_cuota ->> 'alerta')::boolean
  );
end;
$$;

-- ---------------------------------------------------------------------
-- validar_cupon: vista previa en el carrito (el checkout revalida todo). No revela usos ni si el
-- código existe: cualquier cupón que no se pueda usar da el mismo mensaje.
--
-- Contador GLOBAL de validaciones fallidas (fuerza bruta repartida en muchas IPs, cada una debajo de su
-- rate limit): cada fallida suma en 'cupon-fallidos:global' (ventana deslizante de 1 hora). Mientras pase
-- de p_max_fallidos_hora, TODAS las validaciones nuevas responden { error: 'limite_global' } (el servidor
-- da 429 y deja un ERROR en el log): si solo se cortaran las fallidas, el 429 mismo diría "ese no es" y un
-- 200 "ese sí", y el ataque seguiría igual. El checkout (con Turnstile) sigue validando el cupón normal.
--   { ok: true, cupon } | { ok: false, motivo } | { ok: false, error: 'limite_global' }
-- ---------------------------------------------------------------------
create or replace function public.validar_cupon(p_codigo text, p_max_fallidos_hora integer)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c_clave constant text := 'cupon-fallidos:global';
  c_ventana constant integer := 3600;
  v_cupon public.coupons;
  v_motivo text;
begin
  if p_max_fallidos_hora is null or p_max_fallidos_hora < 1 then
    raise exception 'validar_cupon: parámetros inválidos' using errcode = '22023';
  end if;
  if public.estimar_tasa_en(c_clave, c_ventana, now()) >= p_max_fallidos_hora then
    return jsonb_build_object('ok', false, 'error', 'limite_global');
  end if;
  select * into v_cupon from public.coupons c where lower(c.codigo::text) = lower(trim(coalesce(p_codigo, '')));
  v_motivo := public.motivo_cupon(v_cupon);
  if v_motivo is null then
    return jsonb_build_object('ok', true, 'cupon', public.cupon_json(v_cupon));
  end if;
  if public.limitar_tasa_en(c_clave, p_max_fallidos_hora, c_ventana, now()) > 0 then
    return jsonb_build_object('ok', false, 'error', 'limite_global');
  end if;
  return jsonb_build_object('ok', false, 'motivo', v_motivo);
end;
$$;

-- ---------------------------------------------------------------------
-- estado_cron: para el panel de la admin (fase 5). ¿Está pg_cron? ¿Están programados (y activos) los
-- jobs de SHE GLAM? ¿Cómo salió la última corrida de cada uno y cuántas fallaron en las últimas 24 h?
-- Si las tablas de pg_cron (cron.job, cron.job_run_details) no existen, lo dice en lugar de fallar.
--   { ok, pg_cron_instalado, tablas_cron, historial_disponible, jobs: [{ nombre, programacion, comando,
--     activo, ultima_corrida: { estado, mensaje, inicio, fin } | null, fallas_24h }], faltan: [nombres],
--     mensaje }
-- Solo service_role.
-- ---------------------------------------------------------------------
create or replace function public.estado_cron()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  c_jobs constant text[] := array['sheglam-expirar-reservas', 'sheglam-limpiar-rate-limits'];
  v_instalado boolean := exists (select 1 from pg_catalog.pg_extension where extname = 'pg_cron');
  v_tabla_jobs boolean := pg_catalog.to_regclass('cron.job') is not null;
  v_historial boolean := pg_catalog.to_regclass('cron.job_run_details') is not null;
  v_jobs jsonb := '[]'::jsonb;
  v_faltan text[];
  v_fallas integer;
  v_mensaje text;
begin
  -- SQL dinámico: si el esquema cron no existe, una consulta estática no se podría ni preparar.
  if v_tabla_jobs and v_historial then
    execute $sql$
      select coalesce(jsonb_agg(jsonb_build_object(
               'nombre', j.jobname, 'programacion', j.schedule, 'comando', j.command, 'activo', j.active,
               'ultima_corrida', u.corrida, 'fallas_24h', f.n
             ) order by j.jobname), '[]'::jsonb)
      from cron.job j
      left join lateral (
        select jsonb_build_object('estado', d.status, 'mensaje', left(d.return_message, 500),
                                  'inicio', d.start_time, 'fin', d.end_time) as corrida
        from cron.job_run_details d
        where d.jobid = j.jobid
        order by d.start_time desc nulls last
        limit 1
      ) u on true
      cross join lateral (
        select count(*)::integer as n
        from cron.job_run_details d
        where d.jobid = j.jobid and d.status = 'failed' and d.start_time > now() - interval '24 hours'
      ) f
      where j.jobname = any ($1)
    $sql$ into v_jobs using c_jobs;
  elsif v_tabla_jobs then
    execute $sql$
      select coalesce(jsonb_agg(jsonb_build_object(
               'nombre', j.jobname, 'programacion', j.schedule, 'comando', j.command, 'activo', j.active,
               'ultima_corrida', null, 'fallas_24h', 0
             ) order by j.jobname), '[]'::jsonb)
      from cron.job j
      where j.jobname = any ($1)
    $sql$ into v_jobs using c_jobs;
  end if;

  select coalesce(array_agg(nombre order by nombre), '{}') into v_faltan
  from unnest(c_jobs) as nombre
  where not exists (
    select 1 from jsonb_array_elements(v_jobs) as j
    where j ->> 'nombre' = nombre and (j ->> 'activo')::boolean
  );
  select coalesce(sum((j ->> 'fallas_24h')::integer), 0) into v_fallas from jsonb_array_elements(v_jobs) as j;

  v_mensaje := case
    when not v_instalado and not v_tabla_jobs then
      'pg_cron no está instalado: las reservas vencidas NO se liberan solas. Activalo en Supabase → Database → Extensions y programá los jobs (README).'
    when not v_tabla_jobs then
      'pg_cron figura instalado pero no se encontró cron.job: revisá la instalación.'
    when cardinality(v_faltan) > 0 then
      'Faltan programar (o están pausados): ' || array_to_string(v_faltan, ', ') || '.'
    when v_fallas > 0 then
      'Hubo ' || v_fallas || ' corridas con error en las últimas 24 h: revisá cron.job_run_details.'
    when not v_historial then
      'Los jobs están programados (pg_cron no guarda historial de corridas).'
    else 'pg_cron está corriendo los jobs de la tienda.'
  end;

  return jsonb_build_object(
    'ok', v_instalado and v_tabla_jobs and cardinality(v_faltan) = 0 and v_fallas = 0,
    'pg_cron_instalado', v_instalado,
    'tablas_cron', v_tabla_jobs,
    'historial_disponible', v_historial,
    'jobs', v_jobs,
    'faltan', to_jsonb(v_faltan),
    'mensaje', v_mensaje
  );
end;
$$;

-- ---------------------------------------------------------------------
-- Configuración pública (20261115000002_rls.sql): con los plazos nuevos de reserva (la tienda los muestra
-- en el checkout). El tope por variante y los plazos internos (red compartida, revisar contacto) no van.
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
    'efectivo_metodos_envio', to_jsonb(s.efectivo_metodos_envio)
  )
  from public.settings s
  where s.id = 1;
$$;

-- ---------------------------------------------------------------------
-- Permisos: solo service_role. Los helpers internos, nadie (los usan las funciones de arriba,
-- que corren como su dueño).
-- ---------------------------------------------------------------------
revoke all on function public.categorias_con_ancestras(uuid) from public, anon, authenticated, service_role;
revoke all on function public.cupon_disponible(public.coupons) from public, anon, authenticated, service_role;
revoke all on function public.motivo_cupon(public.coupons) from public, anon, authenticated, service_role;
revoke all on function public.cupon_json(public.coupons) from public, anon, authenticated, service_role;
revoke all on function public.formato_numero_pedido(bigint) from public, anon, authenticated, service_role;
revoke all on function public.horas_reserva(public.metodo_pago) from public, anon, authenticated, service_role;
revoke all on function public.limitar_tasa_en(text, integer, integer, timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.limitar_tasas_en(jsonb, timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.estimar_tasa_en(text, integer, timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.inicio_ventana(timestamptz, integer) from public, anon, authenticated, service_role;
revoke all on function public.espera_tasa(integer, integer, integer, integer, numeric) from public, anon, authenticated, service_role;
revoke all on function public.contadores_tasa(text, integer, timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.reservar_email_dia(boolean) from public, anon, authenticated, service_role;
revoke all on function public.expirar_reserva(uuid) from public, anon, authenticated, service_role;
-- Función pura de la columna generada orders.email_normalizado: la necesita quien escribe en orders
-- (crear_pedido como dueño; el panel de la fase 5 como authenticated). anon no.
revoke all on function public.normalizar_email(text) from public, anon;
grant execute on function public.normalizar_email(text) to authenticated, service_role;
-- Solo el dueño (pg_cron corre como postgres). PostgREST no puede llamar procedimientos igual.
revoke all on procedure public.expirar_reservas_proc(integer) from public, anon, authenticated, service_role;

revoke all on function public.datos_checkout(uuid[], text) from public, anon, authenticated;
revoke all on function public.pedido_idempotente(text) from public, anon, authenticated;
revoke all on function public.crear_pedido(jsonb, jsonb) from public, anon, authenticated;
revoke all on function public.liberar_reserva(uuid, text, text) from public, anon, authenticated;
revoke all on function public.expirar_reservas() from public, anon, authenticated;
revoke all on function public.marcar_pagado(uuid, text) from public, anon, authenticated;
revoke all on function public.reactivar_pedido(uuid, text) from public, anon, authenticated;
revoke all on function public.pedido_cliente(bigint, text) from public, anon, authenticated;
revoke all on function public.registrar_comprobante(bigint, text, text, text, bigint, bigint) from public, anon, authenticated;
revoke all on function public.cancelar_pedido_cliente(bigint, text) from public, anon, authenticated;
revoke all on function public.registrar_email_pedido(uuid, integer, integer, integer, integer) from public, anon, authenticated;
revoke all on function public.limitar_tasa(text, integer, integer) from public, anon, authenticated;
revoke all on function public.limitar_tasas(jsonb) from public, anon, authenticated;
revoke all on function public.consultar_tasa(text, integer, integer) from public, anon, authenticated;
revoke all on function public.registrar_cupon_fallido(text, integer, integer, integer) from public, anon, authenticated;
revoke all on function public.limpiar_rate_limits() from public, anon, authenticated;
revoke all on function public.limpiar_comprobantes_viejos(integer) from public, anon, authenticated;
revoke all on function public.validar_cupon(text, integer) from public, anon, authenticated;
revoke all on function public.estado_cron() from public, anon, authenticated;
revoke all on function public.consultar_bytes_comprobante(text, bigint, bigint) from public, anon, authenticated;
revoke all on function public.registrar_aviso_admin(text, integer, bigint) from public, anon, authenticated;

grant execute on function public.datos_checkout(uuid[], text) to service_role;
grant execute on function public.pedido_idempotente(text) to service_role;
grant execute on function public.crear_pedido(jsonb, jsonb) to service_role;
grant execute on function public.liberar_reserva(uuid, text, text) to service_role;
grant execute on function public.expirar_reservas() to service_role;
grant execute on function public.marcar_pagado(uuid, text) to service_role;
grant execute on function public.reactivar_pedido(uuid, text) to service_role;
grant execute on function public.pedido_cliente(bigint, text) to service_role;
grant execute on function public.registrar_comprobante(bigint, text, text, text, bigint, bigint) to service_role;
grant execute on function public.cancelar_pedido_cliente(bigint, text) to service_role;
grant execute on function public.registrar_email_pedido(uuid, integer, integer, integer, integer) to service_role;
grant execute on function public.limitar_tasa(text, integer, integer) to service_role;
grant execute on function public.limitar_tasas(jsonb) to service_role;
grant execute on function public.consultar_tasa(text, integer, integer) to service_role;
grant execute on function public.registrar_cupon_fallido(text, integer, integer, integer) to service_role;
grant execute on function public.limpiar_rate_limits() to service_role;
grant execute on function public.limpiar_comprobantes_viejos(integer) to service_role;
grant execute on function public.validar_cupon(text, integer) to service_role;
grant execute on function public.estado_cron() to service_role;
grant execute on function public.consultar_bytes_comprobante(text, bigint, bigint) to service_role;
grant execute on function public.registrar_aviso_admin(text, integer, bigint) to service_role;

-- Índice para liberar/marcar pagado por variante y para reportes.
create index if not exists order_items_variant_idx on public.order_items (variant_id);

-- ---------------------------------------------------------------------
-- pg_cron: expirar reservas cada 15 minutos (un pedido por transacción) y limpiar rate_limits cada 10.
-- Supabase la tiene (activala en Database → Extensions); PGlite (tests) no. Si no está o no se puede
-- programar, la migración NO falla pero avisa con un NOTICE: sin esto las reservas vencidas no se
-- liberan solas y rate_limits crece sin límite.
-- ---------------------------------------------------------------------
do $$
declare
  c_comandos constant text := 'select cron.schedule(''sheglam-expirar-reservas'', ''*/15 * * * *'', ''call public.expirar_reservas_proc()''); '
                           || 'select cron.schedule(''sheglam-limpiar-rate-limits'', ''*/10 * * * *'', ''select public.limpiar_rate_limits()'');';
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    begin
      create extension if not exists pg_cron;
      execute $cron$ select cron.schedule('sheglam-expirar-reservas', '*/15 * * * *', 'call public.expirar_reservas_proc()') $cron$;
      execute $cron$ select cron.schedule('sheglam-limpiar-rate-limits', '*/10 * * * *', 'select public.limpiar_rate_limits()') $cron$;
    exception when others then
      raise notice 'SHE GLAM: no se pudo programar pg_cron (%). Las reservas vencidas NO se liberan solas: activá pg_cron y corré  %', sqlerrm, c_comandos;
    end;
  else
    raise notice 'SHE GLAM: pg_cron no está disponible. Las reservas vencidas NO se liberan solas (ni se limpia rate_limits): activalo (Supabase → Database → Extensions) y corré  %', c_comandos;
  end if;
end;
$$;
