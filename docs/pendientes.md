# Pendientes conocidos

Hallazgos de severidad **baja** que quedaron abiertos al cerrar cada fase (criterio acordado: se cierra la fase cuando no queda nada de severidad media o mayor) y tareas que dependen de fases futuras.

## Fase 3 — carrito, checkout y reserva de stock

### Seguridad (baja)
- **Avisos de comprobante y cuota diaria de emails.** Con `email_avisos_admin` cargado, los avisos de comprobante cuentan en la cuota normal (`max_emails_dia`). Con ~30 pedidos y 90 comprobantes en un día, podrían agotarla y dejar sin email de confirmación al resto de las clientas ese día (los pedidos se crean igual). Endurecimiento: subtope diario para avisos de comprobante o resumen agrupado.
- ~~**Borrado de comprobantes viejos.**~~ Hecho en la 5c: los paths quedan en `comprobantes_por_borrar` hasta que Storage confirma el borrado (endpoint del panel). Sigue sin programarse sola en pg_cron (si se programa en la fase 8, que llame al mismo flujo: encolar → borrar → confirmar).

### Para fases siguientes
- ~~**Fase 5 (admin):** pantalla de configuración con todos los plazos y topes de `settings` (reservas, `tope_reserva_pendientes_pct`, `max_emails_dia`, `email_avisos_admin`) y unificar el WhatsApp de `src/config/site.ts` con `settings.whatsapp`.~~ Hecho en la 5d (Configuración; el WhatsApp único es el de `settings` y la guarda de producción mira ese). Antes: dashboard con `estado_cron()` (5a); pedidos "revisar", `reactivar_pedido` y borrar comprobantes viejos (5c).
- ~~**Fase 4 (Mercado Pago):** `crear_pedido` exige `ip_niveles`; usar la API de **Orders**.~~ Hecho en la fase 4.
- ~~**Fase 7b:** la CSP tiene que permitir `challenges.cloudflare.com` (Turnstile) en `script-src` y `frame-src`.~~ Hecho en la 7b (en todo el sitio).
- **Fase 8 (deploy):** migración y deploy del código de la fase 3 van juntos; probar concurrencia real de `crear_pedido` contra Postgres (PGlite es una sola conexión); verificar que pg_cron ejecute `CALL public.expirar_reservas_proc()`; cargar `PEDIDOS_HMAC_SECRET`, claves de Turnstile (no las de prueba) y el WhatsApp real **desde el panel → Configuración** (si no, los pedidos responden 503 a propósito); regla de rate limiting en el WAF para `/api/checkout` y `/api/cupones/validar`; no activar el seguimiento de clics de Resend.
- **Limpieza menor:** `limitarEnNiveles` y el alcance `'amplios'` en `src/lib/pedidos/seguridad.ts` quedaron sin uso.

## Fase 4 — Mercado Pago (Checkout Pro, API de Orders)

### A verificar en el sandbox (con usuarios de prueba) y en la fase 8
- **Firma del webhook:** la doc de Orders no confirma el manifest. Se implementó el estándar de Mercado Pago (`id:<data.id>;request-id:<x-request-id>;ts:<ts>;`, HMAC-SHA256 hex, `data.id` en minúsculas, sin la parte que falte) en una sola función (`src/lib/mercadopago/firma.ts`, con tests de vectores). **Verificar con "Simular notificación" del panel en la fase 8** (y si `ts` viene en segundos o milisegundos: se aceptan los dos).
- **Reintentos de notificaciones:** si Mercado Pago reintenta con el `ts` original, una notificación reintentada más de 10 min después se rechaza (401) por la tolerancia anti-replay. No se pierde el pago (lo confirman la página de vuelta y la reconciliación de vencidos), pero conviene verificarlo; si pasa, subir `TOLERANCIA_FIRMA_MS`.
- **`action` / topic** de la notificación (`order.*`, `order` / `orders_v2`): no confirmado; el código no depende de él (siempre consulta `GET /v1/orders/{id}`).
- **Exclusión de Abitab / Red Pagos:** `config.payment_method.not_allowed_types: ["ticket"]`; verificar en el sandbox que no se ofrezcan.
- **Cuotas sin interés:** se manda `max_installments` = `settings.cuotas_sin_interes_max` e `installments.interest_free` (rango `[2, N]`). Verificar en el sandbox que Mercado Pago lo acepte con la configuración de la cuenta (si respondiera 400, sacar `installments` y dejar las cuotas configuradas en la cuenta).
- **Order de un pedido cancelado:** cuando la tienda cancela un pedido (reconciliación o pago rechazado), la order de Mercado Pago no se cancela del lado de Mercado Pago (vence sola a las `horas_reserva_mercadopago`). Si se pagara igual, el webhook reactiva el pedido o alerta para reembolsar. Evaluar llamar a la cancelación de la order cuando esté confirmada para Checkout Pro.
- **Estado `failed`:** se toma como definitivo (se libera la reserva). Si en el sandbox una order rechazada permite reintentar el pago en el mismo checkout, el pago posterior entra como pago tardío (reactiva si hay stock); revisar si conviene esperar al vencimiento.

### Probado en el sandbox real (2026-11-27)
- Compra de punta a punta con la tarjeta de prueba (titular APRO): la order se crea, Mercado Pago aprueba y `/pago/resultado` muestra el pedido pagado (reconciliado con `GET /v1/orders`, sin webhook). Funcionan `not_allowed_types: ["ticket"]`, `installments.interest_free` y las back URLs a `localhost`.
- La cédula de prueba de la doc (`12345678`) Mercado Pago la rechaza por el dígito verificador: usar una válida, p. ej. `1.234.567-2`.

### Seguridad (baja, de la revisión de la fase 4)
- **GET a Mercado Pago desde `/pago/resultado`:** el límite de 1 consulta cada 5 s no reserva el turno; con muchas recargas concurrentes de un pedido propio se pueden disparar varias consultas a MP y gastar la cuota de su API. Arreglo: reservar el turno en la base (`UPDATE … SET mp_sincronizado_at = now() WHERE … < now() - 5 s RETURNING`), también si la llamada falla; regla de WAF para `/pago/resultado` en la fase 8.
- **Reconciliación frágil:** pedidos cuya consulta falla siempre quedan primeros en la cola (`mp_sincronizado_at` no se actualiza al fallar) y con 25 así el resto no se procesa; el workflow de GitHub sale con `exit 0` sin secrets y GitHub apaga los cron tras 60 días sin actividad. Arreglo: marcar el intento también al fallar, preferir un Cron Trigger de Cloudflare, que el workflow falle sin secrets, `permissions: {}` y no imprimir la respuesta.
- Corregidos en la fase 4 (eran bajos): reintento después de volver "atrás" desde Mercado Pago ya no crea un segundo pedido (se conserva la clave de idempotencia), y un pago aprobado sobre un pedido ya cancelado sin stock muestra "Recibimos tu pago… no vuelvas a pagar" en lugar de ofrecer reintentar.

