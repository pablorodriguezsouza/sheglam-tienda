-- =====================================================================
-- SHE GLAM — Datos de ejemplo (desarrollo). NO correr en producción.
-- 12 productos, categorías, guías de talles, un drop, un conjunto y las promos 2x.
-- Las imágenes apuntan a placeholders en /public/placeholders.
-- =====================================================================

-- Configuración de ejemplo (los datos reales se cargan desde el panel)
update public.settings set
  whatsapp = '59800000000',
  datos_bancarios = '{"banco": "A confirmar", "titular": "A confirmar", "tipo_cuenta": "Caja de ahorro", "numero": "000000000", "moneda": "UYU"}',
  envios = '{
    "retiro_salinas": {"habilitado": true, "direccion": "A confirmar", "horarios": "A confirmar", "precio": 0},
    "entrega_montevideo": {"habilitado": true, "precio": 250, "dias": "Martes y jueves", "zonas": []},
    "agencia_interior": {"habilitado": true, "modo": "paga_al_recibir", "agencias": ["DAC", "UES", "Correo Uruguayo"], "precio": null}
  }',
  envio_gratis_umbral = 3500
where id = 1;

-- Categorías
insert into public.categories (slug, nombre, orden) values
  ('conjuntos', 'Conjuntos', 1),
  ('tops', 'Tops', 2),
  ('calzas', 'Calzas', 3),
  ('shorts', 'Shorts', 4),
  ('chaquetas', 'Chaquetas', 5),
  ('enterizos', 'Enterizos', 6);

insert into public.categories (parent_id, slug, nombre, orden)
select c.id, s.slug, s.nombre, s.orden
from public.categories c
cross join (values ('largas', 'Largas', 1), ('capri', 'Capri', 2)) as s (slug, nombre, orden)
where c.slug = 'calzas' and c.parent_id is null;

-- Guías de talles
insert into public.size_guides (category_id, titulo, tabla, notas_md)
select id, 'Guía de talles — Calzas',
  '{"columnas": ["Talle", "Cintura (cm)", "Cadera (cm)"],
    "filas": [["S", "62-68", "88-94"], ["M", "68-74", "94-100"], ["L", "74-80", "100-106"], ["XL", "80-86", "106-112"]]}',
  'Medidas del cuerpo, no de la prenda. Si estás entre dos talles, elegí el más grande 🤎'
from public.categories where slug = 'calzas' and parent_id is null;

insert into public.size_guides (category_id, titulo, tabla)
select id, 'Guía de talles — Tops',
  '{"columnas": ["Talle", "Busto (cm)", "Bajo busto (cm)"],
    "filas": [["S", "80-86", "68-72"], ["M", "86-92", "72-76"], ["L", "92-98", "76-80"]]}'
from public.categories where slug = 'tops';

-- Productos + variantes + imágenes
do $$
declare
  p record;
  v_product_id uuid;
  v_category_id uuid;
  v_color jsonb;
  v_talle text;
  v_i integer;
  v_j integer;
