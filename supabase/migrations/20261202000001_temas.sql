-- =====================================================================
-- SHE GLAM — Temas de temporada (panel → Temas)
--
-- Un tema (Navidad, Año Nuevo, San Valentín, Pascua) cambia la barra de anuncios, la portada, el adorno del
-- logo y los colores de la franja. Los colores, dibujos y frases de fábrica viven en el código
-- (src/lib/temas/definiciones.ts); la base solo guarda QUÉ tema va, CUÁNDO, y las frases que la dueña cambió.
--
-- Cuál se ve (public.tema_vigente_en, una sola definición):
--   * modo 'manual': el tema que ella activó, sin mirar fechas ("lo que activa a mano manda").
--   * modo 'normal': el diseño normal, aunque haya una programación vigente ("volver al normal" se respeta).
--   * modo 'auto' (de fábrica): el tema cuyas fechas incluyen HOY en Uruguay (America/Montevideo), los dos
--     días inclusive; sin ninguno, el diseño normal. No hay fechas cargadas de fábrica.
-- Dos temas no pueden tener fechas que se pisen: lo impide admin_fechas_tema (con un mensaje que dice con
-- cuál) y, como defensa en profundidad, un EXCLUDE.
--
-- Acceso: nadie lee ni escribe las tablas por API. La tienda usa tema_publico() (anon: solo el tema que se ve
-- ahora y sus frases cambiadas, nada de las programaciones futuras) y el panel las funciones admin_* con el
-- JWT de la admin (SECURITY DEFINER, search_path vacío, es_admin() o 42501). Cada cambio queda en
-- admin_eventos (entidad 'tema', sin entidad_id: la clave del tema va en el detalle).
--
-- El código anda sin esta migración (la tienda muestra el diseño normal) y la base con la migración anda con
-- el código anterior (no toca ninguna función existente).
-- =====================================================================

create table public.temas (
  clave text primary key
    constraint temas_clave_check check (clave in ('navidad-bordo', 'navidad-rojo', 'anio-nuevo', 'san-valentin', 'pascua')),
  desde date,
  hasta date,
  -- Solo lo que la dueña cambió: { anuncio?, frase?, titulo?, bajada?, boton?, sin_extra? }.
  textos jsonb not null default '{}'::jsonb
    constraint temas_textos_check check (jsonb_typeof(textos) = 'object' and length(textos::text) <= 4000),
  updated_at timestamptz not null default now(),
  constraint temas_fechas_check check (
    (desde is null and hasta is null)
    or (desde is not null and hasta is not null and desde <= hasta
        and desde >= date '2020-01-01' and hasta <= date '2100-12-31')),
  constraint temas_sin_pisarse exclude using gist (daterange(desde, hasta, '[]') with &&) where (desde is not null)
);

-- Fila única: cómo se elige el tema.
create table public.temas_estado (
  id smallint primary key default 1 constraint temas_estado_unica check (id = 1),
  modo text not null default 'auto' constraint temas_estado_modo_check check (modo in ('auto', 'manual', 'normal')),
  clave text references public.temas (clave),
  updated_at timestamptz not null default now(),
  constraint temas_estado_clave_check check ((modo = 'manual') = (clave is not null))
);

insert into public.temas (clave) values
  ('navidad-bordo'), ('navidad-rojo'), ('anio-nuevo'), ('san-valentin'), ('pascua');
insert into public.temas_estado (id) values (1);

alter table public.temas enable row level security;
alter table public.temas_estado enable row level security;
revoke all on public.temas, public.temas_estado from public, anon, authenticated;

-- admin_eventos: también los temas (se identifican por su clave, no por uuid).
alter table public.admin_eventos drop constraint admin_eventos_entidad_check;
alter table public.admin_eventos
  add constraint admin_eventos_entidad_check check (entidad in (
    'producto', 'variante', 'imagen', 'pedido',
    'banner', 'anuncio', 'look', 'instagram', 'foto_clienta', 'guia_talles', 'coleccion', 'conjunto',
    'categoria', 'relaciones', 'cupon', 'promo', 'configuracion', 'suscriptora', 'tema'));
alter table public.admin_eventos drop constraint admin_eventos_entidad_id_check;
alter table public.admin_eventos
  add constraint admin_eventos_entidad_id_check check (entidad in ('configuracion', 'tema') or entidad_id is not null);

-- ---------------------------------------------------------------------
-- Qué tema corresponde en un instante (null = diseño normal). Interno: recibe el instante para poder probar
-- los cambios de día en hora de Uruguay.
-- ---------------------------------------------------------------------
create or replace function public.tema_vigente_en(p_ahora timestamptz)
returns text
language sql
stable
set search_path = ''
as $$
  select case e.modo
    when 'manual' then e.clave
    when 'auto' then (
      select t.clave from public.temas t
      where (p_ahora at time zone 'America/Montevideo')::date between t.desde and t.hasta
      order by t.desde desc, t.clave
      limit 1)
  end
  from public.temas_estado e
  where e.id = 1;
