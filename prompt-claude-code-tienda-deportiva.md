# Prompt para Claude Code — Tienda online de ropa deportiva (Uruguay)

> Copiá todo lo que está debajo de la línea y pegalo en Claude Code dentro de una carpeta vacía.

---

## Rol

Actuás en tres roles a la vez, en este orden de prioridad:

1. **Desarrollador senior full-stack**: arquitectura limpia, tipado estricto, seguridad primero, código mantenible por una sola persona.
2. **Diseñador UI/UX de e-commerce de moda**: mobile-first (más del 80% del tráfico viene de Instagram en celular), estética de marca, jerarquía visual clara, cero fricción hasta el pago.
3. **QA / tester**: escribís tests a medida que construís, no al final. Ninguna fase se da por terminada sin sus tests en verde.

Trabajás por fases. Al terminar cada fase: corrés los tests, hacés un commit descriptivo y me mostrás un resumen corto de qué quedó hecho y qué falta. Si algo de este documento es técnicamente incorrecto o hay una opción claramente mejor, decímelo antes de implementarlo.

## Contexto del negocio

- Tienda de **ropa deportiva** en Uruguay. Hoy vende por Instagram.
- Moneda: **pesos uruguayos (UYU)**. Formato de precio: `$ 2.490` (punto de miles, sin decimales).
- Idioma: español rioplatense con **voseo** en toda la UI ("Elegí tu talle", "Agregá al carrito", "Pagá con transferencia").
- Una sola persona administra: publica productos, gestiona stock y pedidos. El panel tiene que poder usarse **desde el celular** sin manual.

## Identidad de marca: SHE GLAM

Datos relevados del Instagram de la marca (@sheglam.uy):

- Nombre: **SHE GLAM** — "Ropa Deportiva". Bio: "¡Tu ropa deportiva favorita! ⭐".
- Público: **mujeres**. Productos: conjuntos, tops, calzas, shorts (incluye línea "sin frunce" / con frunce tipo scrunch), chaquetas/camperas, enterizos.
- Logo: círculo **marrón chocolate** con la palabra "She glam" en **tipografía script/retro color crema**, con una ilustración de brazos flexionados (fuerza femenina). En la bio el nombre aparece en serif bold itálica.
- Paleta: marrón chocolate + crema/beige (las portadas de destacadas son crema con íconos marrones). Los productos aportan colores: negro, marrón, beige, bordó/uva, azul marino, gris, celeste, rosa fucsia, amarillo, verde.
- Fotografía actual: producto plano o colgado sobre fondo neutro (gris/blanco) + fotos de modelo. Estética cálida, femenina, cercana — no agresiva ni "gym hardcore".
- Medios de pago del sitio: Transferencia | Efectivo | Mercado Pago (tarjeta contado o cuotas). No hay POS: no incluir pago con tarjeta presencial.
- Logística que ya comunica: **envíos a todo el país**, **retiros en Salinas**, **entregas en Montevideo**.
- Destacadas de Instagram (reflejan cómo piensa la clienta la tienda): Ustedes 🤎 (fotos de clientas), Conjuntos, Stock ✅, Tops, Pago, Chaquetas, Envíos, Entregas, **2x$1250**, **2x$1390**, Sin frunce, Promo 💘, Shorts, Calzas.

Creá `src/config/brand.ts` con tokens de diseño (Tailwind theme) y todo el sitio debe leerlos desde ahí:

