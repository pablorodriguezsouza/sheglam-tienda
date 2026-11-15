-- =====================================================================
-- SHE GLAM — Storage
--   productos    : público (lectura), escritura admin. WebP/JPEG/PNG/AVIF, máx 2 MB.
--   contenido    : público (lectura), escritura admin (banners, looks, Instagram, "Ustedes").
--   comprobantes : PRIVADO. Lo sube el servidor tras validar; solo admin lo lee.
-- =====================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values
  ('productos', 'productos', true, 2097152, array['image/webp', 'image/jpeg', 'image/png', 'image/avif']),
  ('contenido', 'contenido', true, 5242880, array['image/webp', 'image/jpeg', 'image/png', 'image/avif', 'video/mp4']),
  ('comprobantes', 'comprobantes', false, 5242880, array['image/jpeg', 'image/png', 'image/webp', 'application/pdf'])
on conflict (id) do nothing;

create policy "admin sube a buckets públicos" on storage.objects
  for insert to authenticated
  with check (bucket_id in ('productos', 'contenido') and (select public.es_admin()));

create policy "admin actualiza buckets públicos" on storage.objects
  for update to authenticated
  using (bucket_id in ('productos', 'contenido') and (select public.es_admin()))
  with check (bucket_id in ('productos', 'contenido') and (select public.es_admin()));

create policy "admin borra de buckets públicos" on storage.objects
  for delete to authenticated
  using (bucket_id in ('productos', 'contenido') and (select public.es_admin()));

create policy "admin lee comprobantes" on storage.objects
  for select to authenticated
  using (bucket_id = 'comprobantes' and (select public.es_admin()));
