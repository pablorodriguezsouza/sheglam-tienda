import { describe, expect, it } from 'vitest';
import { escaparHtml, markdownAHtml, markdownATexto } from '../../src/lib/markdown';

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
