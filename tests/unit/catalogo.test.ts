import { describe, expect, it } from 'vitest';
import demo from '../../src/data/catalogo-demo.json';
import { CatalogoSchema, type Producto } from '../../src/lib/catalogo/tipos';
import {
  FILTROS_VACIOS,
  POR_PAGINA,
  badgesDe,
  buscar,
  categoriaPorRuta,
  coloresDe,
  compararTalles,
  descuentoTachadoPct,
  facetas,
  filtrar,
  filtrosAUrl,
  filtrosDesdeUrl,
  imagenesDeColor,
  listar,
  ordenar,
  productosDeCategoria,
  productosEnPromo,
  promosDeProducto,
  relacionados,
  slugTexto,
  tallesDe,
  textoPromo,
  urlCategoria,
  type Filtros,
} from '../../src/lib/catalogo/consultas';

const catalogo = CatalogoSchema.parse(demo);
const porSlug = (slug: string) => {
  const p = catalogo.productos.find((x) => x.slug === slug);
  if (!p) throw new Error(`No existe ${slug}`);
  return p;
};
const f = (parcial: Partial<Filtros>): Filtros => ({ ...FILTROS_VACIOS, ...parcial });

/** Producto sintético para casos borde. */
function producto(parcial: Partial<Producto>): Producto {
  return {
    ...porSlug('top-basico'),
    id: crypto.randomUUID(),
    ...parcial,
  };
}

describe('utilidades', () => {
  it('ordena talles de forma natural', () => {
    expect(['XL', 'S', 'M', 'XS', 'L'].sort(compararTalles)).toEqual(['XS', 'S', 'M', 'L', 'XL']);
    expect(['42', '38', '40'].sort(compararTalles)).toEqual(['38', '40', '42']);
    expect(['38', 'M', 'Único'].sort(compararTalles)).toEqual(['M', 'Único', '38']);
    expect(['b', 'a'].sort(compararTalles)).toEqual(['a', 'b']);
  });

  it('genera slugs de texto sin tildes', () => {
    expect(slugTexto('Rosa fucsia')).toBe('rosa-fucsia');
    expect(slugTexto('Bordó')).toBe('bordo');
    expect(slugTexto('  Azul   marino ')).toBe('azul-marino');
  });
});

describe('datos de producto', () => {
  it('lista colores únicos con disponibilidad y talles ordenados', () => {
    const p = porSlug('calza-lisa-tiro-alto');
    expect(coloresDe(p).map((c) => c.slug)).toEqual(['negro', 'marron', 'azul-marino']);
    expect(tallesDe(p)).toEqual(['S', 'M', 'L', 'XL']);
  });

  it('filtra imágenes por color (o todas si no hay del color)', () => {
    const p = porSlug('calza-scrunch');
    expect(imagenesDeColor(p, 'Bordó').every((i) => i.color === 'Bordó')).toBe(true);
    expect(imagenesDeColor(p, 'Inexistente')).toHaveLength(p.imagenes.length);
    expect(imagenesDeColor(p, null)).toHaveLength(p.imagenes.length);
  });

  it('calcula el % del precio tachado', () => {
    expect(descuentoTachadoPct(porSlug('chaqueta-rompevientos'))).toBe(14); // 2890 → 2490
    expect(descuentoTachadoPct(porSlug('top-basico'))).toBeNull();
  });

  it('arma badges: agotado tapa todo; nuevo, descuento, promo y últimas unidades', () => {
    const agotado = producto({ variantes: porSlug('top-basico').variantes.map((v) => ({ ...v, disponible: 0 })) });
    expect(badgesDe(agotado)).toEqual([{ tipo: 'agotado', texto: 'AGOTADO' }]);

    const ultimas = producto({
      es_nuevo: true,
      precio_anterior: 1000,
      precio_lista: 800,
      variantes: porSlug('top-basico').variantes.map((v, i) => ({ ...v, disponible: i === 0 ? 2 : 0 })),
    });
    const promo = catalogo.promociones[0]!;
    expect(badgesDe(ultimas, [promo]).map((b) => b.tipo)).toEqual(['descuento', 'promo', 'nuevo', 'ultimas']);
  });

  it('texto de promo 2x', () => {
    const promo = catalogo.promociones.find((p) => p.precio === 1250)!;
    expect(textoPromo(promo)).toBe('2 x $ 1.250');
    expect(textoPromo({ ...promo, tipo: 'porcentaje', porcentaje: 20, precio: null, cantidad: null })).toBe('−20%');
  });
});

