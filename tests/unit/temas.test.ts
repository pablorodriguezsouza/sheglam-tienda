/**
 * Temas de temporada (src/lib/temas): definiciones y contraste, lo que se resuelve para la tienda (sin
 * inventar cuotas ni promos), la lectura que nunca rompe la tienda, los dibujos SVG y el panel.
 */
import { describe, expect, it, vi } from 'vitest';
import demo from '../../src/data/catalogo-demo.json';
import { CatalogoSchema } from '../../src/lib/catalogo/tipos';
import { AVISOS } from '../../src/lib/admin/formularios';
import { AccionTemasSchema, AdminTemasSchema, ORDEN_PANEL, errorDeFechas, esDia, estadoFechas, formatearDia, pisadaDe, resumenEstado, tarjetasDe, textosParaGuardar, urlTemas, type AccionFrases, type AdminTemas } from '../../src/lib/temas/admin';
import { cargarTemaPublico } from '../../src/lib/temas/cargar';
import { ADORNOS, alBorde, marcasDecoracion } from '../../src/lib/temas/decoraciones';
import { CAMPOS_TEXTO, CLAVES_TEMA, MAX_TEXTO, TEMAS, cssVelo, esClaveTema, type Hex } from '../../src/lib/temas/definiciones';
import { contextoTema, largo, leerTemaPublico, leerTextos, resolverTema, type ContextoTema } from '../../src/lib/temas/resolver';

const catalogo = CatalogoSchema.parse(demo);
const CON_TODO: ContextoTema = { cuotas: 12, hayPromos2x: true };
const SIN_NADA: ContextoTema = { cuotas: 1, hayPromos2x: false };

