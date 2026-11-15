# SHE GLAM — Propuesta inicial (antes de escribir código)

Estado: **borrador para aprobar**. Nada de esto está implementado todavía.

---

## 1. Stack: qué confirmo y qué propongo cambiar

| Pieza | Decisión | Por qué |
|---|---|---|
| Astro SSR + islas React + TS estricto | ✅ Confirmo | Encaja perfecto: HTML liviano para catálogo (Lighthouse ≥ 90) y React solo donde hay interacción. |
| Supabase (Postgres, Auth, Storage, RLS) | ✅ Confirmo | — |
| Zod, Vitest, Playwright, axe | ✅ Confirmo | — |
| **Cloudflare Pages** | 🔁 **Cloudflare Workers (con static assets)** | Cloudflare hoy recomienda Workers para proyectos nuevos y el adapter de Astro apunta ahí. Mismo plan gratis, mismo flujo de deploy. |
| **SDK `mercadopago` de Node** | 🔁 **API REST de MP con `fetch`** (cliente propio chico y tipado) | Solo usamos 2 llamadas (crear preferencia y consultar pago). El SDK está pensado para Node y no está garantizado en el runtime de Workers; con `fetch` no hay dependencia extra, es más fácil de mockear en tests y la validación de `x-signature` se hace con Web Crypto (HMAC-SHA256). |
| **Tailwind** con `tailwind.config` | 🔁 **Tailwind v4** (config en CSS con `@theme`) | v4 ya no usa archivo de config JS. `src/config/brand.ts` sigue siendo la **única fuente de verdad**: un script genera `src/styles/theme.css` con el `@theme`, y un test verifica que estén sincronizados. |
| Cron de reservas (Cloudflare o pg_cron) | ➡️ **pg_cron** en Supabase | La liberación de stock vencido es una operación de base: corre dentro de una transacción, sin depender de que el Worker esté vivo. |
| Imágenes con `srcset` | ➕ **Generar 3 tamaños en el navegador al subir** (480 / 960 / 1600 px, WebP) | Las transformaciones de imagen de Supabase Storage son solo del plan pago. Sin esto no hay `srcset` real. |
| Emails transaccionales | ➕ **Agregar Resend** (gratis hasta 3.000/mes) | **El documento no lo contempla y hace falta**: confirmación de pedido, cambio de estado y el "Avisame cuando vuelva" (hoy guarda el email pero nada lo envía). |
| Rate limiting | Tabla en Postgres con ventana deslizante (o binding de Workers si está disponible en el plan) | Funciona igual en local, en tests y en producción. |

### Otras correcciones al documento

1. **Contraste del rosa (`blush`)**: `#E85A8C` con texto blanco da **3,35:1** y con chocolate **3,75:1**; los dos fallan WCAG AA para texto chico (mínimo 4,5:1). Propongo dos tokens:
   - `blush` `#E85A8C`: solo decorativo (corazón de favoritos, íconos, elementos grandes).
   - `blush-ink` `#C93A6E` (4,87:1 con blanco): fondo de badges con texto blanco.
   - El resto pasa bien: crema sobre chocolate 10,5:1 · chocolate sobre blanco 12,6:1 · chocolate sobre arena 7,4:1.
2. **El ejemplo de precio no cierra**: `$ 2.490` con −10% da **$ 2.241**. El `$ 2.232` del ejemplo sale de aplicar 10,35% pero mostrar "−10%". Mostrar un % y cobrar otro es confuso y choca con la Ley 17.250. **Propuesta**: el % aplicado es siempre el que se muestra. Por defecto se redondea el % calculado a entero hacia abajo (10,35% → 10%), y el precio con transferencia se redondea al peso hacia abajo.
3. **Datos bancarios y settings**: `settings` no queda con lectura pública. Se expone la función `obtener_config_publica()` solo con lo que la tienda necesita mostrar (descuentos, cuotas, envíos, WhatsApp). Los datos bancarios se muestran **solo en la confirmación de un pedido por transferencia**, servidos desde el servidor.
4. **E2E con Mercado Pago sandbox**: la página de pago de MP es externa y cambia seguido (y a veces tiene captcha), así que en CI se vuelve inestable. En CI se corre con MP mockeado y el test contra el sandbox real queda como `npm run test:e2e:mp`, que se corre a mano antes de cada release.
5. **Keep-alive**: GitHub desactiva los workflows programados después de 60 días sin actividad en el repo. Igual se deja la Action, y se documenta que mientras la tienda tenga visitas Supabase no se pausa.
6. **Entorno de desarrollo**: no tenés Docker instalado, que es lo que necesita Supabase en local. Opciones en la sección 5.

