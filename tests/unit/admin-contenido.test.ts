/**
 * Fase 5d (lo puro): recalcular precios de lista manteniendo el neto, WhatsApp único de la tienda, campos y
 * Zod del contenido, Zod de la configuración, estado de las integraciones (sin valores) e imágenes en otras
 * proporciones.
 */
import { describe, expect, it } from 'vitest';
import {
  SECCIONES,
  SECCIONES_CONTENIDO,
  avisoDeErrorContenido,
  esImagenContenido,
  esLinkValido,
  esquemaSeccion,
  estadoVigencia,
  fechaLocalAIso,
  isoAFechaLocal,
  validarGuardarContenido,
} from '../../src/lib/admin/contenido';
import { configPreciosDe, estadoIntegraciones, validarGuardarConfiguracion } from '../../src/lib/admin/configuracion';
import { altoPara, recorte45, recorteProporcion, validarArchivoSubido } from '../../src/lib/admin/imagenes';
import { avisoDe } from '../../src/lib/admin/formularios';
import { aplicarDescuento, descuentoTransferenciaPct, precioListaDesdeNeto } from '../../src/lib/precios/calcularPrecios';
import { recalcularPrecioLista, vistaPreviaRecalcular } from '../../src/lib/precios/recalcular';
import type { ConfigPrecios } from '../../src/lib/precios/tipos';
import { WHATSAPP_PLACEHOLDER, errorWhatsappTienda, esWhatsappValido, numeroWhatsappTienda, urlWhatsApp } from '../../src/lib/whatsapp';

const ACTUAL: ConfigPrecios = {
  mp_comision_pct: 5.99,
  mp_cuotas_sin_interes_pct: 2.49,
  iva_pct: 22,
  cuotas_sin_interes_max: 6,
  descuento_transferencia_pct_override: null,
  descuento_efectivo_pct: null,
};
const NUEVA: ConfigPrecios = { ...ACTUAL, mp_comision_pct: 9.5 }; // (9,5 + 2,49) × 1,22 = 14,62 → 14 %
const ID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('recalcular precios de lista (manteniendo el neto)', () => {
  it('neto = precio con transferencia actual; lista nueva = precioListaDesdeNeto con la config nueva', () => {
    expect(descuentoTransferenciaPct(ACTUAL)).toBe(10);
    expect(descuentoTransferenciaPct(NUEVA)).toBe(14);
    const r = recalcularPrecioLista(2490, ACTUAL, NUEVA);
    expect(r.neto).toBe(aplicarDescuento(2490, 10)); // 2241
    expect(r).toEqual({ neto: 2241, despues: precioListaDesdeNeto(2241, NUEVA) });
    expect(r.despues).toBe(2690); // techo(2241 / 0,86) = 2606 → …90 = 2690
    // Con la nueva, lo que se recibe con transferencia no baja del neto.
    expect(aplicarDescuento(r.despues, 14)).toBeGreaterThanOrEqual(2241);
    // Misma config: un precio terminado en 90 queda igual.
    expect(recalcularPrecioLista(2490, ACTUAL, ACTUAL).despues).toBe(2490);
    // Override: se usa tal cual (con decimales).
    expect(recalcularPrecioLista(1000, ACTUAL, { ...ACTUAL, descuento_transferencia_pct_override: 12.5 })).toEqual({ neto: 900, despues: 1090 });
    // Nunca un neto de 0.
    expect(recalcularPrecioLista(1, { ...ACTUAL, descuento_transferencia_pct_override: 49 }, ACTUAL).neto).toBe(1);
  });

  it('vista previa: antes/después, tachado (se queda o se quita) y cuántos cambian', () => {
    const v = vistaPreviaRecalcular(
      [
        { id: ID(1), nombre: 'Calza', precio_lista: 2490, precio_anterior: null }, // cambia
        { id: ID(2), nombre: 'Top', precio_lista: 2690, precio_anterior: 2600 }, // 2690 → 2690 con ACTUAL→ACTUAL? no: ver abajo
        { id: ID(3), nombre: 'Short', precio_lista: 1490, precio_anterior: 3000 }, // tachado se queda
      ],
      ACTUAL,
      NUEVA,
    );
    expect(v.pctActual).toBe(10);
    expect(v.pctNuevo).toBe(14);
    expect(v.filas.map((f) => [f.antes, f.despues, f.precio_anterior_despues, f.cambia])).toEqual([
      [2490, 2690, null, true],
      [2690, 2890, null, true],
      [1490, 1590, 3000, true],
    ]);
    expect(v.cambian).toBe(3);

    // Sin cambios de config: nada cambia… salvo un tachado que ya no es mayor (se quita).
    const igual = vistaPreviaRecalcular(
      [
        { id: ID(4), nombre: 'A', precio_lista: 2490, precio_anterior: null },
        { id: ID(5), nombre: 'B', precio_lista: 2490, precio_anterior: 2490 + 100 },
        { id: ID(6), nombre: 'C', precio_lista: 2500, precio_anterior: 2550 }, // 2500 → 2590: el tachado 2550 se quita
      ],
      ACTUAL,
      ACTUAL,
    );
    expect(igual.filas.map((f) => [f.despues, f.precio_anterior_despues, f.cambia])).toEqual([
      [2490, null, false],
      [2490, 2590, false],
      [2590, null, true],
    ]);
    expect(igual.cambian).toBe(1);
  });
});