// ---------------------------------------------------------------------------
type Rgb = readonly [number, number, number];
const rgb = (hex: Hex): Rgb => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as unknown as Rgb;
function luminancia(c: Rgb): number {
  const [r, g, b] = c.map((v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contraste(a: Rgb, b: Rgb): number {
  const [claro, oscuro] = [luminancia(a), luminancia(b)].sort((x, y) => y - x) as [number, number];
  return (claro + 0.05) / (oscuro + 0.05);
}
const mezclar = (velo: Rgb, alfa: number, foto: Rgb): Rgb => velo.map((v, i) => v * alfa + (foto[i] as number) * (1 - alfa)) as unknown as Rgb;

describe('definiciones', () => {
  it('están los cinco temas aprobados (los dos de Navidad rosa y crema, no)', () => {
    expect(Object.keys(TEMAS).sort()).toEqual([...CLAVES_TEMA].sort());
    expect([...ORDEN_PANEL].sort()).toEqual([...CLAVES_TEMA].sort());
    expect(esClaveTema('navidad-rosa')).toBe(false);
    expect(esClaveTema('navidad-crema')).toBe(false);
    for (const clave of CLAVES_TEMA) expect(TEMAS[clave].clave).toBe(clave);
  });

  it.each(CLAVES_TEMA)('%s: las frases de fábrica entran en los topes y no prometen ofertas ni plazos', (clave) => {
    for (const campo of CAMPOS_TEXTO) {
      const texto = TEMAS[clave].textos[campo];
      expect(largo(texto), campo).toBeLessThanOrEqual(MAX_TEXTO[campo]);
      expect(texto, campo).not.toMatch(/cuota|2x|\d+\s*%|\$|env[íi]o|descuento|gratis|d[íi]as?\b|horas/i);
    }
  });

  // La portada va sobre la foto de la dueña: se calcula con el PEOR caso (foto toda blanca o toda negra).
  it.each(CLAVES_TEMA)('%s: contraste AA en la barra, la franja, los botones y la portada sobre cualquier foto', (clave) => {
    const c = TEMAS[clave].colores;
    expect(contraste(rgb(c.barraTexto), rgb(c.barra))).toBeGreaterThanOrEqual(4.5);
    expect(contraste(rgb(c.franjaTexto), rgb(c.franja))).toBeGreaterThanOrEqual(4.5);
    expect(contraste(rgb(c.botonTexto), rgb(c.boton))).toBeGreaterThanOrEqual(4.5);
    const fondos: Rgb[] = [rgb(c.fondo)];
    for (const parada of c.velo.paradas) {
      for (const foto of [[255, 255, 255], [0, 0, 0]] as const) fondos.push(mezclar(parada.rgb, parada.alfa, foto));
    }
    for (const fondo of fondos) {
      expect(contraste(rgb(c.texto), fondo), `texto sobre ${fondo.join()}`).toBeGreaterThanOrEqual(4.5);
      // La frase en cursiva es texto grande (30 px o más) y el contorno del foco: 3:1.
      expect(contraste(rgb(c.acento), fondo), `acento sobre ${fondo.join()}`).toBeGreaterThanOrEqual(3);
    }
  });

  it('el velo se escribe como degradé de CSS', () => {
    expect(cssVelo(TEMAS['navidad-bordo'].colores.velo)).toBe('linear-gradient(rgb(82 14 24 / 0.8), rgb(48 9 16 / 0.86))');
    expect(cssVelo(TEMAS['navidad-rojo'].colores.velo)).toBe('radial-gradient(circle at 50% 40%, rgb(178 22 38 / 0.78), rgb(105 6 18 / 0.92))');
  });
});

// ---------------------------------------------------------------------------
describe('lo que ve la tienda', () => {
  it('leerTemaPublico: sin tema, uno desconocido o una respuesta rara → diseño normal', () => {
    for (const dato of [null, undefined, '', 4, [], {}, { clave: 'navidad-rosa', textos: {} }, { textos: {} }]) {
      expect(leerTemaPublico(dato), JSON.stringify(dato)).toBeNull();
    }
    expect(leerTemaPublico({ clave: 'pascua', textos: 'roto' })).toEqual({ clave: 'pascua', textos: {} });
    expect(leerTemaPublico({ clave: 'pascua' })).toEqual({ clave: 'pascua', textos: {} });
  });

  it('leerTextos: solo las frases conocidas, de texto, con contenido y dentro del tope (los emojis cuentan 1)', () => {
    expect(
      leerTextos({ titulo: '  Hola  ', frase: '', bajada: 7, boton: 'x'.repeat(25), anuncio: '🎄'.repeat(90), otra: 'no', sin_extra: 'si' }),
    ).toEqual({ titulo: 'Hola', anuncio: '🎄'.repeat(90) });
    expect(leerTextos({ sin_extra: true })).toEqual({ sin_extra: true });
  });

  it('contextoTema: las cuotas de la configuración y si hay alguna promo 2x', () => {
    expect(contextoTema(catalogo)).toEqual({ cuotas: 6, hayPromos2x: true });
    const tresPorUno = catalogo.promociones.map((p) => ({ ...p, cantidad: 3 }));
    expect(contextoTema({ config: catalogo.config, promociones: tresPorUno }).hayPromos2x).toBe(false);
    expect(contextoTema({ config: catalogo.config, promociones: [] }).hayPromos2x).toBe(false);
  });

  it('las cuotas y las promos del anuncio salen de la configuración, o no se muestran', () => {
    const bordo = resolverTema({ clave: 'navidad-bordo', textos: {} }, CON_TODO)!;
    expect(bordo.anuncio).toBe('🎄 Regalos de Navidad · Hasta 12 cuotas sin interés');
    expect(resolverTema({ clave: 'navidad-bordo', textos: {} }, { cuotas: 6, hayPromos2x: false })!.anuncio).toBe('🎄 Regalos de Navidad · Hasta 6 cuotas sin interés');
    expect(resolverTema({ clave: 'navidad-bordo', textos: {} }, SIN_NADA)!.anuncio).toBe('🎄 Regalos de Navidad');

    expect(resolverTema({ clave: 'san-valentin', textos: {} }, CON_TODO)!.anuncio).toBe('💘 Mes del amor · Promos 2x para compartir');
    const sinPromos = resolverTema({ clave: 'san-valentin', textos: {} }, SIN_NADA)!;
    expect(sinPromos.anuncio).toBe('💘 Mes del amor');
    expect(sinPromos.hayPromos2x).toBe(false);

    // Los demás temas no suman nada.
    expect(resolverTema({ clave: 'anio-nuevo', textos: {} }, CON_TODO)!.anuncio).toBe('🥂 Nuevo año, nueva energía');
    expect(resolverTema(null, CON_TODO)).toBeNull();
  });

  it('las frases cambiadas pisan a las de fábrica (el resto queda) y se puede no sumar el extra', () => {
    const r = resolverTema({ clave: 'navidad-bordo', textos: { anuncio: 'Felices fiestas', titulo: 'Mi título', sin_extra: true } }, CON_TODO)!;
    expect(r.anuncio).toBe('Felices fiestas');
    expect(r.textos.titulo).toBe('Mi título');
    expect(r.textos.boton).toBe('Ver regalos 🎁');
  });
});

// ---------------------------------------------------------------------------
describe('cargarTemaPublico: la tienda no se rompe por el tema', () => {
  const anterior = { clave: 'pascua', textos: {} } as const;
  const silencio = () => vi.spyOn(console, 'error').mockImplementation(() => undefined);

  it('devuelve el tema, o null si no hay ninguno', async () => {
    await expect(cargarTemaPublico(() => Promise.resolve({ data: { clave: 'anio-nuevo', textos: {} }, error: null }), null)).resolves.toEqual({ clave: 'anio-nuevo', textos: {} });
    await expect(cargarTemaPublico(() => Promise.resolve({ data: null, error: null }), anterior)).resolves.toBeNull();
  });

  it('sin la migración (la función no existe) → diseño normal, sin errores en el log', async () => {
    const log = silencio();
    await expect(cargarTemaPublico(() => Promise.resolve({ data: null, error: { code: 'PGRST202' } }), anterior)).resolves.toBeNull();
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('otro error o un corte → se queda con lo último leído', async () => {
    const log = silencio();
    await expect(cargarTemaPublico(() => Promise.resolve({ data: null, error: { code: '57014' } }), anterior)).resolves.toEqual(anterior);
    await expect(cargarTemaPublico(() => Promise.reject(new Error('red')), anterior)).resolves.toEqual(anterior);
    await expect(cargarTemaPublico(() => Promise.reject(new Error('red')), null)).resolves.toBeNull();
    expect(log).toHaveBeenCalledTimes(3);
    log.mockRestore();
  });
});

// ---------------------------------------------------------------------------
describe('dibujos', () => {
  it.each(CLAVES_TEMA)('%s: SVG estático, con ids propios y sin nada que la CSP bloquee', (clave) => {
    const svg = marcasDecoracion(TEMAS[clave].decoraciones, { id: 'prueba' });
    expect(svg.length).toBeGreaterThan(300);
    // Liviano: no puede pesar en la carga de la portada (sin comprimir).
    expect(svg.length).toBeLessThan(30_000);
    expect(svg).not.toMatch(/NaN|undefined|Infinity|<script|<style|\sstyle=|<animate|<image|href="(?!#)/);
    for (const [, id] of svg.matchAll(/\sid="([^"]+)"/g)) expect(id).toMatch(/^prueba-/);
    for (const [, id] of svg.matchAll(/(?:href="#|url\(#)([^")]+)/g)) expect(svg).toContain(`id="${id!}"`);
    // Las piezas sueltas se ubican en % del dibujo: nunca fuera de él, en cualquier ancho.
    for (const [, valor] of svg.matchAll(/<svg x="([\d.-]+)%"/g)) {
      expect(Number(valor)).toBeGreaterThanOrEqual(0);
      expect(Number(valor)).toBeLessThanOrEqual(100);
    }
    // Siempre el mismo HTML.
    expect(marcasDecoracion(TEMAS[clave].decoraciones, { id: 'prueba' })).toBe(svg);
  });

  it('la vista previa usa menos piezas y más chicas', () => {
    const entera = marcasDecoracion(['corazones'], { id: 'a' });
    const chica = marcasDecoracion(['corazones'], { id: 'b', escala: 0.5, densidad: 0.5 });
    expect(chica.match(/<use /g)).toHaveLength(20);
    expect(entera.match(/<use /g)).toHaveLength(40);
  });

  it('las piezas sueltas esquivan el centro, donde va el texto', () => {
    for (let x = 0; x <= 1; x += 0.05) {
      for (let y = 0; y <= 1; y += 0.05) {
        const [bx, by] = alBorde(x, y);
        expect(bx > 0.14 && bx < 0.86 && by > 0.285 && by < 0.82, `${String(x)},${String(y)}`).toBe(false);
      }
    }
  });

  it('cada adorno del logo tiene su dibujo', () => {
    for (const clave of CLAVES_TEMA) expect(ADORNOS[TEMAS[clave].adorno].contenido).toContain('<');
  });
});

// ---------------------------------------------------------------------------
describe('panel', () => {
  const datos: AdminTemas = {
    hoy: '2026-12-10',
    modo: 'auto',
    clave_manual: null,
    vigente: 'navidad-bordo',
    temas: [
      { clave: 'navidad-bordo', desde: '2026-12-08', hasta: '2026-12-25', textos: {} },
      { clave: 'anio-nuevo', desde: '2026-12-26', hasta: '2027-01-06', textos: { titulo: 'Hola' } },
      { clave: 'san-valentin', desde: '2026-02-01', hasta: '2026-02-14', textos: {} },
      { clave: 'pascua', desde: null, hasta: null, textos: {} },
      { clave: 'navidad-rojo', desde: null, hasta: null, textos: {} },
    ],
  };

  it('valida la respuesta de admin_temas', () => {
    expect(AdminTemasSchema.parse(datos)).toEqual(datos);
    expect(AdminTemasSchema.safeParse({ ...datos, hoy: '2026-02-30' }).success).toBe(false);
  });

  it('fechas: día válido, formato y estado (los dos días inclusive)', () => {
    expect(esDia('2028-02-29')).toBe(true);
    expect(esDia('2027-02-29')).toBe(false);
    expect(esDia('2027-1-1')).toBe(false);
    expect(formatearDia('2027-01-06')).toBe('6/1/2027');
    expect(estadoFechas(null, null, '2026-12-10')).toBe('sin_fechas');
    expect(estadoFechas('2026-12-10', '2026-12-12', '2026-12-10')).toBe('en_fechas');
    expect(estadoFechas('2026-12-08', '2026-12-10', '2026-12-10')).toBe('en_fechas');
    expect(estadoFechas('2026-12-11', '2026-12-12', '2026-12-10')).toBe('futuro');
    expect(estadoFechas('2026-12-01', '2026-12-09', '2026-12-10')).toBe('pasado');
    expect(errorDeFechas('', '2026-12-10')).toBe('tema-fechas-incompletas');
    expect(errorDeFechas('2026-13-01', '2026-12-10')).toBe('tema-fechas-invalidas');
    expect(errorDeFechas('2019-01-01', '2026-12-10')).toBe('tema-fechas-invalidas');
    expect(errorDeFechas('2026-12-11', '2026-12-10')).toBe('tema-fechas-orden');
    expect(errorDeFechas('2026-12-10', '2026-12-10')).toBeNull();
  });

  it('las tarjetas en orden, con lo que está en la tienda', () => {
    const t = tarjetasDe(datos);
    expect(t.map((x) => x.clave)).toEqual(ORDEN_PANEL);
    expect(t.find((x) => x.clave === 'navidad-bordo')).toMatchObject({ enLaTienda: true, activadoAMano: false, fechas: 'en_fechas' });
    expect(t.find((x) => x.clave === 'san-valentin')!.fechas).toBe('pasado');
    const manual = tarjetasDe({ ...datos, modo: 'manual', clave_manual: 'pascua', vigente: 'pascua' });
    expect(manual.find((x) => x.clave === 'pascua')).toMatchObject({ enLaTienda: true, activadoAMano: true });
  });

  it('el resumen explica qué se ve y por qué', () => {
    expect(resumenEstado(datos)).toEqual({ titulo: 'Navidad bordó y dorado', detalle: 'Automático: se prendió por sus fechas y se apaga solo después del 25/12/2026.' });
    expect(resumenEstado({ ...datos, vigente: null }).detalle).toBe('Automático: el próximo es «Año Nuevo», desde el 26/12/2026.');
    expect(resumenEstado({ ...datos, vigente: null, temas: [] }).detalle).toBe('Automático: no hay ningún tema programado.');
    expect(resumenEstado({ ...datos, modo: 'normal', vigente: null })).toMatchObject({ titulo: 'Diseño normal', detalle: expect.stringContaining('ningún tema se prende solo') });
    expect(resumenEstado({ ...datos, modo: 'manual', clave_manual: 'pascua', vigente: 'pascua' })).toMatchObject({ titulo: 'Pascua', detalle: expect.stringContaining('a mano') });
  });

  const frases = (extra: Record<string, string>): AccionFrases =>
    AccionTemasSchema.parse({ accion: 'frases', clave: 'navidad-bordo', ...TEMAS['navidad-bordo'].textos, ...extra }) as AccionFrases;

  it('de las frases se guarda solo lo que cambió; la casilla destildada, como sin_extra', () => {
    expect(textosParaGuardar(frases({ sumar_extra: 'si' }))).toEqual({});
    expect(textosParaGuardar(frases({ sumar_extra: 'si', titulo: '  Otro título ', bajada: '' }))).toEqual({ titulo: 'Otro título' });
    expect(textosParaGuardar(frases({}))).toEqual({ sin_extra: true });
    // Un tema que no suma nada no guarda la casilla.
    const rojo = AccionTemasSchema.parse({ accion: 'frases', clave: 'navidad-rojo', ...TEMAS['navidad-rojo'].textos }) as AccionFrases;
    expect(textosParaGuardar(rojo)).toEqual({});
  });

  it('los formularios rechazan temas desconocidos, frases largas y saltos de línea', () => {
    expect(AccionTemasSchema.safeParse({ accion: 'activar', clave: 'navidad-rosa' }).success).toBe(false);
    expect(AccionTemasSchema.safeParse({ accion: 'frases', clave: 'pascua', ...TEMAS.pascua.textos, boton: 'x'.repeat(25) }).success).toBe(false);
    expect(AccionTemasSchema.safeParse({ accion: 'frases', clave: 'pascua', ...TEMAS.pascua.textos, titulo: 'a\nb' }).success).toBe(false);
    expect(AccionTemasSchema.safeParse({ accion: 'borrar' }).success).toBe(false);
  });

  it('las URLs de vuelta solo llevan códigos conocidos', () => {
    expect(urlTemas('tema-activado', { tema: 'pascua' })).toBe('/admin/temas?aviso=tema-activado&tema=pascua#tema-pascua');
    expect(urlTemas('tema-fechas-orden', { tema: 'pascua' })).toBe('/admin/temas?aviso=tema-fechas-orden&tema=pascua#fechas-pascua');
    expect(urlTemas('tema-normal')).toBe('/admin/temas?aviso=tema-normal');
    const url = new URL(urlTemas('tema-fechas-pisadas', { tema: 'pascua', con: 'anio-nuevo', desde: '2027-01-01', hasta: '2027-01-02' }), 'http://x');
    expect(pisadaDe(url.searchParams)).toEqual({ tema: 'pascua', con: 'anio-nuevo', desde: '2027-01-01', hasta: '2027-01-02' });
    for (const malo of ['aviso=tema-fechas-pisadas&tema=pascua&con=<script>&desde=2027-01-01&hasta=2027-01-02', 'aviso=otro&tema=pascua&con=anio-nuevo&desde=2027-01-01&hasta=2027-01-02', 'aviso=tema-fechas-pisadas&tema=pascua&con=anio-nuevo&desde=x&hasta=y']) {
      expect(pisadaDe(new URLSearchParams(malo)), malo).toBeNull();
    }
    for (const codigo of ['tema-activado', 'tema-normal', 'tema-automatico', 'tema-sin-cambios', 'tema-fechas-guardadas', 'tema-fechas-guardadas-sin-auto', 'tema-fechas-pasadas', 'tema-fechas-quitadas', 'tema-fechas-pisadas', 'tema-fechas-incompletas', 'tema-fechas-orden', 'tema-fechas-invalidas', 'tema-frases-guardadas', 'tema-frases-restauradas', 'tema-frases-invalidas', 'temas-sin-base', 'temas-error']) {
      expect(AVISOS[codigo], codigo).toBeDefined();
    }
  });
});