describe('categorías y promos', () => {
  it('resuelve rutas de categorías y sus URLs', () => {
    const largas = categoriaPorRuta(catalogo, ['calzas', 'largas'])!;
    expect(largas.nombre).toBe('Largas');
    expect(urlCategoria(catalogo, largas)).toBe('/categoria/calzas/largas');
    expect(categoriaPorRuta(catalogo, ['largas'])).toBeNull();
    expect(categoriaPorRuta(catalogo, ['calzas', 'nada'])).toBeNull();
  });

  it('una categoría incluye los productos de sus subcategorías', () => {
    const calzas = categoriaPorRuta(catalogo, ['calzas'])!;
    expect(productosDeCategoria(catalogo, calzas).map((p) => p.slug).sort()).toEqual([
      'calza-capri',
      'calza-lisa-tiro-alto',
      'calza-scrunch',
    ]);
  });

  it('detecta promos por categoría y lista productos en promo', () => {
    expect(promosDeProducto(catalogo, porSlug('top-cruzado')).map((p) => p.nombre)).toEqual(['2 tops x $ 1.250']);
    expect(promosDeProducto(catalogo, porSlug('calza-scrunch'))).toEqual([]);
    const enPromo = productosEnPromo(catalogo).map((p) => p.slug);
    expect(enPromo).toContain('top-basico'); // promo 2x
    expect(enPromo).toContain('chaqueta-rompevientos'); // precio tachado
    expect(enPromo).not.toContain('calza-capri');
  });

  it('relacionados: "completá el look" explícito y "también te puede gustar" sin repetir', () => {
    const { completaElLook, tambien } = relacionados(catalogo, porSlug('top-cruzado'));
    expect(completaElLook.map((p) => p.slug)).toEqual(['calza-scrunch']);
    expect(tambien).toHaveLength(4);
    const ids = tambien.map((p) => p.slug);
    expect(ids).not.toContain('top-cruzado');
    expect(ids).not.toContain('calza-scrunch');
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('filtros desde/hacia la URL', () => {
  it('lee filtros válidos', () => {
    const filtros = filtrosDesdeUrl(
      new URLSearchParams('talle=M&talle=S&color=negro&modelo=con-frunce&min=1000&max=2000&stock=1&orden=precio-asc&pagina=2&q=calza'),
    );
    expect(filtros).toEqual({
      talles: ['M', 'S'],
      colores: ['negro'],
      modelos: ['con-frunce'],
      precioMin: 1000,
      precioMax: 2000,
      conStock: true,
      orden: 'precio-asc',
      pagina: 2,
      q: 'calza',
    });
  });

  it('acepta valores separados por coma y deduplica', () => {
    expect(filtrosDesdeUrl(new URLSearchParams('talle=S,M,S')).talles).toEqual(['S', 'M']);
  });

  it('ignora basura sin romper', () => {
    const filtros = filtrosDesdeUrl(
      new URLSearchParams('talle=<script>&color=Negro!&modelo=hack&min=-5&max=abc&orden=drop&pagina=999&stock=si'),
    );
    expect(filtros).toEqual(FILTROS_VACIOS);
  });

  it('descarta un máximo menor al mínimo', () => {
    const filtros = filtrosDesdeUrl(new URLSearchParams('min=2000&max=1000'));
    expect([filtros.precioMin, filtros.precioMax]).toEqual([2000, null]);
  });

  it('serializa en forma canónica (orden fijo, sin defaults) e ida y vuelta', () => {
    const filtros = f({ talles: ['L', 'S'], colores: ['negro', 'bordo'], orden: 'nuevos', pagina: 2, conStock: true });
    const url = filtrosAUrl(filtros).toString();
    expect(url).toBe('talle=S&talle=L&color=bordo&color=negro&stock=1&orden=nuevos&pagina=2');
    expect(filtrosDesdeUrl(new URLSearchParams(url))).toEqual({ ...filtros, talles: ['S', 'L'], colores: ['bordo', 'negro'] });
    expect(filtrosAUrl(filtros, { conPagina: false }).has('pagina')).toBe(false);
    expect(filtrosAUrl(FILTROS_VACIOS).toString()).toBe('');
  });
});

describe('filtrar y ordenar', () => {
  const todos = catalogo.productos;

  it('filtra por talle y color en la misma variante', () => {
    const r = filtrar(todos, f({ colores: ['bordo'], talles: ['XL'] }));
    expect(r.map((p) => p.slug).sort()).toEqual(['calza-scrunch']);
  });

  it('"solo con stock" exige una variante disponible que cumpla los demás filtros', () => {
    const p = producto({
      variantes: [
        { ...porSlug('top-basico').variantes[0]!, talle: 'S', disponible: 0 },
        { ...porSlug('top-basico').variantes[1]!, talle: 'M', disponible: 5 },
      ],
    });
    expect(filtrar([p], f({ talles: ['S'] }))).toHaveLength(1);
    expect(filtrar([p], f({ talles: ['S'], conStock: true }))).toHaveLength(0);
    expect(filtrar([p], f({ talles: ['M'], conStock: true }))).toHaveLength(1);
  });

  it('filtra por modelo y rango de precio', () => {
    expect(filtrar(todos, f({ modelos: ['sin-frunce'] })).every((p) => p.etiquetas.includes('sin-frunce'))).toBe(true);
    const r = filtrar(todos, f({ precioMin: 1000, precioMax: 1500 }));
    expect(r.length).toBeGreaterThan(0);
    expect(r.every((p) => p.precio_lista >= 1000 && p.precio_lista <= 1500)).toBe(true);
  });

  it('ordena por precio y deja los agotados al final', () => {
    const agotado = producto({ precio_lista: 1, variantes: porSlug('top-basico').variantes.map((v) => ({ ...v, disponible: 0 })) });
    const asc = ordenar([...todos, agotado], 'precio-asc');
    expect(asc.at(-1)).toBe(agotado);
    const precios = asc.slice(0, -1).map((p) => p.precio_lista);
    expect(precios).toEqual([...precios].sort((a, b) => a - b));
    const desc = ordenar(todos, 'precio-desc').map((p) => p.precio_lista);
    expect(desc).toEqual([...desc].sort((a, b) => b - a));
  });

  it('destacados primero; nuevos primero; más vendidos primero', () => {
    const destacados = ordenar(todos, 'destacados');
    const primerNoDestacado = destacados.findIndex((p) => !p.destacado);
    expect(destacados.slice(primerNoDestacado).some((p) => p.destacado)).toBe(false);
    expect(ordenar(todos, 'nuevos')[0]!.es_nuevo).toBe(true);
    const vendido = producto({ ventas_count: 999 });
    expect(ordenar([...todos, vendido], 'vendidos')[0]).toBe(vendido);
  });

  it('calcula facetas del conjunto base', () => {
    const fac = facetas(todos);
    expect(fac.talles).toEqual(['S', 'M', 'L', 'XL']);
    expect(fac.colores.map((c) => c.slug)).toContain('rosa-fucsia');
    expect(fac.modelos.map((m) => m.valor)).toEqual(['con-frunce', 'sin-frunce', 'tiro-alto', 'con-soporte']);
    expect(fac.precio).toEqual({ min: 790, max: 2490 });
    expect(facetas([]).precio).toBeNull();
  });
});

describe('búsqueda', () => {
  const slugs = (q: string) => buscar(catalogo, q).map((p) => p.slug);

  it('encuentra por nombre, ignorando tildes, mayúsculas y plurales', () => {
    expect(slugs('CALZAS')).toEqual(expect.arrayContaining(['calza-scrunch', 'calza-lisa-tiro-alto', 'calza-capri']));
    expect(slugs('campera')).toEqual(['campera-polar']);
    expect(slugs('rompevient')).toEqual(['chaqueta-rompevientos']);
  });

  it('encuentra por color y por categoría', () => {
    expect(slugs('bordo')).toEqual(expect.arrayContaining(['calza-scrunch', 'top-espalda-abierta']));
    expect(slugs('chaquetas')).toEqual(expect.arrayContaining(['chaqueta-rompevientos', 'campera-polar']));
  });

  it('exige todas las palabras y prioriza el nombre', () => {
    // El conjunto también es un top bordó; el top cruzado no viene en bordó.
    expect(slugs('top bordo')).toEqual(['top-espalda-abierta', 'conjunto-scrunch']);
    expect(slugs('calza scrunch')[0]).toBe('calza-scrunch');
  });

  it('consultas vacías o sin resultados', () => {
    expect(slugs('')).toEqual([]);
    expect(slugs('de la')).toEqual([]);
    expect(slugs('zapatillas')).toEqual([]);
  });
});

describe('listar (paginación acumulada)', () => {
  const muchos = Array.from({ length: 30 }, (_, i) => producto({ orden: i, nombre: `P${i}` }));

  it('pagina de a POR_PAGINA y avisa si hay más', () => {
    const p1 = listar(muchos, f({}));
    expect(p1.productos).toHaveLength(POR_PAGINA);
    expect(p1.total).toBe(30);
    expect(p1.hayMas).toBe(true);
    const p3 = listar(muchos, f({ pagina: 3 }));
    expect(p3.productos).toHaveLength(30);
    expect(p3.hayMas).toBe(false);
  });

  it('respeta la relevancia de la búsqueda con orden por defecto', () => {
    const base = buscar(catalogo, 'calza scrunch');
    expect(listar(base, f({}), { porRelevancia: true }).productos[0]!.slug).toBe('calza-scrunch');
  });
});
