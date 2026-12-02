-- =====================================================================
-- Fase 6b: funciones con datos de clientas.
--   * Newsletter con DOBLE OPT-IN (Ley 18.331): alta con consentimiento explícito (fecha, origen y versión
--     del texto), email de confirmación con link firmado (HMAC en el servidor) y baja con un link firmado en
--     cada email. Una suscripción recién confirmada queda activa; una baja queda registrada (para no volver a
--     escribirle) hasta que la persona se vuelva a suscribir Y lo confirme con el link de esa nueva alta (una
--     re-alta la puede pedir cualquiera que sepa el email: sola, no toca la baja).
--   * "Avisame cuando vuelva" (stock_alerts): una alta por variante y email; cuando la variante vuelve a tener
--     stock disponible (guardado en el panel, cancelación o vencimiento de una reserva, lo que sea) un trigger
--     la ENCOLA, y POST /api/avisos-stock/enviar (cron con CRON_SECRET) la reclama y manda UN email por alta.
--   * Seguimiento de pedido por número + email (anti-enumeración: lo mismo exista o no).
--   * Sección "Clientas" del panel (admin_*).
--
-- Presupuestos de email: los de newsletter y avisos de stock gastan la cuota diaria de la tienda
-- (reservar_email_dia, settings.max_emails_dia) y, además, un SUBTOPE propio (settings.
-- max_emails_suscripciones_dia, editable desde el panel → Clientas): un abuso del formulario nunca deja sin
-- cupo a las confirmaciones de pedidos. Por destinatario (email normalizado) las confirmaciones de newsletter
-- tienen intervalo y tope por día (parámetros desde src/lib/checkout/limites.ts).
--
-- Todo con SECURITY DEFINER y search_path vacío. anon NO lee ni escribe estas tablas: el servidor usa la
-- service role (y la admin, las funciones admin_* con su JWT).
-- =====================================================================

-- ---------------------------------------------------------------------
-- settings: topes editables desde el panel (Clientas → Ajustes).
-- ---------------------------------------------------------------------
alter table public.settings
  add column max_emails_suscripciones_dia integer not null default 30
    constraint settings_max_emails_suscripciones_dia_check check (max_emails_suscripciones_dia between 0 and 10000),
  add column max_avisos_stock_por_email integer not null default 10
    constraint settings_max_avisos_stock_por_email_check check (max_avisos_stock_por_email between 1 and 100);

-- Subcontador del día (UTC) de los emails de newsletter y avisos de stock (también suman en `enviados`).
alter table public.emails_dia
  add column suscripciones integer not null default 0 check (suscripciones >= 0);

-- ---------------------------------------------------------------------
-- newsletter_subscribers
--   pendiente: confirmado_at null y baja_at null · activa: confirmado_at y sin baja · baja: baja_at (aunque
--   tenga una re-alta sin confirmar: consentimiento_at > baja_at; confirmado_at queda el de antes).
-- El email se guarda en minúsculas y sin espacios (lo hace suscribir_newsletter); email_normalizado (sin
-- "+etiqueta", Gmail sin puntos) es para los presupuestos por buzón.
-- ---------------------------------------------------------------------
alter table public.newsletter_subscribers
  add column email_normalizado text generated always as (public.normalizar_email(email::text)) stored,
  add column consentimiento_origen text not null default 'pagina'
    constraint newsletter_consentimiento_origen_check check (consentimiento_origen in ('footer', 'inicio', 'pagina')),
  add column consentimiento_version text not null default '2026-11'
    constraint newsletter_consentimiento_version_check check (length(consentimiento_version) between 1 and 20),
  add column confirmado_at timestamptz,
  add column confirmacion_enviada_at timestamptz,
  add column confirmaciones_ventana_at timestamptz,
  add column confirmaciones_en_ventana integer not null default 0 check (confirmaciones_en_ventana >= 0),
  add column baja_origen text
    constraint newsletter_baja_origen_check check (baja_origen is null or baja_origen in ('link', 'un_clic', 'admin')),
  add constraint newsletter_email_valido check (length(email::text) between 3 and 120 and strpos(email::text, '@') > 1);
create index newsletter_email_normalizado_idx on public.newsletter_subscribers (email_normalizado);

-- ---------------------------------------------------------------------
-- stock_alerts
--   encolado_at: la variante volvió a tener stock (trigger) → la reclama el envío.
--   notificado_at: se mandó (o se está mandando) el email: UNA notificación por alta.
--   intentos: envíos que fallaron en Resend (se reintenta hasta 3 veces).
--   baja_at: la clienta pidió no recibir más avisos (link del email).
-- ---------------------------------------------------------------------
alter table public.stock_alerts
  add column email_normalizado text generated always as (public.normalizar_email(email::text)) stored,
  add column consentimiento_at timestamptz not null default now(),
  add column encolado_at timestamptz,
  add column intentos integer not null default 0 check (intentos between 0 and 10),
  add column baja_at timestamptz,
  add constraint stock_alerts_email_valido check (length(email::text) between 3 and 120 and strpos(email::text, '@') > 1);