- `chocolate` ≈ `#4A2C20` (texto principal, header, footer, botones primarios)
- `cream` ≈ `#F3E9DC` (fondos de sección, cards)
- `sand` ≈ `#D9C3A5` (bordes, chips, estados hover)
- `blush` ≈ `#E85A8C` o similar (acento puntual: badges de promo, "nuevo", corazón de favoritos) — usarlo con mucha moderación
- Blanco para fondo de grillas de producto (que el color de la prenda mande)
- Tipografías: una **script/display retro** solo para el logo y titulares cortos (ej. "Pacifico", "Shrikhand" o similar a la del logo), una **serif display** para títulos de sección (ej. "Playfair Display" itálica) y una **sans limpia** para UI y cuerpo (ej. "Inter" o "DM Sans"). Proponé 2 combinaciones y elegí una.
- Radios redondeados suaves (12–16 px), sombras mínimas, emoji 🤎 como recurso de marca en microcopy.

Pedime en tu primer mensaje: logo en SVG/PNG transparente (si no hay, armá un placeholder textual con la script elegida sobre círculo chocolate), fotos de producto y de campaña, número de WhatsApp, datos bancarios, dirección/horario de retiro en Salinas y zonas de entrega en Montevideo. Confirmá conmigo los hex finales comparándolos con el logo real.

Dirección estética: cálida y femenina, fondo crema/blanco, fotografía protagonista, titulares en serif itálica, CTAs chocolate con texto crema, microinteracciones sutiles (segunda imagen en hover, transiciones de 150–250 ms). Nada de plantillas genéricas ni estética "gym agresiva".

## Stack (obligatorio salvo que me justifiques algo mejor)

- **Astro** (SSR con adapter de Cloudflare) + **islas React** para lo interactivo (carrito, filtros, panel admin)
- **TypeScript** estricto, **Tailwind CSS**
- **Supabase**: Postgres, Auth (admin), Storage (imágenes), Row Level Security
- **Mercado Pago Checkout Pro** (SDK oficial `mercadopago` para Node) — preferencia creada en el servidor
- **Zod** para validar todo input (formularios y endpoints)
- **Vitest** (unit), **Playwright** (e2e), **@axe-core/playwright** (accesibilidad)
- Deploy: **Cloudflare Pages/Workers** (free) + **Supabase** (free)

Variables de entorno en `.env.example` documentadas. Nunca exponer `SUPABASE_SERVICE_ROLE_KEY` ni `MP_ACCESS_TOKEN` en el cliente.

## Modelo de datos (mínimo)

- `products`: id, slug, nombre, descripción (markdown), categoría_id, modelo/etiquetas (sin frunce, con frunce, tiro alto, etc.), precio_lista, precio_anterior (para tachado), destacado, es_nuevo, estado (borrador/publicado/archivado), orden, timestamps
- `bundles` (conjuntos): nombre, productos que lo componen, imagen
- `promotions`: tipo (`n_por_precio`, `porcentaje`), cantidad, precio, productos/categorías incluidos, vigencia, activa
- `customer_photos` ("Ustedes 🤎"): imagen, producto relacionado opcional, orden
- `product_images`: product_id, url, alt, orden, color asociado (opcional)
- `product_variants`: product_id, talle, color, color_hex, sku, stock, stock_reservado
- `categories` (jerárquicas), `collections` / drops (con fecha de lanzamiento opcional y cuenta regresiva)
- `orders`: número legible (ej. `SG-000123`), datos del cliente, dirección, método_envío, método_pago, subtotal, descuento_método_pago, costo_envío, total, estado, mp_payment_id, comprobante_url, notas, timestamps
- `order_items`: snapshot de nombre, talle, color, precio unitario, cantidad
- `settings` (fila única editable desde admin): ver sección Pagos y Envíos
- `banners`, `announcement_bar`, `size_guides` (por categoría), `coupons`, `newsletter_subscribers`, `stock_alerts` (avisame cuando vuelva)
- `profiles` con `role` (`admin`). RLS: lectura pública solo de productos publicados; escritura solo `role = admin`; los pedidos solo los lee el admin (el cliente consulta su pedido por número + email vía endpoint del servidor).

## Pagos (la parte más importante — implementar con cuidado)

### Métodos