### Tipografías: dos combinaciones

| | Logo / titulares cortos | Títulos de sección | UI y cuerpo |
|---|---|---|---|
| **A (elegida)** | **Pacifico** | **Playfair Display** itálica | **DM Sans** |
| B | Shrikhand | Fraunces itálica | Inter |

Elijo la **A**. Pacifico es la script retro más parecida al logo, Playfair itálica bold calza con el nombre en serif itálica de la bio, y DM Sans es más cálida que Inter sin perder legibilidad. Las tres se sirven desde el propio sitio con `@fontsource` (sin pedidos a Google, `font-display: swap`, subset latino) y se precargan solo las que aparecen arriba de todo.

---

## 2. Esquema de base de datos

Convenciones: montos en **pesos enteros (`integer`)**, ids `uuid`, `created_at` / `updated_at` en todas las tablas, **RLS habilitada en todas**.

### Enums

```
estado_producto : borrador | publicado | archivado
estado_pedido   : pendiente_pago | pagado | preparando | enviado | entregado | cancelado
metodo_pago     : mercadopago | transferencia | efectivo
metodo_envio    : retiro_salinas | entrega_montevideo | agencia_interior
tipo_promo      : n_por_precio | porcentaje
tipo_cupon      : porcentaje | monto_fijo | envio_gratis
rol             : admin
```

### Catálogo

```
categories        id, parent_id → categories, slug (unique), nombre, descripcion, imagen_path, orden, activa
size_guides       id, category_id → categories (unique), titulo, tabla jsonb {columnas[], filas[][]}, notas_md
products          id, slug (unique), nombre, descripcion_md, composicion_md, cuidados_md,
                  category_id → categories, etiquetas text[]   -- 'sin-frunce', 'con-frunce', 'tiro-alto'…
                  precio_lista int, precio_anterior int null, destacado bool, es_nuevo bool,
                  estado estado_producto, orden int, ventas_count int, published_at,
                  busqueda tsvector (generada: nombre + etiquetas + descripción, config 'spanish')
product_images    id, product_id → products, path, alt, orden, color null, ancho, alto
                  -- cada imagen tiene 3 tamaños en Storage: {path}-480.webp, -960.webp, -1600.webp
product_variants  id, product_id → products, talle, color, color_hex, sku (unique),
                  stock int ≥ 0, stock_reservado int ≥ 0, CHECK (stock_reservado ≤ stock),
                  UNIQUE (product_id, talle, color)
                  -- disponible = stock − stock_reservado
product_relations product_id, related_id, tipo ('completa_el_look')
collections       id, slug, nombre, descripcion, imagen_path, lanzamiento_at null,
                  mostrar_cuenta_regresiva bool, activa, orden
collection_products collection_id, product_id, orden
bundles           id, slug, nombre, descripcion, imagen_path, activo, orden      -- "Conjuntos"
bundle_items      bundle_id, product_id, orden
```

### Promos y cupones

```
promotions        id, nombre, tipo tipo_promo, cantidad int, precio int null, porcentaje numeric null,
                  desde, hasta, activa, prioridad int,
                  aplica_descuento_metodo bool default true   -- ¿la transferencia descuenta sobre el precio promo?
promotion_targets promotion_id, product_id null | category_id null | collection_id null  (exactamente uno)
coupons           id, codigo citext (unique), tipo tipo_cupon, valor int, minimo_compra int,
                  usos_max null, usos_count, desde, hasta, activo, combinable_con_promos bool
```

### Pedidos