### Para fases siguientes
- ~~**Fase 5 (admin):** `horas_reserva_mercadopago` en la pantalla de configuración.~~ Hecho en la 5d (Plazos y topes). Hechos en la 5c: pedidos de Mercado Pago "para revisar" con las alertas del historial y "Reactivar" de los pagos tardíos acreditados (criterio en el README → Pedidos).
- **Fase 8 (deploy):** credenciales de producción de la cuenta de la dueña, webhook en el panel (evento Order) → `https://<dominio>/api/webhooks/mercadopago`, `MP_WEBHOOK_SECRET`, `CRON_SECRET` en el Worker y en los secrets de GitHub (`SITE_URL`, `CRON_SECRET`) para `reconciliar-mp.yml`; regla de rate limiting en el WAF también para `/api/checkout/mercadopago` (la expresión y los umbrales están en README → Seguridad → Rate limiting); ~~CSP (fase 7): `connect-src`/`form-action` no necesitan Mercado Pago (la redirección es un `location.assign`).~~ Confirmado en la 7b (location.assign y links: la CSP no nombra a Mercado Pago).

## Fase 5a — acceso al panel

### Configuración de Supabase Auth (fase 8, antes de abrir el panel)
- Desactivar el registro público ("Allow new users to sign up"), Site URL / Redirect URLs del dominio y la plantilla **Reset Password** con `{{ .SiteURL }}/admin/recuperar/nueva?token_hash={{ .TokenHash }}&type=recovery` (README → Panel de administración). Sin la plantilla, el link por defecto (`/auth/v1/verify?…&redirect_to=`) deja la sesión en el fragmento de la URL y el servidor no la ve.
- SMTP propio (Resend) para los emails de Auth; longitud mínima de contraseña 12 y "leaked password protection" si el plan lo tiene; refresh token reuse interval en 10 s (el de fábrica).

### Seguridad (baja)
- **Rate limit de login solo por conexión individual** (`LIMITES_IP.adminLogin`: 10 cada 10 min por /64 o /32, como se pidió). Una fuerza bruta repartida entre muchas IPs no se corta en la tienda: la frenan la contraseña de 12+ caracteres y el rate limit propio de Supabase Auth. Además, Supabase Auth ve la IP del Worker (no la de la clienta), así que su límite por IP es compartido por todos los logins desde el Worker. Endurecimiento posible: contador global de logins fallidos (solo alerta, como el de cupones) y, si hiciera falta, Turnstile en el login.
- **CGNAT:** alguien con la misma IPv4 pública que la dueña podría trabarle el login hasta 10 min (se libera solo).
- **Sesión del panel en cookies `SameSite=Lax`** (para que el link del email de recuperación y los links desde WhatsApp abran el panel ya logueada). Toda escritura exige el mismo Origin; las APIs, además, `Sec-Fetch-Site`.

### Emulador de Auth (solo desarrollo)
- No emula el flujo PKCE de recuperación (`?code=`), `/auth/v1/admin/*` (`create-admin` es solo para el Supabase real), MFA ni los límites de envío de emails de Supabase. Lo que usa la tienda (password, refresh, user, logout, recover, verify con `token_hash`) tiene tests de integración con supabase-js y @supabase/ssr.
- Lo que no se puede probar en local: el email real de recuperación (plantilla y entrega) y el comportamiento de Supabase Auth con el registro desactivado: verificar en la fase 8 con el proyecto real.

### Para 5b–5d
- La migración `20261127000001_admin.sql` agrega la política de **lectura** de `storage.objects` para la admin en `productos` y `contenido`: Supabase exige SELECT para `remove()` y para el `upsert` (5b/5d la necesitan para borrar o reemplazar fotos).
- ~~"Para revisar" del resumen no tiene todavía cómo marcarse como revisado.~~ Hecho en la 5c (`admin_marcar_revisado`, `orders.revisado_at`; una sola definición: `pedido_para_revisar_en`).
- Cambiar la contraseña estando logueada (sin pasar por el email) y una pantalla de sesiones abiertas: no están (se puede usar *¿Olvidaste tu contraseña?*).

## Fase 5b — productos en el panel

### Decisiones (para revisar si hiciera falta)
- **Variantes con pedidos o reservas no se borran: se archivan** (`product_variants.archivada_at`). Un trigger mantiene `stock = stock_reservado` en las archivadas (disponible 0 siempre, aunque después venza o se pague un pedido), así `crear_pedido`, `datos_checkout` y `reactivar_pedido` las ven sin stock sin tocarlos; la política de lectura las oculta de la tienda y el resumen no las cuenta en "stock bajo". Reactivar un pedido vencido de una variante archivada falla por falta de stock (hay que reactivar la variante antes).
- **Stock por diferencia** sobre lo que vio la admin (`stock_visto`), con la variante bloqueada: una venta concurrente no se pisa. Los demás campos del producto: gana el último que guarda (una sola admin; con dos pestañas abiertas, la última pisa a la primera).
- **Cambio de precio masivo**: el tachado (`precio_anterior`) no se escala (es el precio real de antes); si deja de ser mayor, se quita. El redondeo es siempre hacia arriba a …90, también al bajar.
- **Duplicar** copia fotos (mismos archivos: no se borran de Storage mientras otro producto los use), relaciones y variantes con stock 0; no copia colecciones.

### Seguridad / robustez (baja)
- **La base no verifica que el archivo de una foto exista en Storage** al guardarla (solo que el path sea `<producto>/<uuid>`): leer `storage.objects` desde una función `SECURITY DEFINER` depende de los permisos del rol dueño en el Supabase real y no se puede probar en local. Un path inventado por la propia admin solo da una foto rota.
- **El servidor valida las fotos por su cabecera** (WebP VP8/VP8L/VP8X o JPEG, medidas exactas, ≤ 2 MB), no las decodifica (no hay librería de imágenes en el Worker). Alguien con sesión de admin podría subir bytes que no son una imagen completa con una cabecera válida; no se ejecutan (content-type de imagen, bucket público de solo lectura).
- **Fotos huérfanas en Storage**: si se suben fotos a un producto nuevo que nunca se guarda (o falla el borrado en Storage), los archivos quedan sin usar. Limpieza posible (fase 8): listar `productos/` y borrar lo que no esté en `product_images` y tenga más de un día.
- **Safari / iPhone**: no codifica WebP con canvas → las fotos se guardan como JPEG con nombre `.webp` (content-type correcto). Probar en un iPhone real (también HEIC: con "Más compatible" el iPhone ya entrega JPEG).
- ~~`admin_eventos` se escribe pero todavía no se muestra en el panel.~~ Hecho en la 5d: *Últimos cambios en el panel* (los 40 más nuevos) en Configuración.

