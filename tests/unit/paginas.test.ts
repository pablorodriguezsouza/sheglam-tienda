import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import demo from '../../src/data/catalogo-demo.json';
import { CatalogoSchema, type ConfigPublica } from '../../src/lib/catalogo/tipos';
import { faqAHtml, interpolar, parsearPagina, valoresTienda } from '../../src/lib/paginas';
import { markdownAHtml } from '../../src/lib/markdown';
import { enlacesFooter } from '../../src/config/site';

const CONFIG: ConfigPublica = CatalogoSchema.parse(demo).config;
const DIR = join(__dirname, '../../src/content/paginas');
const EXTRAS = { email: 'hola@ejemplo.uy', instagram: '[@sheglam.uy](https://www.instagram.com/sheglam.uy/)' };

describe('parsearPagina', () => {
  it('lee frontmatter y cuerpo', () => {
    const p = parsearPagina('---\ntitulo: "Envíos"\ndescripcion: Todo sobre envíos\nborrador_legal: true\n---\n\n## Hola\r\n');
    expect(p).toEqual({ titulo: 'Envíos', descripcion: 'Todo sobre envíos', borradorLegal: true, acordeon: false, cuerpo: '## Hola' });
  });

  it('exige frontmatter con titulo y descripcion', () => {
    expect(() => parsearPagina('## Sin frontmatter')).toThrow(/frontmatter/);
    expect(() => parsearPagina('---\ntitulo: X\n---\nhola')).toThrow(/descripcion/);
  });
});

describe('interpolar', () => {
  it('reemplaza {{clave}} y falla con claves desconocidas', () => {
    expect(interpolar('Desde {{ umbral }}.', { umbral: '$ 3.500' })).toBe('Desde $ 3.500.');
    expect(() => interpolar('{{typo}}', {})).toThrow(/typo/);
  });

  it('un valor de settings con HTML sale escapado', () => {
    const html = markdownAHtml(interpolar('Retiro: {{x}}', { x: '<img src=x onerror=alert(1)>' }));
    expect(html).toBe('<p>Retiro: &lt;img src=x onerror=alert(1)&gt;</p>');
  });
});

describe('valoresTienda', () => {
  it('toma envío gratis, envíos y plazos de settings', () => {
    const v = valoresTienda({ ...CONFIG, envio_gratis_umbral: 4200, horas_reserva_con_comprobante: 48 });
    expect(v['envio_gratis']).toContain('$ 4.200');
    expect(v['reserva_comprobante']).toBe('48 horas (2 días)');
    expect(v['reserva_transferencia']).toBe(`${String(CONFIG.horas_reserva_transferencia_inicial)} horas`);
    expect(v['agencia_interior']).toContain('DAC, UES o Correo Uruguayo');
    expect(v['entrega_montevideo']).toContain('$ 250');
    expect(v['cuotas']).toContain(String(CONFIG.cuotas_sin_interes_max));
  });

  it('marca como [COMPLETAR] la dirección "A confirmar" y respeta métodos deshabilitados', () => {
    const v = valoresTienda({
      ...CONFIG,
      envio_gratis_umbral: null,
      envios: { retiro_salinas: { habilitado: true, direccion: 'A confirmar', horarios: '' }, entrega_montevideo: { habilitado: false } },
    });
    expect(v['retiro_salinas']).toContain('[COMPLETAR: dirección de retiro en Salinas]');
    expect(v['retiro_salinas']).toContain('[COMPLETAR: horarios de retiro]');
    expect(v['entrega_montevideo']).toBe('');
    expect(v['agencia_interior']).toBe('');
    expect(v['envio_gratis']).toBe('El retiro en Salinas es siempre sin costo.');
  });

  it('precio fijo de agencia, sin descuentos y config de envíos inválida', () => {
    expect(valoresTienda({ ...CONFIG, envios: { agencia_interior: { habilitado: true, modo: 'precio_fijo', precio: 300 } } })['agencia_interior']).toContain(
      '$ 300',
    );
    const sinDescuento = valoresTienda({ ...CONFIG, descuento_transferencia_pct_override: 0, descuento_efectivo_pct: 0 });
    expect(sinDescuento['descuento_transferencia']).toBe('el precio de lista');
    expect(valoresTienda({ ...CONFIG, envios: { retiro_salinas: 'roto' } })['retiro_salinas']).toBe('');
    expect(valoresTienda({ ...CONFIG, cuotas_sin_interes_max: 1, horas_reserva_efectivo: 1 })['cuotas']).toBe('en un pago');
  });
});

