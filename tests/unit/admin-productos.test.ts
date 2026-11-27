/**
 * Fase 5b: lógica pura del formulario de productos — precio en dos modos (src/lib/precios/formulario.ts,
 * cobertura 100%), contrato de las APIs y errores (src/lib/admin/productos.ts) y fotos: validación, recorte
 * 4:5, búsqueda de calidad y lectura de medidas de WebP/JPEG (src/lib/admin/imagenes.ts).
 */
import { describe, expect, it } from 'vitest';
import { calcularPrecios, precioListaDesdeNeto } from '../../src/lib/precios/calcularPrecios';
import {
  MENSAJE_CONFIG_INVALIDA,
  MENSAJE_PRECIO_ALTO,
  MENSAJE_PRECIO_INVALIDO,
  MENSAJE_PRECIO_VACIO,
  PRECIO_MAXIMO,
  parsearMonto,
  resolverPrecio,
  textoAlCambiarModo,
  validarPrecioAnterior,
} from '../../src/lib/precios/formulario';
import type { ConfigPrecios } from '../../src/lib/precios/tipos';
import {
  MasivoEntradaSchema,
  ProductoEntradaSchema,
  archivosDeFoto,
  claveVariante,
  mensajeZod,
  ordenarTalles,
  parsearStock,
  respuestaDeErrorRpc,
  PATH_FOTO,
} from '../../src/lib/admin/productos';
import {
  altoDe,
  buscarCalidad,
  medidasImagen,
  recorte45,
  validarArchivoFoto,
  validarArchivoSubido,
  MAX_BYTES_ARCHIVO,
} from '../../src/lib/admin/imagenes';

const CONFIG: ConfigPrecios = {
  mp_comision_pct: 5.99,
  mp_cuotas_sin_interes_pct: 2.49,
  iva_pct: 22,
  cuotas_sin_interes_max: 6,
  descuento_transferencia_pct_override: null,
  descuento_efectivo_pct: null,
};

describe('precio del formulario', () => {
  it('parsearMonto: enteros de pesos con o sin puntos de miles y $', () => {
    expect(parsearMonto('1390')).toBe(1390);
    expect(parsearMonto(' $ 1.390 ')).toBe(1390);
    expect(parsearMonto('12.345.678')).toBeNull(); // > máximo
    expect(parsearMonto('10.000.000')).toBe(PRECIO_MAXIMO);
    for (const malo of ['', '0', '1.5', '1390,50', '13.90', '-1390', 'abc', '1e3', '1..390']) expect(parsearMonto(malo), malo).toBeNull();
  });

  it('modo lista: guarda lo cargado y muestra transferencia/efectivo', () => {
    const r = resolverPrecio('lista', '1.390', CONFIG);
    expect(r).toEqual({ ok: true, modo: 'lista', ingresado: 1390, lista: 1390, precios: calcularPrecios(1390, CONFIG) });
    expect(r.ok && r.precios.transferencia).toBe(1251);
  });

  it('modo neto: la lista sale de precioListaDesdeNeto (…90) y cubre el neto', () => {
    const r = resolverPrecio('neto', '1250', CONFIG);
    expect(r.ok && r.lista).toBe(precioListaDesdeNeto(1250, CONFIG));
    expect(r.ok && r.lista).toBe(1390);
    expect(r.ok && r.precios.transferencia).toBeGreaterThanOrEqual(1250);
    expect(r.ok && r.ingresado).toBe(1250);
  });

  it('errores: vacío, inválido, demasiado alto y config rota', () => {
    expect(resolverPrecio('lista', '  ', CONFIG)).toEqual({ ok: false, error: MENSAJE_PRECIO_VACIO });
    expect(resolverPrecio('lista', '12,5', CONFIG)).toEqual({ ok: false, error: MENSAJE_PRECIO_INVALIDO });
    expect(resolverPrecio('neto', String(PRECIO_MAXIMO), CONFIG)).toEqual({ ok: false, error: MENSAJE_PRECIO_ALTO });
    expect(resolverPrecio('lista', '1390', { ...CONFIG, iva_pct: 120 })).toEqual({ ok: false, error: MENSAJE_CONFIG_INVALIDA });
  });

  it('cambiar de modo no cambia el precio de golpe', () => {
    const lista = resolverPrecio('lista', '1390', CONFIG);
    const aNeto = textoAlCambiarModo('neto', lista, '1390');
    expect(aNeto).toBe('1251');
    const neto = resolverPrecio('neto', aNeto, CONFIG);
    expect(neto.ok && neto.lista).toBe(1390); // ida y vuelta estable con precios …90
    expect(textoAlCambiarModo('lista', neto, aNeto)).toBe('1390');
    expect(textoAlCambiarModo('lista', lista, '1390')).toBe('1390'); // mismo modo
    expect(textoAlCambiarModo('neto', resolverPrecio('lista', 'x', CONFIG), 'x')).toBe('x'); // inválido: queda
  });

  it('precio anterior: opcional y mayor que el de lista', () => {
    expect(validarPrecioAnterior('', 1390)).toEqual({ ok: true, valor: null });
    expect(validarPrecioAnterior('1.590', 1390)).toEqual({ ok: true, valor: 1590 });
    expect(validarPrecioAnterior('1590', null)).toEqual({ ok: true, valor: 1590 });
    expect(validarPrecioAnterior('1390', 1390)).toMatchObject({ ok: false, error: expect.stringContaining('mayor') });
    expect(validarPrecioAnterior('abc', 1390)).toEqual({ ok: false, error: MENSAJE_PRECIO_INVALIDO });
  });
});