### Para fases siguientes
- ~~**5c:** al reactivar un pedido vencido cuya variante está archivada, explicar que hay que reactivar la variante.~~ Hecho (el mensaje y el detalle lo dicen).
- ~~**5d:** "Recalcular precios de lista" desde Configuración; relaciones "Completá el look" / "También te puede gustar" y colecciones.~~ Hecho en la 5d: *Recalcular* (vista previa + `p_esperados`, `admin_recalcular_precios`) y las relaciones y colecciones se editan desde Contenido (no desde el formulario del producto, que solo las muestra).
- **Fase 8:** probar la subida de fotos contra el Storage real (políticas con `es_admin()`, `cacheControl` de un año) y el tiempo de compresión en el celular de la dueña.

## Fase 5c — pedidos en el panel

### Decisiones (para revisar si hiciera falta)
- **Transiciones estrictas**: pendiente_pago → pagado → preparando → enviado → entregado (no se saltean pasos: "Preparando" es un toque más). Cancelar solo desde pendiente, pagado o preparando; un pedido enviado o entregado no se cancela desde el panel (una devolución es otro flujo, fuera de alcance).
- **Cancelar un pedido pagado** devuelve las prendas al stock (una variante archivada no recupera stock: queda en disponible 0 por el trigger de la 5b), resta `ventas_count` y el uso del cupón, y deja una "ALERTA reembolso" que lo pone "para revisar" 30 días o hasta marcarlo revisado. La plata se devuelve a mano (Mercado Pago: desde su panel; no se reembolsa por API).
- **Mercado Pago a mano**: solo el "pago tardío" (`admin_mp_pago_tardio`: `processed/accredited` + `pago_sin_stock` o `pago_cancelado` en `mp_events` para esa order). "Reactivar" lo reserva y lo marca pagado en la misma transacción, y lo marca revisado. Para `pago_cancelado` (lo había cancelado la tienda, sin `vencido_at`) se pone `vencido_at` para que `reactivar_pedido` lo acepte (si falta stock, se deshace).
- **Emails de estado** (pagado de transferencia/efectivo y enviado): sin link al pedido (el token lo tiene solo la clienta; generar otro pisaría `token_pago_hash`), uno de cada tipo (`orders.emails_estado`) y con la cuota diaria (`reservar_email_dia`). La reserva va en la misma transacción del cambio; si después falla Resend, ese email no se reintenta (queda el ERROR en el log).
- **Formularios + 303** (sin islas React): cada botón abre un `<dialog>` de confirmación y el formulario vuelve al pedido con `?aviso=<código>` (toasts de textos fijos; nunca texto de la URL). Doble toque: los botones se deshabilitan y la base es idempotente.
- **Contadores de las pestañas**: de toda la tienda, sin los filtros de búsqueda.
- **URL firmada**: se genera al tocar "Ver comprobante" (`GET /api/admin/pedidos/comprobante` → 303), dura 5 minutos. El Supabase local la emula (`/storage/v1/object/sign/…`: token HMAC con vencimiento y RLS al firmar).

### Seguridad / robustez (baja)
- **La URL firmada sirve a quien la tenga durante 5 minutos** (como toda URL firmada de Supabase). El redirect va con `Referrer-Policy: no-referrer` y se abre en otra pestaña; no queda en el HTML.
- **Confirmar el borrado de comprobantes** usa `createSignedUrls` para saber si un path que Storage no devolvió como borrado ya no existe. Si en el Supabase real la admin no pudiera LEER los comprobantes (política mal aplicada), se confirmarían como "ya no estaban" archivos que siguen ahí. Verificar en la fase 8 que *Ver comprobante* funcione (misma política) antes de usar la limpieza.
- **Política de borrado** "admin borra comprobantes desvinculados": llama a `comprobante_por_borrar(name)` (`SECURITY DEFINER`, `EXECUTE` para authenticated: solo dice si un path está en la cola). Probar en la fase 8 contra el Storage real (`remove()` de supabase-js).
- **Dos pestañas**: un cambio hecho con la página vieja responde "el pedido cambió mientras tanto" (`p_desde`), salvo que ya esté en el estado pedido (sin cambios).

### Para fases siguientes
- ~~**5d:** mostrar `admin_eventos` (historial de cambios del panel, ahora también de pedidos).~~ Hecho (Configuración → Últimos cambios en el panel).
- **Link al pedido en los emails de estado**: necesitaría guardar más de un hash de token por pedido (hoy `pedido_cliente` acepta `token_consulta_hash` o `token_pago_hash`).
- **Fase 8:** probar de punta a punta con el Supabase real (políticas de Storage para firmar y borrar comprobantes, emails de estado con Resend) y la impresión del remito en la impresora de la dueña (A5 por defecto; el navegador deja elegir otro tamaño).


## Fase 5d — contenido y configuración en el panel

### Decisiones (para revisar si hiciera falta)
- **Recalcular precios de lista** es parte de guardar las comisiones: la vista previa calcula el neto con la configuración GUARDADA y el precio nuevo con la del formulario, y al confirmar se guardan las dos cosas juntas. Para "por categoría" se eligen varias categorías en la misma operación: después de guardar, la configuración vieja ya no existe, así que recalcular otra categoría más tarde usaría como neto el de las comisiones nuevas (no cambia nada salvo los precios que no terminan en …90, que se normalizan). Sin productos archivados.
- **WhatsApp único**: `settings.whatsapp` (leído con `obtener_config_publica` y el mismo cache que el catálogo: 30 s en producción). `site.whatsapp` queda solo como respaldo de DESARROLLO. En producción sin un celular uruguayo válido: no se muestra ningún botón de WhatsApp y los pedidos responden 503 (B7). La base acepta cualquier E.164 de dígitos (el seed tiene el de ejemplo); el panel solo guarda celulares/fijos uruguayos válidos.
- **Imágenes del contenido**: 3 tamaños (480/960/1600) recortados a 16:9 (banners de computadora, colecciones), 4:5 (banners de celular, looks, Ustedes) o 1:1 (Instagram). Una imagen que se reemplaza o se borra se borra de Storage si ninguna otra fila la usa. El path se valida por formato (`<carpeta>/<uuid>`) o ruta "/..." del sitio (placeholders), nunca un link externo.
- **Categorías**: dos niveles (como el menú). No se borra una con productos (de cualquier estado), con subcategorías o que use una promo; un cupón usado en pedidos tampoco se borra (se desactiva). Renombrar no cambia la dirección.
- **Grilla de Instagram**: se agregó `instagram_posts.activo` (y `catalogo_publico` filtra las inactivas).
- **Banners "secundario" y "promo"**: ahora se muestran (inicio, después de "Las más elegidas"; arriba de /promo). Antes solo existía el hero.
- **E2E de Configuración** (cambian WhatsApp y comisiones globales): proyectos `config-mobile` y `config-desktop`, que dependen de `mobile` y `desktop` (si algún test de esos falla, Playwright no corre los de configuración).