describe('faqAHtml', () => {
  it('## son grupos y ### son acordeones con id', () => {
    expect(faqAHtml('Intro\n\n## Pagos\n\n### ¿Hay cuotas?\n\nSí, **6**.\n\n### ¿Y <b>?\nNo')).toBe(
      '<p>Intro</p><h2 id="pagos">Pagos</h2>' +
        '<details id="hay-cuotas"><summary>¿Hay cuotas?</summary><div class="respuesta"><p>Sí, <strong>6</strong>.</p></div></details>' +
        '<details id="y-b"><summary>¿Y &lt;b&gt;?</summary><div class="respuesta"><p>No</p></div></details>',
    );
  });
});

describe('páginas de src/content/paginas', () => {
  const archivos = readdirSync(DIR).filter((f) => f.endsWith('.md'));

  it('existen todas las del footer (menos las rutas propias)', () => {
    const slugs = archivos.map((f) => f.replace(/\.md$/, ''));
    // Rutas con su propia página en src/pages (no son markdown): el e2e de páginas verifica que respondan 200.
    const RUTAS_PROPIAS = ['/seguimiento'];
    for (const { href } of [...enlacesFooter.ayuda, ...enlacesFooter.marca, ...enlacesFooter.legal]) {
      if (RUTAS_PROPIAS.includes(href)) continue;
      expect(slugs).toContain(href.replace(/^\//, '').replace(/#.*$/, ''));
    }
  });

  it.each(archivos)('%s: parsea, interpola y no muestra borradores ni notas pendientes', (archivo) => {
    const pagina = parsearPagina(readFileSync(join(DIR, archivo), 'utf8'));
    const md = interpolar(pagina.cuerpo, { ...valoresTienda(CONFIG), ...EXTRAS });
    const html = pagina.acordeon ? faqAHtml(md) : markdownAHtml(md);
    expect(html.length).toBeGreaterThan(200);
    expect(pagina.descripcion.length).toBeLessThanOrEqual(170);
    expect(pagina.borradorLegal).toBe(false);
    expect(pagina.cuerpo).not.toMatch(/\[(COMPLETAR|VERIFICAR)/);
  });

  // Decisión de la dueña (docs/pendientes.md): el sitio no publica el aviso de arrepentimiento. Tampoco se
  // agrega ningún texto que lo niegue; los cambios y el link a su página siguen.
  it('ningún texto del sitio menciona el arrepentimiento; los cambios y su link siguen', () => {
    const src = join(__dirname, '../../src');
    const archivosSrc = (readdirSync(src, { recursive: true }) as string[]).filter((f) => /\.(md|astro|tsx?|json)$/.test(f));
    expect(archivosSrc.length).toBeGreaterThan(100);
    const conMencion = archivosSrc.filter((f) => /arrepent|17\.250/i.test(readFileSync(join(src, f), 'utf8')));
    expect(conMencion).toEqual([]);
    const leer = (ruta: string) => readFileSync(join(src, ruta), 'utf8');
    expect(leer('pages/producto/[slug].astro')).toContain('lo cambiamos. <a href="/cambios-y-devoluciones" class="underline">Ver política completa</a>');
    expect(leer('content/paginas/cambios-y-devoluciones.md')).toContain('## Cambios de talle o modelo');
    expect(leer('content/paginas/cambios-y-devoluciones.md')).not.toMatch(/no (hay|hacemos|aceptamos) devoluciones/i);
    expect(leer('content/paginas/terminos-y-condiciones.md')).toMatch(/## Cambios y devoluciones\r?\n\r?\nLas condiciones están en \[Cambios y devoluciones\]\(\/cambios-y-devoluciones\)\./);
  });

  it('la FAQ tiene el ancla de "Seguí tu pedido"', () => {
    const faq = parsearPagina(readFileSync(join(DIR, 'preguntas-frecuentes.md'), 'utf8'));
    expect(faqAHtml(interpolar(faq.cuerpo, { ...valoresTienda(CONFIG), ...EXTRAS }))).toContain('id="como-sigo-mi-pedido"');
  });
});

describe('textos que pidió la dueña', () => {
  const textos = import.meta.glob<string>('../../src/content/paginas/*.md', { query: '?raw', import: 'default', eager: true });
  const de = (slug: string) => Object.entries(textos).find(([ruta]) => ruta.endsWith(`/${slug}.md`))![1];

  it('sin horario de atención ni promesas de que el número de pedido llega por email', () => {
    for (const texto of Object.values(textos)) {
      expect(texto).not.toMatch(/horario de atención|10 a 19/i);
      expect(texto).not.toMatch(/email que te llega|email de tu compra/i);
    }
    for (const slug of ['contacto', 'preguntas-frecuentes']) expect(de(slug)).toMatch(/página de confirmación del pedido/);
  });
});