create index stock_alerts_email_pendientes_idx on public.stock_alerts (email_normalizado)
  where notificado_at is null and baja_at is null;
create index stock_alerts_encolados_idx on public.stock_alerts (encolado_at)
  where encolado_at is not null and notificado_at is null and baja_at is null;

-- admin_eventos: también las bajas que hace la admin.
alter table public.admin_eventos drop constraint admin_eventos_entidad_check;
alter table public.admin_eventos
  add constraint admin_eventos_entidad_check check (entidad in (
    'producto', 'variante', 'imagen', 'pedido',
    'banner', 'anuncio', 'look', 'instagram', 'foto_clienta', 'guia_talles', 'coleccion', 'conjunto',
    'categoria', 'relaciones', 'cupon', 'promo', 'configuracion', 'suscriptora'));

-- ---------------------------------------------------------------------
-- Encolar avisos: cuando una variante pasa de "sin stock disponible" (0, o archivada) a tener disponible.
-- Cubre cualquier camino: admin_guardar_producto, liberar_reserva (cancelación / vencimiento),
-- reactivar una variante archivada, un UPDATE a mano. Las que ya estaban encoladas no se tocan (orden FIFO).
-- ---------------------------------------------------------------------
create or replace function public.encolar_avisos_stock()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.archivada_at is null and new.stock - new.stock_reservado > 0
     and (old.archivada_at is not null or old.stock - old.stock_reservado <= 0) then
    update public.stock_alerts a
    set encolado_at = now()
    where a.variant_id = new.id and a.notificado_at is null and a.baja_at is null and a.encolado_at is null;
  end if;
  return null;
end;
$$;
create trigger product_variants_encolar_avisos
  after update of stock, stock_reservado, archivada_at on public.product_variants
  for each row execute function public.encolar_avisos_stock();

-- ---------------------------------------------------------------------
-- reservar_email_suscripcion: un email de newsletter o de aviso de stock. Primero el subtope del día
-- (settings.max_emails_suscripciones_dia; 0 = no se manda ninguno) y después la cuota diaria de la tienda
-- (reservar_email_dia: también suma en `enviados` y puede devolver la alerta del 80 %).
--   { ok, motivo: null | 'subtope' | 'cuota', alerta }
-- Helper interno (bajo el lock de la fila del día).
-- ---------------------------------------------------------------------
create or replace function public.reservar_email_suscripcion()
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_dia date := (now() at time zone 'UTC')::date;
  v_max integer;
  v_usados integer;
  v_cuota jsonb;
begin
  select s.max_emails_suscripciones_dia into strict v_max from public.settings s where s.id = 1;
  insert into public.emails_dia (dia) values (v_dia) on conflict (dia) do nothing;
  select e.suscripciones into strict v_usados from public.emails_dia e where e.dia = v_dia for update;
  if v_usados >= v_max then
    return jsonb_build_object('ok', false, 'motivo', 'subtope', 'alerta', false);
  end if;
  v_cuota := public.reservar_email_dia(false);
  if not (v_cuota ->> 'ok')::boolean then
    return jsonb_build_object('ok', false, 'motivo', 'cuota', 'alerta', false);
  end if;
  update public.emails_dia e set suscripciones = e.suscripciones + 1 where e.dia = v_dia;
  return jsonb_build_object('ok', true, 'motivo', null, 'alerta', coalesce((v_cuota ->> 'alerta')::boolean, false));
end;
$$;