### Seguridad / robustez (baja)
- **Imágenes huérfanas**: una imagen subida en un formulario que nunca se guarda queda en Storage (igual que las fotos de productos). Limpieza posible en la fase 8: listar `contenido/` y borrar lo que no esté en ninguna tabla y tenga más de un día.
- **Varias pestañas**: el contenido lo guarda el último que guarda (una sola admin); la configuración sí detecta otra pestaña (versión) y pide recargar.
- **Validación de imágenes por cabecera** (no se decodifican), igual que en la 5b.

## Fase 5 — revisión de seguridad del panel completo (2026-11-27)
Sin hallazgos de severidad media o mayor. Pendientes:
- **(baja) Orden de bloqueo:** `admin_guardar_producto` y `admin_borrar_variante` bloquean primero el producto y después las variantes; `crear_pedido` y `marcar_pagado` lo hacen al revés. Si coinciden en el mismo instante sobre el mismo producto, Postgres aborta una con deadlock (40P01): transitorio, sin datos inconsistentes (la clienta reintenta, MP reintenta, la admin vuelve a guardar). Arreglo: bloquear primero `product_variants where product_id = … order by id for update` y después el producto.
- **(nota) `admin_borrar_contenido`** evalúa `admin_contenido_item(...)` en el DECLARE antes de `es_admin()`: no filtra nada (la excepción 42501 sale igual), pero conviene mover el chequeo al inicio para mantener el invariante.
- **Fase 8:** en el dashboard de Supabase, verificar que los rate limits de Auth estén activos y el **signup público apagado** (el rate limit de `/admin/login` no cubre llamadas directas a `/auth/v1/token` con la anon key; la defensa real es la de Supabase Auth + contraseña de 12+ caracteres).

## Fase 6a — páginas de contenido y legales

Los textos están en `src/content/paginas/*.md` (README → Textos de la tienda). Lo que falta se ve en la página como `[COMPLETAR: …]` / `[VERIFICAR: …]`.

### Revisar con un profesional antes de publicar
- **Cambios y devoluciones, Términos y condiciones y Privacidad son BORRADORES** (cada uno lo avisa arriba). Revisar todo el texto con un abogado/a o escribano/a, en particular:
  - Ley 17.250: plazo y cómputo del derecho de arrepentimiento (art. 16, se escribió "5 días hábiles desde la compra o la entrega, a elección"), estado exigible del producto, quién paga la devolución, plazo de reintegro y si incluye el envío; plazos para reclamar defectos y garantía; nombre y canal vigente del Área de Defensa del Consumidor.
  - Precios "en pesos con impuestos incluidos": redacción según el régimen tributario de la empresa (IVA / monotributo / otro).
  - Ley 18.331: plazos de respuesta y gratuidad de los derechos de acceso, rectificación, actualización, inclusión y supresión (arts. 14 y 15); transferencias internacionales (Supabase, Cloudflare, Resend, Mercado Pago); plazos de conservación (normas contables y tributarias).
  - Condiciones generales de cupones y promociones; jurisdicción.
- **Inscripción de la base de datos ante la URCDP** (pendiente del responsable) y número de inscripción en Privacidad.

### Datos de la marca a completar
- Razón social o nombre de la titular, **RUT** y domicilio legal (Términos y Privacidad).
- Email de atención real (`site.email` en `src/config/site.ts`, hoy `hola@sheglam.uy` de ejemplo). El horario de atención se sacó del sitio a pedido de la dueña (2026-12-02).
- Dirección y horarios de retiro en Salinas: se cargan en el panel → Configuración (`settings.envios.retiro_salinas`); mientras digan "A confirmar" la página muestra `[COMPLETAR]`.
- Cambios: plazo para pedir un cambio, saldo a favor o devolución sin stock, quién paga el envío del cambio y prendas sin cambio por higiene (verificar que no limiten el arrepentimiento).
- Envíos: plazo habitual de preparación y despacho.
- Privacidad: plazos de conservación definidos. Términos y Privacidad: fecha de "última actualización" al publicar.
- Sobre nosotras: la historia real de la marca y algún detalle personal o de la comunidad.

### Para fases siguientes
- ~~**Fase 7:** si se activan Meta Pixel o GA4, pedir consentimiento y cargarlas solo con `consentimientoOtorgado()`.~~ Hecho en la 7a: con `PUBLIC_META_PIXEL_ID` o `PUBLIC_GA4_ID` el aviso pide consentimiento solo (ver *Fase 7a*). Falta actualizar la sección de cookies de Privacidad **antes** de activarlas.
- ~~"Seguí tu pedido" (footer) lleva a la pregunta de la FAQ.~~ Hecho en la 6b: `/seguimiento` (número + email, rate limit, anti-enumeración); el footer y la FAQ llevan ahí.

## Fase 6b — clientas (newsletter, avisos de stock, seguimiento, favoritos)

### Decisiones (para revisar si hiciera falta)
- **Confirmar y dar de baja con un botón** (POST) en la página del link, no al abrir el link: los antivirus del correo (p. ej. Safe Links) abren los links solos y confirmarían suscripciones o darían de baja a gente. La baja "de un clic" real la da el cliente de correo con `List-Unsubscribe-Post` (RFC 8058), que la página acepta sin `Origin` (la autoriza la firma).
- **Links firmados con el id de la fila** (uuid), no con el email (nada personal en la URL). Confirmación: vence a los 7 días; baja: no vence. Una baja no se revive con un link de confirmación viejo.
- **Avisos de stock sin doble opt-in**: es un solo email por alta, con consentimiento explícito, tope por buzón (`max_avisos_stock_por_email`), rate limit, Turnstile y link de baja.
- **Subtope de emails de suscripciones** (`settings.max_emails_suscripciones_dia`, 30) dentro de `max_emails_dia`: el formulario de la newsletter es anónimo y no puede dejar sin cupo a las confirmaciones de pedidos. Los avisos de stock que no entran salen al otro día (quedan encolados). Si un talle muy pedido vuelve con 30 personas esperando, conviene subir el tope ese día (panel → Clientas).
- **Los topes de Clientas se editan en su sección** (panel → Clientas → Topes de emails), no en Configuración (para no tocar `admin_guardar_configuracion`); usan la misma versión de settings que Configuración.
- **Seguimiento**: muestra estado, fechas de cambio de estado (sin notas internas), agencia y número de seguimiento, prendas y total. Sin nombre, dirección, teléfono ni email. El número de seguimiento solo aparece con el pedido enviado o entregado.
- **e2e con emails**: Playwright pone `RESEND_API_KEY` de mentira y `RESEND_API_URL` al emulador del Supabase local, así que en los e2e **todos** los flujos mandan emails (al emulador), también los de pedidos; `tests/e2e/preparar.ts` sube `max_emails_dia` y el subtope para que una corrida entera no agote la cuota.
- **Favoritos**: el contador del header se ve en pantallas medianas y grandes (en el celular el corazón del header ya estaba oculto; está en el menú).

