# Pendientes conocidos

Hallazgos de severidad **baja** que quedaron abiertos al cerrar cada fase (criterio acordado: se cierra la fase cuando no queda nada de severidad media o mayor) y tareas que dependen de fases futuras.

## Fase 3 — carrito, checkout y reserva de stock

### Seguridad (baja)
- **Avisos de comprobante y cuota diaria de emails.** Con `email_avisos_admin` cargado, los avisos de comprobante cuentan en la cuota normal (`max_emails_dia`). Con ~30 pedidos y 90 comprobantes en un día, podrían agotarla y dejar sin email de confirmación al resto de las clientas ese día (los pedidos se crean igual). Endurecimiento: subtope diario para avisos de comprobante o resumen agrupado.
- **Borrado de comprobantes viejos.** `limpiar_comprobantes_viejos()` desvincula y devuelve los paths una sola vez: si después falla el borrado en Storage quedan huérfanos. Antes de programarla (fase 5/8), guardar los paths en una tabla "por borrar" hasta confirmar el borrado. No programarla sola en pg_cron.

### Para fases siguientes
- **Fase 5 (admin):** pantalla de configuración con todos los plazos y topes de `settings` (reservas, `tope_reserva_pendientes_pct`, `max_emails_dia`, `email_avisos_admin`); pedidos marcados "revisar"; `reactivar_pedido`; dashboard con `estado_cron()`; unificar el WhatsApp de `src/config/site.ts` con `settings.whatsapp`; endpoint para borrar comprobantes viejos (ver arriba).
- **Fase 4 (Mercado Pago):** `crear_pedido` exige `ip_niveles` (ya lo valida); usar la API de **Orders** (la de Preferences se discontinúa).
- **Fase 7:** la CSP tiene que permitir `challenges.cloudflare.com` (Turnstile) en `script-src` y `frame-src`.
- **Fase 8 (deploy):** migración y deploy del código de la fase 3 van juntos; probar concurrencia real de `crear_pedido` contra Postgres (PGlite es una sola conexión); verificar que pg_cron ejecute `CALL public.expirar_reservas_proc()`; cargar `PEDIDOS_HMAC_SECRET`, claves de Turnstile (no las de prueba) y el WhatsApp real (si no, los pedidos responden 503 a propósito); regla de rate limiting en el WAF para `/api/checkout` y `/api/cupones/validar`; no activar el seguimiento de clics de Resend.
- **Limpieza menor:** `limitarEnNiveles` y el alcance `'amplios'` en `src/lib/pedidos/seguridad.ts` quedaron sin uso.