begin
  for p in
    select * from (values
      -- slug, nombre, categoría (slug o 'padre/hijo'), etiquetas, precio, precio_anterior, destacado, nuevo, orden, talles, colores [nombre, hex], descripción
      ('calza-scrunch', 'Calza Scrunch', 'calzas/largas', array['con-frunce', 'tiro-alto'], 1490, null::int, true, false, 1,
        array['S', 'M', 'L', 'XL'], '[["Negro", "#1C1C1C"], ["Bordó", "#6D1A36"]]'::jsonb,
        'Nuestra calza más pedida: frunce atrás que realza, tiro alto y tela que no transparenta.'),
      ('calza-lisa-tiro-alto', 'Calza Lisa Tiro Alto', 'calzas/largas', array['sin-frunce', 'tiro-alto'], 1390, null, true, false, 2,
        array['S', 'M', 'L', 'XL'], '[["Negro", "#1C1C1C"], ["Marrón", "#5A3A2A"], ["Azul marino", "#1F2A44"]]',
        'Calza lisa de tiro alto, suave y con compresión media. Para entrenar o para el día a día.'),
      ('calza-capri', 'Calza Capri', 'calzas/capri', array['sin-frunce'], 1290, null, false, false, 3,
        array['S', 'M', 'L'], '[["Gris", "#8A8D91"], ["Negro", "#1C1C1C"]]',
        'Largo capri, ideal para running y spinning.'),
      ('top-cruzado', 'Top Cruzado', 'tops', array['con-soporte'], 890, null, true, false, 4,
        array['S', 'M', 'L'], '[["Rosa fucsia", "#D63A7A"], ["Negro", "#1C1C1C"], ["Beige", "#D8C3A5"]]',
        'Top con tiras cruzadas en la espalda y taza removible.'),
      ('top-basico', 'Top Básico', 'tops', array[]::text[], 790, null, false, false, 5,
        array['S', 'M', 'L'], '[["Celeste", "#9CC9E6"], ["Amarillo", "#F2C94C"], ["Verde", "#4F7A52"]]',
        'El top de todos los días: cómodo, liviano y en colores que levantan cualquier look.'),
      ('top-espalda-abierta', 'Top Espalda Abierta', 'tops', array['con-soporte'], 950, null, false, true, 6,
        array['S', 'M', 'L'], '[["Bordó", "#6D1A36"], ["Negro", "#1C1C1C"]]',
        'Espalda abierta con detalle de tiras. Nuevo ingreso 🤎'),
      ('short-biker-scrunch', 'Short Biker Scrunch', 'shorts', array['con-frunce', 'tiro-alto'], 990, null, true, false, 7,
        array['S', 'M', 'L', 'XL'], '[["Negro", "#1C1C1C"], ["Uva", "#5B2A4A"]]',
        'Biker con frunce atrás, tiro alto y largo medio muslo.'),
      ('short-running', 'Short Running', 'shorts', array['sin-frunce'], 1090, null, false, false, 8,
        array['S', 'M', 'L'], '[["Gris", "#8A8D91"], ["Azul marino", "#1F2A44"]]',
        'Short liviano con calza interna y bolsillo para el celu.'),
      ('chaqueta-rompevientos', 'Chaqueta Rompevientos', 'chaquetas', array[]::text[], 2490, 2890, true, false, 9,
        array['S', 'M', 'L', 'XL'], '[["Negro", "#1C1C1C"], ["Beige", "#D8C3A5"]]',
        'Rompevientos liviana con capucha y cierre completo.'),
      ('campera-polar', 'Campera Polar', 'chaquetas', array[]::text[], 2290, null, false, true, 10,
        array['S', 'M', 'L'], '[["Marrón", "#5A3A2A"], ["Crema", "#EFE4D2"]]',
        'Polar suavecita para antes y después de entrenar.'),
      ('enterizo-deportivo', 'Enterizo Deportivo', 'enterizos', array['tiro-alto'], 1990, null, false, true, 11,
        array['S', 'M', 'L'], '[["Negro", "#1C1C1C"], ["Marrón", "#5A3A2A"]]',
        'Enterizo de una pieza, espalda deportiva y compresión media.'),
      ('conjunto-scrunch', 'Conjunto Top + Calza Scrunch', 'conjuntos', array['con-frunce'], 2190, 2380, true, false, 12,
        array['S', 'M', 'L'], '[["Negro", "#1C1C1C"], ["Bordó", "#6D1A36"]]',
        'Top cruzado + calza scrunch del mismo color. El combo que más se lleva.')
    ) as t (slug, nombre, categoria, etiquetas, precio, precio_anterior, destacado, nuevo, orden, talles, colores, descripcion)
  loop
    select c.id into v_category_id
    from public.categories c
    left join public.categories padre on padre.id = c.parent_id
    where (padre.slug is null and c.slug = p.categoria)
       or (padre.slug || '/' || c.slug = p.categoria);

    insert into public.products (
      slug, nombre, descripcion_md, composicion_md, cuidados_md, category_id, etiquetas,
      precio_lista, precio_anterior, destacado, es_nuevo, estado, orden
    ) values (
      p.slug, p.nombre, p.descripcion,
      '88% poliamida, 12% elastano.',
      'Lavar a mano o en ciclo delicado con agua fría. No usar secadora.',
      v_category_id, p.etiquetas, p.precio, p.precio_anterior, p.destacado, p.nuevo, 'publicado', p.orden
    ) returning id into v_product_id;

    v_i := 0;
    for v_color in select * from jsonb_array_elements(p.colores)
    loop
      v_i := v_i + 1;
      v_j := 0;
      foreach v_talle in array p.talles
      loop
        v_j := v_j + 1;
        insert into public.product_variants (product_id, talle, color, color_hex, sku, orden, stock)
        values (
          v_product_id, v_talle, v_color ->> 0, v_color ->> 1,
          upper(p.slug) || '-' || upper(left(regexp_replace(v_color ->> 0, '[^A-Za-zÁÉÍÓÚáéíóú]', '', 'g'), 3)) || '-' || v_talle,
          v_i * 100 + v_j,
          -- Stock variado: algunas variantes agotadas (para probar "Avisame") y pocas unidades.
          case
            when (p.orden + v_i + v_j) % 7 = 0 then 0
            when (p.orden + v_i + v_j) % 5 = 0 then 2
            else 4 + ((p.orden * 3 + v_i * 5 + v_j * 2) % 9)
          end
        );
      end loop;

      insert into public.product_images (product_id, path, alt, orden, color, ancho, alto)
      values
        (v_product_id, '/placeholders/' || p.slug || '-' || v_i || '-a.svg',
          p.nombre || ' color ' || lower(v_color ->> 0) || ', vista de frente', (v_i - 1) * 2, v_color ->> 0, 800, 1000),
        (v_product_id, '/placeholders/' || p.slug || '-' || v_i || '-b.svg',
          p.nombre || ' color ' || lower(v_color ->> 0) || ', vista de espalda', (v_i - 1) * 2 + 1, v_color ->> 0, 800, 1000);
    end loop;
  end loop;