### Seguridad / robustez (baja)
- **Timing con `waitUntil`**: la respuesta del alta de la newsletter iguala el tiempo (300 ms mínimo) y el email sale en segundo plano. Si el runtime no tuviera `ctx.waitUntil`, el email se esperaría dentro de la request y un alta nueva tardaría más que una existente. En Workers está; verificarlo en la fase 8 (que la respuesta no tarde distinto).
- **Rate limit solo de la conexión individual** en newsletter, avisos y seguimiento (como el login del panel): una enumeración repartida entre muchas IPs la frenan Turnstile (obligatorio en producción) y que el seguimiento necesita número **y** email. Regla de WAF recomendada para `POST /api/newsletter`, `POST /api/avisos-stock` y `POST /seguimiento` (fase 8).
- **Sin Turnstile y sin JavaScript** el seguimiento funciona; **con** Turnstile (producción) necesita JavaScript para el widget (lo avisa un `<noscript>`). Alternativa si molestara: pedir Turnstile solo después de N intentos fallidos.
- **Reintentos del aviso de stock**: si Resend acepta el email pero la respuesta se pierde, el reintento lleva la misma clave de idempotencia (`aviso-stock/<id>/<alta>`), que Resend respeta 24 h: no se duplica.
- **El CSV exporta emails** (datos personales): solo la admin, `no-store`, sin pasar por la URL. Guardarlo en un lugar seguro y borrarlo después de usarlo.

### Para fases siguientes
- ~~**Fase 7 (CSP):** Turnstile ahora puede cargarse en cualquier página con el formulario de la newsletter (footer) y en `/seguimiento`: `script-src` y `frame-src` con `https://challenges.cloudflare.com` en todo el sitio, no solo en `/checkout`.~~ Hecho en la 7b.
- **Fase 8 (deploy):** secrets `SITE_URL` y `CRON_SECRET` en GitHub para `avisos-stock.yml` (o el Cron Trigger de Cloudflare del README); verificar que pg_cron programó `sheglam-limpiar-clientas`; dominio verificado en Resend y probar con un email real que Gmail muestre "Darse de baja" (List-Unsubscribe-Post) y que el link de confirmación llegue sin reescribir (seguimiento de clics apagado); revisar el texto de Privacidad (newsletter, avisos, plazos de conservación) con el profesional.
- **Mandar la newsletter**: la tienda junta las suscripciones con consentimiento y exporta el CSV con el link de baja de cada una; el envío de campañas (Resend Broadcasts u otra herramienta) queda fuera de esta fase. Si se usa otra herramienta, sus bajas no vuelven solas a la tienda: dar de baja a mano en el panel.

## Fase 7a — velocidad, SEO, accesibilidad y analítica

### Decisiones (para revisar si hiciera falta)
- **Carrito diferido** (`src/components/carrito/cargarCarrito.ts`): el drawer se monta al abrirlo o ante la intención (puntero/toque/foco en el ícono, en los talles de la ficha o en los botones de agregar). La primera apertura sin intención previa (p. ej. con teclado directo al ícono en una conexión lenta) espera la descarga (~70 KB comprimidos). En desarrollo carga además el preámbulo de Fast Refresh (`@vitejs/plugin-react/preamble`, que en el build es un módulo vacío).
- **Consecuencia del carrito diferido:** antes la isla consultaba `/api/carrito` en cada página que tuviera prendas guardadas y quitaba sola las variantes despublicadas. Ahora eso pasa al abrir el carrito o en el checkout (que revalida todo en el servidor): mientras tanto el contador del header puede contar una variante que ya no está.
- **Aviso de privacidad en el HTML** + script en línea en el `<head>` (oculta el aviso si ya se respondió y atiende sus botones desde el primer pintado). Sin JavaScript no aparece (`<noscript><style>`).
- **JSON-LD `Product` con una `Offer`** al precio de lista (el que se ve y se paga con tarjeta); los descuentos por transferencia/efectivo dependen del medio de pago, no son otra oferta. Sin `sku` cuando hay varias variantes. **Sitemap sin `lastmod`**: el catálogo público no trae fecha de modificación.
- **Imagen OG de la ficha**: la versión de 960 px (WebP). Si la foto es SVG (placeholders del demo) va la de la marca (WhatsApp, Instagram y Facebook no muestran SVG).
- **`compra` en la analítica**: transferencia y efectivo cuentan al crear el pedido; Mercado Pago, recién pagado. La vista pública del pedido no trae ids de producto: los ítems de la compra van con nombre, talle y color (sin id); si la primera vista es `/pago/resultado`, la compra se registra sin ítems (solo número y total).

### Para la fase 7b (CSP y headers) — hecho en la 7b
- ~~**Scripts en línea**: el del aviso de privacidad (`scriptAvisoEnLinea`, uno por valor de `pedirConsentimiento`) necesita su hash en `script-src` (o nonce). Los `<script type="application/ld+json">` y `application/json` son datos, no se ejecutan.~~ Sus dos hashes van en la config de Astro (`configCspAstro`), calculados del mismo texto en cada build.
- ~~**Estilos en línea**: Astro incrusta como `<style>` el CSS chico (las `@font-face` de las fuentes) y el `<noscript><style>` del aviso; además hay atributos `style=` (colores de los swatches, hotspots del look). Hace falta `style-src 'unsafe-inline'` o hashes.~~ `<style>` con hashes (los de Astro y el del `<noscript>`); atributos con `style-src-attr 'unsafe-inline'`.
- ~~**Cloudflare Web Analytics**: `script-src https://static.cloudflareinsights.com` y `connect-src https://cloudflareinsights.com`.~~ Se suman solos con la variable.
- ~~**Si se activan Meta Pixel / GA4**: `script-src https://connect.facebook.net https://www.googletagmanager.com`, `connect-src`/`img-src` `https://www.facebook.com https://*.google-analytics.com https://*.analytics.google.com https://www.googletagmanager.com`.~~ Se suman solos con cada variable.

### Antes de activar Meta Pixel o GA4
- Actualizar la sección *Cookies* de Privacidad (herramientas, datos, finalidad, transferencia internacional a Meta/Google, cómo retirar el consentimiento) y revisarla con el profesional.
- Agregar un link "Preferencias de privacidad" (por ejemplo en el footer) que borre la respuesta guardada (`sg-aviso-privacidad`) y vuelva a mostrar el aviso: retirar el consentimiento tiene que ser tan fácil como darlo. Hoy no hace falta (no se pide consentimiento).

### Para fases siguientes
- **Fase 8 (deploy):** `PUBLIC_SITE_URL` con el dominio real **en el build** (canonical, sitemap, robots y Open Graph; si falta dicen `localhost`). Cargar `PUBLIC_CF_ANALYTICS_TOKEN` en el Worker. Medir con PageSpeed Insights sobre el dominio con fotos reales (el LCP de la ficha pasa a ser la foto) y probar el JSON-LD con la prueba de resultados enriquecidos de Google. Dar de alta el sitemap en Google Search Console.
- **CSS:** un solo `global.css` de ~54 KB (10 KB comprimido) bloquea el render en todas las páginas, e incluye las utilidades del panel. Si en producción hiciera falta, separar el CSS del panel (Tailwind `@source`) o incrustar el crítico.
- **Fotos reales**: reemplazar `public/og-default.jpg` y `public/logo-512.png` por las definitivas de la marca si las hay (mismo tamaño), o regenerarlas con `npx tsx scripts/generar-og.ts` si cambian colores o logo.