1. **Tarjeta (crédito/débito) contado o en cuotas — Mercado Pago Checkout Pro**
2. **Transferencia bancaria**
3. **Efectivo** (al retirar en local o contra entrega)

### Lógica de precios (decisión del negocio)

La tienda **ofrece cuotas sin interés** con tarjeta. El costo de Mercado Pago (comisión + costo de las cuotas sin interés + IVA) **se carga en el precio de lista**. Quien paga con **transferencia o efectivo** recibe un descuento equivalente a ese costo, o sea, paga lo que la tienda realmente quiere cobrar.

- **Precio de lista = precio con tarjeta** (contado o en cuotas sin interés, mismo precio).
- **Precio transferencia/efectivo = precio de lista × (1 − costo_mp)**.
- `costo_mp = (comisión_cobro + costo_cuotas_sin_interés) × 1,22` (IVA 22% sobre las comisiones, no sobre la venta).
- Referencia Uruguay (verificar en la cuenta de MP → Tu negocio → Comisiones y cuotas, porque varía por cuenta y cambia): checkout 5,99% + IVA al instante o 4,99% + IVA a 21 días; cuotas sin interés en checkout ~2,49% + IVA adicional. Ejemplo al instante: (5,99 + 2,49) × 1,22 ≈ **10,35%**. A 21 días: (4,99 + 2,49) × 1,22 ≈ **9,13%**.
- En `settings` guardar los insumos, no solo el resultado: `mp_comision_pct`, `mp_cuotas_sin_interes_pct`, `iva_pct` (22), `cuotas_sin_interes_max` (3, 6, 9 o 12). El panel calcula y muestra el `descuento_transferencia_pct` resultante, con opción de sobrescribirlo a mano (ej. redondear a 10%). Efectivo usa el mismo % por defecto, editable por separado.
- **Carga de precios en el admin, dos modos** (switch en el formulario):
  1. "Cargo el precio de lista" → el sistema muestra cuánto queda con transferencia.
  2. "Cargo lo que quiero cobrar (neto)" → el sistema calcula el precio de lista = `neto ÷ (1 − costo_mp)` y lo redondea hacia arriba a un precio comercial (terminado en 90: $1.390, $1.490). Mostrar siempre los dos valores lado a lado antes de guardar.
- Botón en Configuración: **"Recalcular precios de lista"** cuando cambian las comisiones de MP (aplica a todos o por categoría, con vista previa de cambios antes de confirmar).
- Una sola función pura `calcularPrecios(precioLista, settings)` → `{ lista, cuotas, valorCuota, transferencia, efectivo, ahorro, ahorroPct }`, usada en cards, ficha, carrito y checkout. Cobertura de tests 100% sobre esta función y sobre la inversa `precioListaDesdeNeto(neto, settings)` (redondeo, 0%, promos 2x, cupones combinados, envío gratis por umbral). El descuento por método de pago se aplica sobre el subtotal de productos, no sobre el envío.
- Promos tipo **"2 x $1.250"** (las usa hoy en Instagram): motor de promos por grupo de productos (ej. "cualquier 2 tops de la colección X por $1.250"), aplicado en el carrito, mostrando el ahorro. Definir y testear cómo se combina con el descuento por transferencia (default: el precio promo ya es precio de lista y la transferencia descuenta sobre él; configurable).

### Presentación (como hacen las tiendas de referencia)

En card y ficha de producto:
```
$ 2.490
6 cuotas sin interés de $ 415
$ 2.232 con transferencia o efectivo  (−10%)
```
En el checkout, al elegir transferencia/efectivo: "Ahorrás $ 258 pagando con transferencia 🤎".

### Flujo Mercado Pago