end;
$$;

-- Un producto en borrador (no debe verse en la tienda)
insert into public.products (slug, nombre, category_id, precio_lista, estado)
select 'top-borrador', 'Top en borrador', id, 990, 'borrador' from public.categories where slug = 'tops';

-- Drop con cuenta regresiva
insert into public.collections (slug, nombre, descripcion, lanzamiento_at, mostrar_cuenta_regresiva, orden)
values ('drop-verano', 'Drop Verano', 'Colores nuevos para la temporada ☀️', now() + interval '7 days', true, 1);

insert into public.collection_products (collection_id, product_id, orden)
select c.id, p.id, p.orden
from public.collections c, public.products p
where c.slug = 'drop-verano' and p.es_nuevo and p.estado = 'publicado';

-- Conjunto armado
insert into public.bundles (slug, nombre, descripcion, orden)
values ('top-cruzado-calza-scrunch', 'Top Cruzado + Calza Scrunch', 'Elegí el talle de cada prenda.', 1);

insert into public.bundle_items (bundle_id, product_id, orden)
select b.id, p.id, case p.slug when 'top-cruzado' then 1 else 2 end
from public.bundles b, public.products p
where b.slug = 'top-cruzado-calza-scrunch' and p.slug in ('top-cruzado', 'calza-scrunch');

-- Completá el look
insert into public.product_relations (product_id, related_id, tipo)
select a.id, b.id, 'completa_el_look'
from public.products a, public.products b
where (a.slug, b.slug) in (('top-cruzado', 'calza-scrunch'), ('calza-scrunch', 'top-cruzado'),
                           ('top-basico', 'short-biker-scrunch'), ('short-biker-scrunch', 'top-basico'));

-- Promos 2x (como en Instagram)
with promo as (
  insert into public.promotions (nombre, tipo, cantidad, precio, prioridad)
  values ('2 tops x $ 1.250', 'n_por_precio', 2, 1250, 1)
  returning id
)
insert into public.promotion_targets (promotion_id, category_id)
select promo.id, c.id from promo, public.categories c where c.slug = 'tops';

with promo as (
  insert into public.promotions (nombre, tipo, cantidad, precio, prioridad)
  values ('2 shorts x $ 1.390', 'n_por_precio', 2, 1390, 1)
  returning id
)
insert into public.promotion_targets (promotion_id, category_id)
select promo.id, c.id from promo, public.categories c where c.slug = 'shorts';

-- Contenido
insert into public.announcements (texto, url, orden) values
  ('Envíos a todo el país 🚚', '/envios', 1),
  ('Descuento pagando con transferencia o efectivo 🤎', null, 2),
  ('Retiros en Salinas · Entregas en Montevideo', null, 3);

insert into public.banners (ubicacion, titulo, subtitulo, cta_texto, cta_url, orden)
values ('hero', 'Tu ropa deportiva favorita', 'Conjuntos, tops y calzas para moverte cómoda 🤎', 'Ver conjuntos', '/categoria/conjuntos', 1);

-- Cupón de prueba
insert into public.coupons (codigo, tipo, valor, minimo_compra)
values ('BIENVENIDA10', 'porcentaje', 10, 2000);

update public.banners
set imagen_desktop = '/placeholders/hero-desktop.svg', imagen_mobile = '/placeholders/hero-mobile.svg'
where ubicacion = 'hero';

-- "Ustedes 🤎": fotos de clientas
insert into public.customer_photos (imagen_path, product_id, orden)
select '/placeholders/clienta-' || n || '.svg',
       (select id from public.products where slug = (array['calza-scrunch', 'top-cruzado', 'conjunto-scrunch', 'short-biker-scrunch', 'chaqueta-rompevientos', 'enterizo-deportivo'])[n]),
       n
from generate_series(1, 6) as n;

-- Grilla de Instagram
insert into public.instagram_posts (imagen_path, url, orden)
select '/placeholders/instagram-' || n || '.svg', 'https://www.instagram.com/sheglam.uy/', n
from generate_series(1, 6) as n;

-- Shop the look
with look as (
  insert into public.looks (imagen_path, titulo, orden)
  values ('/placeholders/look-1.svg', 'Look scrunch bordó', 1)
  returning id
)
insert into public.look_hotspots (look_id, product_id, x_pct, y_pct)
select look.id, p.id, h.x, h.y
from look
join (values ('top-cruzado', 50, 30), ('calza-scrunch', 48, 68)) as h (slug, x, y) on true
join public.products p on p.slug = h.slug;