## Fase 7b — blindaje (CSP, headers y límites)

### Decisiones (para revisar si hiciera falta)
- **CSP con hashes, no nonces**: Astro arma el header de cada página en el build (`security.csp`) con los hashes de lo que mete en línea y de nuestros dos en línea (script del aviso y su `<noscript><style>`); el middleware suma lo que depende de variables de runtime (Supabase, analítica) y `upgrade-insecure-requests` por https. Todo en `src/lib/seguridad/csp.ts` (README → Seguridad).
- **`style-src-attr 'unsafe-inline'`** (solo atributos `style=`: swatches, puntos del look, barra de envío gratis); `<style>` y hojas de estilo, estrictos.
- **Desarrollo y e2e** con una CSP equivalente y `'unsafe-inline'` solo en `script-src`/`style-src` (Vite). Los hashes de producción los prueba `npm run lighthouse` (paso de CSP sobre el build).
- **Zod `jitless`** antes de hidratar las islas (integración en `astro.config.mjs`): su prueba de `new Function` disparaba una violación de `script-src` en el checkout y el panel.
- **HSTS sin `preload`** (decisión de dominio; cómo activarlo en el README). **CORP `same-origin`** en todo el Worker y en `/_astro/*`, no en las imágenes de `public/` (og, logo).
- **Rate limits**: todos los endpoints que escriben o consultan datos sensibles ya tenían el suyo (inventario en el README); no hizo falta agregar ninguno.

### Seguridad (baja)
- **Sin rate limit por IP** en `GET /pago/resultado` (solo 1 consulta a Mercado Pago cada 5 s por pedido, ver Fase 4) ni en `GET /pedido/<n>` (token de 256 bits: no se puede enumerar, pero cada request es una consulta a la base). Los cubre la regla de WAF de la fase 8; no se tocó la lógica de pagos en esta fase.
- **Sin `report-uri`**: una violación en producción solo se ve en la consola de quien la sufre. Si el plan de Cloudflare lo tiene, *Page Shield* puede juntar los reportes.

### Para la fase 8 (deploy)
- Configurar la **regla de rate limiting del WAF** (expresión y umbrales en README → Seguridad → Rate limiting).
- **Rocket Loader apagado**; si se activan *Bot Fight Mode* / *JavaScript detections*, revisar la consola (inyectan un script en línea que la CSP bloquea). Web Analytics por la variable, **no** por la inyección automática del panel.
- Verificar en Cloudflare que `public/_headers` se aplica a `/_astro/*` (`nosniff`, `Cross-Origin-Resource-Policy`) y que las páginas salen con HSTS (`curl -sI https://<dominio>/`). HSTS desde el Worker **o** desde el panel de Cloudflare, no los dos.
- **El panel con la CSP de producción**: `npm run lighthouse` recorre la tienda sobre el build (0 violaciones), pero no pudo entrar al panel (el `astro preview` local no recibe los secrets del Worker y el login no pasa; queda como aviso). El panel sí pasa en los e2e (`astro dev`) y sus islas usan los mismos hashes de Astro que el checkout; igual, en staging entrar al panel (resumen, producto nuevo con foto, configuración) y mirar la consola.
- **Turnstile con las claves reales**: los e2e corren sin Turnstile; abrir `/checkout`, `/seguimiento` y la newsletter del footer y confirmar en la consola que no hay "Refused to".
- **Antes de activar Meta Pixel o GA4**: además de lo de arriba (Privacidad), aceptar el aviso en un navegador limpio y confirmar en la consola que la CSP no bloquea nada (los tests no cargan scripts de Meta ni de Google).
- **`preload` de HSTS**: decidirlo cuando el dominio esté estable (README → Seguridad → Headers).

## Revisión de seguridad final (fase 7, antes del deploy)

Sin hallazgos medios ni mayores. Bajos:

- ~~**Workflows sin `permissions:`** (`ci.yml`, `backup.yml`).~~ Ahora con `contents: read`. El repo es privado; mantenerlo así (el backup cifrado queda como artifact 90 días).
- **El Worker también responde en `*.workers.dev` y en las URLs de preview**, donde no aplican las reglas del WAF de la zona. **Fase 8:** cuando el dominio propio funcione, poner `"workers_dev": false, "preview_urls": false` en `wrangler.jsonc` (o apagarlo en el dashboard) y comprobar con `curl -sI https://sheglam-tienda.<cuenta>.workers.dev/`.
- ~~**Re-alta anónima a la newsletter borra la baja**: `suscribir_newsletter` pone `baja_at`/`baja_origen`/`confirmado_at` en null; alguien que sepa el email puede hacer que le llegue otra confirmación a quien se dio de baja (con Turnstile y los topes por buzón). Arreglo: conservar `baja_at` y limpiarlo recién en `confirmar_newsletter` si `consentimiento_at > baja_at`. Hacerlo antes de mandar la primera newsletter (pasa por dev-critico).~~ Corregido en `20261130000001_clientas.sql`: la re-alta solo registra el consentimiento nuevo (la baja, su origen y `confirmado_at` quedan, y la limpieza no la borra); el link de confirmación firma ese consentimiento (`c`, en µs) y `confirmar_newsletter(id, consentimiento)` levanta la baja solo si `consentimiento_at` y el del link son posteriores a `baja_at`: un link de antes de la baja muestra "Te habías dado de baja". Tests en `tests/db/clientas.test.ts` y `tests/unit/clientas.test.ts`. Sigue llegando una confirmación a quien se dio de baja si alguien vuelve a anotar el email (con Turnstile y los topes por buzón), como cualquier alta.
- **Antes de activar Meta Pixel o GA4** (además de lo de la 7a): no activar la analítica en páginas `noIndexar` (links firmados de newsletter y avisos de stock, pedido, checkout); en GA4 `page_location: location.origin + location.pathname`; en Meta `fbq('set','autoConfig',false,id)` antes del `init` y apagar *Automatic Advanced Matching* en Events Manager (si no, levanta email y teléfono del checkout).
- **Nota:** `dist/server/.dev.vars` queda con los valores del `.env` local después de un build. No se publica ni se versiona; no compartir `dist/` ni subirlo como artifact.

## Fase 8 — usabilidad del panel (lo que costó explicar en el manual)

Arreglos cosméticos para antes de mostrarle la tienda a la dueña (van por el agente `contenido`):
- ~~**Banner de portada:** la portada muestra el primer banner activo y uno nuevo queda al final, así que "Nuevo banner" no cambia nada visible. Opción: que el nuevo quede primero, o un botón "Poner en portada".~~
  → Hecho: `admin_guardar_contenido` inserta el banner nuevo primero (`coalesce(min(orden), 1) - 1`), y la nota del panel lo explica.