describe('contrato de productos', () => {
  const id = '6a4b1f8e-3c2d-4e5f-9a7b-1c2d3e4f5a6b';
  const valido = {
    id,
    nombre: ' Top ',
    category_id: null,
    descripcion_md: '',
    composicion_md: '',
    cuidados_md: '',
    etiquetas: ['con-frunce'],
    precio_lista: 1390,
    precio_anterior: null,
    destacado: false,
    es_nuevo: false,
    orden: 0,
    estado: 'borrador',
    variantes: [{ talle: ' xl ', color: 'Negro', color_hex: '#1C1C1C', stock: 2 }],
    imagenes: [{ path: `${id}/${id}`, alt: 'Frente' }],
  };

  it('acepta lo válido y normaliza (nombre, talle en mayúsculas)', () => {
    const r = ProductoEntradaSchema.parse(valido);
    expect(r.nombre).toBe('Top');
    expect(r.variantes[0]!.talle).toBe('XL');
  });

  it('rechaza con mensajes claros', () => {
    const casos: [Record<string, unknown>, RegExp][] = [
      [{ nombre: '' }, /nombre/],
      [{ precio_lista: 12.5 }, /./],
      [{ precio_anterior: 1000 }, /tachado/],
      [{ slug: 'Con Espacio' }, /dirección/],
      [{ imagenes: [{ path: 'x', alt: ' ' }] }, /texto alternativo/],
      [{ variantes: [{ talle: 'S', color: 'Negro', color_hex: 'negro', stock: 1 }] }, /hex/],
      [{ variantes: [{ talle: 'S', color: 'Negro', stock: -1 }] }, /./],
    ];
    for (const [cambio, mensaje] of casos) {
      const r = ProductoEntradaSchema.safeParse({ ...valido, ...cambio });
      expect(r.success, JSON.stringify(cambio)).toBe(false);
      if (!r.success) expect(mensajeZod(r.error)).toMatch(mensaje);
    }
    expect(ProductoEntradaSchema.safeParse({ ...valido, slug: '' }).success).toBe(true);
  });

  it('acciones masivas: el porcentaje solo con "precio", distinto de 0 y con hasta 2 decimales', () => {
    expect(MasivoEntradaSchema.safeParse({ ids: [id], accion: 'publicar' }).success).toBe(true);
    expect(MasivoEntradaSchema.safeParse({ ids: [id], accion: 'precio', porcentaje: 12.5 }).success).toBe(true);
    expect(MasivoEntradaSchema.safeParse({ ids: [id], accion: 'precio' }).success).toBe(false);
    expect(MasivoEntradaSchema.safeParse({ ids: [id], accion: 'precio', porcentaje: 0 }).success).toBe(false);
    expect(MasivoEntradaSchema.safeParse({ ids: [id], accion: 'precio', porcentaje: 1.234 }).success).toBe(false);
    expect(MasivoEntradaSchema.safeParse({ ids: [], accion: 'archivar' }).success).toBe(false);
  });

  it('errores de la base → status y mensaje para la admin', () => {
    expect(respuestaDeErrorRpc({ code: '42501', message: 'x' }).status).toBe(403);
    expect(respuestaDeErrorRpc({ code: '22023', message: 'Poné el nombre.' })).toEqual({
      status: 422,
      cuerpo: { ok: false, error: 'validacion', mensaje: 'Poné el nombre.' },
    });
    expect(respuestaDeErrorRpc({ code: '40001', message: 'Cambió.' }).status).toBe(409);
    expect(respuestaDeErrorRpc({ code: '23505', message: 'duplicate key' }).cuerpo.mensaje).not.toContain('duplicate');
    expect(respuestaDeErrorRpc({ code: '23514' }).status).toBe(422);
    const caida = respuestaDeErrorRpc({ code: 'PGRST000', message: 'connection refused at 10.0.0.1' });
    expect(caida.status).toBe(503);
    expect(caida.cuerpo.mensaje).not.toContain('10.0.0.1');
  });

  it('variantes: clave sin mayúsculas, talles ordenados, stock de la celda', () => {
    expect(claveVariante(' M ', 'Negro')).toBe(claveVariante('m', 'negro'));
    expect(ordenarTalles(['XL', '38', 'S', 'Único', '36', 'XS'])).toEqual(['XS', 'S', 'XL', '36', '38', 'Único']);
    expect(parsearStock('')).toBe(0);
    expect(parsearStock(' 12 ')).toBe(12);
    for (const malo of ['-1', '1.5', 'abc', '200000']) expect(parsearStock(malo), malo).toBeNull();
  });

  it('fotos: path <producto>/<uuid> y sus 3 archivos', () => {
    expect(PATH_FOTO.test(`${id}/${id}`)).toBe(true);
    expect(PATH_FOTO.test(`../${id}`)).toBe(false);
    expect(archivosDeFoto('a/b')).toEqual(['a/b-480.webp', 'a/b-960.webp', 'a/b-1600.webp']);
  });
});

