/** Inicio: la franja de ventajas (todo desde la configuración), "Lo nuevo" y los accesos de "Ver todo". */
import { describe, expect, it } from 'vitest';
import demo from '../../src/data/catalogo-demo.json';
import { MAX_LO_NUEVO, accesosVerTodo, estaAgotado, novedades } from '../../src/lib/catalogo/consultas';
import { CatalogoSchema, type ConfigPublica, type Producto } from '../../src/lib/catalogo/tipos';
import { ventajasDe } from '../../src/lib/catalogo/ventajas';
import { rutasDelSitemap } from '../../src/lib/seo/sitemap';
import { MENSAJE_CONSULTA_TALLE, mensajeTalleProducto, numeroWhatsappTienda, urlWhatsApp } from '../../src/lib/whatsapp';

const catalogo = CatalogoSchema.parse(demo);
const config = catalogo.config;
// El precio lleva un espacio duro (no se corta en el celular): para comparar, espacio común.
const textos = (c: Partial<ConfigPublica>) => ventajasDe({ ...config, ...c }).map((v) => v.texto.replace(' ', ' '));

describe('franja de ventajas', () => {
  it('sale entera de la configuración', () => {
    expect(textos({})).toEqual(['Envío gratis desde $ 3.500', 'Hasta 6 cuotas sin interés', '−10% con transferencia', 'Retiro en Salinas']);
    expect(textos({ envio_gratis_umbral: 4200, cuotas_sin_interes_max: 12, descuento_transferencia_pct_override: 7.5 })).toEqual([
      'Envío gratis desde $ 4.200',
      'Hasta 12 cuotas sin interés',
      '−7,5% con transferencia',
      'Retiro en Salinas',
    ]);
  });

  it('lo que no aplica no se muestra', () => {
    expect(textos({ envio_gratis_umbral: null, cuotas_sin_interes_max: 1, descuento_transferencia_pct_override: 0, envios: {} })).toEqual([]);
    // Con configuración de precios rota no se promete descuento.
    expect(textos({ mp_comision_pct: 150 })).not.toContainEqual(expect.stringContaining('transferencia'));
    expect(textos({ envios: { retiro_salinas: { habilitado: false } } })).not.toContain('Retiro en Salinas');
    expect(textos({ envios: 'roto' as unknown as ConfigPublica['envios'] })).toEqual(['Hasta 6 cuotas sin interés', '−10% con transferencia']);
  });

  it('"envío gratis" solo si hay algún envío que la tienda cobre', () => {
    const conEnvios = (envios: ConfigPublica['envios']) => textos({ envios }).some((t) => t.startsWith('Envío gratis'));
    expect(conEnvios({ retiro_salinas: { habilitado: true }, agencia_interior: { habilitado: true, modo: 'paga_al_recibir' } })).toBe(false);
    expect(conEnvios({ entrega_montevideo: { habilitado: false, precio: 250 } })).toBe(false);
    expect(conEnvios({ entrega_montevideo: { habilitado: true, precio: 0 } })).toBe(false);
    expect(conEnvios({ entrega_montevideo: { habilitado: true, precio: 250 } })).toBe(true);
    expect(conEnvios({ agencia_interior: { habilitado: true, modo: 'precio_fijo', precio: 300 } })).toBe(true);
  });
});

describe('"¿No sabés qué talle sos?"', () => {
  it('abre el WhatsApp de la tienda con el mensaje escrito; en producción sin WhatsApp no hay número', () => {
    expect(urlWhatsApp('59899123456', MENSAJE_CONSULTA_TALLE)).toBe(`https://wa.me/59899123456?text=${encodeURIComponent(MENSAJE_CONSULTA_TALLE)}`);
    expect(numeroWhatsappTienda({ settings: null, produccion: true, respaldo: '59800000000' })).toBeNull();
  });
});