describe('WhatsApp único de la tienda (settings.whatsapp; site.ts solo de respaldo en desarrollo)', () => {
  it('válido = uruguayo normalizado y no el de ejemplo', () => {
    expect(esWhatsappValido('59899123456')).toBe(true);
    expect(esWhatsappValido('59824001234')).toBe(true);
    for (const malo of [WHATSAPP_PLACEHOLDER, '099123456', '+59899123456', '5989912345', '', null, undefined]) expect(esWhatsappValido(malo), String(malo)).toBe(false);
  });

  it('se usa el de settings; si no sirve: en desarrollo el respaldo, en producción ninguno', () => {
    const respaldo = '59800000000';
    expect(numeroWhatsappTienda({ settings: '59899123456', produccion: true, respaldo })).toBe('59899123456');
    expect(numeroWhatsappTienda({ settings: '59899123456', produccion: false, respaldo })).toBe('59899123456');
    expect(numeroWhatsappTienda({ settings: WHATSAPP_PLACEHOLDER, produccion: false, respaldo })).toBe(respaldo);
    expect(numeroWhatsappTienda({ settings: null, produccion: false, respaldo })).toBe(respaldo);
    expect(numeroWhatsappTienda({ settings: WHATSAPP_PLACEHOLDER, produccion: true, respaldo })).toBeNull();
    expect(numeroWhatsappTienda({ settings: null, produccion: true, respaldo })).toBeNull();
  });

  it('link con o sin mensaje; la guarda de producción mira el número ya resuelto', () => {
    expect(urlWhatsApp('59899123456')).toBe('https://wa.me/59899123456');
    expect(urlWhatsApp('59899123456', '¡Hola! ¿Hay talle M?')).toBe('https://wa.me/59899123456?text=%C2%A1Hola!%20%C2%BFHay%20talle%20M%3F');
    expect(errorWhatsappTienda({ produccion: true, whatsapp: null })).toMatch(/Configuración/);
    expect(errorWhatsappTienda({ produccion: true, whatsapp: '59899123456' })).toBeNull();
    expect(errorWhatsappTienda({ produccion: false, whatsapp: null })).toBeNull();
  });

  it('la configuración normaliza lo que escribe la dueña y rechaza lo que no es un celular uruguayo', () => {
    const version = '2026-11-27T10:00:00.123456+00:00';
    expect(validarGuardarConfiguracion({ seccion: 'whatsapp', valores: { whatsapp: '099 123 456' }, version })).toEqual({
      ok: true,
      seccion: 'whatsapp',
      valores: { whatsapp: '59899123456' },
      version,
    });
    expect(validarGuardarConfiguracion({ seccion: 'whatsapp', valores: { whatsapp: '+598 99 123 456' }, version })).toMatchObject({ ok: true, valores: { whatsapp: '59899123456' } });
    expect(validarGuardarConfiguracion({ seccion: 'whatsapp', valores: { whatsapp: '0000' }, version })).toEqual({ ok: false, mensaje: expect.stringMatching(/celular uruguayo/) });
  });
});

