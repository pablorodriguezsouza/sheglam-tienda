# Manual del panel de SHE GLAM 🤎

Esta es la guía para manejar tu tienda desde el celular. Está pensada para leerla una vez con calma y volver cuando tengas una duda.

Las capturas son de una tienda de prueba: los productos, los pedidos y las clientas son inventados.

**Índice**

1. [Entrar al panel](#1-entrar-al-panel)
2. [Cargar un producto](#2-cargar-un-producto)
3. [Pedidos por transferencia](#3-pedidos-por-transferencia)
4. [Pedidos con Mercado Pago](#4-pedidos-con-mercado-pago)
5. [Cambiar el banner de la portada](#5-cambiar-el-banner-de-la-portada)
6. [Configuración: horas de reserva y otros datos](#6-configuración-horas-de-reserva-y-otros-datos)
7. [Temas: Navidad, San Valentín y otras fechas](#7-temas-navidad-san-valentín-y-otras-fechas)
8. [Si algo no anda](#8-si-algo-no-anda)

---

## 1. Entrar al panel

1. En el navegador del celular, entrá a la dirección de la tienda y agregale **/admin** al final (por ejemplo `tutienda.com/admin`).
2. Escribí tu email y tu contraseña, y tocá **Entrar**.

<img src="img/manual/01-entrar.png" alt="Pantalla para entrar al panel, con email y contraseña" width="300">

La sesión queda guardada: la próxima vez entrás directo. Te conviene agregar la página a la pantalla de inicio del celular, así la abrís como si fuera una app.

Abajo de todo tenés siempre cuatro botones: **Resumen**, **Pedidos**, **Productos** y **Más**. En _Más_ están Clientas, Contenido, Temas, Configuración, _Ver la tienda_ y **Cerrar sesión**.

<img src="img/manual/02-resumen.png" alt="Resumen con las ventas de hoy, la semana y el mes" width="300"> <img src="img/manual/04-mas.png" alt="Menú Más con Clientas, Contenido, Temas, Configuración, Ver la tienda y Cerrar sesión" width="300">

### ¿Te olvidaste la contraseña?

1. En la pantalla de entrar, tocá **¿Olvidaste tu contraseña?**
2. Escribí tu email y tocá el botón. Te llega un email con un link.
3. Abrí el link y elegí una contraseña nueva (de 12 letras o más). Al guardarla, entrás al panel.

<img src="img/manual/03-recuperar.png" alt="Pantalla para pedir el link de una contraseña nueva" width="300">

Tené en cuenta:

- El link sirve **una sola vez** y vence **a la hora**. Si venció, pedí otro.
- Si no te llega, mirá en _Spam_ o _Promociones_.
- Al cambiar la contraseña se cierra la sesión en tus otros dispositivos (la compu, otro celular). Volvé a entrar con la nueva.
- Si probás muchas veces seguidas, te pide que esperes un rato. Es una protección, no un error.

---

## 2. Cargar un producto

Andá a **Productos** → **Nuevo producto**.

<img src="img/manual/05-productos.png" alt="Lista de productos con foto, estado, precios y stock" width="300">

El formulario tiene cinco partes, una abajo de la otra. Mientras cargás, todo se va guardando en el celular: si se te cierra la página, cuando volvés te ofrece **Recuperar cambios**. Igual, en la tienda no aparece nada hasta que tocás **Publicar**.

### Datos

- **Nombre**: como lo van a ver las clientas.
- **Categoría**: dónde aparece en el menú de la tienda.
- **Descripción**: podés poner palabras en **negrita** escribiéndolas entre dos asteriscos (`**así**`). Tocá _Ver cómo queda_ para ver el resultado.
- **Composición** y **Cuidados**: opcionales.
- **Modelo** (con frunce, sin frunce, tiro alto, con soporte): marcá los que correspondan. Son los filtros que usan las clientas en la tienda.
- **Destacado** y **Nuevo**: lo resaltan en la tienda. Los marcados como **Nuevo** salen primero en la fila **Lo nuevo** del inicio y en la página **Nuevo**. Si hay menos de 8 con stock, la tienda completa sola con lo último que publicaste.

<img src="img/manual/06-producto-datos.png" alt="Parte Datos del formulario de producto" width="300">

### Precio: precio de lista y precio con transferencia

En la tienda cada prenda tiene **dos precios**:

- **Precio de lista**: es lo que paga la clienta **con tarjeta** (Mercado Pago), en un pago o en cuotas sin interés.
- **Precio con transferencia o efectivo**: es el precio de lista **con un descuento**. Ese descuento existe porque con transferencia no le pagás comisión a Mercado Pago.

El porcentaje de descuento sale de **Configuración** (ver la [sección 6](#6-configuración-horas-de-reserva-y-otros-datos)). Si ahí no escribiste un descuento a mano, se calcula solo con lo que te cobra Mercado Pago, redondeado hacia abajo. En las capturas es **10 %**.

Tenés dos formas de cargar el precio. Elegí la que te resulte más cómoda:

**a) Cargo el precio de lista.** Escribís el precio con tarjeta y el panel te muestra cuánto queda con transferencia.
Ejemplo: escribís `2490` → con tarjeta $ 2.490 (6 cuotas de $ 415) y con transferencia **$ 2.241**.

<img src="img/manual/07-producto-precio.png" alt="Precio de lista 2490: con transferencia 2241, 10 % menos" width="300">

**b) Cargo lo que quiero cobrar (neto).** Escribís lo que querés recibir con transferencia y el panel calcula el precio de lista. Lo redondea **hacia arriba** para que termine en **90**, así que con transferencia vas a cobrar eso o un poquito más.
Ejemplo: querés cobrar `2000` → precio de lista **$ 2.290** y con transferencia **$ 2.061**.

<img src="img/manual/08-producto-precio-neto.png" alt="Lo que querés cobrar 2000: precio de lista 2290 y con transferencia 2061" width="300">

En los dos casos ves **los dos precios lado a lado** antes de guardar: fijate que te cierren. Lo que queda guardado es siempre el precio de lista; el precio con transferencia se calcula solo.

- Escribí solo números enteros, sin centavos (`2490` o `2.490`).
- **Precio anterior, tachado** (opcional): para mostrar una rebaja. Tiene que ser más alto que el precio de lista.

### Fotos

1. Tocá **Elegir fotos** (de la galería) o **Sacar una foto** (con la cámara). Podés elegir varias juntas.
2. El panel las recorta y las achica solo. Esperá a que aparezcan en la lista.
3. En cada foto completá **Describí la foto**: una descripción corta de lo que se ve (por ejemplo _Top negro de frente_). Es obligatorio: lo usan las personas que navegan con lector de pantalla y también ayuda a que Google encuentre la tienda.
4. Si la foto es de un color en especial, elegilo en **Color**. Si no, dejá _Todos los colores_.
5. La **primera foto es la principal** (la que se ve en la tienda). Ordenalas con las flechas ↑ ↓.

<img src="img/manual/09-producto-fotos.png" alt="Parte Fotos con una foto cargada y su descripción" width="300">

> Ojo: la ✕ de una foto la **borra en el momento**, aunque después no guardes el producto. Antes te pide confirmación y te lo recuerda.

Usá fotos grandes y nítidas. Si una es muy chica, el panel te avisa que en la tienda se puede ver borrosa.

### Talles, colores y stock

1. Tocá los **talles** que tenés (XS a XXL). Si usás otros (36, 38, Único…), escribilos en _Otro talle_ y tocá **Agregar talle**.
2. Escribí el nombre de cada **color** (por ejemplo _Negro_), elegí el tono en el cuadradito y tocá **Agregar color**.
3. Aparece una cajita por color con un lugar para cada talle: escribí **cuántas prendas tenés** de cada combinación.

<img src="img/manual/10-producto-talles.png" alt="Talles S y M, color Negro, con stock 3 y 5" width="300">

El stock que cargás es **lo que tenés físicamente**, contando lo que está apartado para pedidos sin pagar. Cuando editás un producto que ya tiene pedidos, ves cuántas están reservadas y cuántas quedan disponibles. No te deja bajar el stock por debajo de lo reservado.

### Publicar

Más abajo ves **Así se ve en la tienda**, la tarjeta del producto como la van a ver las clientas. Cuando esté todo bien:

- **Publicar**: aparece en la tienda. Para publicar hace falta al menos una foto y al menos un talle con su color.
- **Guardar borrador**: queda guardado pero no se ve en la tienda.

<img src="img/manual/11-producto-publicar.png" alt="Vista previa de la tarjeta y los botones Publicar y Guardar borrador" width="300"> <img src="img/manual/12-producto-publicado.png" alt="Producto publicado con el aviso Guardado y publicado" width="300">

Ya publicado, el título de arriba pasa a ser el nombre del producto y los botones cambian a **Guardar cambios**, **Pasar a borrador** (lo saca de la tienda) y **Más acciones**, que abre **Duplicar** (copia para cargar uno parecido; la copia arranca con stock 0) y **Archivar** (lo saca de la tienda; los pedidos que ya lo tienen no cambian).

Los cambios pueden tardar **hasta medio minuto** en verse en la tienda. Es normal.

**Truco**: desde la lista de **Productos** podés marcar varios y cambiarles el precio todos juntos (por ejemplo `10` para subir un 10 %). Antes de aplicar, te muestra cómo quedan los precios nuevos.

---

## 3. Pedidos por transferencia

### Cómo funciona la reserva

Cuando una clienta hace un pedido por transferencia, las prendas quedan **apartadas** para ella durante un tiempo (con la configuración de fábrica):

- **12 horas** para transferir y subir el comprobante.
- Cuando sube el comprobante, la reserva **se extiende a 48 horas** desde ese momento, así tenés tiempo de revisar el banco.

Si se termina ese tiempo y no marcaste el pago, el pedido **se cancela solo** y las prendas vuelven a estar a la venta. Las horas se cambian en Configuración (ver la [sección 6](#6-configuración-horas-de-reserva-y-otros-datos)).

### Paso a paso

**1. Buscá el pedido.** En **Pedidos**, la pestaña **Pendientes de pago** muestra los que esperan el pago. Cada tarjeta dice el número, el nombre, el total, hasta cuándo está reservado y si la clienta ya subió el comprobante (**Con comprobante**). Si en Configuración cargaste un email para los avisos, también te llega un email cada vez que alguien sube un comprobante.

<img src="img/manual/13-pedidos.png" alt="Pestaña Pendientes de pago con un pedido con comprobante" width="300">

**2. Abrí el pedido.** Arriba ves el estado, el total y **cuánto falta para que venza la reserva**. Más abajo, los datos de la clienta, el envío y las prendas.

<img src="img/manual/14-pedido-detalle.png" alt="Detalle del pedido con la reserva y los botones de Qué hacer" width="300">

**3. Revisá el comprobante.** En la parte **Comprobantes**, tocá **Ver comprobante**: se abre en otra pestaña. Si la clienta lo cambió, el último dice _el último_. Si te lo mandó por WhatsApp, no hace falta que lo suba.

<img src="img/manual/15-pedido-comprobante.png" alt="Parte Comprobantes con el botón Ver comprobante" width="300">

> **Importante: fijate en la app del banco que la plata haya entrado.** El comprobante es una imagen y se puede inventar. Lo que vale es el banco.

**4. Marcá el pago.** Tocá **Marcar como pagado**. Si querés, escribí una nota (por ejemplo _Lo vi en el banco_) y confirmá con **Sí, ya lo cobré**. El pedido pasa a **Para preparar** y las prendas se descuentan del stock. Si lo tocás dos veces sin querer, no pasa nada.

<img src="img/manual/16-pedido-marcar-pagado.png" alt="Confirmación Marcar como pagado con una nota" width="300"> <img src="img/manual/17-pedido-pagado.png" alt="Pedido pagado con el aviso de confirmación" width="300">

**5. Seguí el pedido hasta el final.** En el mismo pedido, los botones te llevan por cada paso: **Preparando** → **Enviado** (podés cargar el número de seguimiento de la agencia) o **Listo para retirar** (si lo retira en Salinas) → **Entregado**.

En cada paso:

- **Avisar por WhatsApp** abre WhatsApp con el mensaje para la clienta ya escrito. Lo revisás y lo mandás vos. En un pedido que se canceló solo o que canceló la clienta no aparece, porque no hay nada que avisarle.
- **Imprimir remito** saca una hoja con los datos de envío y las prendas, sin precios, para pegar en el paquete.

### Si vence la reserva

Si la clienta no pagó a tiempo, el pedido queda **Cancelado** y las prendas vuelven a la venta. No hace falta que hagas nada. En **Qué hacer** vas a ver por qué se canceló y cuándo.

Si después te paga igual (por ejemplo, transfirió tarde), abrí el pedido y tocá **Reactivar**. Si todavía hay stock, el pedido vuelve a _Pendiente de pago_ con un plazo nuevo y ahí lo marcás como pagado. Si alguna prenda ya se vendió, te dice cuál falta y no cambia nada: en ese caso coordiná con la clienta (otra prenda o devolverle la plata).

<img src="img/manual/18-pedido-vencido.png" alt="Pedido cancelado porque venció la reserva, con el botón Reactivar" width="300">

### Cancelar un pedido

**Cancelar** devuelve las prendas al stock. Si el pedido ya estaba pagado, te pide el motivo y te recuerda que **la plata no se devuelve sola**: la transferís vos. El pedido queda en **Para revisar** hasta que lo marques como revisado. Un pedido enviado o entregado no se puede cancelar.

### Pestaña "Para revisar"

Junta los pedidos que conviene mirar con más cuidado: muchos pedidos sin pagar de la misma persona, avisos de Mercado Pago o devoluciones pendientes. Abrí el pedido, leé el aviso y, cuando esté resuelto, tocá **Marcar como revisado**.

---

## 4. Pedidos con Mercado Pago

Los pagos con tarjeta **se marcan solos**: cuando Mercado Pago confirma el pago, el pedido aparece directamente en **Para preparar**. No tenés que tocar _Marcar como pagado_. A partir de ahí seguís igual que con transferencia: Preparando → Enviado → Entregado.

<img src="img/manual/19-pedido-mercadopago.png" alt="Pedido de Mercado Pago ya pagado, con el botón Preparando" width="300">

Si la clienta no termina de pagar, la reserva dura **2 horas** y después el pedido se cancela solo.

Si un pedido de Mercado Pago aparece en **Para revisar** (por ejemplo, pagó cuando el pedido ya estaba cancelado), el aviso te dice qué pasó. Si tenés las prendas, **Reactivar** lo deja pagado de una. Si no, devolvele la plata desde Mercado Pago y marcalo como revisado.

---

## 5. Cambiar el banner de la portada

El banner de la portada es la foto grande que se ve arriba de todo al entrar a la tienda.

1. Tocá **Más** → **Contenido** → **Portada y banners**.
2. En el banner que dice **Portada**, tocá **Editar**.

<img src="img/manual/21-banners.png" alt="Lista Portada y banners con el banner de la portada" width="300">

3. Tocá **Cambiar imagen** en **Imagen para computadora** y elegí la foto nueva. Conviene que sea **horizontal**.
4. Si querés, subí también una **Imagen para celular**, vertical. Si no subís una, en el celular se usa la de computadora recortada.
5. Cambiá el **Título**, el **Subtítulo** y el botón si hace falta. El **Texto del botón** y el **Link del botón** van juntos: completá los dos o dejá los dos vacíos. El link es una página de la tienda, por ejemplo `/categoria/conjuntos`.
6. Tocá **Guardar**.

<img src="img/manual/22-banner-editar.png" alt="Formulario para editar el banner de la portada" width="300">

Para dejar un banner preparado para una fecha (por ejemplo, un drop), completá **Desde** y **Hasta**: se muestra solo entre esas fechas.

> **El orden** (el panel también te lo recuerda arriba de la lista): en la portada se muestra **el primero activo de la lista**. Un banner nuevo creado con **Nuevo banner** queda **primero**, así que se ve enseguida. Para volver a mostrar uno anterior, subilo con **↑ Subir** o tocá **Desactivar** en los de arriba.

> Con un [tema](#7-temas-navidad-san-valentín-y-otras-fechas) puesto, se usa **la foto** de tu banner pero las frases y el botón son los del tema.

En **Contenido** también están la barra de anuncios de arriba, las colecciones, los cupones, las promos y las guías de talles. Funcionan todos igual: **Editar**, **Subir / Bajar**, **Activar / Desactivar** y **Borrar**.

<img src="img/manual/20-contenido.png" alt="Pantalla Contenido con todas las secciones" width="300">

---

## 6. Configuración: horas de reserva y otros datos

Andá a **Más** → **Configuración**. Está dividida en partes y **cada una tiene su botón Guardar**. Guardá antes de pasar a la siguiente.

### Plazos y topes

Acá cambiás cuántas horas se guardan las prendas de un pedido sin pagar:

- **Transferencia, al hacer el pedido**: lo que tiene la clienta para transferir y subir el comprobante (12 h de fábrica).
- **Transferencia, con comprobante**: hasta cuándo se extiende cuando sube el comprobante (48 h).
- **Efectivo** (72 h) y **Mercado Pago** (2 h).
- Las dos últimas son reservas más cortas para casos raros (muchos pedidos sin pagar de la misma persona o la misma conexión). Esos pedidos entran igual, pero marcados _para revisar_.

Todas van de 1 a 168 horas (una semana). El cambio vale de acá en adelante: los pedidos que ya tienen su vencimiento calculado lo mantienen.

<img src="img/manual/23-config-plazos.jpg" alt="Plazos y topes con las horas de reserva" width="300">

En la misma parte, más abajo:

- **Aviso de stock bajo**: con cuántas prendas o menos un talle aparece como _Stock bajo_ en el Resumen.
- **Email para los avisos**: a dónde te llega el aviso de cada comprobante subido y de las alertas. Si lo dejás vacío, no te llega nada por email.
- **Tope de stock reservado sin pagar**: dejalo **vacío** salvo que notes que alguien hace pedidos que no paga para "agotar" un talle. Ahí abajo está explicado.

### Pagos y precios

Acá van la comisión de Mercado Pago, el costo de las cuotas y la cantidad de cuotas sin interés (**tienen que coincidir con lo que tenés en tu cuenta de Mercado Pago**). Con eso se calcula el descuento por transferencia. También podés escribir el descuento a mano.

<img src="img/manual/24-config-pagos.jpg" alt="Pagos y precios con las comisiones y el descuento resultante" width="300">

Hay dos botones distintos:

- **Guardar**: cambia las comisiones y **deja los precios de lista como están**. Cambia el precio con transferencia y, por lo tanto, lo que recibís.
- **Recalcular precios de lista…**: mantiene **lo que recibís** con transferencia y ajusta los precios de lista a las comisiones nuevas. Antes de confirmar te muestra producto por producto cómo queda.

Si Mercado Pago te sube la comisión y querés seguir cobrando lo mismo, usá **Recalcular**.

### Otras partes

- **Datos bancarios**: los ve la clienta cuando elige transferencia. Revisalos bien.
- **WhatsApp de la tienda**: el número que usa toda la tienda. Escribilo como quieras (`099 123 456`). También es el del bloque **¿No sabés qué talle sos?** del inicio (sin un número cargado, ese bloque no aparece).
- **Envíos**: retiro en Salinas, entrega en Montevideo, agencias del interior y desde qué monto el envío es gratis.

La franja que está debajo de la foto del inicio (**envío gratis**, **cuotas sin interés**, **descuento por transferencia** y **retiro en Salinas**) se arma sola con lo que cargás acá. Si algo no aplica (por ejemplo, no hay retiro), no se muestra. El envío gratis aparece solo si cargaste el monto y tenés algún envío con precio (entrega en Montevideo o agencia a precio fijo).

---

## 7. Temas: Navidad, San Valentín y otras fechas

Los temas visten la tienda para fechas especiales. Andá a **Más** → **Temas**.

Un tema cambia:

- el **anuncio** de la barra de arriba (el del tema sale primero y los tuyos siguen);
- la **portada**: tu misma foto con un color encima, dibujos y frases nuevas (el botón lleva a todos los productos);
- un **adorno en el logo** (gorro, corazón, orejas…);
- los **colores de la franja** de abajo de la foto.

Tus productos, precios y promos no cambian. Hay estos temas: **Navidad bordó y dorado** (con luces), **Navidad rojo con moño**, **Año Nuevo**, **San Valentín** y **Pascua**. De cada uno ves una muestra chiquita antes de ponerlo.

<img src="img/manual/25-temas.png" alt="Pantalla Temas: qué se ve ahora en la tienda y cómo funciona" width="300"> <img src="img/manual/26-tema-tarjeta.png" alt="Un tema con su muestra, el botón Activar y las fechas" width="300">

Arriba de todo, **En la tienda ahora** te dice qué están viendo las clientas y por qué.

### Ponerlo ya

Tocá **Activar** en el tema que quieras. Listo. Queda puesto **hasta que lo cambies**, aunque haya fechas cargadas.

### Sacarlo

Tocá **Volver al diseño normal** (arriba de todo). La tienda vuelve como siempre y **ningún tema se prende solo**, aunque tenga fechas para hoy.

### Que se prenda y se apague solo

1. En el tema, completá **Desde** y **Hasta** y tocá **Guardar fechas**. Los dos días cuentan: si ponés del 8 al 25, el 25 todavía se ve.
2. Arriba de todo tiene que decir **Automático según fechas**. Si dice _Activado a mano_ o _Diseño normal fijo_, tocá el botón **Automático según fechas**.

A tener en cuenta:

- **Dos temas no pueden tener días en común.** Si se pisan, no se guardan y te dice con cuál.
- Las fechas son para esa vez: **para el año que viene hay que cargarlas de nuevo**.
- Para borrarlas, tocá **Quitar fechas**.

### Cambiar las frases

1. En el tema, tocá **Cambiar las frases**.
2. Escribí lo que quieras en cada renglón y tocá **Guardar frases**. Si dejás un renglón vacío, vuelve la frase original.
3. Para volver a todas las originales, tocá **Restaurar las originales**.

En Navidad bordó se suman solas las **cuotas sin interés** y en San Valentín las **promos 2x** (solo si tenés una activa). Salen de tu configuración, así nunca quedan viejas: **no hace falta que las escribas**. Si no querés que aparezcan, destildá la casilla.

Cualquier cambio tarda **menos de medio minuto** en verse en la tienda.

---

## 8. Si algo no anda

- **Un cartel rojo en el Resumen que dice "Las tareas automáticas no están funcionando"**: las reservas vencidas no se están liberando solas. No es algo que puedas arreglar desde el panel: avisale a quien te armó la tienda. Si te pide más datos, tocá **Detalle técnico** en el mismo cartel y mandale una captura.
- **"Probá de nuevo en un rato"** o un error al guardar: esperá un minuto y volvé a intentar. Si sigue, sacale una captura y mandala.
- **Algo que guardaste no aparece en la tienda**: esperá medio minuto y recargá.
- **En Temas dice que falta actualizar la base de datos**: la tienda sigue andando con el diseño normal. Avisale a quien te armó la tienda.
- **Te pide que recargues la página en Configuración**: es porque guardaste lo mismo desde otra pestaña o dispositivo. Recargá y volvé a hacer el cambio.