-- Email "de clienta" válido para estas tablas: minúsculas, sin espacios, 3 a 120, con @ y un punto en el dominio.
-- (El servidor ya lo validó con Zod: esto es la defensa en profundidad.)
create or replace function public.email_clienta_valido(p_email text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select p_email is not null
     and length(p_email) between 3 and 120
     and p_email = lower(btrim(p_email))
     and p_email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$';
$$;

-- ---------------------------------------------------------------------
-- suscribir_newsletter: alta (o re-alta) con consentimiento y, si corresponde, reserva del email de
-- confirmación. La respuesta al navegador es SIEMPRE la misma (no revela si el email ya estaba).
--   p_intervalo_segundos: mínimo entre dos confirmaciones al mismo buzón (email normalizado).
--   p_max_por_destinatario_dia: confirmaciones por buzón en 24 h (sumando sus variantes +etiqueta / puntos).
--   { enviar, motivo, id, consentimiento, alerta_cuota }
--     enviar=true: el servidor manda la confirmación (el email ya quedó contado en la cuota).
--     motivo: 'enviar' | 'activa' (ya estaba confirmada: no se manda nada) | 'intervalo' | 'destinatario' |
--             'subtope' | 'cuota'.
--     consentimiento: consentimiento_at en microsegundos desde epoch. Va FIRMADO en el link de confirmación:
--             confirmar_newsletter sabe así qué consentimiento confirma ese link.
-- Una re-alta de un email dado de baja NO toca la baja (baja_at, baja_origen) ni confirmado_at: registra el
-- consentimiento nuevo (pendiente) y manda la confirmación como cualquier alta (mismos presupuestos, misma
-- respuesta). La baja se levanta recién en confirmar_newsletter, con el link de ese consentimiento.
-- ---------------------------------------------------------------------
create or replace function public.suscribir_newsletter(
  p_email text,
  p_origen text,
  p_version text,
  p_intervalo_segundos integer,
  p_max_por_destinatario_dia integer
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_email text := p_email;
  v_norm text;
  v_fila public.newsletter_subscribers;
  v_enviados integer;
  v_ultimo timestamptz;
  v_cuota jsonb;
  v_consentimiento bigint;
begin
  if not public.email_clienta_valido(v_email)
     or p_origen is null or p_origen not in ('footer', 'inicio', 'pagina')
     or p_version is null or length(p_version) not between 1 and 20
     or p_intervalo_segundos is null or p_intervalo_segundos not between 0 and 86400
     or p_max_por_destinatario_dia is null or p_max_por_destinatario_dia not between 1 and 20 then
    raise exception 'suscribir_newsletter: parámetros inválidos' using errcode = '22023';
  end if;
  v_norm := public.normalizar_email(v_email);
  -- Un buzón por vez: dos altas simultáneas no mandan dos confirmaciones.
  perform pg_advisory_xact_lock(hashtextextended('sg-newsletter:' || v_norm, 0));

  insert into public.newsletter_subscribers (email, consentimiento_at, consentimiento_origen, consentimiento_version)
  values (v_email, now(), p_origen, p_version)
  on conflict (email) do nothing;
  -- operator(extensions.=): con search_path vacío, un = a secas compararía como text (distingue mayúsculas).
  select * into strict v_fila from public.newsletter_subscribers n
  where n.email operator(extensions.=) v_email::extensions.citext for update;

  if v_fila.confirmado_at is not null and v_fila.baja_at is null then
    return jsonb_build_object('enviar', false, 'motivo', 'activa', 'id', v_fila.id,
                              'consentimiento', (extract(epoch from v_fila.consentimiento_at) * 1000000)::bigint,
                              'alerta_cuota', false);
  end if;

  -- Consentimiento nuevo (alta, pendiente que lo vuelve a pedir o re-alta después de una baja): pendiente de
  -- confirmar (doble opt-in otra vez). La baja NO se toca: esto lo puede pedir cualquiera que sepa el email, así
  -- que la baja sigue vigente (no se le escribe y la limpieza no borra la fila) hasta que la persona confirme
  -- con el link de ESTE consentimiento (confirmar_newsletter).
  update public.newsletter_subscribers n
  set consentimiento_at = now(), consentimiento_origen = p_origen, consentimiento_version = p_version
  where n.id = v_fila.id
  returning * into v_fila;
  v_consentimiento := (extract(epoch from v_fila.consentimiento_at) * 1000000)::bigint;

  select coalesce(sum(n.confirmaciones_en_ventana) filter (where n.confirmaciones_ventana_at > now() - interval '24 hours'), 0),
         max(n.confirmacion_enviada_at)
  into v_enviados, v_ultimo
  from public.newsletter_subscribers n
  where n.email_normalizado = v_norm;
  if v_ultimo is not null and v_ultimo > now() - make_interval(secs => p_intervalo_segundos) then
    return jsonb_build_object('enviar', false, 'motivo', 'intervalo', 'id', v_fila.id, 'consentimiento', v_consentimiento,
                              'alerta_cuota', false);
  end if;
  if v_enviados >= p_max_por_destinatario_dia then
    return jsonb_build_object('enviar', false, 'motivo', 'destinatario', 'id', v_fila.id, 'consentimiento', v_consentimiento,
                              'alerta_cuota', false);
  end if;

  v_cuota := public.reservar_email_suscripcion();
  if not (v_cuota ->> 'ok')::boolean then
    return jsonb_build_object('enviar', false, 'motivo', v_cuota ->> 'motivo', 'id', v_fila.id, 'consentimiento', v_consentimiento,
                              'alerta_cuota', false);
  end if;

  update public.newsletter_subscribers n
  set confirmacion_enviada_at = now(),
      confirmaciones_en_ventana = case when n.confirmaciones_ventana_at > now() - interval '24 hours'
                                       then n.confirmaciones_en_ventana + 1 else 1 end,
      confirmaciones_ventana_at = case when n.confirmaciones_ventana_at > now() - interval '24 hours'
                                       then n.confirmaciones_ventana_at else now() end
  where n.id = v_fila.id;
  return jsonb_build_object('enviar', true, 'motivo', 'enviar', 'id', v_fila.id, 'consentimiento', v_consentimiento,
                            'alerta_cuota', coalesce((v_cuota ->> 'alerta')::boolean, false));
end;
$$;

-- ---------------------------------------------------------------------
-- confirmar_newsletter: el link del email ya se verificó (HMAC y vencimiento) en el servidor.
--   p_consentimiento: el consentimiento que confirma ese link (consentimiento_at en microsegundos desde epoch,
--   como lo devolvió suscribir_newsletter; va firmado en el link).
--   { ok, estado: 'confirmada' | 'ya_confirmada' | 'baja' | 'no_existe' }
-- Con una baja registrada solo la levanta la confirmación de un consentimiento POSTERIOR a la baja (una
-- re-alta): consentimiento_at > baja_at y el consentimiento del link también. Un link viejo (de antes de la
-- baja) no la revive, aunque haya una re-alta pendiente: hay que confirmar con el link nuevo. Un empate con
-- la baja no alcanza (lado seguro). Comparado en microsegundos enteros: sin redondeos.
-- ---------------------------------------------------------------------
create or replace function public.confirmar_newsletter(p_id uuid, p_consentimiento bigint)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_fila public.newsletter_subscribers;
begin
  if p_id is null or p_consentimiento is null or p_consentimiento <= 0 then
    raise exception 'confirmar_newsletter: parámetros inválidos' using errcode = '22023';
  end if;
  select * into v_fila from public.newsletter_subscribers n where n.id = p_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'estado', 'no_existe');
  end if;
  if v_fila.baja_at is not null then
    if v_fila.consentimiento_at <= v_fila.baja_at
       or p_consentimiento <= (extract(epoch from v_fila.baja_at) * 1000000)::bigint
       -- Un consentimiento que la fila no tuvo (posterior al último): el servidor nunca lo firmó.
       or p_consentimiento > (extract(epoch from v_fila.consentimiento_at) * 1000000)::bigint then
      return jsonb_build_object('ok', false, 'estado', 'baja');
    end if;
    update public.newsletter_subscribers n
    set baja_at = null, baja_origen = null, confirmado_at = now()
    where n.id = p_id;
    return jsonb_build_object('ok', true, 'estado', 'confirmada');
  end if;
  if v_fila.confirmado_at is not null then
    return jsonb_build_object('ok', true, 'estado', 'ya_confirmada');
  end if;
  update public.newsletter_subscribers n set confirmado_at = now() where n.id = p_id;
  return jsonb_build_object('ok', true, 'estado', 'confirmada');
end;
$$;

-- ---------------------------------------------------------------------
-- baja_newsletter: link firmado del email (o el "un clic" de List-Unsubscribe-Post). Idempotente.
--   { ok, estado: 'baja' | 'ya_baja' | 'no_existe' }
-- ---------------------------------------------------------------------
create or replace function public.baja_newsletter(p_id uuid, p_origen text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_fila public.newsletter_subscribers;
begin
  if p_id is null or p_origen is null or p_origen not in ('link', 'un_clic') then
    raise exception 'baja_newsletter: parámetros inválidos' using errcode = '22023';
  end if;
  select * into v_fila from public.newsletter_subscribers n where n.id = p_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'estado', 'no_existe');
  end if;
  if v_fila.baja_at is not null then
    return jsonb_build_object('ok', true, 'estado', 'ya_baja');
  end if;
  update public.newsletter_subscribers n set baja_at = now(), baja_origen = p_origen where n.id = p_id;
  return jsonb_build_object('ok', true, 'estado', 'baja');
end;
$$;

-- ---------------------------------------------------------------------
-- crear_aviso_stock: "Avisame cuando vuelva" de una variante SIN stock disponible, de un producto publicado.
--   { ok, motivo: 'creado' | 'ya_existe' | 'maximo' | 'hay_stock' | 'variante' }
--   'maximo': el buzón (email normalizado) ya tiene settings.max_avisos_stock_por_email pendientes.
-- La respuesta a la clienta es la misma en 'creado', 'ya_existe' y 'maximo' (no revela nada).
-- Una variante que ya se avisó (o con baja) se puede volver a pedir: es un alta nueva (una notificación más).
-- ---------------------------------------------------------------------
create or replace function public.crear_aviso_stock(p_variant_id uuid, p_email text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_norm text;
  v_var public.product_variants;
  v_fila public.stock_alerts;
  v_existe boolean;
  v_max integer;
  v_pendientes integer;
begin
  if p_variant_id is null or not public.email_clienta_valido(p_email) then
    raise exception 'crear_aviso_stock: parámetros inválidos' using errcode = '22023';
  end if;
  select * into v_var from public.product_variants v where v.id = p_variant_id;
  if not found or v_var.archivada_at is not null or not public.producto_visible(v_var.product_id) then
    return jsonb_build_object('ok', false, 'motivo', 'variante');
  end if;
  if v_var.stock - v_var.stock_reservado > 0 then
    return jsonb_build_object('ok', false, 'motivo', 'hay_stock');
  end if;

  v_norm := public.normalizar_email(p_email);
  perform pg_advisory_xact_lock(hashtextextended('sg-aviso-stock:' || v_norm, 0));
  select * into v_fila from public.stock_alerts a
  where a.variant_id = p_variant_id and a.email operator(extensions.=) p_email::extensions.citext for update;
  v_existe := found;
  if v_existe and v_fila.notificado_at is null and v_fila.baja_at is null then
    return jsonb_build_object('ok', true, 'motivo', 'ya_existe');
  end if;

  select s.max_avisos_stock_por_email into strict v_max from public.settings s where s.id = 1;
  select count(*) into v_pendientes
  from public.stock_alerts a
  where a.email_normalizado = v_norm and a.notificado_at is null and a.baja_at is null;
  if v_pendientes >= v_max then
    return jsonb_build_object('ok', true, 'motivo', 'maximo');
  end if;

  if v_existe then
    update public.stock_alerts a
    set notificado_at = null, baja_at = null, encolado_at = null, intentos = 0, consentimiento_at = now()
    where a.id = v_fila.id;
  else
    insert into public.stock_alerts (variant_id, email, consentimiento_at)
    values (p_variant_id, p_email, now())
    on conflict on constraint stock_alerts_unica do nothing;
  end if;
  return jsonb_build_object('ok', true, 'motivo', 'creado');
end;
$$;

-- ---------------------------------------------------------------------
-- reclamar_avisos_stock: el envío (cron) toma hasta p_limite avisos ENCOLADOS cuya variante tiene stock
-- disponible AHORA (y el producto sigue publicado), reserva un email por cada uno (subtope + cuota diaria) y
-- los marca notificados en la MISMA transacción (FOR UPDATE SKIP LOCKED: dos corridas a la vez no mandan
-- dos veces el mismo). Si la cuota se agota, corta: el resto queda encolado para la próxima corrida.
-- Los encolados cuya variante se volvió a agotar esperan (no se avisa de algo que no se puede comprar).
--   { avisos: [{ id, email, alta, producto, slug, talle, color }], cuota_agotada, alerta_cuota, quedan }
--   (alta: consentimiento_at, para la clave de idempotencia del email: una re-alta es otro email)
-- ---------------------------------------------------------------------
create or replace function public.reclamar_avisos_stock(p_limite integer)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  r record;
  v_cuota jsonb;
  v_avisos jsonb := '[]'::jsonb;
  v_agotada boolean := false;
  v_alerta boolean := false;
begin
  if p_limite is null or p_limite not between 1 and 200 then
    raise exception 'reclamar_avisos_stock: parámetros inválidos' using errcode = '22023';
  end if;
  for r in
    select a.id, a.email::text as email, a.consentimiento_at, p.nombre, p.slug, v.talle, v.color
    from public.stock_alerts a
    join public.product_variants v on v.id = a.variant_id
    join public.products p on p.id = v.product_id
    where a.encolado_at is not null and a.notificado_at is null and a.baja_at is null and a.intentos < 3
      and v.archivada_at is null and v.stock - v.stock_reservado > 0 and p.estado = 'publicado'
    order by a.encolado_at, a.created_at, a.id
    limit p_limite
    for update of a skip locked
  loop
    v_cuota := public.reservar_email_suscripcion();
    if not (v_cuota ->> 'ok')::boolean then
      v_agotada := true;
      exit;
    end if;
    v_alerta := v_alerta or coalesce((v_cuota ->> 'alerta')::boolean, false);
    update public.stock_alerts a set notificado_at = now() where a.id = r.id;
    v_avisos := v_avisos || jsonb_build_object(
      'id', r.id, 'email', r.email, 'alta', r.consentimiento_at, 'producto', r.nombre, 'slug', r.slug,
      'talle', r.talle, 'color', r.color);
  end loop;
  return jsonb_build_object(
    'avisos', v_avisos,
    'cuota_agotada', v_agotada,
    'alerta_cuota', v_alerta,
    'quedan', (
      select count(*)
      from public.stock_alerts a
      join public.product_variants v on v.id = a.variant_id
      join public.products p on p.id = v.product_id
      where a.encolado_at is not null and a.notificado_at is null and a.baja_at is null and a.intentos < 3
        and v.archivada_at is null and v.stock - v.stock_reservado > 0 and p.estado = 'publicado'));
end;
$$;

-- devolver_aviso_stock: Resend no aceptó el email → vuelve a la cola (con un intento más; a los 3 se deja).
-- El email ya gastó su lugar en la cuota (no se devuelve: puede haber salido igual).
create or replace function public.devolver_aviso_stock(p_id uuid)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_id is null then
    raise exception 'devolver_aviso_stock: parámetros inválidos' using errcode = '22023';
  end if;
  update public.stock_alerts a
  set notificado_at = null, intentos = least(a.intentos + 1, 10)
  where a.id = p_id and a.notificado_at is not null;
  return found;
end;
$$;

-- ---------------------------------------------------------------------
-- baja_avisos_stock: link firmado del email del aviso → no más avisos de stock para ese buzón (los
-- pendientes del mismo email normalizado quedan con baja). { ok, estado: 'baja' | 'no_existe', cantidad }
-- ---------------------------------------------------------------------
create or replace function public.baja_avisos_stock(p_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_norm text;
  v_cantidad integer;
begin
  if p_id is null then
    raise exception 'baja_avisos_stock: parámetros inválidos' using errcode = '22023';
  end if;
  select a.email_normalizado into v_norm from public.stock_alerts a where a.id = p_id;
  if not found then
    return jsonb_build_object('ok', false, 'estado', 'no_existe', 'cantidad', 0);
  end if;
  update public.stock_alerts a
  set baja_at = now()
  where a.email_normalizado = v_norm and a.notificado_at is null and a.baja_at is null;
  get diagnostics v_cantidad = row_count;
  return jsonb_build_object('ok', true, 'estado', 'baja', 'cantidad', v_cantidad);
end;
$$;

-- ---------------------------------------------------------------------
-- seguimiento_pedido: número + email (comparado NORMALIZADO, como orders.email_normalizado). null si no
-- coinciden o el pedido no existe: la MISMA consulta en los dos casos (el servidor además empareja el tiempo
-- de respuesta). Solo lo mínimo: estado, fechas de los cambios de estado (sin las notas internas), método de
-- envío, agencia y número de seguimiento, prendas y total. Nada de nombre, dirección, teléfono ni email.
-- ---------------------------------------------------------------------
create or replace function public.seguimiento_pedido(p_numero bigint, p_email text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_o public.orders;
begin
  if p_numero is null or p_numero < 1 or p_email is null or length(p_email) > 254 then
    return null;
  end if;
  select * into v_o from public.orders o where o.numero = p_numero and o.email_normalizado = public.normalizar_email(p_email);
  if not found then
    return null;
  end if;
  return jsonb_build_object(
    'numero', public.formato_numero_pedido(v_o.numero),
    'estado', v_o.estado,
    'creado_at', v_o.created_at,
    'metodo_envio', v_o.metodo_envio,
    'metodo_pago', v_o.metodo_pago,
    'agencia', v_o.agencia,
    'seguimiento', case when v_o.estado in ('enviado', 'entregado') then v_o.seguimiento end,
    'reserva_vence_at', case when v_o.estado = 'pendiente_pago' then v_o.reserva_vence_at end,
    'total', v_o.total,
    'items', coalesce((
      select jsonb_agg(jsonb_build_object('nombre', i.nombre, 'talle', i.talle, 'color', i.color, 'cantidad', i.cantidad)
                       order by i.nombre, i.talle, i.color)
      from public.order_items i where i.order_id = v_o.id), '[]'::jsonb),
    -- Solo los CAMBIOS de estado (eventos seguidos con el mismo estado son notas: se colapsan).
    'eventos', coalesce((
      select jsonb_agg(jsonb_build_object('estado', t.estado, 'fecha', t.created_at) order by t.id)
      from (
        select e.id, e.estado, e.created_at, lag(e.estado) over (order by e.id) as anterior
        from public.order_events e where e.order_id = v_o.id
      ) t
      where t.anterior is distinct from t.estado), '[]'::jsonb)
  );
end;
$$;

-- ---------------------------------------------------------------------
-- limpiar_datos_clientas (pg_cron, una vez por día): minimización de datos.
--   - Suscripciones que nunca se confirmaron, de hace más de 30 días: se borran (no hay consentimiento
--     confirmado para guardarlas).
--   - Avisos de stock ya mandados o dados de baja hace más de 180 días: se borran.
-- Las bajas de la newsletter se CONSERVAN (es lo que evita volver a escribirle a quien pidió que no), también
-- las que tienen una re-alta sin confirmar: suscribir_newsletter no toca baja_at, así que `baja_at is null`
-- las deja afuera aunque su consentimiento_at (el de la re-alta) tenga más de 30 días.
-- ---------------------------------------------------------------------
create or replace function public.limpiar_datos_clientas()
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_suscripciones integer;
  v_avisos integer;
begin
  delete from public.newsletter_subscribers n
  where n.confirmado_at is null and n.baja_at is null and n.consentimiento_at < now() - interval '30 days';
  get diagnostics v_suscripciones = row_count;
  delete from public.stock_alerts a
  where (a.notificado_at is not null and a.notificado_at < now() - interval '180 days')
     or (a.baja_at is not null and a.baja_at < now() - interval '180 days');
  get diagnostics v_avisos = row_count;
  return jsonb_build_object('suscripciones', v_suscripciones, 'avisos', v_avisos);
end;
$$;

-- =====================================================================
-- Panel: sección "Clientas" (con el JWT de la admin; es_admin() o 42501)
-- =====================================================================
create or replace function public.admin_clientas()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_settings public.settings;
  v_hoy public.emails_dia;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  select * into strict v_settings from public.settings s where s.id = 1;
  select * into v_hoy from public.emails_dia e where e.dia = (now() at time zone 'UTC')::date;
  return jsonb_build_object(
    'generado_at', now(),
    'suscriptoras', (
      select jsonb_build_object(
        'activas', count(*) filter (where n.confirmado_at is not null and n.baja_at is null),
        'pendientes', count(*) filter (where n.confirmado_at is null and n.baja_at is null),
        'bajas', count(*) filter (where n.baja_at is not null))
      from public.newsletter_subscribers n),
    'avisos', (
      select jsonb_build_object(
        'pendientes', count(*) filter (where a.notificado_at is null and a.baja_at is null),
        'listos', count(*) filter (where a.notificado_at is null and a.baja_at is null and a.encolado_at is not null),
        'enviados', count(*) filter (where a.notificado_at is not null))
      from public.stock_alerts a),
    'avisos_por_variante', coalesce((
      select jsonb_agg(x.fila order by x.pendientes desc, x.nombre, x.talle, x.color)
      from (
        select p.nombre, v.talle, v.color,
               count(*) filter (where a.notificado_at is null and a.baja_at is null) as pendientes,
               jsonb_build_object(
                 'producto_id', p.id, 'producto', p.nombre, 'talle', v.talle, 'color', v.color,
                 'disponible', case when v.archivada_at is null then v.stock - v.stock_reservado else 0 end,
                 'pendientes', count(*) filter (where a.notificado_at is null and a.baja_at is null),
                 'listos', count(*) filter (where a.notificado_at is null and a.baja_at is null and a.encolado_at is not null),
                 'enviados', count(*) filter (where a.notificado_at is not null),
                 'ultimo_envio', max(a.notificado_at)) as fila
        from public.stock_alerts a
        join public.product_variants v on v.id = a.variant_id
        join public.products p on p.id = v.product_id
        group by p.id, p.nombre, v.id, v.talle, v.color, v.stock, v.stock_reservado, v.archivada_at
        order by 4 desc, p.nombre, v.talle, v.color
        limit 200
      ) x), '[]'::jsonb),
    'emails_hoy', jsonb_build_object(
      'suscripciones', coalesce(v_hoy.suscripciones, 0),
      'max_suscripciones', v_settings.max_emails_suscripciones_dia,
      'enviados', coalesce(v_hoy.enviados, 0),
      'max_dia', v_settings.max_emails_dia),
    'ajustes', jsonb_build_object(
      'max_emails_suscripciones_dia', v_settings.max_emails_suscripciones_dia,
      'max_avisos_stock_por_email', v_settings.max_avisos_stock_por_email,
      'version', v_settings.updated_at)
  );
end;
$$;

-- p_estado: 'activas' | 'pendientes' | 'bajas'. Página de p_por_pagina (hasta 100), las más nuevas primero.
create or replace function public.admin_listar_suscriptoras(p_estado text, p_pagina integer, p_por_pagina integer)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_total integer;
  v_filas jsonb;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if p_estado is null or p_estado not in ('activas', 'pendientes', 'bajas')
     or p_pagina is null or p_pagina < 1 or p_pagina > 10000
     or p_por_pagina is null or p_por_pagina not between 1 and 100 then
    raise exception 'admin_listar_suscriptoras: parámetros inválidos' using errcode = '22023';
  end if;
  with base as (
    select n.* from public.newsletter_subscribers n
    where case p_estado
            when 'activas' then n.confirmado_at is not null and n.baja_at is null
            when 'pendientes' then n.confirmado_at is null and n.baja_at is null
            else n.baja_at is not null
          end
  )
  select (select count(*) from base),
         coalesce((
           select jsonb_agg(jsonb_build_object(
                    'id', b.id, 'email', b.email::text, 'origen', b.consentimiento_origen,
                    'consentimiento_at', b.consentimiento_at, 'confirmado_at', b.confirmado_at, 'baja_at', b.baja_at,
                    'baja_origen', b.baja_origen) order by b.orden desc, b.id)
           from (
             select x.*, coalesce(x.baja_at, x.confirmado_at, x.consentimiento_at) as orden
             from base x
             order by coalesce(x.baja_at, x.confirmado_at, x.consentimiento_at) desc, x.id
             offset (p_pagina - 1) * p_por_pagina limit p_por_pagina
           ) b), '[]'::jsonb)
  into v_total, v_filas;
  return jsonb_build_object('total', v_total, 'filas', v_filas);
end;
$$;

-- Activas para el CSV (el servidor agrega el link de baja firmado de cada una).
create or replace function public.admin_exportar_suscriptoras()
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
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', n.id, 'email', n.email::text, 'origen', n.consentimiento_origen,
             'consentimiento_at', n.consentimiento_at, 'confirmado_at', n.confirmado_at)
           order by n.confirmado_at, n.id)
    from public.newsletter_subscribers n
    where n.confirmado_at is not null and n.baja_at is null), '[]'::jsonb);
