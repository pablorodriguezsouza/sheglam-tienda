# SHE GLAM — Tienda online

Tienda de ropa deportiva (Uruguay). Astro 7 (SSR en Cloudflare Workers) + islas React + Supabase + Mercado Pago.

> **Estado:** publicada en **https://tienda.sheglam-uy.workers.dev** (fase 8, en curso: faltan Mercado Pago de producción, dominio propio y mails; ver *Publicar* y [`docs/pendientes.md`](docs/pendientes.md)).
> Manual para la dueña: [`docs/manual-admin.md`](docs/manual-admin.md). Propuesta inicial: [`docs/propuesta-inicial.md`](docs/propuesta-inicial.md).

## Requisitos

- Node 22.23+ (probado con Node 24)
- Una cuenta de Supabase (no hace falta Docker: los tests de base corren en Postgres en memoria con PGlite)

## Correr en local

```bash
npm install
cp .env.example .env   # completar con los datos del proyecto de Supabase de desarrollo
npm run dev            # http://localhost:4321
```

## Base de datos

- Migraciones: [`supabase/migrations/`](supabase/migrations) (esquema → RLS → storage).
- Datos de ejemplo: [`supabase/seed.sql`](supabase/seed.sql) (12 productos). **Solo en desarrollo.**

Para aplicarlas a un proyecto de Supabase: SQL Editor → pegar cada migración en orden, y después el seed. (O con la CLI de Supabase: `supabase link` + `supabase db push`.)

> **Deploy de la fase 3: la migración [`20261116000001_pedidos.sql`](supabase/migrations/20261116000001_pedidos.sql) y el código van JUNTOS** (o primero la migración con el sitio en mantenimiento, y enseguida el deploy del Worker). La migración renombra `settings.horas_reserva_transferencia` → `horas_reserva_transferencia_inicial` y **cambia la forma de `obtener_config_publica()`** (y por lo tanto de `catalogo_publico().config`, que la incluye): saca `horas_reserva_transferencia` y agrega `horas_reserva_transferencia_inicial`, `horas_reserva_con_comprobante` y `horas_reserva_efectivo`. El Worker valida esa respuesta con Zod (`ConfigPublicaSchema`): el código viejo con la base nueva (o al revés) no puede leer el catálogo y la tienda deja de mostrar productos. Como todavía no hay nada desplegado, no hay alias de compatibilidad. Después del deploy: `npm run datos-demo` si cambió el catálogo y revisar `select public.estado_cron()`.