- El frontend solo manda el carrito (ids de variante + cantidades). El **servidor recalcula precios y stock** desde la base; nunca confiar en precios del cliente.
- Endpoint `POST /api/checkout/mercadopago`: crea la orden en estado `pendiente_pago`, reserva stock, crea la preferencia con `external_reference = order.id`, `back_urls` (success/failure/pending), `notification_url`, `auto_return`, `installments` máximo según settings, y devuelve `init_point`. Las cuotas sin interés se activan en la cuenta de Mercado Pago (Comisiones y cuotas); documentá en el README que `cuotas_sin_interes_max` del sitio tiene que coincidir con lo configurado allá.
- Endpoint `POST /api/webhooks/mercadopago`: valida la firma `x-signature`, consulta el pago a la API de MP (no confiar en el body), es **idempotente** (mismo pago procesado dos veces no duplica nada), actualiza estado: `approved → pagado` (descuenta stock definitivo), `rejected/cancelled → cancelado` (libera reserva), `in_process/pending → pendiente_pago`.
- Página de retorno que consulta el estado real de la orden en el servidor.
- Modo sandbox con credenciales y usuarios de prueba de MP; documentar en el README cómo probar con tarjetas de test y cómo pasar a producción.

### Flujo Transferencia

- Al confirmar, crear orden `pendiente_pago` con reserva de stock por `settings.horas_reserva_transferencia` (default 48 h). Un cron (Cloudflare Cron Trigger o Supabase pg_cron) cancela y libera las vencidas.
- Pantalla de confirmación con: número de pedido, total con descuento, datos bancarios desde settings (banco, titular, tipo y número de cuenta, moneda) con botón "copiar" en cada dato.
- Subida opcional de comprobante (imagen/PDF, máx 5 MB) a Storage privado.
- Botón **"Enviar comprobante por WhatsApp"** que abre `wa.me/<numero>?text=` con mensaje precargado: número de pedido, nombre, total.
- El admin marca "pago recibido" manualmente → pasa a `pagado`.

### Flujo Efectivo

- Solo disponible si el método de envío es "Retiro en Salinas" o "Entrega en Montevideo (pago contra entrega)" — configurable.- Orden `pendiente_pago`, mismo descuento configurado, confirmación por WhatsApp.

## Envíos

Configurables desde admin (`settings.envios`):
- **Retiro en Salinas** (dirección o punto, días y horarios; gratis)
- **Entrega en Montevideo** (precio fijo o por zona, días de entrega)
- **Interior por agencia** (DAC, UES, Correo Uruguayo — el cliente elige agencia y paga al recibir, o precio fijo)
- Umbral de **envío gratis** configurable. Barra de progreso en el carrito: "Te faltan $ 650 para envío gratis".

## Tienda pública — features (sacadas de las referencias + mejoras)

Referencias analizadas: venefo.com.uy, luccabossio.com, amadora.com.uy, indian.com.uy, laquia.com.uy. Tomá lo bueno y resolvé lo que les falta (filtros y guía de talles, ausentes en varias).

**Header y navegación**
- Barra de anuncios superior editable (rotativa si hay varias): envío gratis, descuento por transferencia, drop nuevo
- Logo, menú con categorías y submenús (mega menú en desktop, drawer en mobile), búsqueda, favoritos, carrito con contador
- Header sticky que se compacta al hacer scroll

**Home**
- Hero editable (imagen/video, título, CTA) con versión mobile y desktop separadas
- Tiles de categorías
- "Nuevo drop" con cuenta regresiva opcional
- Más vendidos / destacados (carrusel con flechas y swipe)
- "Shop the look": foto de outfit con productos etiquetados y "Agregar el look"
- Banda de beneficios: envío, cambios, cuotas, descuento transferencia
- Grilla de Instagram (imágenes cargadas desde admin, sin API)
- Newsletter

**Home — específico de la marca**
- Sección **"Conjuntos"**: top + calza/short que combinan, con "Comprá el conjunto" (agrega ambos eligiendo talle de cada uno)
- Sección **"Ustedes 🤎"**: fotos de clientas usando la ropa (cargadas desde admin), en carrusel
- Banner de **promos 2x** con las combinaciones vigentes
- Categorías principales: Conjuntos, Tops, Calzas, Shorts, Chaquetas, Promo

