import { describe, expect, it } from 'vitest';
import { escaparHtml, idAncla, markdownAHtml, markdownATexto } from '../../src/lib/markdown';

describe('markdownAHtml', () => {
  it('párrafos, saltos, negrita e itálica', () => {
    expect(markdownAHtml('Hola **mundo**\ncon *estilo* y _onda_\n\nOtro párrafo')).toBe(
      '<p>Hola <strong>mundo</strong><br>con <em>estilo</em> y <em>onda</em></p><p>Otro párrafo</p>',
    );
  });

  it('listas', () => {
    expect(markdownAHtml('- 88% poliamida\n- 12% elastano')).toBe('<ul><li>88% poliamida</li><li>12% elastano</li></ul>');
  });

  it('links seguros (internos y externos)', () => {
    expect(markdownAHtml('[talles](/guia)')).toBe('<p><a href="/guia">talles</a></p>');
    expect(markdownAHtml('[ig](https://instagram.com/sheglam.uy)')).toBe(
      '<p><a href="https://instagram.com/sheglam.uy" rel="noopener nofollow" target="_blank">ig</a></p>',
    );
  });

  it.each([
    ['<script>alert(1)</script>', '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>'],
    ['<img src=x onerror=alert(1)>', '<p>&lt;img src=x onerror=alert(1)&gt;</p>'],
    ['[x](javascript:alert(1))', '<p>x)</p>'],
    ['[x](//evil.com)', '<p>x</p>'],
    ['[x](data:text/html,hola)', '<p>x</p>'],
    ['[x](/ok"onmouseover="alert(1))', '<p><a href="/ok&quot;onmouseover=&quot;alert(1">x</a>)</p>'],
    ['**<b>hola</b>**', '<p><strong>&lt;b&gt;hola&lt;/b&gt;</strong></p>'],
  ])('neutraliza HTML/JS: %s', (entrada, esperado) => {
    expect(markdownAHtml(entrada)).toBe(esperado);
  });

  it('no confunde asteriscos sueltos ni palabras con guión bajo', () => {
    expect(markdownAHtml('2 * 3 = 6')).toBe('<p>2 * 3 = 6</p>');
    expect(markdownAHtml('tiro_alto_extra')).toBe('<p>tiro_alto_extra</p>');
  });

  it('texto vacío', () => {
    expect(markdownAHtml('  \n\n ')).toBe('');
  });
});

describe('markdownATexto / escaparHtml', () => {
  it('saca marcas para metadatos', () => {
    expect(markdownATexto('**Calza** con [frunce](/x)\n- tiro alto')).toBe('Calza con frunce tiro alto');
  });
  it('escapa los 5 caracteres', () => {
    expect(escaparHtml(`<a href="x" title='y'>&</a>`)).toBe('&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  });
});

describe('títulos ## y ###', () => {
  it('genera h2/h3 con id para anclas (sin tildes ni signos)', () => {
    expect(markdownAHtml('## Envíos al interior\n\n### ¿Cómo sigo mi pedido?')).toBe(
      '<h2 id="envios-al-interior">Envíos al interior</h2><h3 id="como-sigo-mi-pedido">¿Cómo sigo mi pedido?</h3>',
    );
  });

  it('un título pegado a su texto corta el bloque', () => {
    expect(markdownAHtml('## Pagos\nCon **Mercado Pago**\n- cuotas\n\n- uno\n- dos')).toBe(
      '<h2 id="pagos">Pagos</h2><p>Con <strong>Mercado Pago</strong><br>- cuotas</p><ul><li>uno</li><li>dos</li></ul>',
    );
  });

  it('ids repetidos no se pisan', () => {
    expect(markdownAHtml('## Talles\n\n## Talles')).toBe('<h2 id="talles">Talles</h2><h2 id="talles-2">Talles</h2>');
  });

  it('# y #### no son títulos', () => {
    expect(markdownAHtml('# Uno\n\n#### Cuatro')).toBe('<p># Uno</p><p>#### Cuatro</p>');
  });

  it.each([
    ['## <script>alert(1)</script>', '<h2 id="script-alert-1-script">&lt;script&gt;alert(1)&lt;/script&gt;</h2>'],
    ['### "><img src=x onerror=alert(1)>', '<h3 id="img-src-x-onerror-alert-1">&quot;&gt;&lt;img src=x onerror=alert(1)&gt;</h3>'],
    ['## [x](javascript:alert(1))', '<h2 id="x">x)</h2>'],
  ])('no se puede inyectar HTML por los títulos: %s', (entrada, esperado) => {
    expect(markdownAHtml(entrada)).toBe(esperado);
  });

  it('idAncla solo deja [a-z0-9-]', () => {
    expect(idAncla('Política de Privacidad 🤎')).toBe('politica-de-privacidad');
    expect(idAncla('"><svg onload=x>')).toBe('svg-onload-x');
    expect(idAncla('🤎')).toBe('seccion');
  });

  it('markdownATexto saca los #', () => {
    expect(markdownATexto('## Envíos\nGratis')).toBe('Envíos Gratis');
  });
});