Crear la primera administradora: ver [Panel de administración](#panel-de-administración-admin).

### Sin Supabase (modo demo)

Si no están `PUBLIC_SUPABASE_URL` y `PUBLIC_SUPABASE_ANON_KEY`, en desarrollo la tienda usa [`src/data/catalogo-demo.json`](src/data/catalogo-demo.json): el resultado de correr las migraciones + seed en Postgres en memoria y llamar a `catalogo_publico()` como anónimo. Si cambiás el seed o las migraciones:

```bash
npm run datos-demo     # regenera el JSON (un test avisa si quedó desactualizado)
npm run placeholders   # regenera las imágenes de ejemplo de public/placeholders
```

En producción, sin esas variables el sitio falla a propósito (nunca muestra datos demo).

### Cómo se arma el catálogo

La función SQL `catalogo_publico()` devuelve el catálogo publicado entero en un JSON (respetando RLS). El Worker lo cachea 30 s y filtra, ordena y busca en TypeScript ([`src/lib/catalogo/consultas.ts`](src/lib/catalogo/consultas.ts)). Para una tienda de cientos de productos es más rápido y simple que una consulta por filtro. En la misma carga, en paralelo, se lee el [tema de temporada](#temas-de-temporada-admintemas) que se ve ahora (`tema_publico()`).

### El inicio

De arriba abajo: portada → **franja de ventajas** → **Lo nuevo** → categorías → promos → drop → *Las más elegidas* → banners secundarios → **¿No sabés qué talle sos?** → conjuntos → shop the look → *Ustedes* → Instagram (la newsletter va solo en el pie).

- **Franja de ventajas** ([`ventajas.ts`](src/lib/catalogo/ventajas.ts); reemplaza a la sección de beneficios que estaba abajo). Todo sale de Configuración y lo que no aplica no se muestra: *Envío gratis desde X* (con monto cargado **y** algún envío habilitado que la tienda cobre: Montevideo con precio o agencia a precio fijo), *Hasta N cuotas sin interés* (N > 1), *−N% con transferencia* (descuento > 0) y *Retiro en Salinas* (habilitado).
- **Lo nuevo** (`novedades()` en [`consultas.ts`](src/lib/catalogo/consultas.ts)): hasta 8 productos con stock; primero los marcados **Nuevo** (el más reciente arriba) y, si no llegan a 8, los publicados más recientes. *Ver todo lo nuevo* lleva a **`/nuevo`**, que también es el acceso rápido **Nuevo** de *Ver todo* (`/productos`) y está en el sitemap.
- **¿No sabés qué talle sos?**: botón a WhatsApp (el de Configuración) con el mensaje ya escrito. En producción sin un WhatsApp válido no se muestra.
  - La misma ayuda está en la **ficha de cada prenda**, debajo de los talles (es el único link a WhatsApp de la ficha, además del botón flotante). El mensaje nombra la prenda y el color y talle elegidos; con la prenda agotada entera pasa a *"¿Querés consultar por esta prenda?"* ([`mensajeTalleProducto`](src/lib/whatsapp.ts)).
- **Buscador**: la lupa del menú baja un panel sin cambiar de página, con accesos rápidos (Nuevo, categorías y Promo) y, desde 2 letras, hasta 5 resultados con foto y precio. Es la misma búsqueda que `/buscar` (Enter o *Ver todos los resultados* van ahí). Sin JavaScript la lupa es un link a `/buscar`. Los resultados salen de `GET /buscar/sugerencias?q=` (fragmento HTML, solo lee el catálogo público cacheado); el código que los pide se baja recién al abrir ([`src/lib/buscador/`](src/lib/buscador/panel.ts)).

## Pedidos (transferencia y efectivo)

- El navegador solo manda variantes y cantidades. El servidor lee precios, promos, cupón y stock **de la base** (`datos_checkout`), recalcula con `calcularTotales` y, si el total no coincide con el que vio la clienta, responde 409 y le pide confirmar de nuevo.
- `crear_pedido` bloquea las variantes (`FOR UPDATE`) y reserva el stock en la misma transacción.
- **Topes por pedido** (Zod y, como defensa en profundidad, `crear_pedido`): cada variante una sola vez, hasta 10 unidades por variante y 20 por pedido. El carrito aplica los mismos topes.
- **Plazos de reserva** (todos en `settings`: el panel de la fase 5 los edita sin tocar código; un test verifica que los de fábrica coincidan con [`limites.ts`](src/lib/checkout/limites.ts) → `PLAZOS_RESERVA_POR_DEFECTO`):

  | Setting | De fábrica | Cuándo |
  |---|---|---|
  | `horas_reserva_transferencia_inicial` | 12 h | al crear un pedido por transferencia |
  | `horas_reserva_con_comprobante` | 48 h | al subir el **primer** comprobante, **contadas desde la subida** (nunca acorta una reserva vigente más larga). Los reemplazos (hasta 3) **no** la tocan, y nunca pasa de `created_at + horas_reserva_transferencia_inicial + horas_reserva_con_comprobante` (techo absoluto) |
  | `horas_reserva_efectivo` | 72 h | pago en efectivo (al retirar o contra entrega) |
  | `horas_reserva_mercadopago` | 2 h | pago con tarjeta por Mercado Pago (la order vence a la par; ver *Mercado Pago*) |
  | `horas_reserva_red_compartida` | 6 h | muchos pendientes desde la misma red amplia (ver abajo) |
  | `horas_reserva_revisar_contacto` | 12 h | 3+ pendientes con el mismo email o teléfono |
  | `tope_reserva_pendientes_pct` | `NULL` (sin tope, lo que decidió la dueña) | si se activa: los pedidos pendientes con la reserva vigente, **con o sin comprobante**, no pueden retener más de ese % del stock de una variante (mínimo 1 unidad); el siguiente recibe 409 `stock` con *"Ese talle está reservado por otras compras. Probá en unas horas o escribinos por WhatsApp 🤎"*. Cuenta también los que tienen comprobante (antes `tope_reserva_sin_comprobante_pct`): si no, un PDF cualquiera lo esquivaba. Ojo al activarlo: con un % bajo, un talle muy vendido puede rechazar compras reales mientras no confirmes los pagos |
  | `email_avisos_admin` | `NULL` (no se avisa) | email de la admin para los avisos automáticos mientras no existe el panel: cada comprobante subido y las alertas (ver *Avisos a la admin*) |
  | `max_emails_dia` | 90 | cuota diaria de los emails de la tienda (confirmaciones y avisos de comprobante; las alertas a la admin van por su propio cupo y **no** la gastan), por día UTC. 90 porque el plan gratis de Resend manda **100 por día**. **Si contratan un plan mayor de Resend, suban `max_emails_dia`** (lo van a poder editar desde el panel en la fase 5; mientras tanto, `update public.settings set max_emails_dia = … where id = 1`). Ver *Cuota diaria de emails* |

  CHECKs: horas entre 1 y 168, porcentaje entre 1 y 100, `email_avisos_admin` un solo email, `max_emails_dia` entre 1 y 10.000. Los plazos especiales son un máximo (si el normal es más corto, queda el normal). La página del pedido y el email dicen *"Tenés hasta \<fecha> para transferir y subir el comprobante. Cuando lo subas, te guardamos el pedido 48 h más mientras lo confirmamos."* (con los valores de `settings`); al subirlo, la página muestra el vencimiento nuevo. El checkout también explica el plazo según el método de pago (la config pública expone las horas de transferencia, efectivo y Mercado Pago; el tope y los plazos internos no).
- **Pedidos esperando el pago, por conexión** (para que nadie retenga stock con pedidos que no paga). Cuentan los pendientes **sin comprobante y con la reserva vigente** (`reserva_vence_at > now()`), en **todos** los niveles de la IP ([`limites.ts`](src/lib/checkout/limites.ts) → `NIVELES_IP`). La lógica: **solo se rechaza por la conexión individual; las redes amplias degradan**:

  | Nivel | Pendientes sin comprobante | Todos los pendientes | Al pasarse | Intentos de checkout / 10 min |
  |---|---|---|---|---|
  | IPv6 /64 | 4 | 8 | **rechaza** (429 `pendientes`, le pide que escriba por WhatsApp) | 20 |
  | IPv4 /32 | 10 (alto por CGNAT) | 20 | **rechaza** | 30 |
  | IPv6 /56 | 8 | 16 | se crea igual, con reserva de `horas_reserva_red_compartida` y evento *"revisar: muchos pendientes desde la misma red"* | 150 |
  | IPv6 /48 | 16 | 32 | ídem | 300 |
  | IPv4 /24 | 20 | 40 | ídem | 300 |

  En la conexión individual cuentan además los pedidos que la clienta **canceló desde su link en las últimas 24 h** (cancelar no libera lugar para crear más pedidos ni mandar más emails). Y **"Todos los pendientes"**: los pendientes con la reserva vigente **con o sin comprobante** (en la conexión individual, más esos cancelados), con un tope aparte y más generoso (2× el de sin comprobante), **en todos los niveles**. Es un tope **total**, no uno extra para los que tienen comprobante: subir un PDF falso no "libera lugar" (con 4 con comprobante el quinto pedido de un /64 se crea; con 6 con comprobante y 2 sin, el noveno no) **ni esquiva la marca de red compartida** (16 pedidos con comprobante desde un mismo /56: el siguiente sale con reserva corta y para revisar). Los pedidos que salieron con reserva corta (red compartida o contacto para revisar) quedan con `orders.para_revisar = true`, también después de subir el comprobante. Los rechazos van bajo advisory lock (solo de la conexión individual: una red entera no se serializa). Los intentos de los niveles amplios están muy altos para que un lanzamiento con cientos de clientas detrás de un CGNAT no choque nunca. En la base solo hay HMAC de cada bloque (`orders.ip_hashes`).
- **IP de la clienta** ([`http.ts`](src/lib/pedidos/http.ts) → `ipDe`): `cf-connecting-ip`, que Cloudflare pisa siempre. **Solo si esa IP está en `240.0.0.0/4`** (la IPv4 inventada de la *Pseudo IPv4* de Cloudflare) se usa `cf-connecting-ipv6`, que en ese modo trae la real. Con cualquier otra `cf-connecting-ip`, `cf-connecting-ipv6` se ignora: sin Pseudo IPv4 Cloudflare no la pone ni la borra, así que la mandaría la clienta y, rotándola, esquivaría todos los límites por conexión.
- **El email y el teléfono no bloquean** (cualquiera puede escribir los de otra persona). Son una señal: si ya tienen 3+ pedidos pendientes con la reserva vigente, el nuevo se crea igual, con la reserva de `horas_reserva_revisar_contacto` y un evento `order_events` *"revisar: muchos pendientes con este contacto"* para la admin (fase 5). El email se compara **normalizado** (`normalizar_email`: minúsculas, sin `+etiqueta` y, en gmail.com/googlemail.com, sin puntos y googlemail → gmail; columna generada `orders.email_normalizado`).
- **"¿No hiciste este pedido? Cancelalo"**: en el email y en la página del pedido (`<details>` con confirmación; funciona sin JavaScript). `POST /pedido/<número>/cancelar` (mismo `Origin`, token por cookie o campo `token`, `confirmar=1`, rate limit por IP) → `cancelar_pedido_cliente` → `liberar_reserva(…, 'cliente')`, solo si sigue `pendiente_pago` por transferencia o efectivo. Marca `cancelado_por_cliente_at`.
- **Vencimiento de reservas**: **pg_cron** corre `call public.expirar_reservas_proc()` cada 15 min: cancela las vencidas (transferencia y efectivo; Mercado Pago lo resuelve el webhook) y devuelve el stock, **un pedido por transacción** (COMMIT después de cada uno; así nunca bloquea variantes de varios pedidos en desorden y no se cruza con `crear_pedido` en un deadlock; si uno falla, deja un WARNING y sigue). Su primera sentencia vacía el `search_path` y todo va calificado. `expirar_reservas()` hace lo mismo en una sola transacción (tests, uso manual) bloqueando antes todas las variantes del lote en orden de id. La misma migración programa `limpiar_rate_limits()` cada 10 min. Activá pg_cron en Supabase → Database → Extensions **antes** de aplicar la migración. Si no está, la migración no falla pero muestra un `NOTICE` con los `cron.schedule(…)` para correr a mano; sin eso, las reservas vencidas no se liberan solas (aunque los límites por conexión, contacto, cupón y tope por variante ya no cuentan las reservas vencidas).
  - **`estado_cron()`** (solo service role, para el dashboard de la fase 5): si pg_cron está instalado, si los dos jobs están programados y activos, la última corrida de cada uno y cuántas fallaron en las últimas 24 h (si las tablas `cron.*` no existen, lo informa en lugar de fallar).
  - **Verificar en staging** que pg_cron corra `CALL public.expirar_reservas_proc()` sin *"invalid transaction termination"* (algunas versiones no permiten `COMMIT` dentro de un `CALL` lanzado por el job): mirá `select public.estado_cron()` o `cron.job_run_details` después de la primera corrida. Si falla, reprogramá el job con la función: `select cron.unschedule('sheglam-expirar-reservas'); select cron.schedule('sheglam-expirar-reservas', '*/15 * * * *', 'select public.expirar_reservas()');`.
- **Pago tardío**: un pedido cancelado por vencimiento no se puede marcar como pagado directo. `reactivar_pedido(id, 'admin')` lo vuelve a reservar con un plazo nuevo si hay stock (o dice qué variantes no alcanzan); después, `marcar_pagado`. Lo usa el panel (*Reactivar*, fase 5c).
- **Cupones en el checkout: no es un oráculo de códigos** (B3). Si la solicitud trae un cupón que no sirve (inexistente, vencido, agotado…), suma en un contador **de la conexión individual** (`LIMITE_CUPONES_FALLIDOS_CHECKOUT`: 10 cada 10 min por /64 o /32) y en el **contador global de cupones fallidos** de la vista previa (sin cortar el checkout; si se pasa, `ERROR` en el log y alerta a la admin, como en la vista previa). Con la conexión pasada de su tope, el checkout responde **422 `cupon` con el mensaje genérico sin validar el código** (aunque sea bueno): sin cupón, esa conexión compra normal. Un cupón válido que no llega a la compra mínima no cuenta como fallido.
- **Cupones con usos limitados**: `usos_count` cuenta solo pedidos **pagados** (lo suma `marcar_pagado`). Un cupón está disponible si `usos_count + pendientes (con la reserva vigente) que lo usan < usos_max`, así los pedidos que vencen sin pagar no lo agotan. Inexistente, vencido, inactivo o agotado dan el mismo mensaje (no se puede averiguar qué códigos existen); el único distinto es el de compra mínima.
- **Cupones contra la fuerza bruta** (`POST /api/cupones/validar`): rate limit por IP en todos sus niveles (`LIMITES_IP.cupon`: 20 por /64 y por /32, 100 por /56, 300 por /48 y por /24 cada 10 min → 429 `{ error: 'limite' }`, con `whatsapp`; si el bloqueado es un nivel amplio no se le suma, así se libera solo) y un **contador global de validaciones fallidas** (también suman los cupones que no sirven en el checkout: ver el punto anterior): más de `MAX_CUPONES_FALLIDOS_HORA` (500) en la última hora → la vista previa responde 429 `{ error: 'limite_global' }` a **todas** las validaciones nuevas (si solo cortara las fallidas, el 429 mismo diría "ese código no existe") hasta que baje, deja un `ERROR` en el log y, si está `email_avisos_admin`, le manda un email a la admin (uno por hora). Además: **los códigos privados (influencers, clientas puntuales) tienen que ser largos y aleatorios** (p. ej. `NOE-7KQ9-X2MV`, no `NOE10`), y conviene la regla de WAF de abajo también para este endpoint.
  - **Con cualquiera de los dos 429 la tienda no se queda sin cupones**: el carrito guarda el código como *"se valida al confirmar"* (*"No pudimos verificar el cupón ahora; lo aplicamos al confirmar si es válido"*) y el checkout lo **manda** igual. El total que ve la clienta (y el `totalEsperado`) es **sin** ese cupón; el servidor lo valida en `datos_checkout` (con Turnstile) y, si sirve, responde 409 `precio_cambio` con el total nuevo y las condiciones del cupón: la página lo marca como validado y muestra *"Aplicamos tu cupón X: ahorrás $ Y. El nuevo total es $ Z"*, con la línea del cupón en el resumen; al confirmar de nuevo, el pedido sale con el descuento. Si no sirve, 422 `cupon` (se saca y se avisa). Lo prueba el e2e *"N2: con el contador GLOBAL de cupones pasado…"* ([`compra.spec.ts`](tests/e2e/compra.spec.ts)). (La vista previa no pide Turnstile: el widget se carga solo en `/checkout`, que ya lo exige al confirmar.)
- **Reintentos sin duplicados**: el navegador manda una `claveIdempotencia` (UUID v4) por intento de compra y la reusa si la respuesta no llega (o si Turnstile no verificó). Misma clave y mismo pedido → el **mismo** pedido (201); misma clave con otros datos → 409. La clave se busca **antes** de verificar el token de Turnstile: un reintento con un token ya usado o vencido recibe su pedido sin que se consulte a Cloudflare (no crea nada). Un reintento **sin** token recibe 400 `turnstile` antes de esa búsqueda (el navegador siempre manda uno). Si Turnstile falla, la respuesta es `{ ok: false, error: 'turnstile', motivo }` y el navegador **conserva** la clave, reinicia el widget y reintenta con la misma. Si un reintento pierde la carrera contra su propio primer intento (que se llevó la última unidad o el último cupón), antes de responder `stock`, `cupon` o `precio_cambio` se vuelve a consultar la clave y se devuelve ese pedido (201).
- **Link del pedido** (token de 256 bits; en la base solo está su hash; es un HMAC de la clave de idempotencia, para poder devolverlo en un reintento). **Nunca viaja en una URL que llegue al servidor**:
  - Al confirmar, la respuesta de `/api/checkout` trae `Set-Cookie: sg_pedido_<número>` (HttpOnly, SameSite=Lax, Secure salvo en localhost, `Path=/pedido/<número>`, 30 días) y `urlConfirmacion` **sin** token.
  - El email lleva el token en el **fragmento** (`/pedido/SG-000123#t=…`), que el navegador no manda (ni en la request, ni en logs, ni en Referer). Sin cookie, la página responde una pantalla mínima (404, sin datos) "Abriendo tu pedido…": un script saca el token de la barra de direcciones, lo canjea por la cookie con `POST /pedido/<número>/sesion` (mismo `Origin`, rate limit por IP) y recarga la URL limpia. Sin JavaScript: "Activá JavaScript o escribinos por WhatsApp". Token falso: pantalla de error sin datos.
  - Los links viejos con `?t=…` siguen andando (303 a la URL limpia + cookie).
- **Comprobantes**: `POST /pedido/<número>/comprobante` (bajo esa ruta para que viaje la cookie). Máx. 5 MB, tipo verificado por contenido (JPEG, PNG, WebP o PDF), bucket privado, hasta 3 por pedido. "Reemplazar" **no borra** el anterior: se conservan los 3 (`orders.comprobantes`) y el vigente es el último (`orders.comprobante_path`). **Solo la primera subida extiende la reserva** (`horas_reserva_con_comprobante` desde la subida, con el techo de `created_at + inicial + con comprobante`); los reemplazos no la tocan (un PDF falso subido una y otra vez no retiene el stock más tiempo). La respuesta trae el vencimiento. Los pedidos con reserva corta (red compartida, contacto para revisar) se extienden igual (la clienta real tiene que poder pagar) pero siguen marcados (`para_revisar` y su evento).
  - **Presupuesto de bytes por conexión individual** (/64 o /32, HMAC): `MAX_BYTES_COMPROBANTES_DIA` (50 MB) por día de Montevideo (tabla `bytes_comprobantes`). Con el pedido **ya identificado por su token**, se **mira** (`consultar_bytes_comprobante`: un `SELECT`, sin escribir nada) antes de leer el cuerpo (si no queda nada, ni se lee) y antes de subir (si el archivo no entra, no se sube). **Se descuenta dentro de `registrar_comprobante`**, atómico y bajo el lock del pedido, solo si el comprobante queda registrado: diez subidas simultáneas al mismo pedido descuentan solo las 3 que se registran (si el registro responde `ok:false` —límite, estado o `bytes`— no se descuenta nada). Al pasarse, 429 *"Ya subiste muchos archivos hoy. Probá de nuevo mañana o mandalo por WhatsApp 🤎"* (con el link). La limpieza la hace `limpiar_rate_limits()`. Si la base responde que **no** lo registró, se borra lo subido; si la llamada falla **sin respuesta** (timeout, red), el archivo **se conserva** (pudo quedar registrado: un huérfano es mejor que un pedido que apunta a un archivo borrado) y queda un error en el log con el número de pedido.
  - **Comprobantes viejos** (B8): `limpiar_comprobantes_viejos(p_dias default 30)` (solo service role) toma los pedidos **cancelados** (por la admin, la clienta o por vencimiento) hace más de `p_dias` días que todavía tienen comprobantes, los **desvincula** del pedido (`comprobantes = '{}'`, `comprobante_path = null`, con un evento) y devuelve sus paths (hasta 500 pedidos por llamada: se llama de nuevo mientras devuelva algo). Desde la fase 5c los borra el panel (*Pedidos → Comprobantes viejos*): los paths quedan anotados en `comprobantes_por_borrar` hasta que Storage confirma el borrado (si falla, se reintenta la próxima vez; nunca quedan huérfanos sin registro). No está programada sola en pg_cron. Ojo: un pedido vencido que se reactive (pago tardío) después de la limpieza ya no tiene su comprobante.
- **Nombre de la clienta**: solo letras Unicode, tildes, espacios, apóstrofo, guion y punto (NFKC, espacios colapsados, 2 a 60 caracteres), empezando con una letra y con al menos 2 letras **visibles**: se rechazan los rellenos de Hangul (U+115F, U+1160, U+3164, U+FFA0), todo `Default_Ignorable_Code_Point` y más de 2 marcas combinantes seguidas. La página del pedido saluda con el primer nombre (hasta 20 caracteres); "¡Gracias, !" es imposible (sin nombre visible: "¡Gracias!").
- **Email de confirmación**: sin ningún texto que haya escrito la clienta (saludo genérico), con número, productos, total, plazo, link y "¿No hiciste este pedido? Cancelalo". Presupuestos (`registrar_email_pedido`, en la misma transacción y bajo un lock): **por destinatario** (email normalizado) uno cada 10 minutos y como mucho `MAX_EMAILS_POR_DESTINATARIO_DIA` (3) cada 24 h (nadie le llena la casilla a otra persona con un pedido cada 10 minutos), **por conexión individual** (/64 o /32) `MAX_EMAILS_POR_IP_HORA` (5) por hora y **global** `MAX_EMAILS_GLOBAL_HORA` (300) por hora (al pasarlo queda un `ERROR` en el log y, si está `email_avisos_admin`, un email a la admin: alerta). Si un email no sale, ese pedido igual se puede cancelar desde su página (la ve quien hizo la compra) o escribiendo por WhatsApp.
  - **Resend: no actives el seguimiento de clics** (Domains → Click tracking): reescribe los links por un redirect suyo y el token del fragmento (`#t=…`) pasaría por sus servidores (o se perdería). El de aperturas tampoco hace falta.
  - **Cuota diaria de emails** (B4, `settings.max_emails_dia`, 90 de fábrica; `reservar_email_dia`, tabla `emails_dia`, día UTC): cuenta las confirmaciones y los avisos de comprobante (`emails_dia.enviados`). Las alertas a la admin (críticas) van en un contador **aparte** (`emails_dia.criticos`, hasta `RESERVA_EMAILS_CRITICOS_DIA` = 10 por día: la diferencia entre los 90 y los 100 por día de Resend) y **no** suman en la cuota (B5): un día entero de alertas no le quita cupo a las confirmaciones. Al llegar al **80 %**, sale **una** alerta a la admin (una por día) y un `ERROR` en el log. Al llegar al 100 %, **las confirmaciones se omiten** (con un `ERROR` en el log; el pedido se crea igual y se puede ver y cancelar desde su página) y los avisos de comprobante también (quedan listados en el próximo); **las alertas siguen saliendo** por su propio cupo. **Con un plan mayor de Resend, subí `max_emails_dia`** (fase 5: desde el panel).
- **Avisos a la admin** (mientras no existe el panel; [`avisos.ts`](src/lib/pedidos/avisos.ts)): si está `settings.email_avisos_admin` (y `RESEND_API_KEY`), cada comprobante subido le manda un email con el número de pedido, el total, si se extendió la reserva, si el pedido está marcado para revisar, que el archivo está en Storage (bucket `comprobantes`, carpeta `pedidos/<número>/`) y el link al panel futuro (`/admin/pedidos/SG-…`). **Sin ningún texto de la clienta.** Presupuesto (`registrar_aviso_admin`, tabla `avisos_admin`): `MAX_AVISOS_COMPROBANTE_HORA` (30) por hora y la cuota diaria de emails; los que no entran se omiten con un aviso en el log y **el próximo email los lista con su número de pedido** (hasta 50, sin repetir; `avisos_admin.omitidos_numeros`): un aviso real tapado por muchos falsos no se pierde. Las alertas (fuerza bruta de cupones, presupuesto global de emails, 80 % de la cuota diaria, tope global de Turnstile) van como mucho **una por hora y tres por día por tipo** (`MAX_ALERTAS_ADMIN_HORA`, `MAX_ALERTAS_ADMIN_DIA`) y son críticas: van por su propio cupo diario, sin gastar la cuota. Un aviso que falla nunca hace fallar la subida ni la compra.
- **Rate limit** (ventana deslizante, claves con HMAC: ni IPs en claro), **por niveles de IP**, del más específico al menos (`limitar_tasas`). **Nunca se puede bloquear a una red compartida entera** (M1):
  - **Los niveles amplios (/56, /48, /24) solo los alimenta algo que ya costó un captcha válido.** Una request basura cuenta solo en su propia conexión (/64 o /32):
    - checkout: antes de siteverify, solo la conexión individual (el contador global de siteverify es solo una alerta); todos los niveles recién **después** de que Turnstile verificó el token (en desarrollo, sin Turnstile, todos de una);
    - sesión, cancelar y comprobante: **solo** la conexión individual, con o sin token válido (B6: un token de pedido es reutilizable, así que no alimenta las redes amplias); por pedido ya hay topes propios (3 comprobantes, el presupuesto de bytes, una sola cancelación);
    - vista previa de cupones: todos los niveles (su 429 nunca deja a nadie sin comprar: el código se valida igual al confirmar, con Turnstile).
  - **Un bloqueo amplio no se autosostiene**: primero se mira, sin contar ni crear nada, si algún nivel ya está bloqueado. Si es la conexión individual, suma ahí (quien martilla alarga su propio bloqueo). Si es un nivel amplio, **no se le suma**: suma en la conexión individual de quien insiste, solo si ya tiene fila (`UPDATE` sin `INSERT`: rotar /64 dentro de un /48 bloqueado no crea filas en `rate_limits`). Así quien martilla se bloquea a sí misma y el bloqueo de la red, que ya no crece, **se libera solo en ≤ 2 ventanas**. Si ninguno está bloqueado, se cuentan en orden cortando en el primero que se pase. Los 400 de validación no cuentan.

  | Endpoint | /64 | /56 | /48 | /32 | /24 |
  |---|---|---|---|---|---|
  | `/api/checkout` (los amplios, después de Turnstile) | 20 | 150 | 300 | 30 | 300 |
  | `/api/cupones/validar` | 20 | 100 | 300 | 20 | 300 |
  | `/pedido/…/sesion` | 20 | — | — | 20 | — |
  | `/pedido/…/cancelar` | 10 | — | — | 10 | — |
  | `/pedido/…/comprobante` | 10 | — | — | 10 | — |
  | Turnstile (antes de siteverify) | 30 | — | — | 40 | — |

  (cada 10 min; `LIMITES_IP` en [`limites.ts`](src/lib/checkout/limites.ts)). El de Turnstile es un contador barato **antes** de llamar a siteverify, solo de la conexión individual (deja pasar al menos los intentos de checkout), más un **contador global de llamadas a siteverify** en toda la tienda que es **solo una alerta** (M2): al pasar `MAX_SITEVERIFY_POR_MINUTO` (120) por minuto, `ERROR` en el log y alerta a la admin (una por hora), pero el checkout **nunca** responde 429 por eso (un ataque repartido no deja a toda la tienda sin checkout). La respuesta operativa ante un ataque es el *Under Attack Mode* de Cloudflare (ver abajo). La limpieza de `rate_limits` la hace `limpiar_rate_limits()` por pg_cron (ventanas de hasta 1 hora: borra lo de más de 2 horas), no las requests.
  - **Todo 429 para la clienta trae la salida de WhatsApp** (checkout, cupón, comprobante, sesión, cancelar): el JSON trae `whatsapp` (el link del **WhatsApp único de la tienda**, `settings.whatsapp`, que se carga en el panel → Configuración; [`site.ts`](src/config/site.ts) queda solo como respaldo de desarrollo). En producción, si `settings` no tiene un celular uruguayo válido, los endpoints de pedidos responden 503 con un error en el log y `/checkout` no se ofrece —B7, `errorWhatsappTienda` en [`src/lib/whatsapp.ts`](src/lib/whatsapp.ts)— y la página lo muestra como *"escribinos por WhatsApp"* con el link. El de cancelar, que es un formulario sin JavaScript, es una página mínima con el link.
- **Tamaño de las solicitudes**: los cuerpos se leen en streaming con tope (checkout 32 KB, cupones 2 KB, carrito 8 KB, sesión 1 KB, cancelar 2 KB, comprobante 5 MB + margen), sin confiar en `Content-Length`.
- **Un build de desarrollo nunca atiende tráfico real**: si `import.meta.env.PROD` es false y el host de la request no es `localhost`, `127.0.0.1` o `::1`, los endpoints de pedidos (y la página del pedido) responden 503 y dejan un error fuerte en el log; `/checkout` muestra "Estamos con un problema técnico". (Para probar desde el celular en la red local, usá un build de producción: `npm run build && npm run preview`.)

#### Secreto de las claves HMAC (`PEDIDOS_HMAC_SECRET`) — obligatorio en producción

De este secreto se derivan con HKDF (una clave por uso) el token de los links de pedidos, el hash de la clave de idempotencia y las claves del rate limit. Generalo con `openssl rand -base64 32` (mínimo 32 caracteres) y cargalo como secret del Worker (`npx wrangler secret put PEDIDOS_HMAC_SECRET`). En producción, **si falta o es corto, el checkout se deshabilita** (falla cerrada: `/api/checkout`, cupones, comprobantes, cancelar y abrir links responden 503 y dejan un error en el log en cada request, sin datos personales). En desarrollo, si falta, se deriva de `SUPABASE_SERVICE_ROLE_KEY` con un aviso. Rotarlo reinicia los rate limits y hace que un reintento de una compra en curso cree otro pedido; los links ya enviados siguen andando.

#### Cloudflare Turnstile — obligatorio en producción

El servidor verifica el token contra `siteverify` antes de tocar el stock (y después de buscar la clave de idempotencia, ver arriba); si falla, responde 400 `{ ok: false, error: 'turnstile', motivo }`. Si la solicitud **no trae token** (el navegador siempre manda uno), responde ese 400 enseguida, **antes** de consultar la idempotencia: sin token no se toca la base. Además de `success`, exige que `hostname` sea el host de la request y `action` sea `checkout` (la que pone el widget con `data-action`/`action`): un token resuelto en otro sitio o en otro widget no sirve. Antes de llamar a siteverify hay un contador barato **solo de la conexión individual** (`LIMITES_IP.turnstile`: 30 por /64, 40 por /32 cada 10 min → 429; un token basura no cuenta en la red, así diez IPs de un /24 no bloquean a todo el CGNAT) y un contador global de llamadas a siteverify que es **solo una alerta** (más de 120 por minuto, `MAX_SITEVERIFY_POR_MINUTO`: `ERROR` en el log y email a la admin, nunca un 429). Los niveles amplios del rate limit de checkout cuentan recién después de que el token verificó. El script de `challenges.cloudflare.com` se carga en `/checkout`, en `/seguimiento` y al empezar a usar la newsletter o "Avisame" (fase 6b).

- **Producción**: `PUBLIC_TURNSTILE_SITE_KEY` y `TURNSTILE_SECRET_KEY` son obligatorias y **no pueden ser las de prueba de Cloudflare** (`1x…`, `2x…`, `3x…`: cuentan como si faltaran). Si falta alguna (o es de prueba), falla **cerrado**: `/api/checkout` responde 503 `{ ok: false, error: 'interno' }` y deja un error claro en el log en cada request; `/checkout` muestra "Estamos con un problema técnico, escribinos por WhatsApp".
- **Cualquier entorno**: si está `TURNSTILE_SECRET_KEY`, el token se exige **siempre** (aunque falte la site key).
- **Desarrollo y e2e**: sin las claves, no se pide nada. Con las de prueba (solo fuera de producción) no se comparan `hostname` ni `action`, porque Cloudflare responde valores ficticios.
- Las dos se leen en **runtime** (variables del Worker, sin rebuild): la página lee la site key del servidor y la pasa por prop al componente. En [`astro.config.mjs`](astro.config.mjs) la site key figura como `access: 'secret'` aunque sea pública: en Astro 7 las variables `server`+`public` se incrustan en el bundle durante el build.
- Claves en Cloudflare → Turnstile → Add widget; para probar en local, las de prueba de Cloudflare están en [`.env.example`](.env.example). La CSP ya permite `https://challenges.cloudflare.com` en `script-src` y `frame-src` en todo el sitio ([Seguridad](#seguridad-csp-headers-y-límites-fase-7b)).

#### Regla de rate limiting en el WAF de Cloudflare (recomendada)

Además de los límites de la aplicación, conviene cortar los abusos antes de que lleguen al Worker. Las rutas, los umbrales y el inventario de los límites de la aplicación están en [Seguridad → Rate limiting](#rate-limiting-aplicación-y-waf). No es código: se configura en el panel de Cloudflare (fase 8).

**Ante un ataque** (la alerta *"demasiadas verificaciones de Turnstile"*, muchos cupones fallidos o el presupuesto global de emails): Cloudflare → Security → Settings → **Under Attack Mode** (o *Security Level: I'm Under Attack!*). Cloudflare le muestra un desafío a cada visitante antes de llegar al Worker; las clientas reales lo pasan solas en unos segundos y los bots no. Es la respuesta operativa: la aplicación **no** corta el checkout de toda la tienda por un contador global (M2). Desactivalo cuando baje el tráfico (deja una espera extra en cada visita).

### Supabase local (sin Docker)

```bash
npm run supabase-local   # PGlite + migraciones + seed en http://127.0.0.1:54321 (RPC, storage y lo mínimo de Auth)
```

Emula también lo mínimo de **Supabase Auth** que usa el panel ([`scripts/supabase-local-auth.ts`](scripts/supabase-local-auth.ts)): login con contraseña, refresh, `GET/PUT /auth/v1/user`, logout y recuperar contraseña (`/recover` no manda nada; `/verify` con `token_hash`), con JWT HS256 firmados con una clave local al azar y contraseñas con scrypt en `auth.users` del PGlite. Un `Authorization: Bearer <JWT de usuaria>` en RPC y Storage corre como `authenticated` con su `sub` (las políticas de storage se evalúan en PGlite); un JWT inválido o vencido → 401. Con `SUPABASE_LOCAL_ADMIN_PRUEBA=1` crea la admin de prueba (lo hacen `dev:local` y Playwright).

Para usarlo con `npm run dev`, en `.env`: `PUBLIC_SUPABASE_URL=http://127.0.0.1:54321`, `PUBLIC_SUPABASE_ANON_KEY=local-anon-key`, `SUPABASE_SERVICE_ROLE_KEY=local-service-key`. Los tests e2e lo levantan solos. **Es solo para desarrollo**:

- Los endpoints `/__test/*` (reset, SQL **como superusuario**, crear usuarias de Auth y ver los links de recuperación) existen solo con `SUPABASE_LOCAL_TEST=1` (Playwright lo pone). Exigen `content-type: application/json`, igual que `/rest/v1/rpc`, para que otra página abierta en el navegador no los pueda llamar sin un preflight de CORS.
- CORS solo para el sitio local (`http://localhost:4321` y `http://127.0.0.1:4321`; otro puerto con `PUERTO_ASTRO=…`). Cualquier otro `Origin` recibe 403.
- Escucha solo en loopback (`HOST` = `127.0.0.1`, `::1` o `localhost`) y rechaza pedidos con un `Host` que no sea loopback (DNS rebinding). Para exponerlo en la red: `SUPABASE_LOCAL_PERMITIR_RED=1` (no lo hagas con `/__test/*` habilitado).
- `npm run test:e2e` levanta siempre su propio Supabase local y su propio `astro dev` (`reuseExistingServer: false`): si ya tenés `npm run dev` o `npm run supabase-local` corriendo en 4321 / 54321, cerralos antes (si no, Playwright avisa que el puerto está ocupado en lugar de correr contra otra base).

## Panel de administración (`/admin`)

**Manual para la dueña** (sin jerga, con capturas del celular): [`docs/manual-admin.md`](docs/manual-admin.md). Las capturas se regeneran con `npm run capturas:manual` ([`scripts/capturas-manual.ts`](scripts/capturas-manual.ts): levanta el Supabase local, el MP falso y `astro dev` como los e2e, sin cargar el `.env`; los puertos 4321, 54321 y 54329 tienen que estar libres).

Fase 5a: acceso, layout y resumen. Fase 5b: productos. Fase 5c: pedidos. Fase 5d: contenido y configuración (abajo). Fase 6b: Clientas (newsletter y avisos de stock: ver *Clientas*). Arquitectura: [`docs/admin-arquitectura.md`](docs/admin-arquitectura.md).

**Crear la admin real** (una vez, desde una máquina de confianza: usa la service role):

```bash
npm run create-admin -- email-de-la-duena@dominio.com   # pide la contraseña por consola (mínimo 12 caracteres)
```

Crea la usuaria en Supabase Auth (confirmada) y le pone `profiles.rol = 'admin'` (si ya existía, solo le asigna el rol). No hay registro público: en Supabase → Authentication → Sign In / Providers, **desactivá "Allow new users to sign up"**.

**Entrar**: `https://<dominio>/admin` → si no hay sesión, `/admin/login` (email + contraseña). La sesión queda guardada (cookies HttpOnly, se renueva sola); **Cerrar sesión** está en el menú lateral (computadora) o en *Más* (celular) y cierra solo ese dispositivo.

**Recuperar la contraseña**: *¿Olvidaste tu contraseña?* → `/admin/recuperar` → Supabase manda un email con un link a `/admin/recuperar/nueva`, donde se elige la nueva (12+ caracteres); al guardarla se entra al panel y se cierran las sesiones de los otros dispositivos. El link vence a la hora y sirve una vez. Configuración en Supabase (fase 8):

- Authentication → URL Configuration: **Site URL** = `https://<dominio>` (y en *Redirect URLs*, `https://<dominio>/admin/recuperar/nueva`).
- Authentication → Emails → **Reset Password**: el link tiene que ser
  `{{ .SiteURL }}/admin/recuperar/nueva?token_hash={{ .TokenHash }}&type=recovery`
  (el flujo de Supabase para SSR con `verifyOtp`; la página **no** canjea el token al abrirse, solo al guardar, así los antivirus del correo que abren los links no lo gastan).
- SMTP propio (Resend) para los emails de Auth: el de Supabase manda muy pocos por hora.

**Cómo está protegido**: `src/middleware.ts` verifica **en el servidor**, en cada request a `/admin/**` (salvo login, recuperar y salir) y `/api/admin/**`, la sesión contra Supabase Auth (`auth.getUser()`) y el rol con el RPC `admin_yo()`. Sin sesión → 303 a `/admin/login?volver=…` (solo rutas del panel: sin open redirect); con sesión sin rol → **404** en páginas y **403** en APIs. Las APIs exigen el mismo origen. Todo el panel sale con `Cache-Control: no-store` y `noindex`. Los datos se leen con funciones `admin_*` (`SECURITY DEFINER`, `search_path` vacío, `es_admin()` o 42501) llamadas **con el JWT de la admin**, no con la service role. El login, pedir el link y elegir la contraseña tienen rate limit por conexión (`LIMITES_IP.adminLogin` / `adminRecuperar` / `adminNuevaContrasena` en [`limites.ts`](src/lib/checkout/limites.ts)) y el login responde siempre *"Email o contraseña incorrectos"*.

**En local** (`npm run dev:local`, y también en los tests e2e) el Supabase local crea una **admin de PRUEBA, solo local** (no existe en ningún Supabase real ni es la cuenta de nadie):

| | |
|---|---|
| Email | `admin@sheglam.test` |
| Contraseña | `prueba-local-sheglam` |

Entrá en `http://localhost:4321/admin`. El "email" de recuperación no se manda: el link aparece en la consola de `dev:local`. `create-admin` no funciona contra el Supabase local (no emula `/auth/v1/admin`): no hace falta.

### Productos: cómo cargarlos (`/admin/productos`)

**Listado**: buscá por nombre o SKU (sin importar tildes), filtrá por estado (por defecto no muestra los archivados), categoría (incluye sus subcategorías) y stock (*Agotados*, *Stock bajo* = algún talle con disponible ≤ `settings.stock_bajo_umbral`). Cada fila muestra foto, estado, precio de lista y con transferencia, y stock disponible (AGOTADO y "stock bajo" resaltados). Marcá varios (o *Elegir todos los de esta página*) para **acciones masivas**: publicar, pasar a borrador, archivar o **cambiar el precio por %** (por ejemplo `10` sube un 10 %, `-15` baja un 15 %). El cambio de precio muestra antes una **vista previa** calculada por la base (redondeo hacia arriba a …90, también al bajar) y se aplica solo si los precios no cambiaron desde esa vista previa. El precio anterior (tachado) no se toca: si deja de ser mayor que el nuevo, se quita.

**Nuevo producto** → el formulario (en el celular, una columna):

1. **Datos**: nombre, categoría, descripción (markdown simple: `**negrita**`, `*itálica*`, listas con `- `, links `[texto](https://…)`; con *Ver cómo queda*), composición, cuidados, modelo (con frunce, sin frunce, tiro alto, con soporte: son los filtros de la tienda), otras etiquetas, destacado, nuevo y orden. La dirección (`/producto/…`) se arma sola con el nombre si la dejás vacía; al editar no cambia aunque cambies el nombre (para no romper links).
2. **Precio**, en dos modos: *Cargo el precio de lista* (lo que paga con tarjeta) o *Cargo lo que quiero cobrar (neto)* (lo que querés recibir con transferencia: el precio de lista sale de `precioListaDesdeNeto`, redondeado a …90). En los dos se ven **lado a lado** el precio de lista (y las cuotas) y lo que queda con transferencia / efectivo, con los % de Configuración. Precio anterior (tachado) opcional.
3. **Fotos**: arrastralas o tocá *Elegir fotos* (en el celular también *Sacar una foto*). Se validan tipo (JPG, PNG, WebP, HEIC) y tamaño (≤ 25 MB) antes de procesar; el navegador las recorta a 4:5 centradas y las comprime a 480, 960 y 1600 px (la grande ~200 KB), y se suben con tu sesión a `productos/<producto>/<uuid>-{480,960,1600}.webp`. El servidor revisa que sean WebP/JPEG de verdad con esas medidas. Ordenalas arrastrando o con ↑ ↓ (la primera es la de la card), escribí el **texto alternativo** (obligatorio) y, si querés, asociala a un color. Borrar pide confirmación y es inmediato. En el iPhone (Safari no sabe generar WebP) se guardan como JPEG con el mismo nombre.
4. **Talles, colores y stock**: tocá los talles (XS–XXL) o agregá otros (36, 38, Único…), agregá colores (nombre + color) y cargá el stock en cada celda. Si la variante ya existe, ves las unidades reservadas por pedidos pendientes y las disponibles. El SKU lo genera la base.
5. **Vista previa** de la card como en la tienda (mismas funciones de precios y etiquetas).
6. **Guardar borrador** (no se ve en la tienda) o **Publicar** (exige al menos una foto y un talle × color). Ya publicado: *Guardar cambios* o *Pasar a borrador*. También **Duplicar** (copia en borrador con dirección `…-copia`, mismos datos, fotos y variantes con stock 0) y **Archivar** (deja de verse; los pedidos no cambian).

Mientras editás, los cambios se **autoguardan en ese navegador**: si cerrás o recargás sin guardar, al volver te ofrece *Recuperar cambios* o *Descartarlos*.

**Stock y pedidos**: el stock que cargás es el físico (incluye lo reservado). Nunca se puede dejar por debajo de lo reservado por pedidos pendientes. Si mientras editabas se vendió o reservó algo, se aplica la **diferencia** que hiciste sobre el stock actual (viste 5, pusiste 8, se vendió 1 → queda 7) y te avisa. Una variante (talle × color) que sacás **se borra si nunca tuvo pedidos**; si tiene pedidos o unidades reservadas **se archiva**: no se ve ni se vende en la tienda, lo reservado sigue reservado para esos pedidos y el historial queda intacto. Si la volvés a cargar, se reactiva.

**¿Cuándo se ve en la tienda?** Enseguida en desarrollo (el catálogo no se cachea). En producción el catálogo se cachea **30 segundos** en cada Worker (`src/lib/catalogo/fuente.ts`): un producto publicado, un precio o un stock nuevo pueden tardar hasta medio minuto en verse. El checkout siempre revalida precio y stock contra la base, así que nunca se cobra un precio viejo.

**Cómo está hecho (productos)**: funciones `admin_listar_productos`, `admin_obtener_producto`, `admin_guardar_producto` (producto + variantes + fotos en una transacción), `admin_duplicar_producto`, `admin_productos_masivo`, `admin_borrar_imagen` y `admin_borrar_variante` en [`20261127000002_admin_productos.sql`](supabase/migrations/20261127000002_admin_productos.sql) (`SECURITY DEFINER`, `es_admin()` o 42501, solo `authenticated`), llamadas con el JWT de la admin desde `/api/admin/productos/{guardar,masivo,duplicar,fotos}` (Zod en el servidor y otra vez en la base). Cada cambio queda en `admin_eventos` (quién, qué, antes y después). El Supabase local sirve las fotos subidas en `/storage/v1/object/public/…`, así que en `dev:local` se ven en la tienda.

### Pedidos: cómo gestionarlos (`/admin/pedidos`)

**Listado**: pestañas *Pendientes de pago · Para preparar · Enviados · Todos · Para revisar*, cada una con su contador. *Buscar y filtrar*: número (`SG-000123` o `123`), nombre, email o teléfono (como lo escribas: `099 123 456`), estado, método de pago, con o sin comprobante y fechas. Cada tarjeta muestra número, nombre, total, método, estado, si tiene comprobante, si está para revisar y, en los pendientes, **cuándo vence la reserva** (resaltado si faltan menos de 6 h o si ya venció). Las tarjetas del Resumen llevan a la pestaña que corresponde.

**Un pedido por transferencia, paso a paso:**

1. Entra en *Pendientes de pago*. Cuando la clienta sube el comprobante (o te lo manda por WhatsApp), la tarjeta dice *Con comprobante* (y, si cargaste `email_avisos_admin`, te llega el aviso con el link al pedido).
2. Abrí el pedido y tocá **Ver comprobante**: se abre en otra pestaña (imagen o PDF) con una URL firmada que dura 5 minutos. **Fijate en el banco que la plata haya entrado**: el archivo solo no alcanza.
3. **Marcar como pagado** → confirmás (podés dejar una nota) → el pedido pasa a *Para preparar* y **el stock se descuenta** (lo reservado pasa a vendido). Si lo tocás dos veces o desde otra pestaña, no pasa nada dos veces.
4. **Preparando** → **Enviado** (con agencia: cargá el número de seguimiento si lo tenés; con retiro en Salinas el botón dice **Listo para retirar**) → **Entregado**.
5. En cada paso, **Avisar por WhatsApp** abre WhatsApp con el mensaje para la clienta ya escrito según el estado (recibimos tu pago, lo estamos preparando, ya lo enviamos por la agencia con el seguimiento, listo para retirar en Salinas, cancelado). Lo mandás vos desde tu teléfono.
6. **Imprimir remito**: una hoja con el número de pedido, los datos de envío y las prendas (talle, color y cantidad), sin precios (o *Con precios*), para pegar en el paquete.

Con `RESEND_API_KEY`, al pasar a **pagado** (transferencia o efectivo) y a **enviado** le llega además un email a la clienta (uno de cada uno, con la cuota diaria de emails; sin link al pedido ni nada que haya escrito la clienta). Los pagos con Mercado Pago tienen su propio email.

**Cancelar**: un pendiente se cancela y las prendas vuelven a estar disponibles. Uno **ya pagado** (pagado o preparando) pide el motivo, devuelve las prendas al stock y deja una **ALERTA de reembolso**: la plata la devolvés vos (transferencia) o desde Mercado Pago; queda *Para revisar* hasta que lo marques como revisado. Un pedido enviado o entregado no se cancela desde el panel.

**Reactivar**: un pedido que se canceló porque **venció la reserva** (la clienta pagó tarde) se reactiva si todavía hay stock para todo: vuelve a *Pendiente de pago* con un plazo nuevo y después lo marcás como pagado. Si falta stock (o la variante está archivada: volvé a cargar ese talle y color en el producto), te dice qué falta y no cambia nada.

**Mercado Pago**: los pagos con tarjeta **no se marcan a mano**: los confirma Mercado Pago (webhook o la reconciliación). Única excepción (*pago tardío*): Mercado Pago acreditó el monto correcto de un pedido que ya estaba cancelado (venció sin stock o lo cancelaste vos) — queda *Para revisar* con la alerta; si conseguís el stock, **Reactivar** lo vuelve a reservar y lo deja **pagado** de una (la plata ya entró); si no, reembolsalo desde Mercado Pago y marcalo como revisado. Criterio exacto: el último estado leído de Mercado Pago es `processed/accredited` y `aplicar_order_mp` registró para esa order un `pago_sin_stock` o `pago_cancelado` (`admin_mp_pago_tardio`).

**Para revisar**: pedidos con señales (muchos pendientes del mismo contacto o de la misma red, alertas de Mercado Pago, reembolsos pendientes). En el detalle se ven las alertas; **Marcar como revisado** (con nota) lo saca de la pestaña y del Resumen; una alerta nueva lo vuelve a poner.

**Notas internas**: un texto por pedido que solo ves vos. Todo cambio queda en el **Historial** del pedido (`order_events`, actor *Vos*) y en `admin_eventos` (quién).

**Comprobantes viejos** (abajo de todo en *Pedidos*): borra para siempre los comprobantes de los pedidos cancelados hace más de 30 días. Con tu sesión solo se pueden borrar de Storage los que la base anotó en `comprobantes_por_borrar`; se confirman recién cuando Storage los borró (o ya no estaban). Si algo falla, quedan anotados y se reintentan la próxima vez.

**Cómo está hecho (pedidos)**: `admin_listar_pedidos`, `admin_pedido`, `admin_comprobante`, `admin_cambiar_estado` (reusa `marcar_pagado`, `liberar_reserva` y `reactivar_pedido` con actor `admin`; idempotente y con el estado que vio la admin para no pisar un cambio concurrente), `admin_nota_pedido`, `admin_marcar_revisado`, `admin_limpiar_comprobantes` y `admin_confirmar_comprobantes_borrados` en [`20261127000003_admin_pedidos.sql`](supabase/migrations/20261127000003_admin_pedidos.sql), llamadas con el JWT de la admin desde formularios a `/api/admin/pedidos/{estado,nota,revisado,limpiar-comprobantes}` (vuelven al pedido con un aviso) y `GET /api/admin/pedidos/comprobante` (firma y redirige). El Supabase local emula las URLs firmadas de Storage (`createSignedUrl(s)`).

### Contenido y configuración (`/admin/contenido`, `/admin/configuracion`)

**Contenido** (en el celular: *Más* → *Contenido*): una tarjeta por sección con cuántos hay. Cada sección es una lista con foto, estado (*Activo* / *Inactivo*, *Programado* / *Vencido* según sus fechas) y botones grandes: **Editar**, **↑ Subir / ↓ Bajar** (el orden en la tienda), **Activar / Desactivar** (deja de verse sin borrarse) y **Borrar** (pide confirmación).

| Sección | Qué tiene |
|---|---|
| Hero y banners | dónde se muestra (portada: el primero activo; banner del inicio; arriba de *Promos*), imagen para computadora (16:9) y para celular (4:5, opcional), título, subtítulo, botón (texto + link), desde/hasta |
| Barra de anuncios | texto (hasta 140), link opcional, desde/hasta |
| Shop the look | foto (4:5), título y las prendas marcadas: elegí el producto y **tocá la foto** donde está (o escribí la posición horizontal/vertical en %: la alternativa con teclado) |
| Grilla de Instagram / Ustedes 🤎 | foto (1:1 / 4:5), link a la publicación / producto que tiene puesto (opcional) |
| Guías de talles | categoría (vale para sus subcategorías), título, **tabla editable** (columnas × filas, hasta 8 × 30) y notas en markdown simple |
| Colecciones y drops | nombre, dirección, descripción, imagen (16:9), fecha de lanzamiento con cuenta regresiva opcional y los productos en orden |
| Conjuntos | nombre, descripción y los productos que lo forman (2 o más) |
| Categorías | nombre, *dentro de* (dos niveles, como el menú), dirección (renombrar no la cambia), activa. **Una categoría con productos no se borra** (se desactiva); tampoco una con subcategorías o que use una promo |
| Productos relacionados | por producto: *Completá el look* y *También te puede gustar* (en orden; si está vacío, la tienda elige de la misma categoría) |
| Cupones | código, tipo (% / monto fijo / envío gratis), valor, compra mínima, usos máximos, desde/hasta, combinable con promos; al editarlo se ven sus **usos** (pagados, esperando el pago y los últimos pedidos). Uno ya usado no se borra: se desactiva |
| Promos 2x y % | tipo (N por $ o %), cantidad y precio o %, a qué productos / categorías / colecciones, desde/hasta, prioridad y si además suma el descuento por transferencia |

Las imágenes se suben como las fotos de productos: el navegador las recorta a la proporción del campo y las comprime a WebP en 480/960/1600 px; el servidor revisa por la cabecera que sean WebP/JPEG con esas medidas y las sube con tu sesión a `contenido/<carpeta>/<uuid>-{480,960,1600}.webp`. Si cambiás o borrás una imagen y ya nadie la usa, se borra de Storage. Los cambios se ven enseguida en desarrollo y en menos de medio minuto en producción (el catálogo se cachea 30 s).

**Configuración** (todo lo operativo, sin tocar código; cada sección tiene su **Guardar** y se guarda entera: si otra pestaña guardó antes, te pide recargar):

- **Pagos y precios**: comisión de Mercado Pago, costo de las cuotas sin interés, IVA sobre las comisiones, cuotas máximas, descuento por transferencia (vacío = automático) y en efectivo (vacío = igual). Muestra **en vivo** el descuento que resulta (`descuentoTransferenciaPct`) y un ejemplo con $ 2.490. *Guardar* cambia las comisiones sin tocar los precios de lista (cambia lo que recibís con transferencia). **Recalcular precios de lista…** (para todos los productos o solo algunas categorías, con sus subcategorías) mantiene el **neto actual** de cada producto (lo que recibís con transferencia con la configuración guardada) y recalcula el precio de lista con las comisiones nuevas (`precioListaDesdeNeto`, hacia arriba a …90): primero una **vista previa** (antes / después / lo que recibís) calculada por la base y, al confirmar, se guardan comisiones y precios juntos **solo si nada cambió desde la vista previa** (`p_esperados`, como el cambio de precio masivo de productos). El tachado se queda; si deja de ser mayor que el precio nuevo, se quita.
- **Datos bancarios** (banco, titular, tipo, número, moneda) y **WhatsApp de la tienda**: el **único** número que usan el botón flotante, el footer, la ficha, el carrito, el checkout, la página del pedido y todos los 429 (`src/config/site.ts` queda solo como respaldo de desarrollo). Se escribe como sea (`099 123 456`, `+598 …`) y se guarda normalizado (`normalizarTelefonoUY`). En producción, sin uno válido la tienda no toma pedidos (503 a propósito).
- **Envíos**: retiro en Salinas (dirección, horarios, habilitado), entrega en Montevideo (precio, días, habilitado), interior por agencia (agencias, paga al recibir o precio fijo), envío gratis desde y con qué envíos se acepta efectivo.
- **Plazos y topes**: horas de reserva (transferencia al pedir y con comprobante, efectivo, Mercado Pago, red compartida, mismo contacto), tope de stock reservado sin pagar (vacío = sin tope, con la explicación del riesgo), aviso de stock bajo, emails por día y email para los avisos.
- **Estado de las integraciones** (solo lectura): si están cargados `MP_ACCESS_TOKEN`, `MP_WEBHOOK_SECRET`, `RESEND_API_KEY`, Turnstile (las de prueba cuentan como *No*), `PEDIDOS_HMAC_SECRET` (32+), `CRON_SECRET` y el WhatsApp: **sí/no, nunca el valor**; las tareas automáticas (`estado_cron()`) y los **últimos cambios del panel** (`admin_eventos`).

**Cómo está hecho (contenido y configuración)**: `admin_contenido`, `admin_contenido_resumen`, `admin_guardar_contenido` (una función interna por sección; el id lo genera el navegador: un reintento edita en vez de duplicar), `admin_mover_contenido`, `admin_activar_contenido`, `admin_borrar_contenido`, `admin_configuracion`, `admin_guardar_configuracion` (por sección, con la versión que vio la admin) y `admin_recalcular_precios` en [`20261127000004_admin_contenido.sql`](supabase/migrations/20261127000004_admin_contenido.sql) (`SECURITY DEFINER`, `es_admin()` o 42501, solo `authenticated`; la cuenta de precios con aritmética decimal exacta, igual a la de TypeScript), llamadas con el JWT de la admin desde `/api/admin/contenido/{guardar,accion,imagen}` y `/api/admin/configuracion/{guardar,recalcular}`. Los campos de cada sección están en [`src/lib/admin/contenido.ts`](src/lib/admin/contenido.ts): de ahí salen el formulario y el Zod del servidor. Todo queda en `admin_eventos`. Los tests e2e de Configuración cambian la configuración global: corren en los proyectos `config-mobile` y `config-desktop`, después de todos los demás.

### Temas de temporada (`/admin/temas`)

En el celular: *Más* → *Temas*. Manual: [`docs/manual-admin.md`](docs/manual-admin.md#7-temas-navidad-san-valentín-y-otras-fechas).

**Los temas:** *Navidad bordó y dorado* (guirnalda de luces), *Navidad rojo con moño* y ramas, *Año Nuevo*, *San Valentín*, *Pascua* y el **diseño normal**. Cada tema cambia la barra de anuncios (el del tema va primero; los de ella se mantienen), la portada (velo sobre **su misma foto**, frase en cursiva, título, texto y botón a `/productos`; *Promos 2x* solo si hay una promo 2x vigente), los dibujos, el adorno y el aro del logo, y los colores de la franja.

**Cuál se ve** (una sola definición, en la base: `tema_vigente_en`):

| Modo (`temas_estado`) | Cómo se llega | Qué se ve |
|---|---|---|
| `auto` (de fábrica) | *Automático según fechas* | el tema cuyas fechas incluyen **hoy en Uruguay** (`America/Montevideo`), los dos días inclusive; ninguno → normal |
| `manual` | *Activar* en un tema | ese tema, sin mirar fechas, hasta que lo cambie |
| `normal` | *Volver al diseño normal* | el normal, **aunque haya una programación vigente** |

No hay fechas cargadas de fábrica. Las fechas van de a dos (desde y hasta) y **dos temas no pueden compartir ni un día**: `admin_fechas_tema` no las guarda y el panel dice con cuál se pisan (y como defensa en profundidad hay un `EXCLUDE` en la tabla). Son fechas concretas: no se repiten solas al año siguiente.

**Textos:** las frases de fábrica, los colores y los dibujos están en [`src/lib/temas/definiciones.ts`](src/lib/temas/definiciones.ts); la base guarda solo lo que ella cambió (*Restaurar las originales* lo borra). Las frases de fábrica no prometen nada: *Hasta N cuotas sin interés* (Navidad bordó) y *Promos 2x para compartir* (San Valentín) se **suman solas** al anuncio según la configuración y las promos vigentes, con una casilla para no sumarlas.

**¿Cuándo se ve?** El tema se carga junto con el catálogo y se cachea igual: en producción un cambio (o el encendido y apagado automático a la medianoche) tarda **hasta 30 segundos** en cada Worker; en desarrollo se ve enseguida. La tienda nunca se rompe por un tema: sin la migración muestra el diseño normal; ante un error o más de 3 s de espera, lo último que leyó ([`cargar.ts`](src/lib/temas/cargar.ts)).

**Cómo está hecho:** los dibujos son SVG estático armado en el servidor ([`decoraciones.ts`](src/lib/temas/decoraciones.ts)): piezas ubicadas en % y patrones que se repiten, así se adaptan a cualquier ancho sin scroll horizontal; sin animaciones, `<style>` ni scripts en línea (los colores van en atributos `style=`, que la CSP ya permite). La foto de la portada se carga igual que siempre (es el LCP). El contraste AA de cada tema se calcula con la foto más desfavorable (toda blanca o toda negra) en [`tests/unit/temas.test.ts`](tests/unit/temas.test.ts). Base: [`20261202000001_temas.sql`](supabase/migrations/20261202000001_temas.sql) (tablas `temas` y `temas_estado` con RLS y sin permisos para nadie por API; `tema_publico()` para la tienda; `admin_temas`, `admin_modo_tema`, `admin_fechas_tema` y `admin_textos_tema` solo `authenticated` + `es_admin()`; cada cambio en `admin_eventos` con entidad `tema`). Para sumar un tema: su definición en el código y una migración nueva que amplíe el `check` de `temas.clave` e inserte su fila.

## Mercado Pago (tarjeta)

Checkout Pro con la **API de Orders** (`POST /v1/orders`, `GET /v1/orders/{id}`), con `fetch` y Web Crypto (sin SDK). Código: [`src/lib/mercadopago/`](src/lib/mercadopago/) (`api.ts` cliente, `firma.ts` firma del webhook, `config.ts` variables, `pago.ts` la lógica) y la migración [`20261117000001_mercadopago.sql`](supabase/migrations/20261117000001_mercadopago.sql).

**Cómo funciona**

1. La clienta elige *Tarjeta con Mercado Pago* (precio de lista: contado o hasta `settings.cuotas_sin_interes_max` cuotas sin interés; **tiene que coincidir con lo configurado en la cuenta de Mercado Pago**). `POST /api/checkout/mercadopago` hace exactamente las mismas validaciones que `/api/checkout` (Zod, Turnstile, rate limits, idempotencia, totales recalculados en el servidor, `crear_pedido` con la reserva) y después crea la order: un solo ítem con el total del pedido (Σ ítems = `total_amount` exacto), `external_reference` = id del pedido, `expiration_time` = la reserva (`settings.horas_reserva_mercadopago`, 2 h de fábrica), sin Abitab / Red Pagos (`not_allowed_types: ["ticket"]`), back URLs a `/pago/resultado?pedido=SG-…` y una `X-Idempotency-Key` derivada (HMAC) de la clave de idempotencia del navegador. Un reintento recibe la **misma** `checkoutUrl`. Si Mercado Pago falla (caído, 401, 409, 429…), el pedido se cancela, la reserva se libera y la clienta ve *"No pudimos conectar con Mercado Pago. Probá de nuevo o pagá con transferencia"*. El carrito **no** se vacía al ir a Mercado Pago (se vacía cuando vuelve con el pago aprobado).
2. **El estado del pago nunca sale del navegador ni del cuerpo del webhook**: el servidor consulta `GET /v1/orders/{id}` y `aplicar_order_mp` (en la base, bajo el lock del pedido) verifica que la order sea de ese pedido, que la moneda sea UYU y que el total, lo pagado y la suma de los pagos acreditados sean el total del pedido. Solo `processed/accredited` es pagado → `marcar_pagado(…, 'mp')` y el email *"Recibimos tu pago"* (una vez). `failed` / `canceled` → se libera la reserva. `processing` / `action_required` → nada. Monto distinto, reembolso, contracargo o una order que no es la del pedido → no se toca el pedido, queda **para revisar**, con la nota en su historial y una **alerta** a `settings.email_avisos_admin`. Es idempotente: cada order + estado se aplica una vez (`mp_events`).
3. **Webhook** `POST /api/webhooks/mercadopago`: verifica la firma (`x-signature` + `x-request-id` + `data.id`, HMAC-SHA256 con `MP_WEBHOOK_SECRET`, comparación en tiempo constante, `ts` con tolerancia de 10 min) → 401; sin `MP_WEBHOOK_SECRET` → 503; si Mercado Pago no responde → 500 (Mercado Pago reintenta); todo lo demás → 200. No depende del `type`/`action` de la notificación.
4. **Página de vuelta** `/pago/resultado`: muestra el estado real (aprobado / en proceso / sin pagar / no se completó) y, si el pedido sigue pendiente, consulta la order en ese momento: **el pago se confirma aunque el webhook no llegue** (por eso se puede probar en local sin URL pública). Solo con la cookie del pedido (`sg_pago_<numero>`, la deja el checkout).
5. **Pagos tardíos / vencidos**: `expirar_reservas` no toca los pedidos de Mercado Pago. Cada 15 min, `POST /api/mercadopago/reconciliar` (Bearer `CRON_SECRET`) consulta los que tienen la reserva vencida hace más de 15 min: los que nadie pagó se cancelan y los pagados se confirman. Si un pago llega después de cancelado, el webhook **reactiva** el pedido (si hay stock) y lo marca pagado; sin stock, queda cancelado con una **alerta URGENTE** para reembolsar. Lo dispara un **Cron Trigger de Cloudflare** del mismo Worker (ver *Publicar → Tareas programadas*); [`.github/workflows/reconciliar-mp.yml`](.github/workflows/reconciliar-mp.yml) queda de **respaldo** (secrets `SITE_URL` y `CRON_SECRET`; GitHub puede atrasar sus cron varias horas). Las dos vías pueden correr a la vez: cada pedido se resuelve una sola vez.

**Variables** (secretos del Worker; nunca en el código):

| Variable | Para qué |
|---|---|
| `MP_ACCESS_TOKEN` | Access token de la aplicación. Sin él, la opción de tarjeta no se ofrece y la API responde 503 |
| `MP_WEBHOOK_SECRET` | "Clave secreta" del webhook (panel → Tus integraciones → tu aplicación → Webhooks). **Obligatoria en producción**: sin ella Mercado Pago no se ofrece |
| `CRON_SECRET` | Bearer de `/api/mercadopago/reconciliar` y `/api/avisos-stock/enviar` (32 caracteres o más). Lo usan los Cron Triggers del Worker; el mismo valor va en el secret de GitHub para los workflows de respaldo |
| `MP_API_URL` | **Solo fuera de producción**: otra base para la API (el MP falso). En producción se ignora |

**Probar con el sandbox real** (la API de Orders **no acepta credenciales de prueba**: responde 401 `invalid_credentials`):

1. En *Tus integraciones* → tu aplicación → *Cuentas de prueba*, creá dos **usuarios de prueba** de Uruguay (vendedor y comprador).
2. Entrá con el **vendedor de prueba** a su panel de desarrolladores, creá una aplicación (Checkout Pro) y copiá sus **credenciales de producción** (`APP_USR-…`): esas van en `MP_ACCESS_TOKEN` del `.env` de desarrollo.
3. `npm run dev:local` (o `npm run dev` contra tu Supabase), comprá con tarjeta y pagá logueado con el **comprador de prueba**. Tarjetas: Mastercard `5031 7557 3453 0604`, Visa `4509 9535 6623 3704`, Visa débito `4410 1036 7243 6886`; CVV `123`, vencimiento `11/30`, CI `12345678`. Titular **APRO** (aprobado), **OTHE** (rechazado) o **CONT** (pendiente).
4. **Sin URL pública** (localhost) el webhook no llega, pero la vuelta a `/pago/resultado` consulta la order y confirma el pago: se prueba todo el flujo menos la notificación. Para el webhook hace falta una URL pública (el deploy de prueba o un túnel) configurada en el panel del vendedor de prueba (evento **Order**) y su clave en `MP_WEBHOOK_SECRET`; el botón *Simular notificación* del panel sirve para verificar la firma.

**Producción** (fase 8): con la cuenta de Mercado Pago **de la dueña** (credenciales de producción de su aplicación), el webhook en el panel apuntando a `https://<dominio>/api/webhooks/mercadopago` con el evento **Order**, `MP_WEBHOOK_SECRET` y `CRON_SECRET` (sin él, los Cron Triggers no reconcilian nada). Las cuotas sin interés de la cuenta tienen que coincidir con `settings.cuotas_sin_interes_max`.

**Tests sin internet**: [`tests/mp/mp-falso.ts`](tests/mp/mp-falso.ts) imita la API de Orders y el checkout (Aprobar / Rechazar / Dejar pendiente, vuelve a las back URLs y manda el webhook firmado). Vitest lo inyecta como `fetch`; Playwright lo levanta en `http://127.0.0.1:54329` (`scripts/mp-falso.ts`) y le pasa a la tienda `MP_API_URL`, un token y un secreto de mentira. Ojo: en `astro dev` el adaptador de Cloudflare (wrangler) **pisa** las variables del proceso con las del `.env`; por eso Playwright corre con `CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV=false` (el `.env` no se carga en los e2e y **ningún test usa el `MP_ACCESS_TOKEN` real**). Para probar en local contra el MP falso: `npx tsx scripts/mp-falso.ts` y, en el `.env`, `MP_API_URL=http://127.0.0.1:54329` y `MP_ACCESS_TOKEN=TEST-mp-falso-token`.

## Textos de la tienda (páginas de contenido y legales)

Las páginas `/sobre-nosotras`, `/contacto`, `/envios`, `/preguntas-frecuentes`, `/cambios-y-devoluciones`, `/terminos-y-condiciones` y `/privacidad` se editan en **`src/content/paginas/<pagina>.md`** (un archivo por página; la ruta es `src/pages/[pagina].astro`). Un archivo nuevo es una página nueva.

- **Frontmatter:** `titulo` (h1 y `<title>`) y `descripcion` (meta description, hasta ~160 caracteres). Opcionales: `acordeon: true` (cada `### ` es una pregunta desplegable, como en la FAQ) y `borrador_legal: true` (aviso "Borrador — revisar con un profesional antes de publicar" arriba).
- **Markdown permitido:** el de `src/lib/markdown.ts` (títulos `## `/`### `, negrita, itálica, listas y links). El HTML se escapa siempre.
- **Valores en vivo:** `{{envio_gratis}}`, `{{retiro_salinas}}`, `{{entrega_montevideo}}`, `{{agencia_interior}}`, `{{cuotas}}`, `{{descuento_transferencia}}`, `{{descuento_efectivo}}` y `{{reserva_*}}` salen de `settings` (panel → Configuración); `{{email}}` y `{{instagram}}`, de `src/config/site.ts` (ver `src/lib/paginas.ts`). Una clave mal escrita hace fallar los tests.
- **Envíos deshabilitados:** no se muestran ni se niegan. En el Markdown, `{{#retiro_salinas}}…{{/retiro_salinas}}` (o cualquier otra clave) deja el bloque, con su título, solo si ese valor no está vacío; también `{{#hay_envios}}`, `{{#sin_envios}}` y `{{#efectivo_cuando}}`. El pie, la ficha, el checkout, las descripciones y los anuncios de respaldo salen de [`src/lib/envios.ts`](src/lib/envios.ts).
- **Datos que faltan:** van como `[COMPLETAR: …]` y las dudas legales como `[VERIFICAR: …]` (lista en `docs/pendientes.md`). Los legales son **borradores**: revisarlos con un profesional antes de publicar.
- **Aviso de privacidad:** `src/components/layout/AvisoPrivacidad.astro` + `src/lib/consentimiento.ts`. Con Meta Pixel o GA4 activados pide consentimiento solo (ver *Calidad → Analítica*).

## Clientas: newsletter, avisos de stock, seguimiento y favoritos (fase 6b)

Código: [`src/lib/clientas/`](src/lib/clientas/) (sin Astro, con tests), [`src/lib/favoritos.ts`](src/lib/favoritos.ts) y la migración [`20261130000001_clientas.sql`](supabase/migrations/20261130000001_clientas.sql). Las tablas `newsletter_subscribers` y `stock_alerts` no las lee ni escribe `anon`: todo pasa por funciones `SECURITY DEFINER` con la service role (el servidor) o `admin_*` con el JWT de la admin.

**Protecciones comunes** (`POST /api/newsletter`, `POST /api/avisos-stock`, `POST /seguimiento`): mismo `Origin`, cuerpo acotado (4 KB), Zod con el email **normalizado** (NFKC, sin espacios, minúsculas; la base compara además sin `+etiqueta` y Gmail sin puntos), rate limit **de la conexión individual** (`LIMITES_IP.newsletter` / `avisosStock` / `seguimiento`, cada 10 min) y **Turnstile si está configurado** (cada formulario con su `action`: `newsletter`, `aviso_stock`, `seguimiento`; el servidor exige esa misma; usa el tope de la conexión y el contador global de siteverify del checkout). El script de Turnstile se carga **recién al empezar a usar** el formulario (newsletter, avisos) o solo en `/seguimiento`. En producción sin Turnstile, estos endpoints responden 503 (falla cerrada, como el checkout).

**Newsletter (doble opt-in, Ley 18.331)**
- **Sin `RESEND_API_KEY` (hoy en producción) se esconden solos** la newsletter (pie y `/newsletter`, que muestra un aviso) y *"Avisame cuando vuelva"*; `POST /api/newsletter` y `/api/avisos-stock` no dan altas (404) y ningún texto promete emails. Los links de confirmación y baja siguen andando. Al cargar la variable reaparece todo ([`emailsConfigurados`](src/lib/email/servidor.ts)). `npm run test:e2e` corre además esa configuración ([`playwright.sin-emails.config.ts`](playwright.sin-emails.config.ts)).
- Formulario en el footer y en `/newsletter` ("Enterate primero de los drops y promos 🤎"): email + **checkbox de consentimiento sin marcar** + link a Privacidad. Con JavaScript va por `fetch`; sin JavaScript, el formulario común vuelve a `/newsletter?r=<código>`.
- La respuesta es **siempre la misma** ("Si el email es correcto, te mandamos un link para confirmar…") y tarda al menos `TIEMPO_MINIMO_ALTA_MS`: no revela si ya estaba suscripta, pendiente o dada de baja.
- Se guarda la **fecha, el origen** (`footer` / `inicio` / `pagina`) **y la versión del texto** del consentimiento (`VERSION_CONSENTIMIENTO` en `src/lib/clientas/comun.ts`: si cambiás el texto del checkbox, cambiá la versión). Queda **pendiente** hasta confirmar.
- Email de confirmación con un **link firmado** (HMAC-SHA256 con una clave derivada de `PEDIDOS_HMAC_SECRET`, sal propia; `?id=<uuid>&v=<vencimiento>&c=<consentimiento>&f=<firma>`, vence a los 7 días; nada personal en la URL; `c` es el `consentimiento_at` que confirma ese link). La página muestra un **botón** "Confirmar mi suscripción" (POST): un antivirus del correo que abre los links no confirma a nadie. Recién ahí queda **activa**.
- **Baja con un clic** en cada email: `/newsletter/baja?id=…&f=…` (no vence, sin login) con el botón "Darme de baja", y las cabeceras `List-Unsubscribe` + `List-Unsubscribe-Post` (RFC 8058) para el botón "Darse de baja" de Gmail / Apple Mail (ese POST no trae `Origin`: lo autoriza la firma). La baja se conserva (para no volver a escribirle), **también si alguien vuelve a anotar el email**: la re-alta registra el consentimiento nuevo y manda otra confirmación (misma respuesta, mismos topes), pero `baja_at`/`baja_origen` quedan hasta que la persona confirme con el link de **esa** re-alta. Un link de confirmación de antes de la baja no la levanta ("Te habías dado de baja").
- **Presupuestos de emails**: por buzón (email normalizado) una confirmación cada 10 min y como mucho 3 cada 24 h; **subtope diario** `settings.max_emails_suscripciones_dia` (30 de fábrica, editable en el panel → Clientas) **dentro de** la cuota diaria de la tienda (`max_emails_dia`): un abuso del formulario nunca deja sin cupo a las confirmaciones de pedidos. Al 80 % de la cuota, la alerta de siempre.
- Limpieza diaria (pg_cron `sheglam-limpiar-clientas`, `limpiar_datos_clientas()`): las suscripciones **sin confirmar** de más de 30 días se borran (las bajas no, aunque tengan una re-alta sin confirmar); los avisos ya mandados o con baja, a los 180 días.
- Para probarlos en desarrollo hay que definir `RESEND_API_KEY` (con `RESEND_API_URL` apuntando al emulador, ver *Emails en desarrollo y e2e*).

**"Avisame cuando vuelva" (avisos de stock)**
- En la ficha, al elegir un talle/color **sin stock** aparece el formulario (email + consentimiento). `POST /api/avisos-stock` → `crear_aviso_stock`: solo variantes agotadas de productos publicados. La respuesta es la misma si se creó, si ya existía o si el buzón llegó a `settings.max_avisos_stock_por_email` (10 de fábrica, editable en Clientas). Solo dice algo distinto si el talle **ya tiene stock** (dato público) o si el producto ya no existe.
- **Encolado**: un trigger en `product_variants` encola los avisos cuando la variante pasa de disponible 0 (o archivada) a disponible > 0, por **cualquier** camino (guardado en el panel, cancelación o vencimiento de una reserva, reactivar una variante).
- **Envío**: `POST /api/avisos-stock/enviar` con `Authorization: Bearer <CRON_SECRET>` (sin `CRON_SECRET` de 32+ → 503; otro Bearer → 401). `reclamar_avisos_stock` toma hasta 50 encolados cuya variante tiene stock **ahora** (si se volvió a agotar, esperan), reserva el email (subtope + cuota) y los marca `notificado_at` en la misma transacción (`FOR UPDATE SKIP LOCKED`): **una sola notificación por alta**. El email lleva el link a la ficha con el talle y el color (`?color=…&talle=…` preelige el talle) y el link de baja (`/avisos-stock/baja?…`: cancela los avisos pendientes de ese buzón). Si Resend falla, el aviso vuelve a la cola (hasta 3 intentos). Lo que no entra en la cuota sale en la próxima corrida.
- **Programado**: Cron Trigger de Cloudflare del mismo Worker, a los minutos 7 y 37 de cada hora (ver *Publicar → Tareas programadas*), con [`.github/workflows/avisos-stock.yml`](.github/workflows/avisos-stock.yml) de **respaldo** (secrets `SITE_URL` y `CRON_SECRET`, los mismos de la reconciliación de Mercado Pago). Cualquier otro cron que haga ese POST también sirve.

**Seguimiento de pedido** (`/seguimiento`: el "Seguí tu pedido" del footer, del email de confirmación, de los emails de estado y de la página del pedido)
- Número (`SG-000123`, `sg-123` o `123`) + email de la compra. Funciona **sin JavaScript** (formulario POST a la misma página; los datos nunca van en la URL). Con Turnstile activo, el widget necesita JavaScript (lo avisa un `<noscript>`).
- Si coinciden (`seguimiento_pedido`, email comparado normalizado): línea de tiempo (recibido → pago confirmado → preparando → enviado / listo para retirar → entregado, o cancelado) con las fechas de `order_events` (solo los cambios de estado, **nunca las notas internas**), agencia y número de seguimiento, prendas y total. **Sin nombre, dirección, teléfono ni email.**
- Si no coinciden: el **mismo mensaje**, el mismo status (200) y el **mismo tiempo** (`TIEMPO_MINIMO_SEGUIMIENTO_MS`) que si el pedido no existe (anti-enumeración: el número es correlativo). Rate limit por conexión.

**Favoritos** (sin cuenta y sin datos personales): corazón en las cards y en la ficha (botón con `aria-pressed`, oculto sin JavaScript), guardado en `localStorage` (`sg-favoritos`: solo uuids de producto saneados, hasta 100, con try/catch), contador en el header (en pantallas medianas y grandes) y `/favoritos`, que trae las cards del **catálogo público** por ids (`/favoritos/tarjetas?ids=…`, un fragmento HTML) y descarta de lo guardado los que ya no existen. Botón "Quitar" en cada una. Es almacenamiento necesario: no requiere banner de cookies.

**Panel → Clientas** (`/admin/clientas`; en el celular, *Más* → *Clientas*): suscriptoras activas / sin confirmar / bajas (lista paginada con *Dar de baja* a pedido de la clienta), **Exportar CSV de activas** (`GET /api/admin/clientas/suscriptoras.csv`: solo admin, `no-store`, UTF-8 con BOM, celdas protegidas contra fórmulas y **el link de baja firmado de cada una** para usarlo si la newsletter se manda desde otra herramienta), avisos de stock por producto y talle (esperando / listos / enviados) y los **topes** (`max_emails_suscripciones_dia`, `max_avisos_stock_por_email`, con la versión de settings como Configuración). Funciones: `admin_clientas`, `admin_listar_suscriptoras`, `admin_exportar_suscriptoras`, `admin_baja_suscriptora` (queda en `admin_eventos`, sin el email) y `admin_guardar_ajustes_clientas`.

**Emails en desarrollo y e2e**: `RESEND_API_URL` (solo fuera de producción; en producción se ignora) apunta el enviador a otra API compatible. Playwright usa el **emulador de Resend** del Supabase local (`POST /resend/emails`, solo con `SUPABASE_LOCAL_TEST=1`): no manda nada, guarda los emails y los tests leen los links en `GET /__test/emails?para=…`.

## Calidad: velocidad, SEO, accesibilidad y analítica (fase 7a)

### Medir la velocidad (Lighthouse)

```bash
npm run lighthouse                  # build de producción + medición mobile
npm run lighthouse -- --corridas=3  # 3 corridas por página, se queda con la mediana
npm run lighthouse -- --sin-build   # reusa el dist/ que dejó la corrida anterior
```

[`scripts/lighthouse.ts`](scripts/lighthouse.ts) levanta el Supabase local (PGlite, puerto 54331), hace `astro build` apuntando a esa base, sirve el build con `astro preview` (workerd, el runtime de Cloudflare Workers; puerto 4331) y mide con el Chromium de Playwright, con la emulación **mobile** por defecto de Lighthouse (Moto G Power, 4G lenta simulada, CPU ×4), la home, `/categoria/calzas` y `/producto/calza-scrunch`. Muestra Performance, Accesibilidad, Buenas prácticas, SEO, LCP, CLS y TBT, y guarda los reportes (HTML para abrir en el navegador y JSON) en `.lighthouse/` (ignorado por git). Termina con error si alguna puntuación queda debajo de 90. Después de medir revisa la **CSP del build de producción** ([`scripts/csp-produccion.ts`](scripts/csp-produccion.ts)): recorre páginas de la tienda (y del panel, si el preview logra entrar: localmente no recibe los secrets del Worker y lo informa como aviso) y termina con error ante cualquier violación o un header de seguridad que falte (ver [Seguridad](#seguridad-csp-headers-y-límites-fase-7b)). Usa sus propios puertos: no choca con `npm run dev:local` ni con los e2e.

**Los números locales son orientativos.** En local no hay CDN ni compresión (Lighthouse avisa del HTML sin comprimir; en Cloudflare sale con Brotli/gzip), la base corre en la misma máquina y el catálogo demo usa **placeholders SVG** livianos (Chrome no los toma como LCP: localmente el LCP es texto; con fotos reales, el LCP de la ficha es la primera foto, que va con `fetchpriority="high"`). En producción medir con [PageSpeed Insights](https://pagespeed.web.dev/) sobre el dominio (suma datos reales de Chrome).

**Últimas puntuaciones** (mobile, local, 2026-11-30; antes → después de la fase 7a):

| Página | Performance | Accesibilidad | Buenas prácticas | SEO | LCP | CLS | TBT |
|---|---|---|---|---|---|---|---|
| `/` | 99 → **100** | 100 → **100** | 100 → **100** | 100 → **100** | 1,6 s → **1,4 s** | 0,001 → **0,001** | 4 ms → **0 ms** |
| `/categoria/calzas` | 94 → **99** | 98 → **100** | 100 → **100** | 100 → **100** | 3,0 s → **2,0 s** | 0,005 → **0** | 85 ms → **71 ms** |
| `/producto/calza-scrunch` | 86 → **100** | 100 → **100** | 100 → **100** | 100 → **100** | 4,1 s → **1,2 s** | 0,003 → **0,003** | 0 ms → **0 ms** |

**Qué se hizo para la velocidad**
- **Carrito diferido:** el drawer (isla React, ~70 KB comprimidos con React) ya no se baja en cada página: [`cargarCarrito.ts`](src/components/carrito/cargarCarrito.ts) lo monta al abrirlo o ante la intención (apuntar o tocar el ícono, elegir talle, un botón de agregar). "Agregar" sigue andando antes de que cargue (el store y el contador son del header, sin React) y el drawer se abre solo al montarse. JavaScript inicial de la ficha: de ~300 KB a ~25 KB (sin comprimir).
- **Fuentes:** solo subsets latinos ([`Fuentes.astro`](src/components/layout/Fuentes.astro)), `font-display: swap` y `preload` de la crítica (DM Sans, la del texto de arriba).
- **Aviso de privacidad sin esperar al JavaScript:** viene en el HTML y un script mínimo en el `<head>` lo oculta antes de pintar si ya se respondió y atiende sus botones (antes aparecía tarde y era el LCP de la ficha).
- **Imágenes:** la del LCP (hero de la home, primeras cards del listado, primera foto de la ficha) con `fetchpriority="high"` y sin lazy; el resto `loading="lazy"`, todas con `srcset`/`sizes` (480/960/1600 WebP) y `width`/`height` (CLS ≈ 0).
- **Caché:** `/_astro/*` sale `immutable` (lo inyecta el adaptador de Cloudflare en `_headers`).

### SEO

- **`/sitemap.xml`** dinámico ([`src/lib/seo/sitemap.ts`](src/lib/seo/sitemap.ts)): home, categorías, colecciones, promo, productos publicados y páginas de contenido. Nada del panel, checkout, pedidos, pagos, seguimiento, favoritos, newsletter ni avisos de stock.
- **`/robots.txt`** bloquea esas rutas privadas y apunta al sitemap. Se genera en el build con **`PUBLIC_SITE_URL`**, igual que los canonical y las URLs del sitemap y de Open Graph: **el build de producción tiene que tener `PUBLIC_SITE_URL` con el dominio real** (si falta, dicen `localhost`).
- **Canonical** sin query (filtros, orden, `?color=`, utm…) salvo la paginación (`?pagina=N`, que también va en el título). Con filtros: `noindex`. También `noindex`: checkout, pedido, pago, seguimiento, favoritos, newsletter, avisos de stock, búsqueda y 404 (el panel ya lo tenía).
- **Open Graph y Twitter** completos en cada página. Ficha: su primera foto (960 px), `og:type=product` con precio y disponibilidad. Home y páginas sin foto propia: [`public/og-default.jpg`](public/og-default.jpg) (1200×630, de la marca). Si cambia la marca: `npx tsx scripts/generar-og.ts` regenera esa imagen y `public/logo-512.png`.
- **JSON-LD** ([`src/lib/seo/jsonld.ts`](src/lib/seo/jsonld.ts)): `Product` con `Offer` (precio de lista, `UYU`, disponibilidad) en la ficha; `Organization` y `WebSite` con `SearchAction` (→ `/buscar?q=`) en la home; `BreadcrumbList` en las migas. En producción, probarlo con la [prueba de resultados enriquecidos](https://search.google.com/test/rich-results) de Google.

### Accesibilidad (WCAG 2.1 AA)

[`tests/e2e/accesibilidad.spec.ts`](tests/e2e/accesibilidad.spec.ts) corre axe (`wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`) en **todas** las páginas públicas y en las principales del panel, en mobile y desktop: falla con cualquier violación seria o crítica, y las moderadas o menores quedan como anotación del test (hoy: ninguna). También prueba con teclado el salto al contenido y el foco visible, el menú, el drawer del carrito, los filtros, la galería y los modales (`<dialog>` con el foco adentro, Escape cierra y el foco vuelve al botón). El contraste de los colores de la marca lo verifica `tests/unit/brand.test.ts`.

### Analítica

| Herramienta | Variable (Worker) | Cookies | Consentimiento |
|---|---|---|---|
| Cloudflare Web Analytics | `PUBLIC_CF_ANALYTICS_TOKEN` | No | No hace falta |
| Meta Pixel | `PUBLIC_META_PIXEL_ID` | Sí (de terceros) | **Sí**: se carga solo después de "Aceptar" |
| Google Analytics 4 | `PUBLIC_GA4_ID` (`G-…`) | Sí (de terceros) | **Sí**: se carga solo después de "Aceptar" |

- Se leen en **runtime** (variables del Worker: `npx wrangler secret put PUBLIC_CF_ANALYTICS_TOKEN`, o en el panel de Cloudflare), sin rebuild. Un valor con formato inválido se ignora (y se avisa en el log).
- **Cloudflare Web Analytics:** Cloudflare → Analytics & Logs → Web Analytics → *Add a site* → copiar el `token` del snippet. Con la variable cargada, el layout de la tienda agrega el beacon (en el panel no).
- **Eventos de e-commerce** ([`src/lib/analitica.ts`](src/lib/analitica.ts)): `ver_producto` (ficha), `agregar_al_carrito` (ficha, conjuntos y looks), `iniciar_checkout` (al entrar al checkout con prendas) y `compra` (confirmación del pedido: transferencia y efectivo al crearlo, Mercado Pago ya pagado; y resultado del pago aprobado; una vez por pedido). Llevan ids, nombres de producto, cantidades y montos en UYU: **nunca datos personales**. Se traducen a los eventos estándar de Meta (`ViewContent`, `AddToCart`, `InitiateCheckout`, `Purchase`) y de GA4 (`view_item`, `add_to_cart`, `begin_checkout`, `purchase`). Hoy no se envían a ningún lado: solo se emiten dentro de la página (`CustomEvent('sheglam:analitica')`).
- **Activar Meta Pixel o GA4 cambia la política de privacidad.** Con alguna de las dos variables, el aviso de privacidad pasa solo a pedir consentimiento ("Aceptar" / "Rechazar", y vuelve a aparecerle a quien solo lo había cerrado), y esas herramientas se cargan únicamente después de "Aceptar". **Antes de activarlas:** actualizar la sección *Cookies* de [`privacidad.md`](src/content/paginas/privacidad.md) (qué herramientas, qué datos, para qué, transferencia de datos a Meta/Google fuera de Uruguay, cómo retirar el consentimiento) y revisarla con el profesional, y ver los pendientes en `docs/pendientes.md`. La CSP suma sola sus dominios cuando la variable está cargada ([Seguridad](#seguridad-csp-headers-y-límites-fase-7b)).

## Seguridad: CSP, headers y límites (fase 7b)

### Content Security Policy

Todas las fuentes están en **un solo lugar**: [`src/lib/seguridad/csp.ts`](src/lib/seguridad/csp.ts). Cómo se arma:

- **Producción** (`astro build`): Astro manda el header `Content-Security-Policy` de cada página (`security.csp` en [`astro.config.mjs`](astro.config.mjs)) con los **hashes** de todo lo que mete en línea (islas, estilos chicos como las `@font-face`) y de nuestros dos en línea: el script del aviso de privacidad (sus 2 variantes) y su `<noscript><style>`. El middleware le suma lo que depende de **variables leídas en runtime** (Supabase, analítica) y `upgrade-insecure-requests` si la request llegó por https ([`headers.ts`](src/lib/seguridad/headers.ts)).
- **Desarrollo** (`astro dev`, también los e2e): Astro no arma la CSP (Vite inyecta scripts y estilos en línea sin hash). El middleware pone una **equivalente**, con `'unsafe-inline'` solo en `script-src`/`style-src` y el websocket del HMR. Todo lo demás es igual a producción, así que los e2e detectan cualquier origen que falte.
- **Respuestas que no son HTML** (JSON, CSV, XML, redirecciones): `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`.

CSP final de una página en **producción** (sin analítica; `<supabase>` = el origen de `PUBLIC_SUPABASE_URL`):

```
default-src 'self'; connect-src 'self' <supabase>; img-src 'self' data: blob: <supabase>; font-src 'self';
frame-src https://challenges.cloudflare.com; form-action 'self'; frame-ancestors 'none'; base-uri 'self';
object-src 'none'; script-src 'self' https://challenges.cloudflare.com 'sha256-…' …; style-src 'self' 'sha256-…' …;
style-src-attr 'unsafe-inline'; upgrade-insecure-requests
```

En **desarrollo**: lo mismo sin hashes, con `script-src … 'unsafe-inline'`, `style-src 'self' 'unsafe-inline'`, `connect-src … ws://localhost:* ws://127.0.0.1:*` y sin `upgrade-insecure-requests` (http).

| Variable (Worker, runtime) | Qué suma a la CSP |
|---|---|
| `PUBLIC_SUPABASE_URL` (build) | su origen en `img-src` (fotos de Storage) y `connect-src` |
| `PUBLIC_CF_ANALYTICS_TOKEN` | `script-src https://static.cloudflareinsights.com`, `connect-src https://cloudflareinsights.com` |
| `PUBLIC_META_PIXEL_ID` | `script-src https://connect.facebook.net`, `connect-src`/`img-src https://www.facebook.com` |
| `PUBLIC_GA4_ID` | `script-src https://www.googletagmanager.com`, `connect-src https://*.google-analytics.com https://*.analytics.google.com https://www.googletagmanager.com`, `img-src https://*.google-analytics.com https://www.googletagmanager.com` (sin Google Signals) |
| *(siempre)* Turnstile | `script-src` y `frame-src https://challenges.cloudflare.com` en todo el sitio (checkout, footer, avisos, seguimiento) |

**Decisiones**
- **`style-src`**: los `<style>` y las hojas de estilo van **estrictos** (`'self'` + hashes). Solo los **atributos** `style=` se permiten, con `style-src-attr 'unsafe-inline'` (no en `style-src`): llevan valores de la base (el color de cada swatch, la posición de los puntos del look, la barra del envío gratis) que no se pueden hashear de antemano. Un atributo `style` inyectado no puede leer la página (no tiene selectores ni `@import`) y sus `url()` siguen limitadas por `img-src`.
- **Hashes y no nonces**: las páginas no necesitan reescribirse por request; un hash cambia solo en el build si cambia el contenido. **Si se agrega un `<script is:inline>` o un `<style>` en línea a mano**, hay que sumar su contenido a `contenidosEnLinea()` en `csp.ts` (Astro hashea solo lo suyo); un script externo, su origen. Los `<script type="application/ld+json">`/`application/json` son datos: la CSP no los mira.
- **Zod sin `eval`**: Zod 4 prueba `new Function("")` para compilar sus esquemas y esa prueba cuenta como violación aunque falle en silencio. Una integración en `astro.config.mjs` pone `z.config({ jitless: true })` antes de hidratar las islas (checkout y panel).
- **Mercado Pago no necesita estar en la CSP**: el checkout hace `location.assign(checkoutUrl)` y `/pago/resultado` tiene links; son navegaciones, que `form-action` y `connect-src` no miran. Todos los `<form>` del sitio van a `'self'`.
- **No se usan** `'strict-dynamic'` (no hace falta: todos los scripts son propios o de orígenes fijos), Trusted Types (favoritos y el listado insertan HTML del propio servidor) ni `report-uri` (no hay dónde juntarlos; en Cloudflare, *Page Shield* puede hacerlo si el plan lo tiene).
- **Funciones de Cloudflare que inyectan scripts en línea** (fase 8): **Rocket Loader apagado**; *Bot Fight Mode / JavaScript detections* insertan un script en línea que esta CSP bloquea (si se activan, revisar la consola); *Email Address Obfuscation* usa un script de `/cdn-cgi/` (mismo origen: anda); Web Analytics: usar la variable `PUBLIC_CF_ANALYTICS_TOKEN` y **no** la inyección automática del panel (la inyectada no se permite sin la variable).
- **Después del deploy**: abrir la consola del navegador en la home, una ficha, el checkout y el panel y buscar *"Refused to"*; [securityheaders.com](https://securityheaders.com) o el Mozilla Observatory sobre el dominio.

**Cómo se prueba**: [`tests/unit/csp.test.ts`](tests/unit/csp.test.ts) (la CSP según las variables activas, por entorno, y el header final con el serializador real de Astro); [`tests/e2e/csp.spec.ts`](tests/e2e/csp.spec.ts) recorre en mobile y desktop la home, un listado, la búsqueda, la ficha (favorito y carrito), favoritos, el checkout con transferencia, la página del pedido, el seguimiento, `/pago/resultado`, las páginas de contenido, la newsletter, el 404 y el panel (login, resumen, producto nuevo con subida de foto, productos, pedidos, clientas, contenido, configuración) y **falla con cualquier violación** (`securitypolicyviolation` o "Refused to" en la consola) o un header que falte; y `npm run lighthouse` hace lo mismo sobre el **build de producción** (con los hashes) en [`scripts/csp-produccion.ts`](scripts/csp-produccion.ts).

### Headers

| Header | Valor | Dónde |
|---|---|---|
| `Content-Security-Policy` | ver arriba | todas las respuestas del Worker |
| `Strict-Transport-Security` | `max-age=63072000; includeSubDomains` | solo por https (producción) |
| `X-Content-Type-Options` | `nosniff` | Worker y estáticos |
| `X-Frame-Options` | `DENY` (lo mismo que `frame-ancestors 'none'`, para navegadores viejos) | Worker |
| `Referrer-Policy` | `strict-origin-when-cross-origin`; `same-origin` en el pedido, `/pago/resultado`, `/seguimiento` y los links de la newsletter y los avisos (el panel, por `<meta>`) | Worker y estáticos |
| `Permissions-Policy` | `camera=(), microphone=(), geolocation=(), payment=()` (Mercado Pago es una redirección, no la Payment Request API; Turnstile no usa ninguna) | Worker |
| `Cross-Origin-Opener-Policy` | `same-origin` (nada usa `window.opener`; WhatsApp va con `noopener`) | Worker |
| `Cross-Origin-Resource-Policy` | `same-origin` | Worker y `/_astro/*` (las imágenes de `public/` no: las piden redes sociales y buscadores) |

Los del Worker los pone [`src/lib/seguridad/headers.ts`](src/lib/seguridad/headers.ts) desde el middleware (una página puede traer su propio `Referrer-Policy`). Los **archivos estáticos** (`public/`, `/_astro/*`) Cloudflare los sirve sin pasar por el Worker: los suyos están en [`public/_headers`](public/_headers) (el adaptador le suma la caché `immutable` de `/_astro/*`).

**HSTS y `preload`**: sale sin `preload` a propósito. Entrar a la lista de precarga de los navegadores obliga a **todos los subdominios, para siempre**, a tener https, y salir tarda meses: es una decisión del dominio. Cuando el dominio esté estable (fase 8 en adelante, con todos los subdominios en https): agregar `; preload` a `HSTS` en `headers.ts`, deployar y pedirlo en [hstspreload.org](https://hstspreload.org). Alternativa: activar HSTS en Cloudflare (SSL/TLS → Edge Certificates); usar **uno de los dos**, no ambos (saldría repetido).

### Rate limiting: aplicación y WAF

Límites de la **aplicación** (por conexión individual, IPv6 /64 o IPv4 /32, cada 10 min salvo que se diga; valores en [`limites.ts`](src/lib/checkout/limites.ts)):

| Endpoint | Límite de la aplicación | Además |
|---|---|---|
| `POST /api/checkout`, `POST /api/checkout/mercadopago` | `turnstile` 30 (/64) · 40 (/32) antes de siteverify; `checkout` 20 /64 · 150 /56 · 300 /48 · 30 /32 · 300 /24; cupones fallidos 10 | Turnstile, idempotencia, topes de pendientes por red, siteverify global (alerta) |
| `POST /api/cupones/validar` | `cupon` 20 /64 · 100 /56 · 300 /48 · 20 /32 · 300 /24 | 500 fallidos por hora en toda la tienda |
| `POST /pedido/<n>/comprobante` · `/sesion` · `/cancelar` | `comprobante` 10 · `sesion` 20 · `cancelar` 10 | token del pedido; 3 comprobantes por pedido |
| `POST /api/newsletter` · `/api/avisos-stock` · `/seguimiento` | `newsletter` 10 /64 · 20 /32 · `avisosStock` 20 · 30 · `seguimiento` 10 · 20 | Turnstile; topes por buzón; seguimiento con número **y** email y tiempo constante |
| `/newsletter/confirmar`, `/newsletter/baja`, `/avisos-stock/baja` | `enlacesClientas` 20 /64 · 30 /32 | link firmado |
| `POST /admin/login` · `/admin/recuperar` · `/admin/recuperar/nueva` | `adminLogin` 10 · `adminRecuperar` 5 por hora · `adminNuevaContrasena` 10 | límites propios de Supabase Auth |
| `GET /pago/resultado` | 1 consulta a Mercado Pago cada 5 s por pedido | solo con la cookie del pedido |
| `GET /pedido/<n>` | — | token de 256 bits (no se puede adivinar) |
| `POST /api/webhooks/mercadopago` | — (**no limitar**: Mercado Pago reintenta) | firma HMAC; idempotente |
| `/api/mercadopago/reconciliar`, `/api/avisos-stock/enviar` | — | `CRON_SECRET`; tope por corrida |
| `/api/admin/**` | — | sesión de admin y mismo `Origin` |
| `POST /api/carrito`, `/favoritos/tarjetas`, `/buscar`, `/buscar/sugerencias` | — | solo leen el catálogo público (con caché) |

**Regla recomendada en el WAF de Cloudflare** (fase 8; Security → WAF → *Rate limiting rules*). Con el plan Free hay **una** regla (por IP, período de 10 s y bloqueo de 10 s: verificar en el panel lo que permite el plan), así que va una sola para todas las escrituras sensibles:

```
(http.request.method eq "POST" and (
  http.request.uri.path in {"/api/checkout" "/api/checkout/mercadopago" "/api/cupones/validar"
    "/api/newsletter" "/api/avisos-stock" "/seguimiento" "/admin/login" "/admin/recuperar"
    "/admin/recuperar/nueva" "/newsletter/confirmar" "/newsletter/baja" "/avisos-stock/baja"}
  or starts_with(http.request.uri.path, "/pedido/")))
```

- **Free**: 10 solicitudes cada 10 s por IP → *Block* 10 s. Si el plan no deja filtrar por método, la misma regla solo con las rutas (los GET de esas páginas son pocos por visita).
- **Pro o más**: 20 solicitudes por minuto por IP → *Managed Challenge* (o *Block* 10 min); y una segunda regla para `GET /pago/resultado` (30 por minuto → *Managed Challenge*).
- **Afuera de la regla**: `/api/webhooks/mercadopago` y los crons (`/api/mercadopago/reconciliar`, `/api/avisos-stock/enviar`).
- Los umbrales dejan margen para varias clientas detrás del mismo CGNAT: los límites finos son los de la aplicación. Ante un ataque, *Under Attack Mode* (ver [Pedidos](#cloudflare-turnstile--obligatorio-en-producción)).

## Tests

| Comando | Qué corre |
|---|---|
| `npm test` | Unit (Vitest) + base de datos y RLS (PGlite, con las migraciones reales). Exige 100% de cobertura en `src/lib/precios` |
| `npm run test:e2e` | Playwright en mobile y desktop + accesibilidad con axe, contra el Supabase local (con su emulador de Resend) y el Mercado Pago falso (compras de punta a punta con transferencia y con tarjeta; panel de la admin; newsletter, avisos de stock, seguimiento y favoritos; temas de temporada; CSP sin violaciones y headers de seguridad). Los que cambian la configuración o el tema de toda la tienda corren al final (proyectos `config-*` y `temas-*`). Antes: los puertos 4321, 54321 y 54329 libres |
| `npm run test:all` | Lint + tipos + todo lo anterior (lo mismo que corre el CI) |
| `npm run lighthouse` | Lighthouse mobile contra un build de producción local (ver *Calidad*) y la CSP de ese build (ver *Seguridad*). No corre en el CI |

## Marca

Los colores, tipografías y radios se definen **solo** en [`src/config/brand.ts`](src/config/brand.ts).
Después de cambiarlos: `npm run brand` (regenera `src/styles/theme.css`). Un test avisa si quedaron desincronizados y otro verifica el contraste WCAG AA de los pares de colores que usa el sitio.

## Publicar (producción)

**Dónde vive:**
- **Tienda:** Cloudflare Worker `tienda` → https://tienda.sheglam-uy.workers.dev (plan free; subdominio de cuenta `sheglam-uy`).
- **Base:** Supabase, proyecto `sheglam-tienda` (ref `yrzxfchwqenyicneomqi`, región São Paulo `sa-east-1`, plan free). Claves nuevas: `sb_publishable_…` (pública) y `sb_secret_…` (service role).

**Publicar cambios del código** (una vez por computadora: `npx wrangler login`):

```bash
npm run publicar   # build con los valores públicos de scripts/publicar.ts + wrangler deploy
```

Publicá siempre con ese comando: un build sin `PUBLIC_SITE_URL` sirve la web, pero las tareas programadas se niegan a correr (mandarían emails con links a `localhost`).

**Tareas programadas (Cron Triggers de Cloudflare)**, en el mismo Worker, sin secretos nuevos:

| Cron (UTC) | Tarea | Endpoint |
|---|---|---|
| `*/15 * * * *` | Reconciliar Mercado Pago | `POST /api/mercadopago/reconciliar` |
| `7,37 * * * *` | Avisos de stock | `POST /api/avisos-stock/enviar` |

- La entrada del Worker es [`src/worker.ts`](src/worker.ts) (`main` en `wrangler.jsonc`): `fetch` es el handler del adaptador de Astro sin cambios, y `scheduled` ([`src/lib/cron/programado.ts`](src/lib/cron/programado.ts)) llama al endpoint **por ese mismo handler, sin salir a la red**, con `Authorization: Bearer <CRON_SECRET>` y el origen `PUBLIC_SITE_URL` del build (el de los links de los emails).
- Los textos de `triggers.crons` y de `programado.ts` tienen que coincidir (un test los compara). Son **dos triggers** a propósito: cada tarea es una invocación aparte, con su propio cupo del plan free (10 ms de CPU y 50 subrequests por invocación; 5 triggers por cuenta), y el fallo de una no frena la otra.
- **Dónde mirar:** dashboard de Cloudflare → Workers → `tienda` → *Settings → Trigger Events* (últimas corridas) y *Logs*. Cada corrida deja `cron <tarea>: status 200 {contadores}`. Si algo falla (sin `CRON_SECRET`, otro status, o contadores `errores` / `fallidos` distintos de 0) sale como **error**; si no se pudo hacer la tarea, además la invocación queda como fallida. Nunca se loguea el secreto ni datos de clientas.
- Después de un deploy que cambie los triggers, Cloudflare puede tardar hasta 15 min en aplicarlos.
- **Probar en local** (`CRON_SECRET` de 32+ en el `.env`, y `npm run dev:local` corriendo): `curl "http://localhost:4321/cdn-cgi/local/scheduled?cron=*%2F15+*+*+*+*&format=json"` (para los avisos, `cron=7,37+*+*+*+*`). Esa ruta existe solo en local. Los e2e la usan en `tests/e2e/cron.spec.ts`.

**Cambios en la base** (migraciones nuevas en `supabase/migrations/`; una vez: `npx supabase@2 login` y `npx supabase@2 link --project-ref yrzxfchwqenyicneomqi`):

```bash
npx supabase@2 db push --linked --dry-run   # qué se aplicaría
npx supabase@2 db push --linked             # aplicar (nunca corre seed.sql)
npx supabase@2 db query --linked -f archivo.sql   # SQL suelto (en Windows, siempre con -f: los saltos de línea en el argumento se rompen)
```

Las migraciones programan solas pg_cron (expirar reservas, limpiar rate limits y datos de clientas); el Resumen del panel dice "Tareas automáticas: funcionando". En producción se cargaron solo las categorías y guías de talles del seed (no los productos de ejemplo).

**Secrets del Worker** (`npx wrangler secret put NOMBRE` pide el valor sin mostrarlo; `npx wrangler secret list` muestra los nombres):

| Secret | Qué es | Estado |
|---|---|---|
| `SUPABASE_SERVICE_ROLE_KEY` | Secret key de Supabase (`sb_secret_…`) | cargado |
| `PEDIDOS_HMAC_SECRET` | 32 bytes al azar (firma de links de pedidos y newsletter) | cargado |
| `CRON_SECRET` | 32 bytes al azar (Cron Triggers); **el mismo** en GitHub (workflows de respaldo) | cargado |
| `PUBLIC_TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` | Widget de Turnstile "SHE GLAM tienda" (hostname de la tienda) | cargados |
| `MP_ACCESS_TOKEN` / `MP_WEBHOOK_SECRET` | Mercado Pago de **producción** (cuenta de la dueña) | pendiente |
| `RESEND_API_KEY` | Mails a clientas (necesita dominio verificado) | pendiente |
| `PUBLIC_CF_ANALYTICS_TOKEN` | Cloudflare Web Analytics | opcional |

Rotar `PEDIDOS_HMAC_SECRET` invalida los links de pedidos y de newsletter ya enviados.

**Secrets de GitHub** (Settings → Secrets → Actions): `PUBLIC_SUPABASE_URL`, `PUBLIC_SUPABASE_ANON_KEY`, `SITE_URL`, `CRON_SECRET` (cargados); `SUPABASE_DB_URL` y `BACKUP_PASSPHRASE` para el backup (ver *GitHub Actions*).

**Supabase Auth (hecho):** registro público apagado, Site URL y Redirect URL `/admin/recuperar/nueva`, plantilla *Reset Password* con `token_hash` (ver *Panel de administración*).

**Agregar una admin:** Supabase → Authentication → Users → *Create new user* (Auto Confirm), y después:

```bash
npx supabase@2 db query --linked "insert into public.profiles (id, rol) select id, 'admin' from auth.users where email = 'EMAIL' on conflict (id) do update set rol = 'admin'"
```

**Al pasar al dominio propio:** cambiar `PUBLIC_SITE_URL` en `scripts/publicar.ts` (también es el origen de los links que mandan las tareas programadas), el hostname de Turnstile, Site URL/Redirect URL de Supabase y el secret `SITE_URL` de GitHub; después `"workers_dev": false, "preview_urls": false` en `wrangler.jsonc` (ver `docs/pendientes.md`).

## GitHub Actions

- **CI** (`ci.yml`): lint + typecheck + tests en cada push.
- **Keep-alive** (`keep-alive.yml`): consulta liviana a Supabase cada 3 días. Secrets: `PUBLIC_SUPABASE_URL`, `PUBLIC_SUPABASE_ANON_KEY`.
- **Reconciliar Mercado Pago** (`reconciliar-mp.yml`): **respaldo** del Cron Trigger de Cloudflare (ver *Publicar → Tareas programadas*), `POST /api/mercadopago/reconciliar`. Pide cada 15 min, pero GitHub puede demorarlo varias horas. Secrets: `SITE_URL`, `CRON_SECRET` (ver *Mercado Pago*).
- **Avisos de stock** (`avisos-stock.yml`): **respaldo** del Cron Trigger, `POST /api/avisos-stock/enviar`. Mismos secrets; sin ninguno de los dos no hace nada, con uno solo falla; no imprime la respuesta y corre con `permissions: {}` (ver *Clientas*).
- **Backup** (`backup.yml`): `pg_dump` semanal (lunes) de los esquemas `public` y `auth`, cifrado con GPG, guardado 90 días como artifact; falla en rojo (y GitHub avisa por mail) si no conecta o el dump sale vacío. Secrets: `SUPABASE_DB_URL` (cargarlo con `npm run configurar-backup`: pide la contraseña de la base sin mostrarla y arma la URL del *Session pooler* codificada) y `BACKUP_PASSPHRASE` (frase guardada fuera de GitHub: sin ella no se puede abrir). **El repo tiene que ser privado.** Restaurar: bajar el artifact, descifrarlo con `gpg -d` y `pg_restore --no-owner`. **No incluye Storage** (fotos y comprobantes).
