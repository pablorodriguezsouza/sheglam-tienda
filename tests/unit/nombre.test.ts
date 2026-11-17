/**
 * #7: el nombre de la clienta (se muestra en la página del pedido y lo lee la tienda) solo admite letras
 * Unicode, marcas, espacio ASCII, apóstrofo, guion y punto; NFKC, espacios colapsados, 2 a 60 caracteres.
 */
import { describe, expect, it } from 'vitest';
import {
  MENSAJE_NOMBRE,
  MENSAJE_NOMBRE_CARACTERES,
  NombreSchema,
  normalizarNombre,
  primerNombre,
  saludoGracias,
} from '../../src/lib/checkout/contrato';
import { camposDeZod } from '../../src/lib/pedidos/checkout';
import { z } from 'zod';

const parsear = (valor: unknown) => NombreSchema.safeParse(valor);
const error = (valor: unknown) => {
  const r = z.object({ contacto: z.object({ nombre: NombreSchema }) }).safeParse({ contacto: { nombre: valor } });
  return r.success ? null : camposDeZod(r.error)['contacto.nombre'];
};

describe('nombre de la clienta', () => {
  it.each([
    ['Noelia Pérez', 'Noelia Pérez'],
    ['  María   José  O’Neill ', "María José O'Neill"],
    ["D'Alessandro", "D'Alessandro"],
    ['Ana-Laura Ruiz Jr.', 'Ana-Laura Ruiz Jr.'],
    ['José', 'José'], // é como e + tilde combinada (\p{M}) → NFKC la junta
    ['Ｍａｒíａ', 'María'], // ancho completo → normal
    ['Zoë Ñandú', 'Zoë Ñandú'],
    ['Дарья Иванова', 'Дарья Иванова'],
    ['Al', 'Al'],
  ])('acepta %j → %j', (entrada, esperado) => {
    const r = parsear(entrada);
    expect(r.success && r.data).toBe(esperado);
    expect(normalizarNombre(entrada)).toBe(esperado);
  });

  it.each([
    ['NBSP', 'Ana Pérez'],
    ['espacio angosto', 'Ana Pérez'],
    ['tab', 'Ana\tPérez'],
    ['salto de línea', 'Ana\nPérez'],
    ['números', 'Ana Pérez 2'],
    ['E2E', 'Prueba E2E'],
    ['URL', 'Ganaste entrá a http://malo.example'],
    ['ruta', 'malo.example/x'],
    ['HTML', '<b>Ana</b>'],
    ['arroba', 'ana@test.uy'],
    ['emoji', 'Ana 🤎'],
    ['zero width', 'An​a'],
    ['RTL override', 'Ana‮Pérez'],
    ['solo signos', ".-'"],
    ['una letra', 'A.'],
    // B6: "letras" que no se ven (rellenos de Hangul) y Default_Ignorable_Code_Point.
    ['relleno Hangul U+3164', 'ㅤㅤ'],
    ['relleno Hangul de ancho medio U+FFA0', 'ﾠﾠ ﾠ'],
    ['relleno Hangul inicial U+115F', 'ᅟᅠ'],
    ['relleno escondido entre letras', 'Anㅤa'],
    ['relleno como primer nombre', 'ㅤ Pérez'],
    ['selector de variación', 'Ana️ Pérez'],
    ['combining grapheme joiner', 'An͏a'],
    ['vocal inherente jemer', 'Ana឴'],
    ['soft hyphen', 'An­a'],
    // B6: más de 2 marcas combinantes seguidas (zalgo).
    ['3 marcas seguidas', 'Á̂̃na'],
    ['zalgo', 'Z͓͔͕͑͒algo'],
    // B6: tiene que empezar con una letra (el saludo usa la primera palabra).
    ['empieza con punto', '. Ana'],
    ['empieza con guion', '- Ana'],
    ['empieza con apóstrofo', "'Ana"],
    ['empieza con una marca', '́Ana'],
  ])('rechaza %s', (_caso, entrada) => {
    expect(parsear(entrada).success).toBe(false);
    expect(normalizarNombre(entrada)).toBeNull();
  });

  it('B6: hasta 2 marcas combinantes seguidas sí (vietnamita en forma descompuesta, tildes combinadas)', () => {
    expect(normalizarNombre('Nguyện')).toBe('Nguyện');
    expect(normalizarNombre('José')).toBe('José');
    expect(normalizarNombre('Ñandú Zoë')).toBe('Ñandú Zoë');
  });

  it('B6: "¡Gracias, !" es imposible: todo nombre aceptado saluda con letras que se ven', () => {
    const intentos = [
      'Ana Pérez',
      'ㅤ ㅤ',
      'ㅤAna',
      '. .',
      "' Ana",
      'A. Pérez',
      'Ma',
      'ᅟᅟ Ana',
      'Ana​',
      'Ｍａｒíａ',
      'D́́ Ana',
    ];
    for (const entrada of intentos) {
      const nombre = normalizarNombre(entrada);
      if (nombre === null) continue;
      const saludo = saludoGracias(nombre);
      expect(saludo, entrada).toMatch(/^¡Gracias, \p{L}[\p{L}\p{M}'.-]*!$/u);
      expect(saludo).not.toMatch(/[ᅟᅠㅤﾠ]/);
    }
    // Aunque llegue un nombre viejo o cargado a mano sin letras visibles: "¡Gracias!" a secas.
    expect(saludoGracias('ㅤ')).toBe('¡Gracias!');
    expect(saludoGracias('')).toBe('¡Gracias!');
    expect(saludoGracias('. - Ana')).toBe('¡Gracias, Ana!');
    expect(saludoGracias('ㅤ Ana')).toBe('¡Gracias, Ana!');
    expect(saludoGracias('Ana Pérez')).toBe('¡Gracias, Ana!');
  });

  it('mensajes: corto → "Escribí tu nombre…"; caracteres raros → "solo con letras"; largo → "Es demasiado largo"', () => {
    expect(error('N')).toBe(MENSAJE_NOMBRE);
    expect(error('   ')).toBe(MENSAJE_NOMBRE);
    expect(error(undefined)).toBe(MENSAJE_NOMBRE);
    expect(error('Ana Pérez')).toBe(MENSAJE_NOMBRE_CARACTERES);
    expect(error('a'.repeat(61))).toBe('Es demasiado largo');
    expect(error('a'.repeat(200))).toBe('Es demasiado largo');
    // Los espacios de más no cuentan (se colapsan antes de medir).
    expect(error(`${'a'.repeat(30)}${' '.repeat(10)}${'b'.repeat(29)}`)).toBeNull();
    expect(error('a'.repeat(60))).toBeNull();
  });

  it('el saludo usa el primer nombre, hasta 20 caracteres (sin cortar letras compuestas)', () => {
    expect(primerNombre('Ana Pérez')).toBe('Ana');
    expect(primerNombre('Maximilianaaaaaaaaaaaaaaaaaa López')).toBe('Maximilianaaaaaaaaaa');
    expect(Array.from(primerNombre('𝓐'.repeat(30)))).toHaveLength(20);
    expect(primerNombre('')).toBe('');
  });
});