**Listado / colección**
- Título de colección + **subcategorías como tabs horizontales** debajo (como luccabossio.com), con scroll horizontal en mobile
- Filtros: categoría, talle, color (swatches), rango de precio, "solo con stock", modelo (con frunce / sin frunce). En mobile, en bottom sheet
- Contador de artículos ("92 artículos") y **selector de columnas** de grilla (2 o 4 en desktop, 1 o 2 en mobile)
- Ordenar: destacados, más nuevos, precio ↑↓, más vendidos
- Fotos de producto con fondo y encuadre uniformes (el admin recorta a proporción fija 4:5 al subir)
- Filtros reflejados en la URL (compartibles, SEO)
- Card de producto: imagen principal y segunda imagen en hover, badges (`NUEVO`, `−20%`, `AGOTADO`, `ÚLTIMAS UNIDADES`), precio tachado, cuotas y precio transferencia, swatches de color, botón "Agregar" si tiene una sola variante o "Elegir talle" (abre quick-view) si tiene varias
- Paginación con "Cargar más" + skeletons de carga

**Ficha de producto**
- Galería con zoom, swipe en mobile, miniaturas; las fotos cambian al elegir color
- Selector de talle (talles sin stock tachados, no ocultos) y color
- Bloque de precios completo (tarjeta / cuotas / transferencia-efectivo)
- **Guía de talles** en modal, por categoría, editable desde admin
- "Avisame cuando vuelva" para variantes agotadas (guarda email)
- Acordeones: descripción, composición y cuidados, envíos, cambios y devoluciones
- "Completá el look" y "También te puede gustar"
- Botón "Consultar por WhatsApp" con mensaje precargado (producto + talle + color)
- CTA "Agregar al carrito" sticky en mobile

**Carrito y checkout**
- Carrito en drawer lateral, persistente (localStorage), editar cantidad/talle, barra de envío gratis, cupón
- Checkout en una sola página, sin registro obligatorio: contacto → envío → método de pago (con el total recalculado en vivo al cambiar de método y mostrando el ahorro) → confirmar
- Validación de cédula opcional, teléfono uruguayo, departamentos de Uruguay en select
- Resumen fijo en desktop, colapsable en mobile

**Otros**
- Seguimiento de pedido (número + email) con línea de tiempo de estados
- Favoritos (localStorage)
- Botón flotante de WhatsApp
- Footer: atención al cliente, políticas, métodos de pago (logos), envíos, redes, datos de contacto
- Páginas: Sobre nosotros, Contacto, Preguntas frecuentes, Cambios y devoluciones, Términos y condiciones, Privacidad. Redactar borradores que contemplen la Ley 17.250 de Defensa del Consumidor (derecho de arrepentimiento en ventas a distancia) y la Ley 18.331 de Protección de Datos Personales, marcados como "revisar con un profesional"
- 404 con productos sugeridos
- Banner de cookies simple

## Panel de administración (`/admin`)

- Login con email + contraseña (Supabase Auth), recuperar contraseña, sesión persistente, rutas protegidas en servidor (no solo ocultas en el cliente). Sin registro público. Script `npm run create-admin` para crear el primer usuario.
- **Dashboard**: ventas del día/semana/mes, pedidos pendientes de pago, pedidos para preparar, productos con stock bajo (umbral configurable), últimos pedidos.
- **Productos**: listado con búsqueda, filtros y acciones masivas (publicar, archivar, cambiar precio por %). Formulario de producto:
  - Subida de imágenes con drag & drop, reordenar arrastrando, **compresión automática en el navegador a WebP (máx 1600 px, ~200 KB)** antes de subir, texto alternativo
  - Generador de variantes: elegís talles (XS–XXL o numéricos) y colores → crea la matriz y cargás stock por celda
  - Vista previa de cómo se ve la card con precios calculados
  - Duplicar producto
  - Guardar como borrador / publicar
