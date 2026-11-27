# Pendientes conocidos

Hallazgos de severidad **baja** que quedaron abiertos al cerrar cada fase (criterio acordado: se cierra la fase cuando no queda nada de severidad media o mayor) y tareas que dependen de fases futuras.

## Fase 3 — carrito, checkout y reserva de stock

### Seguridad (baja)
- **Avisos de comprobante y cuota diaria de emails.** Con `email_avisos_admin` cargado, los avisos de comprobante cuentan en la cuota normal (`max_emails_dia`). Con ~30 pedidos y 90 comprobantes en un día, podrían agotarla y dejar sin email de confirmación al resto de las clientas ese día (los pedidos se crean igual). Endurecimiento: subtope diario para avisos de comprobante o resumen agrupado.
- **Borrado de comprobantes viejos.** `limpiar_comprobantes_viejos()` desvincula y devuelve los paths una sola vez: si después falla el borrado en Storage quedan huérfanos. Antes de programarla (fase 5/8), guardar los paths en una tabla "por borrar" hasta confirmar el borrado. No programarla sola en pg_cron.

### Para fases siguientes
- **Fase 5 (admin):** pantalla de configuración con todos los plazos y topes de `settings` (reservas, `tope_reserva_pendientes_pct`, `max_emails_dia`, `email_avisos_admin`); pedidos marcados "revisar"; `reactivar_pedido`; dashboard con `estado_cron()`; unificar el WhatsApp de `src/config/site.ts` con `settings.whatsapp`; endpoint para borrar comprobantes viejos (ver arriba).
- ~~**Fase 4 (Mercado Pago):** `crear_pedido` exige `ip_niveles`; usar la API de **Orders**.~~ Hecho en la fase 4.
- **Fase 7:** la CSP tiene que permitir `challenges.cloudflare.com` (Turnstile) en `script-src` y `frame-src`.
- **Fase 8 (deploy):** migración y deploy del código de la fase 3 van juntos; probar concurrencia real de `crear_pedido` contra Postgres (PGlite es una sola conexión); verificar que pg_cron ejecute `CALL public.expirar_reservas_proc()`; cargar `PEDIDOS_HMAC_SECRET`, claves de Turnstile (no las de prueba) y el WhatsApp real (si no, los pedidos responden 503 a propósito); regla de rate limiting en el WAF para `/api/checkout` y `/api/cupones/validar`; no activar el seguimiento de clics de Resend.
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
- **Fase 5 (admin):** `horas_reserva_mercadopago` en la pantalla de configuración; pedidos de Mercado Pago "para revisar" (monto distinto, reembolso, contracargo, pago sin stock) con la nota del historial; reactivar / marcar pagado a mano los pagos tardíos sin stock.
- **Fase 8 (deploy):** credenciales de producción de la cuenta de la dueña, webhook en el panel (evento Order) → `https://<dominio>/api/webhooks/mercadopago`, `MP_WEBHOOK_SECRET`, `CRON_SECRET` en el Worker y en los secrets de GitHub (`SITE_URL`, `CRON_SECRET`) para `reconciliar-mp.yml`; regla de rate limiting en el WAF también para `/api/checkout/mercadopago`; CSP (fase 7): `connect-src`/`form-action` no necesitan Mercado Pago (la redirección es un `location.assign`).
