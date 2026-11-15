-- =====================================================================
-- SHE GLAM — Catálogo público en una sola llamada
--
-- La tienda tiene decenas/cientos de productos: es más rápido y simple traer
-- el catálogo publicado completo (cacheado unos segundos en el Worker) y
-- filtrar/ordenar/buscar en TypeScript, que hacer una consulta por filtro.
--
-- SECURITY INVOKER (por defecto): corre con los permisos de quien llama,
-- así que RLS decide qué se ve (anon → solo publicado, activo y vigente).
-- El stock se expone solo como "disponible" (stock − reservado).
-- =====================================================================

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
    ), '[]'::jsonb),

    'fotos_clientas', coalesce((
      select jsonb_agg(jsonb_build_object('imagen_path', f.imagen_path, 'product_id', f.product_id) order by f.orden)
      from public.customer_photos f
      where f.activo
    ), '[]'::jsonb)
  );
$$;

revoke all on function public.catalogo_publico() from public;
grant execute on function public.catalogo_publico() to anon, authenticated;