- ~~**"Hero"** en "Hero y banners", "Portada (hero)" y el link de volver: cambiar por "Portada".~~
  → Hecho: la sección se llama "Portada y banners" (título, bajada y link de volver), y `admin_contenido` devuelve "Portada".
- ~~**Borrar una foto** se aplica en el momento aunque no se guarde el producto (es lo único que no respeta el borrador). Por lo menos avisarlo en el diálogo.~~
  → Hecho: el diálogo dice "Ojo: la foto se borra en el momento, aunque después no guardes el producto. No se puede deshacer."
- ~~**"Texto alternativo (obligatorio)":** término técnico y campo angosto en el celular. Por ejemplo: "Describí la foto (para quien no la ve)".~~
  → Hecho: "Describí la foto (obligatorio)" con una ayuda debajo; en el celular los campos de la foto van abajo, a todo el ancho.
- ~~**Barra fija de un producto publicado:** ocupa casi media pantalla del celular. Agrupar Duplicar y Archivar en un menú "Más".~~
  → Hecho: Duplicar y Archivar quedaron en un `<details>` "Más acciones" que se abre hacia arriba (en borradores ya guardados también).
- ~~**Título "Nuevo producto"** después de publicar: tendría que mostrar el nombre del producto.~~
  → Hecho: al guardar (publicar o borrador), el título y la pestaña pasan a mostrar el nombre del producto.
- ~~**Pedido cancelado por vencimiento:** mostrar el motivo en "Qué hacer" y no ofrecer "Avisar por WhatsApp" en un cancelado.~~
  → Hecho: "Qué hacer" dice el motivo (se canceló solo / lo canceló la clienta, con fecha). WhatsApp no se ofrece en los cancelados por vencimiento o por la clienta; sí en los que canceló la tienda, porque la clienta no se entera de otra forma (y si estaba pagado, el mensaje le dice que se le devuelve la plata).
- ~~**Textos técnicos** que ve la dueña: "próxima pasada automática", "Order de Mercado Pago", y el aviso de pg_cron (que diga "avisale a quien te armó la tienda").~~
  → Hecho: "las prendas vuelven solas al stock en unos minutos", "Pago de Mercado Pago", y el cartel del Resumen dice "Las reservas vencidas no se están liberando solas. Avisale a quien te armó la tienda." con el mensaje técnico en un `<details>`.
- **Test intermitente:** `admin-productos.spec.ts:92` (crear producto, proyecto mobile) falló 1 vez de 3 corridas completas con la suite en paralelo; solo pasa 12/12. Si se repite, subirle el timeout o bajar los workers en CI.

## Fase 8 — estado de la publicación (2026-12-01)

**Hecho:**
- Supabase de producción (São Paulo) con todas las migraciones; pg_cron programado (el panel dice "Tareas automáticas: funcionando"); 33 tablas con RLS; `anon` solo `SELECT` del catálogo (verificado desde afuera con la clave publishable). Categorías y guías de talles cargadas; sin productos de ejemplo.
- Auth: registro público apagado (verificado: `disable_signup: true`), Site URL, Redirect URL y plantilla *Reset Password*. Una admin creada.
- Worker `tienda` en https://tienda.sheglam-uy.workers.dev con `SUPABASE_SERVICE_ROLE_KEY`, `PEDIDOS_HMAC_SECRET`, `CRON_SECRET`, Turnstile (site + secret). HSTS, CSP y headers verificados; Turnstile se ve en `/seguimiento` sin violaciones de CSP en la consola.
- GitHub: secrets `PUBLIC_SUPABASE_URL`, `PUBLIC_SUPABASE_ANON_KEY`, `SITE_URL`, `CRON_SECRET`.

**Falta (con la dueña / al lanzar):**
- ~~**Backup:** secrets `SUPABASE_DB_URL` y `BACKUP_PASSPHRASE` en GitHub, y una corrida manual del workflow.~~ Hecho: corrida manual OK (dump cifrado de 141 KB).
- **Backup de Storage** (fotos de productos y comprobantes): el `pg_dump` no las incluye. Cuando haya fotos reales, sumar al workflow una copia del bucket `productos` (y decidir qué hacer con `comprobantes`, que tiene datos personales y se borra a los 90 días).
- **Mercado Pago de producción:** credenciales de la cuenta de la dueña (`MP_ACCESS_TOKEN`), webhook a `https://<dirección>/api/webhooks/mercadopago` (evento **Order**) con `MP_WEBHOOK_SECRET`, "Simular notificación" para verificar la firma, y cuotas sin interés igual que en Configuración.
- **Datos de la marca en Configuración:** WhatsApp real, datos bancarios, dirección de retiro en Salinas y zonas de envío. Legales `[COMPLETAR]`/`[VERIFICAR]` y revisión profesional; registro URCDP.
- **Dominio propio:** comprar, conectarlo a Cloudflare, Resend con el dominio verificado (`RESEND_API_KEY`), y los cambios de "Al pasar al dominio propio" del README (incluido `workers_dev: false`). Regla de rate limiting del WAF (necesita la zona del dominio).
- Probar en un iPhone real la subida de fotos, y el panel con la CSP de producción (resumen, producto con foto, configuración) mirando la consola.
- La prueba de concurrencia de `crear_pedido` contra Postgres real se puede hacer ahora contra la base de producción vacía, antes de cargar productos reales.

## Fase 8 — Mercado Pago de producción (2026-12-02)

- Hecho: aplicación en la cuenta de la dueña, `MP_ACCESS_TOKEN` y `MP_WEBHOOK_SECRET` en el Worker; 12 cuotas sin interés activas en Checkout (5,99 % + 2,49 % + IVA, igual que Configuración). Webhook verificado con "Simular notificación" y con una compra real de $ 50 (SG-000001): `processed/accredited`, pedido `pagado` por el webhook.
- Falta: devolver la compra de prueba desde Mercado Pago (verificar si reintegra la comisión), cancelar SG-000001 y archivar el producto de prueba.
- ~~**Reconciliación poco confiable:** GitHub corre `reconciliar-mp.yml` (cron cada 15 min) cada varias horas; un pedido de Mercado Pago sin pagar retiene stock mucho más que `horas_reserva_mercadopago`. Lo mismo `avisos-stock.yml`. Pasar el disparo a pg_cron + pg_net (o un Cron Trigger de Cloudflare) y dejar GitHub de respaldo.~~ Hecho en el código: Cron Triggers de Cloudflare en el mismo Worker (README → Publicar → Tareas programadas) y GitHub de respaldo. **Falta publicar** (`npm run publicar`) y mirar en el dashboard que las dos tareas corran con status 200 (los triggers pueden tardar 15 min en aplicarse).
- **Antes de cargar `RESEND_API_KEY`** (reaparecen solos la newsletter y los avisos)**:** el plan free permite 50 subrequests por invocación y el envío de avisos de stock reclama hasta 50 por corrida (`MAX_AVISOS_STOCK_POR_CORRIDA`) más las consultas a la base: con una tanda grande, los últimos no saldrían ni volverían a la cola. Bajar el tope a ~20. (Pasa igual si lo llama GitHub.) La reconciliación (hasta 25 pedidos) también puede pasarse con muchos vencidos juntos: lo que no entra se reintenta en la corrida siguiente, salvo el email "Recibimos tu pago" de un pedido ya confirmado.

