# Panel admin (`/admin`) — arquitectura común (Fase 5)

Lo usa UNA persona (la dueña), mayormente desde el celular, sin manual. Todo en español rioplatense con voseo.

## Acceso
- **Supabase Auth** con email + contraseña. Sin registro público. La primera admin se crea con `npm run create-admin`.
- Sesión del lado del servidor con `@supabase/ssr` (cookies HttpOnly). `src/middleware.ts` protege `/admin/**` y `/api/admin/**` EN EL SERVIDOR: valida la sesión (`auth.getUser()`, nunca solo el JWT sin verificar) y que `profiles.rol = 'admin'`. Sin sesión → `/admin/login`; con sesión pero sin rol → 404 en páginas y 403 en APIs.
- Recuperar contraseña (email de Supabase Auth), cerrar sesión, sesión persistente.
- Rate limit de login por conexión (reusa `limitar_tasas` y los niveles de `src/lib/checkout/limites.ts`) + mensaje genérico ("Email o contraseña incorrectos").
- Las APIs de admin exigen mismo Origin (como el checkout) y `cache-control: no-store`. Las páginas de admin: `noindex`, `no-store`.

## Datos
- Lecturas y escrituras del admin pasan por **funciones RPC** `admin_*` (SECURITY DEFINER, `search_path=''`, que verifican `public.es_admin()` al inicio y lanzan 42501 si no) llamadas **con el JWT de la admin** (no con la service role). Así la base vuelve a chequear el rol (defensa en profundidad) y se puede auditar quién hizo qué (`order_events.actor = 'admin'`).
- Validación con Zod en el servidor de cada entrada; mensajes claros.
- Subida de imágenes a Storage con el JWT de la admin (políticas de storage ya exigen `es_admin()`).
- Parámetros operativos (plazos, topes, cuotas, comisiones, WhatsApp, datos bancarios, envíos, `email_avisos_admin`, `max_emails_dia`…) se editan desde **Configuración** — preferencia explícita de la dueña: nada de esto debería requerir tocar código.

## Desarrollo y tests sin cuentas
- `scripts/supabase-local.ts` emula, además de RPC y Storage, lo mínimo de **Supabase Auth** que usa supabase-js: `POST /auth/v1/token?grant_type=password|refresh_token`, `GET /auth/v1/user`, `POST /auth/v1/logout`, `POST /auth/v1/recover` (no manda nada), con JWT HS256 firmados con una clave local; y RPC/Storage con `Authorization: Bearer <jwt de usuario>` → rol `authenticated` y `request.jwt.claims` con el `sub`.
- `npm run dev:local` crea una admin de prueba (credenciales en el README de desarrollo, solo local).

## Interfaz
- Layout propio (`src/layouts/Admin.astro`), mobile-first: una columna, botones grandes (≥ 44 px), navegación inferior en el celular (Resumen · Pedidos · Productos · Más) y lateral en desktop.
- Islas React solo donde hay interacción real (formulario de producto, subida de fotos, tablas con acciones masivas). El resto, Astro + formularios.
- Toasts de éxito/error, confirmación antes de borrar o archivar, autoguardado de borradores en el formulario de producto.
- Accesible (labels, foco visible, contraste AA), igual que la tienda.

## Partes
- **5a — acceso:** login/logout/recuperar, middleware, layout, resumen (ventas día/semana/mes, pendientes de pago, para preparar, stock bajo, últimos pedidos, pedidos "para revisar", `estado_cron()`).
- **5b — productos:** listado con búsqueda/filtros/acciones masivas (publicar, archivar, cambiar precio por %); formulario con fotos (compresión WebP en el navegador, 480/960/1600 px, ~200 KB, reordenar, alt), generador de variantes (talles × colores → stock por celda), dos modos de precio (lista ↔ neto con `precioListaDesdeNeto`, redondeo a …90), vista previa de la card, duplicar, borrador/publicar.
- **5c — pedidos:** listado con filtros (estado, método de pago, "para revisar"), detalle, cambiar estado, marcar pagado (transferencia/efectivo), ver comprobantes (URL firmada), reactivar vencidos, avisar por WhatsApp según estado, imprimir remito.
- **5d — contenido y configuración:** banners/hero, anuncios, shop the look, Instagram, "Ustedes", guías de talles, colecciones/drops, categorías, cupones; Configuración completa (incluye "Recalcular precios de lista" con vista previa y el WhatsApp único, que reemplaza el de `src/config/site.ts`).