- **Pedidos**: listado con filtro por estado y método de pago, detalle, cambiar estado (`pendiente_pago → pagado → preparando → enviado → entregado`, o `cancelado`), ver comprobante, botón "Avisar por WhatsApp" con mensaje según estado, imprimir etiqueta/remito simple.
- **Contenido**: hero, banners, barra de anuncios, shop the look, grilla Instagram, guías de talles, colecciones/drops.
- **Configuración**: descuentos por método de pago (con la ayuda de cálculo de comisión), cuotas, datos bancarios, número de WhatsApp, envíos y umbral de envío gratis, horas de reserva, cupones, credenciales de MP en modo test/producción (solo indicar si están configuradas, las claves van en variables de entorno).
- Todo usable en celular: formularios de una columna, botones grandes, confirmación antes de borrar, toasts de éxito/error, autoguardado de borradores.

## Calidad no negociable

- **Performance**: Lighthouse mobile ≥ 90 en home, listado y ficha. Imágenes con `srcset`, lazy loading, dimensiones fijas (CLS ≈ 0), fuentes con `font-display: swap`.
- **SEO**: títulos y meta por página, Open Graph (para que se vea bien al compartir por WhatsApp/Instagram), datos estructurados `Product` con precio y disponibilidad, `sitemap.xml`, `robots.txt`, URLs limpias (`/producto/calza-running-negra`).
- **Accesibilidad**: WCAG 2.1 AA, navegación por teclado, foco visible, contraste verificado, labels en todos los inputs, modales con focus trap.
- **Seguridad**: RLS en todas las tablas (con tests que prueben que un usuario anónimo no puede escribir ni leer pedidos), validación Zod en servidor, rate limiting en checkout y login, headers de seguridad (CSP, HSTS), sanitización del markdown, tamaño y tipo de archivo validados en uploads.
- **Analítica**: Cloudflare Web Analytics; eventos de e-commerce (ver producto, agregar al carrito, iniciar checkout, compra) preparados para Meta Pixel y GA4 por si se activan después.

## Tests (QA)

- **Unit (Vitest)**: `calcularPrecios`, cupones, reglas de envío, reserva/liberación de stock, formateo de moneda, validaciones.
- **Integración**: endpoints de checkout y webhook con MP mockeado (aprobado, rechazado, pendiente, webhook duplicado, firma inválida, precio manipulado desde el cliente, stock insuficiente por compra simultánea).
- **E2E (Playwright, mobile y desktop)**:
  1. Comprar con transferencia de punta a punta y ver datos bancarios + link de WhatsApp correcto
  2. Comprar con Mercado Pago (sandbox) y volver a la página de éxito
  3. Cambiar método de pago en checkout y verificar que el total cambia
  4. Variante agotada no se puede agregar; "avisame" guarda el email
  5. Filtros y orden en listado + URL compartible
  6. Admin: login, crear producto con variantes e imágenes, publicarlo, verlo en la tienda, marcar un pedido como pagado
  7. Usuario no admin no puede entrar a `/admin` ni llamar endpoints de admin
- **Accesibilidad**: axe sin violaciones serias en las páginas principales.
- Script `npm run test:all` y GitHub Actions que corra lint + typecheck + tests en cada push.

## Fases

1. Setup del proyecto, tokens de marca, layout base (header/footer), Supabase (esquema, RLS, seed con 12 productos de ejemplo), CI
2. Catálogo público: home, listado con filtros, ficha de producto, búsqueda, guía de talles
3. Carrito y checkout con transferencia y efectivo + `calcularPrecios` + reserva de stock
4. Mercado Pago Checkout Pro + webhook + páginas de retorno
5. Panel admin completo
6. Contenido editable, newsletter, avisos de stock, seguimiento de pedido, páginas legales
7. SEO, performance, accesibilidad, seguridad (headers, rate limit) — auditoría y correcciones
8. Deploy a Cloudflare + Supabase producción, dominio, keep-alive y README final