## Feedback de la dueña (2026-12-02) — primera tanda, publicada

- Textos de envíos, cambios y arrepentimiento, pagos y "Sobre SHEGLAM"; sin mail en el sitio; sin cartel de borrador ni notas [COMPLETAR]/[VERIFICAR]; sin razón social/RUT/domicilio (no tiene empresa). A pedido suyo se sacaron las secciones de garantía y precios de Cambios, y quién paga la devolución / no reintegro del envío en arrepentimiento. Los legales siguen sin revisión profesional.
- Portada con foto de fondo oscurecida, "Ver productos" → `/productos` ("Ver todo"), logo real.
- Revisión de pagos con Cron Triggers confirmada en producción (status 200).

## Temas de temporada y mejoras del inicio (2026-12-02)

### Falta publicar
- Aplicar la migración `20261202000001_temas.sql` (`npx supabase@2 db push --linked --dry-run` tiene que listar solo esa; después sin `--dry-run`) y `npm run publicar`. El orden no importa: el código sin la migración muestra el diseño normal (y *Temas* avisa que falta actualizar la base) y la base nueva con el código anterior no cambia nada.
- Después de publicar: mirar el inicio en el celular de ella (franja, *Lo nuevo*, bloque de talles), activar un tema, volver al normal, y medir el inicio con PageSpeed Insights.

### Decisiones (para revisar si hiciera falta)
- **Programaciones que se pisan: se impiden** (no hay regla de prioridad que explicar).
- **Fechas concretas, no anuales**: cada año se cargan de nuevo (el panel avisa cuando ya pasaron).
- **La franja reemplaza a la sección de beneficios** que estaba más abajo (decían lo mismo).
- **"Envío gratis"** en la franja solo si algún envío habilitado lo cobra la tienda (con retiro o "paga al recibir" el monto mínimo no cambia nada). La ficha del producto y *Envíos* siguen mostrándolo con solo tener el monto cargado.
- **Lo nuevo** completa hasta 8 con los publicados más recientes.
- **Maquetas**: se hicieron los dos temas de Navidad elegidos (bordó y rojo); rosa y crema, no. En San Valentín el velo quedó apenas más opaco arriba (0,82 en vez de 0,78) para que el texto cumpla AA con cualquier foto.

### Para revisar (baja)
- Si no hay **ningún** anuncio cargado, la barra usa los de respaldo de `src/config/site.ts`, que tienen un *"10% off"* escrito a mano (con o sin tema). Conviene que salga de la configuración o sacarlo.
- La vista previa de *Temas* usa el catálogo público (en producción, hasta 30 s viejo) y la foto de la portada.
- Los dibujos se probaron con la foto de ejemplo: mirarlos una vez con la foto real de la portada.

## Aviso de arrepentimiento (2026-12-02)

- **Decisión de la dueña (2026-12-02): sin aviso de arrepentimiento. Legalmente se exige informarlo (art. 16 Ley 17.250; si no, la clienta puede ejercerlo en cualquier momento) y la Ley 20.531 pide "Botón de arrepentimiento" y 10 días desde el 1/1/2027.**
- Se sacó de la ficha de producto, las preguntas frecuentes, Cambios y devoluciones (la sección entera) y Términos. No se agregó ningún texto que niegue el derecho. Los puntos de arrepentimiento de *Fase 6a — Revisar con un profesional* quedan sin texto publicado: repasarlos con el profesional.

## Buscador desde el menú y ayuda de talle en la ficha (2026-12-02)

### Falta publicar
- `npm run publicar` (sin migraciones). Después, en el celular de ella: tocar la lupa, escribir, Enter; y mirar la ayuda de talle en una ficha (en iPhone, que el teclado aparezca solo al tocar la lupa).

### Decisiones (para revisar si hiciera falta)
- **Buscador "A. Baja desde arriba"** (aprobado por ella): resultados desde 2 letras, hasta 5; muestra el precio de lista (y el tachado o "Agotado"), no el de transferencia, como la maqueta.
- **Un solo link de WhatsApp en la ficha**: el botón "Consultar por WhatsApp" de abajo se integró en la ayuda "¿No sabés qué talle sos?", debajo de los talles. Para otras consultas queda el botón flotante.
- Con la prenda **agotada entera** la ayuda dice "¿Querés consultar por esta prenda?".

### Para revisar (baja)
- En iPhone el teclado puede tapar los últimos resultados (el panel se puede deslizar). Probar en un equipo real.
- El manual del panel no cambia; si se rehacen capturas de la tienda, la ficha cambió.

## Horario de atención y textos sobre emails (2026-12-02)

- A pedido de la dueña se sacó el horario de atención de todo el sitio (no se puso otro).
- Hoy en producción no salen emails (sin `RESEND_API_KEY`). El número de pedido se explica como "aparece en la página de confirmación, anotalo" (seguimiento, preguntas frecuentes, contacto). En la página del pedido, `/pago/resultado` y el checkout las promesas de email se muestran solo si hay `RESEND_API_KEY`.
- A pedido suyo, sin `RESEND_API_KEY` se esconden la newsletter y "Avisame cuando vuelva" (sus endpoints no dan altas); vuelven solos al cargarla. La sección de newsletter del cuerpo del inicio se sacó: queda la del pie. Privacidad sigue describiendo los emails.
- Los anuncios o banners cargados en *Contenido* que hablen de la newsletter o de avisos hay que editarlos a mano.
- Cuando se cargue Resend, volver a mirar las preguntas frecuentes, contacto y seguimiento (pueden volver a mencionar el email).

## Envíos deshabilitados (2026-12-02)

- Lo que se destilda en Configuración deja de aparecer (sin "por ahora no hacemos…"): Envíos, preguntas frecuentes, contacto, términos, cambios, pie, ficha, checkout, carrito, descripciones y anuncios de respaldo. Sin ningún método, se invita a coordinar por WhatsApp. El efectivo se ofrece según `efectivo_metodos_envio` y los envíos habilitados.
- Los anuncios de respaldo ya no tienen el "10% off" escrito a mano (cierra el punto de *Temas de temporada → Para revisar*).
- **Para revisar con ella:** los anuncios cargados en *Contenido* (p. ej. "Envíos a todo el país", "Retiros en Salinas · Entregas en Montevideo"), banners y descripciones de categorías son datos: hay que editarlos a mano si deshabilita un envío.
- Quedan fijos: Privacidad (describe qué datos se tratan, nombra agencias) y la imagen para compartir `public/og-default.jpg` ("Envíos a todo Uruguay").