```
orders            id, numero bigint identity  → se muestra como 'SG-000123'
                  email, nombre, telefono, cedula null, departamento, localidad, direccion, notas_cliente,
                  metodo_envio, agencia null, metodo_pago,
                  subtotal, descuento_promos, descuento_cupon, coupon_id null,
                  descuento_metodo_pago, costo_envio, total,
                  estado estado_pedido, reserva_vence_at,
                  mp_preference_id, mp_payment_id (unique null), comprobante_path,
                  precios_snapshot jsonb   -- settings usados para calcular (auditoría)
                  token_consulta           -- hash para links de seguimiento sin login
                  notas_admin, paid_at
order_items       id, order_id, variant_id, product_id,
                  nombre, talle, color, sku, precio_unitario, cantidad, subtotal   -- snapshot
order_events      id, order_id, estado, nota, actor ('sistema' | 'admin' | 'mp'), created_at
                  -- línea de tiempo del seguimiento
mp_events         id, mp_payment_id, status, payload jsonb, procesado_at,
                  UNIQUE (mp_payment_id, status)   -- idempotencia del webhook
```

### Configuración y contenido

```
settings (fila única, id = 1)
  mp_comision_pct, mp_cuotas_sin_interes_pct, iva_pct (22), cuotas_sin_interes_max (3|6|9|12),
  descuento_transferencia_pct_override null, descuento_efectivo_pct null,
  datos_bancarios jsonb {banco, titular, tipo_cuenta, numero, moneda},
  whatsapp, envios jsonb {retiro_salinas, entrega_montevideo{zonas[]}, agencia_interior},
  envio_gratis_umbral, horas_reserva_transferencia (48), stock_bajo_umbral,
  efectivo_metodos_envio metodo_envio[]
obtener_config_publica()  -- función: subconjunto sin datos bancarios, lectura pública

banners           id, ubicacion ('hero' | 'secundario' | 'promo'), imagen_desktop, imagen_mobile, video_url,
                  titulo, subtitulo, cta_texto, cta_url, desde, hasta, activo, orden
announcements     id, texto, url, desde, hasta, activo, orden          -- barra de anuncios
looks             id, imagen_path, titulo, activo, orden                -- Shop the look
look_hotspots     look_id, product_id, x_pct, y_pct
instagram_posts   id, imagen_path, url, orden
customer_photos   id, imagen_path, product_id null, orden, activo      -- "Ustedes 🤎"
newsletter_subscribers  id, email (unique), consentimiento_at, baja_at
stock_alerts      id, variant_id, email, notificado_at, UNIQUE (variant_id, email)
rate_limits       clave, ventana_inicio, contador
profiles          id → auth.users, rol rol null
```

Las páginas legales y la FAQ van como archivos Markdown en el repo (`src/content/paginas/`), no en la base: cambian poco y así quedan versionadas.

### Funciones en Postgres (transaccionales)

Se llaman **solo desde el servidor**, con la service role y `security definer`.

- `crear_pedido(datos, items)`: bloquea las variantes con `SELECT … FOR UPDATE`, verifica `disponible ≥ cantidad` y que el precio no cambió desde el cálculo, reserva el stock e inserta el pedido, los ítems y el evento. Si dos personas compran la última unidad a la vez, una sola gana.
- `confirmar_pago(order_id, mp_payment_id)`: idempotente. Descuenta `stock` y `stock_reservado`, pasa el pedido a `pagado` y suma `ventas_count`.
- `liberar_reserva(order_id)`: pasa el pedido a `cancelado` y devuelve la reserva.
- `expirar_reservas()`: la corre pg_cron cada 15 minutos.
- `es_admin()`: helper que usan las políticas RLS.

### RLS (resumen)

| Tabla | anon / cliente | admin |
|---|---|---|
| products, variants, images | lee solo si `estado = 'publicado'` | todo |
| categories, collections, bundles, promos activas, contenido | lee activos / vigentes | todo |
| obtener_config_publica() | ejecuta | — |
| settings | ✗ | lee y escribe |
| orders, order_items, order_events, mp_events | ✗ (ni leer ni escribir) | lee y escribe |
| newsletter_subscribers, stock_alerts | ✗ directo (se inserta vía endpoint con rate limit) | lee |
| coupons | ✗ (se valida vía endpoint) | todo |
| Storage `productos`, `contenido` | lectura pública | escritura |
| Storage `comprobantes` | ✗ (sube el servidor con validación) | lee |