end;
$$;

-- Baja a pedido de la clienta (por WhatsApp, Instagram…). Idempotente. { ok, cambiado }
create or replace function public.admin_baja_suscriptora(p_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if p_id is null then
    raise exception 'admin_baja_suscriptora: parámetros inválidos' using errcode = '22023';
  end if;
  update public.newsletter_subscribers n set baja_at = now(), baja_origen = 'admin'
  where n.id = p_id and n.baja_at is null;
  if not found then
    return jsonb_build_object('ok', exists (select 1 from public.newsletter_subscribers n where n.id = p_id), 'cambiado', false);
  end if;
  -- Sin el email en el registro (minimización): el id alcanza.
  insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
  values ((select auth.uid()), 'suscriptora', p_id, 'baja', '{}'::jsonb);
  return jsonb_build_object('ok', true, 'cambiado', true);
end;
$$;

-- Ajustes de la sección (con la versión de settings que vio la admin, como Configuración).
--   { ok, error?: 'version', cambiado, version }
create or replace function public.admin_guardar_ajustes_clientas(
  p_max_emails_suscripciones_dia integer,
  p_max_avisos_stock_por_email integer,
  p_version timestamptz
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_antes public.settings;
  v_despues public.settings;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if p_max_emails_suscripciones_dia is null or p_max_emails_suscripciones_dia not between 0 and 10000
     or p_max_avisos_stock_por_email is null or p_max_avisos_stock_por_email not between 1 and 100
     or p_version is null then
    raise exception 'admin_guardar_ajustes_clientas: datos inválidos' using errcode = '22023';
  end if;
  select * into strict v_antes from public.settings s where s.id = 1 for update;
  if v_antes.updated_at <> p_version then
    return jsonb_build_object('ok', false, 'error', 'version', 'cambiado', false, 'version', v_antes.updated_at);
  end if;
  if v_antes.max_emails_suscripciones_dia = p_max_emails_suscripciones_dia
     and v_antes.max_avisos_stock_por_email = p_max_avisos_stock_por_email then
    return jsonb_build_object('ok', true, 'cambiado', false, 'version', v_antes.updated_at);
  end if;
  update public.settings s
  set max_emails_suscripciones_dia = p_max_emails_suscripciones_dia,
      max_avisos_stock_por_email = p_max_avisos_stock_por_email
  where s.id = 1
  returning * into v_despues;
  insert into public.admin_eventos (actor, entidad, entidad_id, accion, detalle)
  values ((select auth.uid()), 'configuracion', null, 'guardar_clientas', jsonb_build_object(
    'antes', jsonb_build_object('max_emails_suscripciones_dia', v_antes.max_emails_suscripciones_dia,
                                'max_avisos_stock_por_email', v_antes.max_avisos_stock_por_email),
    'despues', jsonb_build_object('max_emails_suscripciones_dia', v_despues.max_emails_suscripciones_dia,
                                  'max_avisos_stock_por_email', v_despues.max_avisos_stock_por_email)));
  return jsonb_build_object('ok', true, 'cambiado', true, 'version', v_despues.updated_at);
end;
$$;

-- ---------------------------------------------------------------------
-- Permisos. Ojo: en Supabase las funciones nuevas nacen con EXECUTE para anon y authenticated (default
-- privileges): se revoca TODO y se da solo lo necesario.
-- ---------------------------------------------------------------------
do $$
declare
  f text;
begin
  -- Helpers internos: nadie (los usan las funciones de arriba, que corren como su dueño).
  foreach f in array array[
    'encolar_avisos_stock()',
    'reservar_email_suscripcion()',
    'email_clienta_valido(text)'
  ]
  loop
    execute format('revoke all on function public.%s from public, anon, authenticated, service_role', f);
  end loop;

  -- El servidor (service role).
  foreach f in array array[
    'suscribir_newsletter(text, text, text, integer, integer)',
    'confirmar_newsletter(uuid, bigint)',
    'baja_newsletter(uuid, text)',
    'crear_aviso_stock(uuid, text)',
    'reclamar_avisos_stock(integer)',
    'devolver_aviso_stock(uuid)',
    'baja_avisos_stock(uuid)',
    'seguimiento_pedido(bigint, text)',
    'limpiar_datos_clientas()'
  ]
  loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;

  -- La admin (con su JWT).
  foreach f in array array[
    'admin_clientas()',
    'admin_listar_suscriptoras(text, integer, integer)',
    'admin_exportar_suscriptoras()',
    'admin_baja_suscriptora(uuid)',
    'admin_guardar_ajustes_clientas(integer, integer, timestamptz)'
  ]
  loop
    execute format('revoke all on function public.%s from public, anon, authenticated, service_role', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end;
$$;

-- Las tablas: como antes, nada para anon (y authenticated solo con la política "solo admin").
revoke all on public.newsletter_subscribers, public.stock_alerts from anon;

-- ---------------------------------------------------------------------
-- pg_cron: limpiar_datos_clientas una vez por día (04:20 UTC). Igual que en 20261116000001_pedidos.sql: si
-- pg_cron no está, la migración no falla y avisa con un NOTICE.
-- ---------------------------------------------------------------------
do $$
declare
  c_comando constant text := 'select cron.schedule(''sheglam-limpiar-clientas'', ''20 4 * * *'', ''select public.limpiar_datos_clientas()'');';
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    begin
      create extension if not exists pg_cron;
      execute $cron$ select cron.schedule('sheglam-limpiar-clientas', '20 4 * * *', 'select public.limpiar_datos_clientas()') $cron$;
    exception when others then
      raise notice 'SHE GLAM: no se pudo programar pg_cron (%). Corré  %', sqlerrm, c_comando;
    end;
  else
    raise notice 'SHE GLAM: pg_cron no está disponible: las suscripciones sin confirmar no se limpian solas. Activalo y corré  %', c_comando;
  end if;
end;
$$;