$$;

-- ---------------------------------------------------------------------
-- La tienda: { clave, textos } del tema que se ve ahora, o null (diseño normal).
-- ---------------------------------------------------------------------
create or replace function public.tema_publico()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('clave', t.clave, 'textos', t.textos)
  from public.temas t
  where t.clave = public.tema_vigente_en(now());
$$;

-- ---------------------------------------------------------------------
-- Panel: { hoy (Montevideo), modo, clave_manual, vigente, temas: [{ clave, desde, hasta, textos }] }
-- ---------------------------------------------------------------------
create or replace function public.admin_temas()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_estado public.temas_estado;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  select * into strict v_estado from public.temas_estado e where e.id = 1;
  return jsonb_build_object(
    'hoy', (now() at time zone 'America/Montevideo')::date,
    'modo', v_estado.modo,
    'clave_manual', v_estado.clave,
    'vigente', public.tema_vigente_en(now()),
    'temas', (
      select jsonb_agg(jsonb_build_object('clave', t.clave, 'desde', t.desde, 'hasta', t.hasta, 'textos', t.textos)
                       order by t.clave)
      from public.temas t)
  );
end;
$$;

-- ---------------------------------------------------------------------
-- Activar un tema a mano ('manual' + clave), volver al diseño normal ('normal') o dejar que manden las
-- fechas ('auto'). → { ok, cambiado }
-- ---------------------------------------------------------------------
create or replace function public.admin_modo_tema(p_modo text, p_clave text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_antes public.temas_estado;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if p_modo is null or p_modo not in ('auto', 'manual', 'normal') or (p_modo = 'manual') <> (p_clave is not null) then
    raise exception 'admin_modo_tema: parámetros inválidos' using errcode = '22023';
  end if;
  if p_clave is not null and not exists (select 1 from public.temas t where t.clave = p_clave) then
    raise exception 'Ese tema no existe.' using errcode = '22023';
  end if;
  select * into strict v_antes from public.temas_estado e where e.id = 1 for update;
  if v_antes.modo = p_modo and v_antes.clave is not distinct from p_clave then
    return jsonb_build_object('ok', true, 'cambiado', false);
  end if;
  update public.temas_estado e set modo = p_modo, clave = p_clave, updated_at = now() where e.id = 1;
  insert into public.admin_eventos (actor, entidad, accion, detalle)
  values ((select auth.uid()), 'tema',
          case p_modo when 'manual' then 'activar' when 'normal' then 'volver_al_normal' else 'automatico_por_fechas' end,
          jsonb_strip_nulls(jsonb_build_object(
            'clave', p_clave, 'antes', jsonb_build_object('modo', v_antes.modo, 'clave', v_antes.clave))));
  return jsonb_build_object('ok', true, 'cambiado', true);
end;
$$;

-- ---------------------------------------------------------------------
-- Programar un tema (las dos fechas, inclusive) o quitarle las fechas (las dos null).
-- → { ok: true, cambiado, modo, hoy }
--   | { ok: false, error: 'se_pisa', con, desde, hasta }  (el tema que ya ocupa alguno de esos días)
-- No cambia el modo: si está en 'manual' o 'normal', las fechas quedan guardadas y se aplican al volver a 'auto'.
-- ---------------------------------------------------------------------
create or replace function public.admin_fechas_tema(p_clave text, p_desde date, p_hasta date)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_modo text;
  v_tema public.temas;
  v_otro public.temas;
  v_hoy date := (now() at time zone 'America/Montevideo')::date;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if (p_desde is null) <> (p_hasta is null) then
    raise exception 'Completá las dos fechas.' using errcode = '22023';
  end if;
  if p_hasta < p_desde then
    raise exception 'La fecha de fin no puede ser anterior a la de inicio.' using errcode = '22023';
  end if;
  if p_desde < date '2020-01-01' or p_hasta > date '2100-12-31' then
    raise exception 'Revisá el año de las fechas.' using errcode = '22023';
  end if;
  -- El lock de la fila de estado ordena las programaciones: dos a la vez no pueden pisarse.
  select e.modo into strict v_modo from public.temas_estado e where e.id = 1 for update;
  select * into v_tema from public.temas t where t.clave = p_clave for update;
  if not found then
    raise exception 'Ese tema no existe.' using errcode = '22023';
  end if;
  if p_desde is not null then
    select * into v_otro from public.temas t
    where t.clave <> p_clave and t.desde is not null
      and daterange(t.desde, t.hasta, '[]') && daterange(p_desde, p_hasta, '[]')
    order by t.desde
    limit 1;
    if found then
      return jsonb_build_object('ok', false, 'error', 'se_pisa', 'con', v_otro.clave, 'desde', v_otro.desde, 'hasta', v_otro.hasta);
    end if;
  end if;
  if v_tema.desde is not distinct from p_desde and v_tema.hasta is not distinct from p_hasta then
    return jsonb_build_object('ok', true, 'cambiado', false, 'modo', v_modo, 'hoy', v_hoy);
  end if;
  update public.temas t set desde = p_desde, hasta = p_hasta, updated_at = now() where t.clave = p_clave;
  insert into public.admin_eventos (actor, entidad, accion, detalle)
  values ((select auth.uid()), 'tema', case when p_desde is null then 'quitar_fechas' else 'programar' end,
          jsonb_strip_nulls(jsonb_build_object(
            'clave', p_clave,
            'antes', jsonb_build_object('desde', v_tema.desde, 'hasta', v_tema.hasta),
            'despues', jsonb_build_object('desde', p_desde, 'hasta', p_hasta))));
  return jsonb_build_object('ok', true, 'cambiado', true, 'modo', v_modo, 'hoy', v_hoy);
end;
$$;

-- ---------------------------------------------------------------------
-- Las frases que la dueña cambió de un tema. p_textos reemplaza TODO lo guardado: {} = las originales.
-- Claves: anuncio, frase, titulo, bajada, boton (texto; vacío = la original) y sin_extra (no sumar al anuncio
-- las cuotas / promos). → { ok, cambiado }
-- ---------------------------------------------------------------------
create or replace function public.admin_textos_tema(p_clave text, p_textos jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_tema public.temas;
  v_nuevo jsonb := '{}'::jsonb;
  v_campo record;
  v_texto text;
  v_clave text;
begin
  if not public.es_admin() then
    raise exception 'Solo para administradoras' using errcode = '42501';
  end if;
  if p_textos is null or jsonb_typeof(p_textos) <> 'object' then
    raise exception 'admin_textos_tema: parámetros inválidos' using errcode = '22023';
  end if;
  for v_clave in select jsonb_object_keys(p_textos) loop
    if v_clave not in ('anuncio', 'frase', 'titulo', 'bajada', 'boton', 'sin_extra') then
      raise exception 'Hay un dato que no corresponde a un tema.' using errcode = '22023';
    end if;
  end loop;
  -- Los topes son los de src/lib/temas/definiciones.ts → MAX_TEXTO (un test los compara).
  for v_campo in
    select * from (values ('anuncio', 'Anuncio', 90), ('frase', 'Frase en letra cursiva', 30), ('titulo', 'Título', 60),
                          ('bajada', 'Texto de abajo', 110), ('boton', 'Texto del botón', 24)) as c (campo, etiqueta, maximo)
  loop
    v_texto := public.admin_leer_texto(p_textos, v_campo.campo, v_campo.etiqueta, v_campo.maximo);
    if v_texto ~ '[[:cntrl:]]' then
      raise exception '«%» tiene que ir en un solo renglón.', v_campo.etiqueta using errcode = '22023';
    end if;
    if v_texto is not null then
      v_nuevo := v_nuevo || jsonb_build_object(v_campo.campo, v_texto);
    end if;
  end loop;
  if public.admin_leer_booleano(p_textos, 'sin_extra', false) then
    v_nuevo := v_nuevo || jsonb_build_object('sin_extra', true);
  end if;
  select * into v_tema from public.temas t where t.clave = p_clave for update;
  if not found then
    raise exception 'Ese tema no existe.' using errcode = '22023';
  end if;
  if v_tema.textos = v_nuevo then
    return jsonb_build_object('ok', true, 'cambiado', false);
  end if;
  update public.temas t set textos = v_nuevo, updated_at = now() where t.clave = p_clave;
  insert into public.admin_eventos (actor, entidad, accion, detalle)
  values ((select auth.uid()), 'tema', case when v_nuevo = '{}'::jsonb then 'restaurar_frases' else 'cambiar_frases' end,
          jsonb_build_object('clave', p_clave, 'antes', v_tema.textos, 'despues', v_nuevo));
  return jsonb_build_object('ok', true, 'cambiado', true);
end;
$$;

-- =====================================================================
-- Permisos
-- =====================================================================
revoke all on function public.tema_vigente_en(timestamptz) from public, anon, authenticated, service_role;

revoke all on function public.tema_publico() from public, anon, authenticated, service_role;
grant execute on function public.tema_publico() to anon, authenticated;

revoke all on function public.admin_temas() from public, anon, authenticated, service_role;
revoke all on function public.admin_modo_tema(text, text) from public, anon, authenticated, service_role;
revoke all on function public.admin_fechas_tema(text, date, date) from public, anon, authenticated, service_role;
revoke all on function public.admin_textos_tema(text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.admin_temas() to authenticated;
grant execute on function public.admin_modo_tema(text, text) to authenticated;
grant execute on function public.admin_fechas_tema(text, date, date) to authenticated;
grant execute on function public.admin_textos_tema(text, jsonb) to authenticated;