describe('contenido: campos y Zod generado', () => {
  const datosValidos: Record<string, Record<string, unknown>> = {
    banners: { id: ID(1), ubicacion: 'hero', imagen_desktop: `banners/${ID(9)}`, imagen_mobile: null, titulo: 'Verano', cta_texto: 'Ver', cta_url: '/promo', desde: null, hasta: null, activo: true },
    anuncios: { id: ID(1), texto: 'Envíos gratis 🚚', url: 'https://sheglam.uy/envios', desde: '2026-12-01T03:00:00.000Z', hasta: '2026-12-31T03:00:00.000Z', activo: true },
    looks: { id: ID(1), imagen_path: '/placeholders/look-1.svg', titulo: null, hotspots: [{ product_id: ID(2), x_pct: 50, y_pct: 30.5 }], activo: true },
    instagram: { id: ID(1), imagen_path: `instagram/${ID(9)}`, url: null, activo: false },
    ustedes: { id: ID(1), imagen_path: `ustedes/${ID(9)}`, product_id: null, activo: true },
    guias: { id: ID(1), category_id: ID(3), titulo: 'Guía', tabla: { columnas: ['Talle', 'Cintura'], filas: [['S', '60']] }, notas_md: '**Ojo**' },
    colecciones: { id: ID(1), nombre: 'Drop', slug: '', descripcion: null, imagen_path: null, lanzamiento_at: null, mostrar_cuenta_regresiva: false, productos: [ID(2)], activo: true },
    conjuntos: { id: ID(1), nombre: 'Conjunto', slug: 'conjunto-x', descripcion: '', productos: [ID(2), ID(3)], activo: true },
    categorias: { id: ID(1), nombre: 'Bodies', parent_id: null, slug: '', descripcion: null, activo: true },
    relacionados: { product_id: ID(1), completa_el_look: [ID(2)], tambien_te_puede_gustar: [] },
    cupones: { id: ID(1), codigo: 'VERANO10', tipo: 'porcentaje', valor: 10, minimo_compra: null, usos_max: 50, desde: null, hasta: null, combinable_con_promos: false, activo: true },
    promos: { id: ID(1), nombre: '2x', tipo: 'n_por_precio', cantidad: 2, precio: 1250, porcentaje: null, productos: [], categorias: [ID(3)], colecciones: [], prioridad: 1, aplica_descuento_metodo: true, desde: null, hasta: null, activo: true },
  };

  it('cada sección tiene campos y acepta datos válidos', () => {
    for (const s of SECCIONES_CONTENIDO) {
      expect(SECCIONES[s].campos.length, s).toBeGreaterThan(0);
      const r = validarGuardarContenido({ seccion: s, datos: datosValidos[s] });
      expect(r, s).toMatchObject({ ok: true, seccion: s });
    }
  });

  it('rechaza con mensajes claros', () => {
    const mal = (seccion: string, datos: Record<string, unknown>) => validarGuardarContenido({ seccion, datos });
    expect(mal('anuncios', { ...datosValidos['anuncios'], texto: '  ' })).toEqual({ ok: false, mensaje: 'Completá «Texto».' });
    expect(mal('anuncios', { ...datosValidos['anuncios'], texto: 'x'.repeat(141) })).toEqual({ ok: false, mensaje: '«Texto» puede tener hasta 140 caracteres.' });
    expect(mal('anuncios', { ...datosValidos['anuncios'], url: '//otro-sitio.com' })).toMatchObject({ ok: false, mensaje: expect.stringMatching(/empiece con \//) });
    expect(mal('anuncios', { ...datosValidos['anuncios'], desde: '2027-01-01T00:00:00.000Z' })).toEqual({ ok: false, mensaje: 'La fecha «Hasta» tiene que ser posterior a «Desde».' });
    expect(mal('anuncios', { ...datosValidos['anuncios'], desde: 'mañana' })).toEqual({ ok: false, mensaje: '«Desde» no es una fecha válida.' });
    expect(mal('banners', { ...datosValidos['banners'], imagen_desktop: 'https://otro.com/x.webp' })).toMatchObject({ ok: false, mensaje: expect.stringMatching(/volvé a subir/) });
    expect(mal('banners', { ...datosValidos['banners'], imagen_desktop: null })).toMatchObject({ ok: false });
    expect(mal('looks', { ...datosValidos['looks'], hotspots: [{ product_id: ID(2), x_pct: 120, y_pct: 0 }] })).toMatchObject({ ok: false });
    expect(mal('guias', { ...datosValidos['guias'], tabla: { columnas: [], filas: [] } })).toEqual({ ok: false, mensaje: 'La tabla necesita al menos una columna.' });
    expect(mal('promos', { ...datosValidos['promos'], porcentaje: 10.555 })).toMatchObject({ ok: false, mensaje: expect.stringMatching(/2 decimales/) });
    expect(mal('relacionados', { completa_el_look: [] })).toEqual({ ok: false, mensaje: 'Elegí «Producto».' });
    expect(mal('banners', { ...datosValidos['banners'], id: undefined })).toEqual({ ok: false, mensaje: 'No pudimos leer los datos. Recargá la página.' });
    expect(validarGuardarContenido({ seccion: 'otra', datos: {} })).toEqual({ ok: false, mensaje: 'No pudimos leer los datos. Recargá la página.' });
    // El valor del cupón: un solo campo con el rango de los dos tipos (la base valida el que corresponde).
    expect(esquemaSeccion('cupones').safeParse({ ...datosValidos['cupones'], valor: 500 }).success).toBe(true);
  });

  it('imágenes y links que se aceptan', () => {
    expect(esImagenContenido(`banners/${ID(1)}`)).toBe(true);
    expect(esImagenContenido('/placeholders/hero-desktop.svg')).toBe(true);
    for (const malo of [`otra/${ID(1)}`, '//evil.com/x.svg', '/a/../b', 'https://x.com/a.webp', '']) expect(esImagenContenido(malo), malo).toBe(false);
    expect(esLinkValido('/categoria/tops?orden=nuevos')).toBe(true);
    expect(esLinkValido('https://www.instagram.com/p/abc/')).toBe(true);
    for (const malo of ['//evil.com', 'javascript:alert(1)', 'http://x.com', '/a b', 'tops']) expect(esLinkValido(malo), malo).toBe(false);
  });

  it('vigencia, fechas locales y avisos de error', () => {
    const ahora = new Date('2026-11-27T12:00:00Z');
    expect(estadoVigencia(null, null, ahora)).toBe('siempre');
    expect(estadoVigencia('2026-11-01T00:00:00Z', null, ahora)).toBe('vigente');
    expect(estadoVigencia('2026-12-01T00:00:00Z', null, ahora)).toBe('programado');
    expect(estadoVigencia(null, '2026-11-27T12:00:00Z', ahora)).toBe('vencido');
    const iso = fechaLocalAIso('2026-12-24T20:30');
    expect(iso).toMatch(/^2026-12-2\dT\d{2}:30:00\.000Z$/);
    expect(isoAFechaLocal(iso)).toBe('2026-12-24T20:30');
    expect(fechaLocalAIso('')).toBeNull();
    expect(fechaLocalAIso('nada')).toBeNull();
    expect(isoAFechaLocal(null)).toBe('');
    expect(isoAFechaLocal('nada')).toBe('');
    expect(avisoDeErrorContenido('No se puede borrar: tiene 3 producto(s). Pasalos…')).toBe('contenido-con-productos');
    expect(avisoDeErrorContenido('No se puede borrar: tiene subcategorías.')).toBe('contenido-con-hijas');
    expect(avisoDeErrorContenido('No se puede borrar: una promo se aplica a esta colección.')).toBe('contenido-en-promo');
    expect(avisoDeErrorContenido('Este cupón ya se usó en pedidos')).toBe('cupon-usado');
    expect(avisoDeErrorContenido('Eso ya no existe. Recargá la página.')).toBe('contenido-no-existe');
    expect(avisoDeErrorContenido('otra cosa')).toBe('contenido-error');
    for (const codigo of ['contenido-guardado', 'contenido-con-productos', 'cupon-usado', 'config-guardada', 'precios-recalculados']) expect(avisoDe(codigo), codigo).toBeDefined();
  });
});

describe('configuración: Zod de cada sección', () => {
  const version = '2026-11-27T10:00:00+00:00';
  const pagos = { mp_comision_pct: 5.99, mp_cuotas_sin_interes_pct: 2.49, iva_pct: 22, cuotas_sin_interes_max: 6, descuento_transferencia_pct_override: null, descuento_efectivo_pct: null };
  it('pagos: rangos, 2 decimales, cuotas y descuento resultante < 50 %', () => {
    expect(validarGuardarConfiguracion({ seccion: 'pagos', valores: pagos, version })).toMatchObject({ ok: true });
    expect(validarGuardarConfiguracion({ seccion: 'pagos', valores: { ...pagos, mp_comision_pct: 5.999 }, version })).toMatchObject({ ok: false, mensaje: expect.stringMatching(/2 decimales/) });
    expect(validarGuardarConfiguracion({ seccion: 'pagos', valores: { ...pagos, cuotas_sin_interes_max: 4 }, version })).toMatchObject({ ok: false, mensaje: expect.stringMatching(/1, 3, 6, 9 o 12/) });
    expect(validarGuardarConfiguracion({ seccion: 'pagos', valores: { ...pagos, mp_comision_pct: 40 }, version })).toMatchObject({ ok: false, mensaje: expect.stringMatching(/50 %/) });
    expect(validarGuardarConfiguracion({ seccion: 'pagos', valores: { ...pagos, iva_pct: null }, version })).toMatchObject({ ok: false, mensaje: expect.stringMatching(/IVA/) });
    expect(configPreciosDe({ ...pagos })).toEqual(pagos);
  });
  it('banco, envíos y plazos', () => {
    const banco = { banco: 'BROU', titular: 'Ana', tipo_cuenta: 'Caja de ahorro', numero: '001-234567-8', moneda: 'UYU' };
    expect(validarGuardarConfiguracion({ seccion: 'banco', valores: banco, version })).toMatchObject({ ok: true });
    expect(validarGuardarConfiguracion({ seccion: 'banco', valores: { ...banco, numero: 'abc' }, version })).toMatchObject({ ok: false });
    const envios = {
      retiro_salinas: { habilitado: true, direccion: 'Calle 1', horarios: '10 a 18' },
      entrega_montevideo: { habilitado: false, precio: 250, dias: '' },
      agencia_interior: { habilitado: true, modo: 'paga_al_recibir', agencias: ['DAC'], precio: null },
      envio_gratis_umbral: null,
      efectivo_metodos_envio: ['retiro_salinas'],
    };
    expect(validarGuardarConfiguracion({ seccion: 'envios', valores: envios, version })).toMatchObject({ ok: true });
    const ninguno = { ...envios, retiro_salinas: { ...envios.retiro_salinas, habilitado: false }, agencia_interior: { ...envios.agencia_interior, habilitado: false } };
    expect(validarGuardarConfiguracion({ seccion: 'envios', valores: ninguno, version })).toEqual({ ok: false, mensaje: 'Dejá al menos una forma de envío habilitada.' });
    expect(validarGuardarConfiguracion({ seccion: 'envios', valores: { ...envios, agencia_interior: { ...envios.agencia_interior, modo: 'precio_fijo' } }, version })).toMatchObject({ ok: false, mensaje: expect.stringMatching(/precio fijo/) });
    expect(validarGuardarConfiguracion({ seccion: 'envios', valores: { ...envios, agencia_interior: { ...envios.agencia_interior, agencias: [] } }, version })).toMatchObject({ ok: false, mensaje: expect.stringMatching(/al menos una agencia/) });
    const plazos = {
      horas_reserva_transferencia_inicial: 12,
      horas_reserva_con_comprobante: 48,
      horas_reserva_efectivo: 72,
      horas_reserva_mercadopago: 2,
      horas_reserva_red_compartida: 6,
      horas_reserva_revisar_contacto: 12,
      tope_reserva_pendientes_pct: null,
      stock_bajo_umbral: 3,
      max_emails_dia: 90,
      email_avisos_admin: ' Duena@Tienda.UY ',
    };
    expect(validarGuardarConfiguracion({ seccion: 'plazos', valores: plazos, version })).toMatchObject({ ok: true, valores: { email_avisos_admin: 'duena@tienda.uy', tope_reserva_pendientes_pct: null } });
    expect(validarGuardarConfiguracion({ seccion: 'plazos', valores: { ...plazos, email_avisos_admin: '' }, version })).toMatchObject({ ok: true, valores: { email_avisos_admin: null } });
    expect(validarGuardarConfiguracion({ seccion: 'plazos', valores: { ...plazos, horas_reserva_efectivo: 200 }, version })).toMatchObject({ ok: false, mensaje: expect.stringMatching(/168/) });
    expect(validarGuardarConfiguracion({ seccion: 'plazos', valores: { ...plazos, tope_reserva_pendientes_pct: 0 }, version })).toMatchObject({ ok: false });
    expect(validarGuardarConfiguracion({ seccion: 'plazos', valores: plazos, version: 'x' })).toMatchObject({ ok: false });
  });
});

describe('estado de las integraciones', () => {
  it('solo sí/no y textos fijos: nunca el valor de una clave', () => {
    const env = {
      MP_ACCESS_TOKEN: 'APP_USR-secreto-123',
      MP_WEBHOOK_SECRET: '',
      RESEND_API_KEY: 're_secreto',
      PUBLIC_TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
      TURNSTILE_SECRET_KEY: '1x0000000000000000000000000000000AA',
      PEDIDOS_HMAC_SECRET: 'corto',
      CRON_SECRET: undefined,
    };
    const estado = estadoIntegraciones(env);
    expect(estado.map((i) => i.configurada)).toEqual([true, false, true, false, false, false]);
    expect(estado[3]?.detalle).toMatch(/PRUEBA/);
    const texto = JSON.stringify(estado);
    for (const valor of ['APP_USR-secreto-123', 're_secreto', '1x00000000000000000000AA', 'corto']) expect(texto).not.toContain(valor);
    expect(estadoIntegraciones({ PUBLIC_TURNSTILE_SITE_KEY: '0x4AAAA', TURNSTILE_SECRET_KEY: '0x4BBBB', PEDIDOS_HMAC_SECRET: 'x'.repeat(32), CRON_SECRET: 's' }).map((i) => i.configurada)).toEqual([
      false,
      false,
      false,
      true,
      true,
      true,
    ]);
  });
});

describe('imágenes del contenido en otras proporciones', () => {
  it('recorte y alto por proporción (4:5 igual que antes)', () => {
    expect(recorteProporcion(1000, 1000, { ancho: 4, alto: 5 })).toEqual(recorte45(1000, 1000));
    expect(recorteProporcion(2000, 2000, { ancho: 16, alto: 9 })).toEqual({ x: 0, y: 437, ancho: 2000, alto: 1125 });
    expect(recorteProporcion(4000, 1000, { ancho: 16, alto: 9 })).toEqual({ x: 1111, y: 0, ancho: 1778, alto: 1000 });
    expect([480, 960, 1600].map((a) => altoPara(a, { ancho: 16, alto: 9 }))).toEqual([270, 540, 900]);
    expect(altoPara(960, { ancho: 1, alto: 1 })).toBe(960);
  });
  it('el servidor exige las medidas de la proporción pedida (cabecera VP8X)', () => {
    const vp8x = (ancho: number, alto: number) => {
      const b = new Uint8Array(30);
      b.set([...'RIFF'].map((c) => c.charCodeAt(0)), 0);
      b.set([...'WEBP'].map((c) => c.charCodeAt(0)), 8);
      b.set([...'VP8X'].map((c) => c.charCodeAt(0)), 12);
      const w = ancho - 1;
      const h = alto - 1;
      b.set([w & 0xff, (w >> 8) & 0xff, (w >> 16) & 0xff, h & 0xff, (h >> 8) & 0xff, (h >> 16) & 0xff], 24);
      return b;
    };
    expect(validarArchivoSubido(vp8x(960, 540), 960, { ancho: 16, alto: 9 })).toEqual({ ok: true, tipo: 'image/webp' });
    expect(validarArchivoSubido(vp8x(960, 540), 960)).toEqual({ ok: false, motivo: 'medidas' });
    expect(validarArchivoSubido(vp8x(960, 1200), 960)).toEqual({ ok: true, tipo: 'image/webp' });
  });
});