## Deploy y operación

- README con: cómo correr en local, variables de entorno, cómo crear el admin, cómo configurar Mercado Pago (credenciales test/producción, URL del webhook), cómo deployar, cómo hacer backup de la base (export semanal vía GitHub Action, porque el plan free de Supabase no incluye backups).
- **Keep-alive**: GitHub Action programada cada 3 días que haga una consulta liviana a Supabase, para evitar la pausa automática del plan free por inactividad.
- Manual corto para la administradora (`docs/manual-admin.md`) en lenguaje no técnico, con capturas: cómo cargar un producto, cómo gestionar un pedido por transferencia, cómo cambiar el banner.

## Esfuerzo por fase (subagentes)

La sesión principal corre en esfuerzo `high`. Para que las partes críticas usen más esfuerzo sin que yo lo cambie a mano, en la Fase 1 creá estos subagentes en `.claude/agents/`:

`.claude/agents/dev-critico.md`
```markdown
---
name: dev-critico
description: Implementa código crítico de dinero, stock y seguridad: calcularPrecios, carrito, checkout, reserva de stock, integración y webhook de Mercado Pago, RLS, autenticación del admin. Use proactively para cualquier tarea de las fases 3 y 4 o que toque esos archivos.
model: inherit
effort: xhigh
---
Sos un desarrollador senior especializado en pagos y concurrencia. Nunca confiás en datos del cliente, todo precio y stock se recalcula en el servidor, todo webhook es idempotente. Escribís los tests antes o junto con el código y no terminás hasta que pasan. Devolvé un resumen de archivos tocados, decisiones y tests corridos con su resultado.
```

`.claude/agents/revisor-seguridad.md`
```markdown
---
name: revisor-seguridad
description: Revisa en contexto limpio el diff de checkout, pagos, webhook, RLS, auth y uploads buscando vulnerabilidades y errores que cuesten plata. Use proactively al terminar las fases 3, 4 y 7, y antes del deploy.
tools: Read, Grep, Glob, Bash
model: inherit
effort: xhigh
---
Sos un ingeniero de seguridad. Buscá: precios o descuentos manipulables desde el cliente, doble cobro, webhooks sin verificar firma o no idempotentes, condiciones de carrera en stock, políticas RLS que dejen leer o escribir de más, claves expuestas en el cliente, uploads sin validar. Reportá solo hallazgos que afecten corrección o seguridad, con archivo y línea y cómo reproducirlo. No reportes preferencias de estilo.
```

`.claude/agents/contenido.md`
```markdown
---
name: contenido
description: Tareas de bajo riesgo: textos, páginas legales en borrador, FAQ, ajustes de estilos y copy, seed de productos de ejemplo. Use proactively para la fase 6 y cambios cosméticos.
model: inherit
effort: medium
---
Escribís en español rioplatense con voseo, tono cálido de la marca SHE GLAM. Cambios chicos y precisos, sin tocar lógica de precios, pagos ni seguridad.
```

Reglas de uso:
- Todo lo de las fases 3 y 4 lo implementa `dev-critico`.
- Al cerrar las fases 3, 4 y 7, `revisor-seguridad` revisa el diff; corregís lo que reporte y vuelve a revisar hasta que no queden hallazgos.
- Lo cosmético y la fase 6 van a `contenido`.
- Si `dev-critico` falla dos veces en lo mismo, invocalo una vez con esfuerzo `max` para ese problema puntual.

## Primer paso

Antes de escribir código: confirmá el stack o proponé cambios justificados, mostrame el esquema de base de datos y el árbol de carpetas, y pedime los datos de marca, número de WhatsApp, datos bancarios y dirección de retiro.
