/** Lo deshabilitado en Configuración no se muestra (ni se niega): todas las combinaciones. */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import demo from '../../src/data/catalogo-demo.json';
import { datosCarrito } from '../../src/lib/carrito/datos';
import { CatalogoSchema, type ConfigPublica } from '../../src/lib/catalogo/tipos';
import { ventajasDe } from '../../src/lib/catalogo/ventajas';
import { METODOS_ENVIO, type MetodoEnvio } from '../../src/lib/checkout/contrato';
import { anunciosRespaldo, cuandoEnEfectivo, enviosActivos, fraseTodoUruguay, resumenEnvios } from '../../src/lib/envios';
import { markdownAHtml } from '../../src/lib/markdown';
import { faqAHtml, interpolar, parsearPagina, valoresTienda } from '../../src/lib/paginas';
import { resolverEnvio } from '../../src/lib/pedidos/envio';

const catalogo = CatalogoSchema.parse(demo);
const DIR = join(__dirname, '../../src/content/paginas');

function configCon(habilitados: readonly MetodoEnvio[], efectivo: readonly MetodoEnvio[] = ['retiro_salinas', 'entrega_montevideo']): ConfigPublica {
  const h = (m: MetodoEnvio) => habilitados.includes(m);
  return {
    ...catalogo.config,
    envio_gratis_umbral: 3500,
    efectivo_metodos_envio: [...efectivo],
    envios: {
      retiro_salinas: { habilitado: h('retiro_salinas'), direccion: 'Calle de Prueba 123', horarios: 'a coordinar' },
      entrega_montevideo: { habilitado: h('entrega_montevideo'), precio: 250, dias: 'Martes' },
      agencia_interior: { habilitado: h('agencia_interior'), modo: 'paga_al_recibir', agencias: ['DAC'] },
    },
  };
}

/** Las 8 combinaciones de los 3 métodos. */
const COMBINACIONES = Array.from({ length: 8 }, (_, n) => METODOS_ENVIO.filter((_m, i) => (n >> i) & 1));

function html(archivo: string, config: ConfigPublica): string {
  const p = parsearPagina(readFileSync(join(DIR, archivo), 'utf8'));
  const md = interpolar(p.cuerpo, { ...valoresTienda(config), email: 'a@b.uy', instagram: '@sheglam.uy' });
  return `${p.descripcion} ${p.acordeon ? faqAHtml(md) : markdownAHtml(md)}`;
}

describe.each(COMBINACIONES.map((c) => [c.join(' + ') || 'ninguno', c] as const))('envíos habilitados: %s', (_nombre, habilitados) => {
  const config = configCon(habilitados);
  const activos = enviosActivos(config);
  const paginas = readdirSync(DIR).filter((f) => f.endsWith('.md'));
  const envios = html('envios.md', config);
  const todo = paginas.map((f) => html(f, config)).join(' ');

  it('/envios: solo los títulos habilitados, sin huérfanos ni negaciones', () => {
    expect(envios.includes('Retiro en Salinas</h2>')).toBe(activos.retiro);
    expect(envios.includes('Entregas en Montevideo</h2>')).toBe(activos.montevideo);
    expect(envios.includes('Envíos al interior</h2>')).toBe(activos.interior);
    expect(envios).not.toMatch(/<\/h2>\s*(<h2|$)/);
    expect(envios.includes('Envío gratis')).toBe(activos.despacho);
    expect(envios.includes('coordinamos juntas')).toBe(!activos.alguno);
  });

  it('ninguna página ofrece ni niega lo deshabilitado', () => {
    expect(todo).not.toMatch(/no (estamos|hacemos)|por ahora no/i);
    if (!activos.retiro) expect(todo).not.toMatch(/retir[ao]r? en Salinas|Retiros en Salinas|Calle de Prueba|presencialmente en Salinas/i);
    if (!activos.montevideo) expect(todo).not.toMatch(/entregas? en Montevideo|a tu casa/i);
    if (!activos.interior) expect(todo).not.toMatch(/al interior|por agencia|la demora depende/i);
    expect(todo.includes('Efectivo:</strong>')).toBe(activos.efectivo.length > 0);
    if (!activos.efectivo.includes('retiro_salinas')) expect(todo).not.toContain('al retirar');
  });

  it('pie de página, anuncios de respaldo, franja, descripciones y carrito', () => {
    const pie = resumenEnvios(activos);
    const anuncios = anunciosRespaldo(activos, [{ texto: 'neutro' }]).map((a) => a.texto).join(' | ');
    for (const texto of [pie, anuncios]) {
      expect(/retiros en salinas/i.test(texto)).toBe(activos.retiro);
      expect(/entregas en montevideo/i.test(texto)).toBe(activos.montevideo);
      expect(/envíos a todo el país/i.test(texto)).toBe(activos.interior);
    }
    if (!activos.alguno) expect([pie, anuncios]).toEqual(['Coordinamos tu entrega por WhatsApp.', 'neutro']);
    expect(ventajasDe(config).some((v) => v.id === 'retiro')).toBe(activos.retiro);
    expect(fraseTodoUruguay(activos) !== '').toBe(activos.interior);
    expect(datosCarrito({ ...catalogo, config }, []).envioGratisUmbral).toBe(activos.despacho ? 3500 : null);
  });
});

describe('efectivo', () => {
  it('refleja con qué envíos habilitados se acepta', () => {
    expect(cuandoEnEfectivo(enviosActivos(configCon(METODOS_ENVIO)).efectivo)).toBe('al retirar o contra entrega');
    expect(cuandoEnEfectivo(enviosActivos(configCon(['retiro_salinas', 'agencia_interior'])).efectivo)).toBe('al retirar');
    expect(cuandoEnEfectivo(enviosActivos(configCon(['entrega_montevideo'])).efectivo)).toBe('contra entrega');
    expect(cuandoEnEfectivo(enviosActivos(configCon(['agencia_interior'])).efectivo)).toBe('');
    expect(cuandoEnEfectivo(enviosActivos(configCon(METODOS_ENVIO, [])).efectivo)).toBe('');
  });

  it('los mensajes del servidor tampoco nombran envíos deshabilitados', () => {
    const config = configCon(['entrega_montevideo', 'agencia_interior']);
    const entrada = { envios: config.envios as never, efectivoMetodosEnvio: ['retiro_salinas', 'entrega_montevideo'] as MetodoEnvio[] };
    expect(resolverEnvio({ metodo: 'agencia_interior', departamento: 'Rocha', localidad: 'Rocha', agencia: 'DAC' }, 'efectivo', entrada)).toMatchObject({
      motivo: 'El pago en efectivo es solo con entrega en Montevideo. Elegí transferencia o cambiá el envío.',
    });
    const sinAgencia = { ...entrada, envios: configCon(['entrega_montevideo']).envios as never };
    expect(resolverEnvio({ metodo: 'entrega_montevideo', departamento: 'Rocha', direccion: 'Calle 1' }, 'transferencia', sinAgencia)).toMatchObject({
      motivo: 'La entrega a domicilio es solo en Montevideo.',
    });
  });
});

describe('bloques {{#clave}}', () => {
  it('anidan, desaparecen si el valor está vacío y fallan mal escritos', () => {
    expect(interpolar('a{{#x}} b{{#y}} c{{/y}}{{/x}}.', { x: 'si', y: '' })).toBe('a b.');
    expect(() => interpolar('{{#typo}}x{{/typo}}', {})).toThrow(/typo/);
    expect(() => interpolar('{{#x}}sin cerrar', { x: 'si' })).toThrow(/mal cerrado/);
  });
});