Tests de RLS: un cliente anónimo intenta leer `orders`, insertar `products`, leer `settings` y leer productos en borrador, y todo tiene que fallar.

---

## 3. Árbol de carpetas

```
.
├── .claude/agents/            dev-critico.md · revisor-seguridad.md · contenido.md
├── .github/workflows/         ci.yml · keep-alive.yml · backup.yml
├── docs/                      propuesta-inicial.md · manual-admin.md
├── public/                    favicon, íconos de pago, og-default.jpg
├── scripts/                   create-admin.ts · generar-theme.ts
├── supabase/
│   ├── migrations/            0001_esquema.sql · 0002_rls.sql · 0003_funciones.sql · 0004_cron.sql
│   └── seed.sql               12 productos de ejemplo, categorías, settings
├── src/
│   ├── config/                brand.ts (tokens) · site.ts (URLs, textos fijos)
│   ├── styles/                theme.css (generado desde brand.ts) · global.css
│   ├── lib/
│   │   ├── precios/           calcularPrecios.ts · precioListaDesdeNeto.ts · promos.ts
│   │   │                      cupones.ts · envio.ts · totales.ts   ← todo puro, 100% testeado
│   │   ├── formato/           moneda.ts · fechas.ts · numeroPedido.ts
│   │   ├── validacion/        esquemas.ts (Zod) · uruguay.ts (cédula, teléfono, departamentos)
│   │   ├── supabase/          browser.ts (anon) · server.ts (SSR + cookies) · admin.ts (service role, solo servidor)
│   │   ├── mercadopago/       cliente.ts (fetch REST) · firma.ts (x-signature)
│   │   ├── pedidos/           crearPedido.ts · estados.ts · webhook.ts
│   │   ├── email/             resend.ts · plantillas/
│   │   └── whatsapp.ts · seo.ts · markdown.ts (sanitizado) · analytics.ts · rateLimit.ts
│   ├── components/            Astro estáticos: layout/, producto/, home/, ui/
│   ├── islands/               React: Carrito, Filtros, Checkout, QuickView, Galeria, Favoritos, admin/*
│   ├── stores/                carrito.ts · favoritos.ts (nanostores + localStorage)
│   ├── layouts/               Tienda.astro · Admin.astro
│   ├── content/paginas/       sobre-nosotros.md, faq.md, cambios.md, terminos.md, privacidad.md
│   ├── middleware.ts          protección de /admin y /api/admin, headers de seguridad
│   └── pages/
│       ├── index.astro
│       ├── categoria/[...slug].astro     /categoria/calzas/sin-frunce
│       ├── coleccion/[slug].astro
│       ├── producto/[slug].astro         /producto/calza-running-negra
│       ├── buscar.astro · favoritos.astro · checkout.astro
│       ├── pedido/[numero].astro         confirmación + datos bancarios + WhatsApp
│       ├── pago/resultado.astro          retorno de MP (consulta el estado real)
│       ├── seguimiento.astro
│       ├── [pagina].astro                páginas legales desde content/
│       ├── 404.astro · sitemap.xml.ts · robots.txt.ts
│       ├── admin/                        login, dashboard, productos, pedidos, contenido, configuración
│       └── api/
│           ├── checkout/{transferencia,efectivo,mercadopago}.ts
│           ├── webhooks/mercadopago.ts
│           ├── pedidos/{consulta,comprobante}.ts
│           ├── cupones/validar.ts · newsletter.ts · avisos-stock.ts
│           └── admin/…                    (todos verifican rol admin en el servidor)
├── tests/
│   ├── unit/                  precios, cupones, envío, formato, validaciones
│   ├── integracion/           checkout y webhook con MP mockeado, RLS
│   └── e2e/                   los 7 flujos, mobile y desktop, + axe
├── .env.example · astro.config.mjs · wrangler.jsonc · tsconfig.json · vitest.config.ts · playwright.config.ts
└── README.md
```