describe('lo nuevo', () => {
  const base = catalogo.productos[0]!;
  const producto = (slug: string, parcial: Partial<Producto> & { stock?: number }): Producto => ({
    ...base,
    id: crypto.randomUUID(),
    slug,
    nombre: slug,
    es_nuevo: false,
    published_at: '2026-01-01T00:00:00Z',
    variantes: [{ ...base.variantes[0]!, disponible: parcial.stock ?? 3 }],
    ...parcial,
  });
  const nombres = (p: readonly Producto[]) => p.map((x) => x.slug);

  it('primero los marcados Nuevo (el más reciente arriba) y se completa con los últimos con stock', () => {
    const lista = [
      producto('viejo', { published_at: '2025-01-01T00:00:00Z' }),
      producto('nuevo-viejo', { es_nuevo: true, published_at: '2025-06-01T00:00:00Z' }),
      producto('reciente', { published_at: '2026-10-01T00:00:00Z' }),
      producto('nuevo', { es_nuevo: true, published_at: '2026-09-01T00:00:00Z' }),
      producto('sin-stock', { stock: 0, published_at: '2026-11-01T00:00:00Z' }),
      producto('nuevo-agotado', { es_nuevo: true, stock: 0 }),
    ];
    expect(nombres(novedades(lista))).toEqual(['nuevo', 'nuevo-viejo', 'reciente', 'viejo', 'nuevo-agotado']);
    expect(nombres(novedades(lista, 3))).toEqual(['nuevo', 'nuevo-viejo', 'reciente', 'nuevo-agotado']);
  });

  it(`con ${String(MAX_LO_NUEVO)} o más nuevos con stock no se completa; la fila del inicio muestra hasta ${String(MAX_LO_NUEVO)}`, () => {
    const lista = [...Array.from({ length: 10 }, (_, i) => producto(`n${String(i)}`, { es_nuevo: true, orden: i })), producto('otro', { published_at: '2027-01-01T00:00:00Z' })];
    const r = novedades(lista);
    expect(r).toHaveLength(10);
    expect(nombres(r)).not.toContain('otro');
    expect(r.filter((p) => !estaAgotado(p)).slice(0, MAX_LO_NUEVO)).toHaveLength(8);
  });

  it('sin productos no hay nada (ni acceso "Nuevo" ni página en el sitemap)', () => {
    const vacio = { ...catalogo, productos: [] };
    expect(novedades([])).toEqual([]);
    expect(accesosVerTodo(vacio, 'todo').map((a) => a.nombre)).not.toContain('Nuevo ✨');
    expect(rutasDelSitemap(vacio, [])).not.toContain('/nuevo');
    expect(rutasDelSitemap(catalogo, [])).toContain('/nuevo');
  });

  it('"Ver todo": Nuevo junto a las categorías y Promo', () => {
    const accesos = accesosVerTodo(catalogo, 'nuevo');
    expect(accesos.slice(0, 3).map((a) => a.nombre)).toEqual(['Todo', 'Nuevo ✨', 'Conjuntos']);
    expect(accesos.at(-1)).toMatchObject({ nombre: 'Promo 💘', href: '/promo' });
    expect(accesos.filter((a) => a.actual)).toEqual([{ nombre: 'Nuevo ✨', href: '/nuevo', actual: true }]);
  });
});

describe('ayuda de talle en la ficha', () => {
  it('el mensaje nombra la prenda y lo que ya está elegido', () => {
    expect(mensajeTalleProducto('Calza Scrunch')).toBe('¡Hola SHEGLAM! No sé qué talle soy para Calza Scrunch, ¿me ayudan a elegir? 🤎');
    expect(mensajeTalleProducto('Calza Scrunch', { color: 'Bordó' })).toBe(
      '¡Hola SHEGLAM! No sé qué talle soy para Calza Scrunch (color bordó), ¿me ayudan a elegir? 🤎',
    );
    expect(mensajeTalleProducto('Calza Scrunch', { color: 'Negro', talle: 'M' })).toBe(
      '¡Hola SHEGLAM! Tengo una duda con el talle de Calza Scrunch (talle M, color negro), ¿me ayudan? 🤎',
    );
  });

  it('con la prenda agotada es una consulta, no una de talle', () => {
    expect(mensajeTalleProducto('Top Básico', { color: 'Negro', agotado: true })).toBe(
      '¡Hola SHEGLAM! Quería consultar por Top Básico (color negro), ¿vuelve a entrar? 🤎',
    );
  });
});