describe('fotos', () => {
  it('validarArchivoFoto: tipo y tamaño ANTES de procesar', () => {
    expect(validarArchivoFoto({ type: 'image/jpeg', size: 3_000_000, name: 'a.jpg' })).toBeNull();
    expect(validarArchivoFoto({ type: '', size: 1000, name: 'IMG_1.HEIC' })).toBeNull();
    expect(validarArchivoFoto({ type: 'application/pdf', size: 1000, name: 'a.pdf' })).toMatch(/no es una foto/);
    expect(validarArchivoFoto({ type: '', size: 1000, name: 'virus.exe' })).toMatch(/no es una foto/);
    expect(validarArchivoFoto({ type: 'image/png', size: 0, name: 'a.png' })).toMatch(/vacío/);
    expect(validarArchivoFoto({ type: 'image/png', size: 26 * 1024 * 1024, name: 'a.png' })).toMatch(/25 MB/);
  });

  it('recorte 4:5 centrado', () => {
    expect(recorte45(4000, 3000)).toEqual({ x: 800, y: 0, ancho: 2400, alto: 3000 }); // apaisada
    expect(recorte45(3000, 4000)).toEqual({ x: 0, y: 125, ancho: 3000, alto: 3750 }); // vertical 3:4
    expect(recorte45(800, 1000)).toEqual({ x: 0, y: 0, ancho: 800, alto: 1000 }); // ya es 4:5
    expect(recorte45(1, 1)).toEqual({ x: 0, y: 0, ancho: 1, alto: 1 });
    expect([480, 960, 1600].map(altoDe)).toEqual([600, 1200, 2000]);
  });

  it('buscarCalidad: la más alta que entra en el objetivo', async () => {
    // Peso proporcional a la calidad: 1.000.000 × q.
    const codificar = async (q: number) => ({ size: Math.round(q * 1_000_000), q });
    const r = await buscarCalidad(codificar, 600_000, { min: 0.5, max: 0.9, pasos: 8 });
    expect(r.resultado.size).toBeLessThanOrEqual(600_000);
    expect(r.calidad).toBeGreaterThan(0.58);
    expect((await buscarCalidad(codificar, 950_000)).calidad).toBe(0.88); // la máxima ya entra
    const imposible = await buscarCalidad(codificar, 10, { min: 0.5, max: 0.9, pasos: 3 });
    expect(imposible.calidad).toBe(0.5); // ni la mínima entra: devuelve la mínima
  });

  const riff = (chunk: string, cuerpo: number[]) => {
    const b = new Uint8Array(40);
    b.set([...'RIFF'].map((c) => c.charCodeAt(0)), 0);
    b.set([...'WEBP'].map((c) => c.charCodeAt(0)), 8);
    b.set([...chunk].map((c) => c.charCodeAt(0)), 12);
    b.set(cuerpo, 20);
    return b;
  };

  it('medidasImagen: WebP VP8 / VP8L / VP8X y JPEG por su cabecera', () => {
    // VP8 (con pérdida): 1600 × 2000.
    const vp8 = riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, 1600 & 0xff, 1600 >> 8, 2000 & 0xff, 2000 >> 8]);
    expect(medidasImagen(vp8)).toEqual({ tipo: 'image/webp', ancho: 1600, alto: 2000 });
    // VP8L (sin pérdida): 480 × 600.
    const bits = (480 - 1) | ((600 - 1) << 14);
    const vp8l = riff('VP8L', [0x2f, bits & 0xff, (bits >> 8) & 0xff, (bits >> 16) & 0xff, (bits >>> 24) & 0xff]);
    expect(medidasImagen(vp8l)).toEqual({ tipo: 'image/webp', ancho: 480, alto: 600 });
    // VP8X (extendido): 960 × 1200.
    const vp8x = riff('VP8X', [0, 0, 0, 0, 959 & 0xff, 959 >> 8, 0, 1199 & 0xff, 1199 >> 8, 0]);
    expect(medidasImagen(vp8x)).toEqual({ tipo: 'image/webp', ancho: 960, alto: 1200 });
    expect(medidasImagen(riff('ALPH', []))).toBeNull();

    // JPEG: SOI, APP0 (16 bytes), relleno, SOF0 con 2000 × 1600.
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, ...new Array(14).fill(0), 0xff, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x07, 0xd0, 0x06, 0x40, 0x03, 0, 0, 0, 0]);
    expect(medidasImagen(jpeg)).toEqual({ tipo: 'image/jpeg', ancho: 1600, alto: 2000 });
    // JPEG con RST/EOI sin largo antes del SOF.
    expect(medidasImagen(new Uint8Array([0xff, 0xd8, 0xff, 0xd0, 0xff, 0xc2, 0x00, 0x11, 0x08, 0x00, 0x0a, 0x00, 0x08, 0, 0]))).toEqual({
      tipo: 'image/jpeg',
      ancho: 8,
      alto: 10,
    });
    expect(medidasImagen(new Uint8Array([0xff, 0xd8, 0x00, 0x00, 0x00]))).toBeNull(); // sin marcador
    expect(medidasImagen(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0x00, 0x00]))).toBeNull(); // largo inválido
    expect(medidasImagen(new Uint8Array([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11]))).toBeNull(); // cortado
    expect(medidasImagen(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(medidasImagen(new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBeNull(); // PNG: no se acepta subido
  });

  it('validarArchivoSubido: tipo real, medidas exactas y tamaño', () => {
    const vp8 = (w: number, h: number) => riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, w & 0xff, w >> 8, h & 0xff, h >> 8]);
    expect(validarArchivoSubido(vp8(480, 600), 480)).toEqual({ ok: true, tipo: 'image/webp' });
    expect(validarArchivoSubido(vp8(480, 480), 480)).toEqual({ ok: false, motivo: 'medidas' });
    expect(validarArchivoSubido(vp8(960, 1200), 480)).toEqual({ ok: false, motivo: 'medidas' });
    expect(validarArchivoSubido(new Uint8Array(0), 480)).toEqual({ ok: false, motivo: 'vacio' });
    expect(validarArchivoSubido(new Uint8Array(MAX_BYTES_ARCHIVO + 1), 480)).toEqual({ ok: false, motivo: 'muy_grande' });
    expect(validarArchivoSubido(new Uint8Array(100), 480)).toEqual({ ok: false, motivo: 'tipo' });
  });
});
