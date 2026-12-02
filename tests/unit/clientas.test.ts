/**
 * Fase 6b sin base: firmas HMAC de los links (confirmar / baja), normalización del email, anti-enumeración
 * (la misma respuesta y el mismo tiempo exista o no el email / el pedido), Turnstile por acción, línea de
 * tiempo del seguimiento, avisos de stock, CSV del panel y plantillas de email.
 */
import { describe, expect, it, vi } from 'vitest';
import { celdaCsv, csvSuscriptoras, AccionClientasSchema, filtrosSuscriptoras, nombreArchivoCsv } from '../../src/lib/admin/clientas';
import { enviarAvisosStock, procesarAvisoStock, urlFicha } from '../../src/lib/clientas/avisos-stock';
import { EmailClientaSchema, conTiempoMinimo, marcado, normalizarEmailClienta, type DepsClientas } from '../../src/lib/clientas/comun';
import { claveLinks, firmarLink, urlFirmada, verificarConfirmacion, verificarLink } from '../../src/lib/clientas/firmas';
import {
  MENSAJE_NEWSLETTER_OK,
  esBajaUnClic,
  procesarConfirmacion,
  procesarSuscripcion,
  solicitudNewsletterDesdeFormulario,
} from '../../src/lib/clientas/newsletter';
import type { RepositorioClientas, ResultadoSuscribir, Seguimiento } from '../../src/lib/clientas/repositorio';
import { MENSAJE_SEGUIMIENTO_NO_ENCONTRADO, consultarSeguimiento, lineaDeTiempo } from '../../src/lib/clientas/seguimiento';
import { TIEMPO_MINIMO_SEGUIMIENTO_MS } from '../../src/lib/checkout/limites';
import { emailAvisoStock, emailConfirmarNewsletter } from '../../src/lib/email/plantillas-clientas';
import { emailEstadoPedido } from '../../src/lib/email/plantillas';
import { crearEnviadorResend, type MensajeEmail } from '../../src/lib/email/resend';
import type { RepositorioPedidos } from '../../src/lib/pedidos/repositorio';

const SECRETO = 'secreto-de-prueba-de-los-links-de-clientas';
const ID = '3f0b6a7e-4c1d-4e2f-9a8b-1c2d3e4f5a6b';

// ---------------------------------------------------------------------------
describe('firmas de los links (HMAC)', () => {
  it('confirmación: válida hasta que vence; adulterada, de otro propósito o de otro secreto, no', async () => {
    const clave = await claveLinks(SECRETO);
    const vence = 2_000_000_000;
    const consentimiento = 1_796_000_000_123_456;
    const firma = await firmarLink(clave, 'confirmar', ID, { vence, consentimiento });
    const ahora = (vence - 10) * 1000;
    const link = { id: ID, vence: String(vence), consentimiento: String(consentimiento), firma };
    expect(await verificarLink(clave, 'confirmar', link, ahora)).toBe(ID);
    expect(await verificarLink(clave, 'confirmar', { ...link, id: ID.toUpperCase() }, ahora)).toBe(ID);
    expect(await verificarConfirmacion(clave, link, ahora)).toEqual({ id: ID, consentimiento });
    // Vencida.
    expect(await verificarLink(clave, 'confirmar', link, (vence + 1) * 1000)).toBeNull();
    expect(await verificarConfirmacion(clave, link, (vence + 1) * 1000)).toBeNull();
    // Otro vencimiento (alargarlo a mano) u otro id: no.
    expect(await verificarLink(clave, 'confirmar', { ...link, vence: String(vence + 3600) }, ahora)).toBeNull();
    expect(await verificarLink(clave, 'confirmar', { ...link, id: ID.replace('3f0b', '3f0c') }, ahora)).toBeNull();
    // Otro consentimiento (hacer pasar un link viejo por uno de una re-alta), o sin él: no.
    for (const otro of [String(consentimiento + 1), String(consentimiento * 2), '0', '', 'abc', '1'.repeat(17), null, undefined]) {
      expect(await verificarConfirmacion(clave, { ...link, consentimiento: otro }, ahora), String(otro)).toBeNull();
    }
    // La misma firma no sirve para dar de baja.
    expect(await verificarLink(clave, 'baja-newsletter', { id: ID, firma })).toBeNull();
    // Otro secreto.
    const otra = await claveLinks('otro-secreto-del-servidor-de-prueba');
    expect(await verificarLink(otra, 'confirmar', link, ahora)).toBeNull();
    // Firmar una confirmación sin vencimiento/consentimiento (o una baja con ellos) es un error de programación.
    await expect(firmarLink(clave, 'confirmar', ID, { vence, consentimiento: 1.5 })).rejects.toThrow();
    await expect((firmarLink as (...a: unknown[]) => Promise<string>)(clave, 'confirmar', ID)).rejects.toThrow();
    await expect((firmarLink as (...a: unknown[]) => Promise<string>)(clave, 'baja-newsletter', ID, { vence, consentimiento })).rejects.toThrow();
  });

  it('baja: no vence; un vencimiento agregado o una firma con otro formato se rechazan', async () => {
    const clave = await claveLinks(SECRETO);
    const firma = await firmarLink(clave, 'baja-newsletter', ID);
    expect(await verificarLink(clave, 'baja-newsletter', { id: ID, firma })).toBe(ID);
    expect(await verificarLink(clave, 'baja-aviso', { id: ID, firma })).toBeNull();
    expect(await verificarLink(clave, 'baja-newsletter', { id: ID, firma, vence: '1' })).toBeNull();
    expect(await verificarLink(clave, 'baja-newsletter', { id: ID, firma, consentimiento: '1' })).toBeNull();
    for (const malo of ['', 'x', `${firma}=`, firma.slice(1), null, undefined]) {
      expect(await verificarLink(clave, 'baja-newsletter', { id: ID, firma: malo })).toBeNull();
    }
    for (const id of ['', 'no-es-uuid', `${ID}x`, null]) expect(await verificarLink(clave, 'baja-newsletter', { id, firma })).toBeNull();
    expect(await verificarLink(clave, 'confirmar', { id: ID, firma, vence: 'mañana' })).toBeNull();
  });

  it('urlFirmada arma el link con id (sin el email: nada personal en la URL)', async () => {
    const clave = await claveLinks(SECRETO);
    const url = new URL(await urlFirmada(clave, 'https://sheglam.uy', 'confirmar', ID, { vence: 1_900_000_000, consentimiento: 1_796_000_000_000_001 }));
    expect(url.pathname).toBe('/newsletter/confirmar');
    expect([...url.searchParams.keys()]).toEqual(['id', 'v', 'c', 'f']);
    expect(url.searchParams.get('c')).toBe('1796000000000001');
    const recibido = { id: url.searchParams.get('id'), vence: url.searchParams.get('v'), consentimiento: url.searchParams.get('c'), firma: url.searchParams.get('f') };
    expect(await verificarConfirmacion(clave, recibido, 0)).toEqual({ id: ID, consentimiento: 1_796_000_000_000_001 });
    expect(new URL(await urlFirmada(clave, 'https://sheglam.uy', 'baja-aviso', ID)).pathname).toBe('/avisos-stock/baja');
    await expect(claveLinks('')).rejects.toThrow();
  });
});

// ---------------------------------------------------------------------------
describe('email de la clienta', () => {
  it('normaliza: espacios, mayúsculas y caracteres de ancho completo', () => {
    expect(normalizarEmailClienta('  Ana.Lopez@Gmail.COM ')).toBe('ana.lopez@gmail.com');
    expect(normalizarEmailClienta('ａｎａ@test.uy')).toBe('ana@test.uy');
    expect(EmailClientaSchema.parse(' FLOR+promo@Test.UY ')).toBe('flor+promo@test.uy');
  });

  it('rechaza lo que no es un email, más de 120 caracteres o algo que no es texto', () => {
    for (const malo of ['', 'sin-arroba', 'a@', '@b.uy', 'a b@c.uy', `${'x'.repeat(116)}@b.uy`, 42, null]) {
      expect(EmailClientaSchema.safeParse(malo).success, String(malo)).toBe(false);
    }
  });

  it('checkbox de un formulario común o JSON', () => {
    expect([true, 'on', '1', 'true'].map(marcado)).toEqual([true, true, true, true]);
    expect([false, '', 'off', undefined, 1].map(marcado)).toEqual([false, false, false, false, false]);
    expect(solicitudNewsletterDesdeFormulario({ email: 'a@b.uy', consentimiento: 'on', origen: 'footer', 'cf-turnstile-response': 'tok' })).toEqual({
      email: 'a@b.uy',
      consentimiento: true,
      origen: 'footer',
      turnstile: 'tok',
    });
    expect(solicitudNewsletterDesdeFormulario({})).toEqual({ email: '', consentimiento: false, origen: undefined });
    expect(esBajaUnClic({ 'List-Unsubscribe': 'One-Click' })).toBe(true);
    expect(esBajaUnClic({ confirmar: '1' })).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Dobles
// ---------------------------------------------------------------------------
function repoFalso(espera = 0): RepositorioPedidos & { limitarTasas: ReturnType<typeof vi.fn> } {
  return {
    limitarTasas: vi.fn(async () => espera),
    registrarAvisoAdmin: vi.fn(async () => ({ ok: false, motivo: 'sin_email' })),
  } as unknown as RepositorioPedidos & { limitarTasas: ReturnType<typeof vi.fn> };
}

function clientasFalso(parcial: Partial<RepositorioClientas> = {}): RepositorioClientas {
  const no = () => Promise.reject(new Error('no se esperaba esta llamada'));
  return {
    suscribirNewsletter: no,
    confirmarNewsletter: no,
    bajaNewsletter: no,
    crearAvisoStock: no,
    reclamarAvisosStock: no,
    devolverAvisoStock: no,
    bajaAvisosStock: no,
    seguimientoPedido: no,
    ...parcial,
  };
}

function depsFalsas(parcial: Partial<DepsClientas> = {}): DepsClientas {
  return {
    repo: repoFalso(),
    clientas: clientasFalso(),
    secreto: SECRETO,
    ip: '2001:db8:1:2::3',
    hostname: 'sheglam.uy',
    origen: 'https://sheglam.uy',
    whatsapp: 'https://wa.me/59899000000',
    esperar: async () => undefined,
    ...parcial,
  };
}

/** fetch de siteverify que aprueba con esa acción y ese host. */
const siteverify = (action: string, hostname = 'sheglam.uy') =>
  (async () => new Response(JSON.stringify({ success: true, action, hostname }), { status: 200 })) as unknown as typeof fetch;

// ---------------------------------------------------------------------------
describe('newsletter: anti-enumeración y protecciones', () => {
  const CONSENTIMIENTO = 1_796_000_000_654_321;
  const resultado = (motivo: ResultadoSuscribir['motivo'], enviar = motivo === 'enviar'): ResultadoSuscribir => ({
    enviar,
    motivo,
    id: ID,
    consentimiento: CONSENTIMIENTO,
    alerta_cuota: false,
  });

  it('la MISMA respuesta exista o no el email (nueva, ya activa, intervalo, tope, cuota)', async () => {
    const respuestas = [];
    const enviados: MensajeEmail[] = [];
    for (const motivo of ['enviar', 'activa', 'intervalo', 'destinatario', 'subtope', 'cuota'] as const) {
      const deps = depsFalsas({ clientas: clientasFalso({ suscribirNewsletter: async () => resultado(motivo) }), email: { enviar: async (m) => void enviados.push(m) } });
      const consola = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      respuestas.push(await procesarSuscripcion({ email: 'ana@test.uy', consentimiento: true, origen: 'footer' }, deps));
      consola.mockRestore();
    }
    for (const r of respuestas) expect(r).toEqual({ status: 200, cuerpo: { ok: true, mensaje: MENSAJE_NEWSLETTER_OK } });
    // Solo la nueva recibió el email de confirmación (con el link firmado y el de baja).
    expect(enviados).toHaveLength(1);
    expect(enviados[0]!.texto).toMatch(new RegExp(`https://sheglam\\.uy/newsletter/confirmar\\?id=[0-9a-f-]{36}&v=\\d+&c=${String(CONSENTIMIENTO)}&f=`));
    expect(enviados[0]!.encabezados).toMatchObject({ 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
  });

  it('validación: sin consentimiento o con un email inválido no llega a la base ni al rate limit', async () => {
    const deps = depsFalsas();
    expect(await procesarSuscripcion({ email: 'ana@test.uy', consentimiento: false }, deps)).toMatchObject({ status: 400, cuerpo: { error: 'validacion', campo: 'consentimiento' } });
    expect(await procesarSuscripcion({ email: 'no-es-email', consentimiento: true }, deps)).toMatchObject({ status: 400, cuerpo: { campo: 'email' } });
    expect(await procesarSuscripcion('basura', deps)).toMatchObject({ status: 400 });
    expect((deps.repo as unknown as { limitarTasas: ReturnType<typeof vi.fn> }).limitarTasas).not.toHaveBeenCalled();
  });

  it('rate limit de la conexión: 429 con el link de WhatsApp', async () => {
    const deps = depsFalsas({ repo: repoFalso(120) });
    expect(await procesarSuscripcion({ email: 'ana@test.uy', consentimiento: true }, deps)).toMatchObject({
      status: 429,
      cuerpo: { error: 'limite', whatsapp: 'https://wa.me/59899000000', reintentarEnSegundos: 120 },
    });
  });

  it('Turnstile: sin token no toca nada; el token tiene que ser de la acción "newsletter"', async () => {
    const llamadas: string[] = [];
    const clientas = clientasFalso({
      suscribirNewsletter: async () => {
        llamadas.push('base');
        return resultado('activa');
      },
    });
    const sinToken = depsFalsas({ clientas, turnstile: { secreto: 'secreto-real-de-turnstile', fetch: siteverify('newsletter') } });
    expect(await procesarSuscripcion({ email: 'ana@test.uy', consentimiento: true }, sinToken)).toMatchObject({ status: 400, cuerpo: { error: 'turnstile' } });
    expect((sinToken.repo as unknown as { limitarTasas: ReturnType<typeof vi.fn> }).limitarTasas).not.toHaveBeenCalled();

    const consola = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const otraAccion = depsFalsas({ clientas, turnstile: { secreto: 'secreto-real-de-turnstile', fetch: siteverify('checkout') } });
    expect(await procesarSuscripcion({ email: 'ana@test.uy', consentimiento: true, turnstile: 'tok' }, otraAccion)).toMatchObject({ status: 400, cuerpo: { error: 'turnstile' } });
    consola.mockRestore();
    expect(llamadas).toEqual([]);

    const bien = depsFalsas({ clientas, turnstile: { secreto: 'secreto-real-de-turnstile', fetch: siteverify('newsletter') } });
    expect(await procesarSuscripcion({ email: 'ana@test.uy', consentimiento: true, turnstile: 'tok' }, bien)).toMatchObject({ status: 200 });
    expect(llamadas).toEqual(['base']);
  });

  it('sin enviador en desarrollo: el link va a linkDesarrollo; un error de la base es 503 sin detalles', async () => {
    const links: string[] = [];
    const deps = depsFalsas({ clientas: clientasFalso({ suscribirNewsletter: async () => resultado('enviar') }), linkDesarrollo: (_d, url) => void links.push(url) });
    await procesarSuscripcion({ email: 'ana@test.uy', consentimiento: true }, deps);
    expect(links[0]).toMatch(/\/newsletter\/confirmar\?/);

    const consola = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const roto = depsFalsas({ clientas: clientasFalso({ suscribirNewsletter: async () => Promise.reject(new Error('caída')) }) });
    expect(await procesarSuscripcion({ email: 'ana@test.uy', consentimiento: true }, roto)).toMatchObject({ status: 503, cuerpo: { error: 'interno' } });
    consola.mockRestore();
  });

  it('confirmar: un link inválido no consulta la base', async () => {
    const deps = depsFalsas();
    expect(await procesarConfirmacion({ id: ID, vence: '1', consentimiento: '1', firma: 'A'.repeat(43) }, deps)).toEqual({ resultado: 'invalido' });
  });

  it('confirmar: pasa a la base el consentimiento firmado en el link; una baja previa se muestra como tal', async () => {
    const links: string[] = [];
    const llamadas: [string, number][] = [];
    let estado: 'confirmada' | 'baja' = 'confirmada';
    const deps = depsFalsas({
      clientas: clientasFalso({
        suscribirNewsletter: async () => resultado('enviar'),
        confirmarNewsletter: async (id, consentimiento) => {
          llamadas.push([id, consentimiento]);
          return { ok: estado === 'confirmada', estado };
        },
      }),
      linkDesarrollo: (_d, url) => void links.push(url),
    });
    await procesarSuscripcion({ email: 'ana@test.uy', consentimiento: true }, deps);
    const u = new URL(links[0]!);
    const link = { id: u.searchParams.get('id'), vence: u.searchParams.get('v'), consentimiento: u.searchParams.get('c'), firma: u.searchParams.get('f') };
    expect(await procesarConfirmacion(link, deps)).toEqual({ resultado: 'confirmada' });
    estado = 'baja';
    expect(await procesarConfirmacion(link, deps)).toEqual({ resultado: 'baja_previa' });
    expect(llamadas).toEqual([
      [ID, CONSENTIMIENTO],
      [ID, CONSENTIMIENTO],
    ]);
  });
});

// ---------------------------------------------------------------------------
describe('tiempo mínimo de respuesta', () => {
  it('espera lo que falta hasta el mínimo, también si la tarea falla', async () => {
    let reloj = 1000;
    const esperas: number[] = [];
    const deps = { ahora: () => reloj, esperar: async (ms: number) => void esperas.push(ms) };
    await conTiempoMinimo(deps, 600, async () => {
      reloj += 150;
    });
    await expect(
      conTiempoMinimo(deps, 600, async () => {
        reloj += 50;
        throw new Error('x');
      }),
    ).rejects.toThrow('x');
    await conTiempoMinimo(deps, 600, async () => {
      reloj += 900;
    });
    expect(esperas).toEqual([450, 550]);
  });
});

// ---------------------------------------------------------------------------
const PEDIDO: Seguimiento = {
  numero: 'SG-000123',
  estado: 'enviado',
  creado_at: '2026-11-20T12:00:00Z',
  metodo_envio: 'agencia_interior',
  metodo_pago: 'transferencia',
  agencia: 'DAC',
  seguimiento: 'DAC-1',
  reserva_vence_at: null,
  total: 2490,
  items: [{ nombre: 'Top', talle: 'S', color: 'Negro', cantidad: 1 }],
  eventos: [
    { estado: 'pendiente_pago', fecha: '2026-11-20T12:00:00Z' },
    { estado: 'pagado', fecha: '2026-11-21T12:00:00Z' },
    { estado: 'preparando', fecha: '2026-11-22T12:00:00Z' },
    { estado: 'enviado', fecha: '2026-11-23T12:00:00Z' },
  ],
};

describe('seguimiento: anti-enumeración', () => {
  function relojFalso() {
    let reloj = 0;
    const esperas: number[] = [];
    return { reloj: () => reloj, avanzar: (ms: number) => (reloj += ms), esperas, deps: { ahora: () => reloj, esperar: async (ms: number) => void esperas.push(ms) } };
  }

  it('el pedido que no existe y el email que no coincide dan EXACTAMENTE lo mismo, y tardan lo mismo', async () => {
    const r = relojFalso();
    // La base tarda distinto según el caso: el servidor iguala el total al mínimo.
    const clientas = clientasFalso({
      seguimientoPedido: async (numero, email) => {
        r.avanzar(numero === 123 ? 80 : 20);
        return numero === 123 && email === 'ana@test.uy' ? PEDIDO : null;
      },
    });
    const deps = depsFalsas({ clientas, ...r.deps });
    const emailMal = await consultarSeguimiento({ numero: 'SG-000123', email: 'otra@test.uy' }, deps);
    const noExiste = await consultarSeguimiento({ numero: 'SG-999999', email: 'ana@test.uy' }, deps);
    const bien = await consultarSeguimiento({ numero: 'sg-123', email: ' Ana@Test.uy ' }, deps);
    expect(emailMal).toEqual({ resultado: 'no_encontrado' });
    expect(noExiste).toEqual(emailMal);
    expect(bien).toEqual({ resultado: 'encontrado', pedido: PEDIDO });
    expect(r.esperas).toEqual([TIEMPO_MINIMO_SEGUIMIENTO_MS - 80, TIEMPO_MINIMO_SEGUIMIENTO_MS - 20, TIEMPO_MINIMO_SEGUIMIENTO_MS - 80]);
    // Un solo texto para los dos casos (no dice cuál de los dos datos falló).
    expect(MENSAJE_SEGUIMIENTO_NO_ENCONTRADO).toContain('ese número y ese email');
  });

  it('un error de la base también espera el mínimo (no se distingue por el tiempo)', async () => {
    const r = relojFalso();
    const consola = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const deps = depsFalsas({ clientas: clientasFalso({ seguimientoPedido: async () => Promise.reject(new Error('caída')) }), ...r.deps });
    expect(await consultarSeguimiento({ numero: 'SG-000001', email: 'a@test.uy' }, deps)).toEqual({ resultado: 'error' });
    consola.mockRestore();
    expect(r.esperas).toEqual([TIEMPO_MINIMO_SEGUIMIENTO_MS]);
  });

  it('formato inválido, rate limit y Turnstile, antes de consultar', async () => {
    const deps = depsFalsas();
    expect(await consultarSeguimiento({ numero: 'abc', email: 'a@test.uy' }, deps)).toMatchObject({ resultado: 'invalido', campo: 'numero' });
    expect(await consultarSeguimiento({ numero: 'SG-1', email: 'nada' }, deps)).toMatchObject({ resultado: 'invalido', campo: 'email' });
    expect(await consultarSeguimiento({ numero: 'SG-1', email: 'a@test.uy' }, depsFalsas({ repo: repoFalso(60) }))).toEqual({ resultado: 'limite', reintentarEnSegundos: 60 });
    const conTurnstile = depsFalsas({ turnstile: { secreto: 'secreto-real', fetch: siteverify('seguimiento') } });
    expect(await consultarSeguimiento({ numero: 'SG-1', email: 'a@test.uy' }, conTurnstile)).toEqual({ resultado: 'turnstile' });
  });
});

describe('seguimiento: línea de tiempo', () => {
  it('enviado por agencia: pasos hechos con fecha, el actual con agencia y seguimiento, el que falta pendiente', () => {
    const pasos = lineaDeTiempo(PEDIDO);
    expect(pasos.map((p) => [p.clave, p.estado])).toEqual([
      ['pendiente_pago', 'hecho'],
      ['pagado', 'hecho'],
      ['preparando', 'hecho'],
      ['enviado', 'actual'],
      ['entregado', 'pendiente'],
    ]);
    expect(pasos[3]).toMatchObject({ titulo: 'Enviado', fecha: '2026-11-23T12:00:00Z', detalle: 'Por DAC. Número de seguimiento: DAC-1' });
    expect(pasos[4]!.fecha).toBeNull();
  });

  it('pendiente, retiro en Salinas y Mercado Pago', () => {
    const pendiente = lineaDeTiempo({ ...PEDIDO, estado: 'pendiente_pago', metodo_pago: 'mercadopago', eventos: PEDIDO.eventos.slice(0, 1) });
    expect(pendiente[0]).toMatchObject({ estado: 'actual', detalle: 'Esperando la confirmación de Mercado Pago.' });
    const retiro = lineaDeTiempo({ ...PEDIDO, estado: 'entregado', metodo_envio: 'retiro_salinas', eventos: [...PEDIDO.eventos, { estado: 'entregado', fecha: '2026-11-24T12:00:00Z' }] });
    expect(retiro.map((p) => p.titulo)).toEqual(['Recibimos tu pedido', 'Pago confirmado', 'Lo estamos preparando', 'Listo para retirar en Salinas', 'Retirado']);
    expect(retiro[3]!.detalle).toBeNull();
  });

  it('cancelado: los pasos a los que llegó y "Cancelado" al final', () => {
    const pasos = lineaDeTiempo({
      ...PEDIDO,
      estado: 'cancelado',
      eventos: [PEDIDO.eventos[0]!, PEDIDO.eventos[1]!, { estado: 'cancelado', fecha: '2026-11-22T00:00:00Z' }],
    });
    expect(pasos.map((p) => [p.clave, p.estado])).toEqual([
      ['pendiente_pago', 'hecho'],
      ['pagado', 'hecho'],
      ['cancelado', 'actual'],
    ]);
    expect(pasos[2]!.fecha).toBe('2026-11-22T00:00:00Z');
  });
});

// ---------------------------------------------------------------------------
describe('avisos de stock', () => {
  const V = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

  it('la misma respuesta si se creó, si ya existía o si el buzón llegó al tope', async () => {
    const respuestas = [];
    for (const motivo of ['creado', 'ya_existe', 'maximo'] as const) {
      const deps = depsFalsas({ clientas: clientasFalso({ crearAvisoStock: async () => ({ ok: true, motivo }) }) });
      respuestas.push(await procesarAvisoStock({ varianteId: V, email: 'ana@test.uy', consentimiento: true }, deps));
    }
    expect(respuestas[1]).toEqual(respuestas[0]);
    expect(respuestas[2]).toEqual(respuestas[0]);
    expect(respuestas[0]).toMatchObject({ status: 200, cuerpo: { ok: true } });
  });

  it('variante con stock (409) o que ya no existe (404); sin consentimiento, 400', async () => {
    const con = (motivo: 'hay_stock' | 'variante') => depsFalsas({ clientas: clientasFalso({ crearAvisoStock: async () => ({ ok: false, motivo }) }) });
    expect(await procesarAvisoStock({ varianteId: V, email: 'ana@test.uy', consentimiento: true }, con('hay_stock'))).toMatchObject({ status: 409 });
    expect(await procesarAvisoStock({ varianteId: V, email: 'ana@test.uy', consentimiento: true }, con('variante'))).toMatchObject({ status: 404 });
    expect(await procesarAvisoStock({ varianteId: V, email: 'ana@test.uy' }, depsFalsas())).toMatchObject({ status: 400, cuerpo: { campo: 'consentimiento' } });
    expect(await procesarAvisoStock({ varianteId: 'x', email: 'ana@test.uy', consentimiento: true }, depsFalsas())).toMatchObject({ status: 400, cuerpo: { campo: 'varianteId' } });
  });

  it('sin enviador no reclama nada (los avisos esperan encolados)', async () => {
    const consola = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await enviarAvisosStock(depsFalsas())).toEqual({ enviados: 0, fallidos: 0, cuotaAgotada: false, quedan: 0 });
    consola.mockRestore();
  });

  it('link a la ficha con color y talle', () => {
    expect(urlFicha('https://sheglam.uy', { slug: 'calza-scrunch', color: 'Bordó', talle: 'S' })).toBe('https://sheglam.uy/producto/calza-scrunch?color=bordo&talle=S');
  });
});

// ---------------------------------------------------------------------------
describe('panel: CSV y formularios', () => {
  it('celdas CSV: comillas y sin fórmulas', () => {
    expect(celdaCsv('ana@test.uy')).toBe('"ana@test.uy"');
    expect(celdaCsv('a"b')).toBe('"a""b"');
    for (const peligroso of ['=HYPERLINK("x")', '+1', '-2', '@SUM(A1)', '\tx']) expect(celdaCsv(peligroso).startsWith(`"'`)).toBe(true);
  });

  it('CSV con BOM, CRLF y el link de baja', () => {
    const csv = csvSuscriptoras([
      { id: ID, email: '=mala@test.uy', origen: 'footer', consentimiento_at: '2026-11-01T00:00:00Z', confirmado_at: '2026-11-02T00:00:00Z', link_baja: 'https://sheglam.uy/newsletter/baja?id=x&f=y' },
    ]);
    expect(csv.startsWith('﻿email,confirmada_el,consentimiento_el,origen,link_baja\r\n')).toBe(true);
    expect(csv).toContain(`"'=mala@test.uy","2026-11-02T00:00:00Z","2026-11-01T00:00:00Z","Pie de página","https://sheglam.uy/newsletter/baja?id=x&f=y"\r\n`);
    expect(nombreArchivoCsv(new Date('2026-11-30T02:00:00Z'))).toBe('suscriptoras-activas-2026-11-29.csv');
  });

  it('acciones del panel validadas', () => {
    expect(AccionClientasSchema.safeParse({ accion: 'baja', id: ID }).success).toBe(true);
    expect(AccionClientasSchema.safeParse({ accion: 'baja', id: 'x' }).success).toBe(false);
    const ajustes = AccionClientasSchema.parse({ accion: 'ajustes', max_emails_suscripciones_dia: '0', max_avisos_stock_por_email: '10', version: '2026-11-30T00:00:00.000Z' });
    expect(ajustes).toMatchObject({ max_emails_suscripciones_dia: 0, max_avisos_stock_por_email: 10 });
    expect(AccionClientasSchema.safeParse({ accion: 'ajustes', max_emails_suscripciones_dia: '-1', max_avisos_stock_por_email: '10', version: '2026-11-30T00:00:00Z' }).success).toBe(false);
    expect(AccionClientasSchema.safeParse({ accion: 'ajustes', max_emails_suscripciones_dia: '5', max_avisos_stock_por_email: '0', version: '2026-11-30T00:00:00Z' }).success).toBe(false);
    expect(filtrosSuscriptoras(new URLSearchParams('estado=bajas&pagina=2'))).toEqual({ estado: 'bajas', pagina: 2 });
    expect(filtrosSuscriptoras(new URLSearchParams('estado=<x>&pagina=-1'))).toEqual({ estado: 'activas', pagina: 1 });
  });
});

// ---------------------------------------------------------------------------
describe('emails a clientas', () => {
  it('confirmación y aviso: escapan el HTML, llevan la baja y las cabeceras RFC 8058', () => {
    const c = emailConfirmarNewsletter({ confirmar: 'https://sheglam.uy/newsletter/confirmar?id=1&v=2&f=3', baja: 'https://sheglam.uy/newsletter/baja?id=1&f=4' });
    expect(c.html).toContain('href="https://sheglam.uy/newsletter/confirmar?id=1&amp;v=2&amp;f=3"');
    expect(c.encabezados).toEqual({ 'List-Unsubscribe': '<https://sheglam.uy/newsletter/baja?id=1&f=4>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' });
    const a = emailAvisoStock({ producto: '<b>Top</b>', talle: 'S', color: 'Negro', urlProducto: 'https://sheglam.uy/producto/top?color=negro&talle=S', urlBaja: 'https://sheglam.uy/avisos-stock/baja?id=1&f=2' });
    expect(a.asunto).toBe('¡Volvió <b>Top</b> en talle S! 🤎');
    expect(a.html).not.toContain('<b>Top</b>');
    expect(a.html).toContain('&lt;b&gt;Top&lt;/b&gt;');
    expect(a.texto).toContain('https://sheglam.uy/avisos-stock/baja?id=1&f=2');
  });

  it('el email de estado lleva el link a /seguimiento', () => {
    const e = emailEstadoPedido({ tipo: 'enviado', numero: 'SG-000001', items: [], total: 100, metodoEnvio: 'entrega_montevideo', agencia: null, seguimiento: null, urlSeguimiento: 'https://sheglam.uy/seguimiento' });
    expect(e.texto).toContain('https://sheglam.uy/seguimiento');
  });

  it('Resend: cabeceras del email y otra base de la API (emulador)', async () => {
    const pedidos: { url: string; cuerpo: Record<string, unknown> }[] = [];
    const fetchFalso = (async (url: string, init?: RequestInit) => {
      pedidos.push({ url, cuerpo: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    const enviador = crearEnviadorResend('re_x', { fetch: fetchFalso, apiUrl: 'http://localhost:54321/resend/' })!;
    await enviador.enviar({ para: 'a@test.uy', asunto: 'x', html: 'h', texto: 't', encabezados: { 'List-Unsubscribe': '<u>' } });
    await crearEnviadorResend('re_x', { fetch: fetchFalso })!.enviar({ para: 'a@test.uy', asunto: 'x', html: 'h', texto: 't' });
    expect(pedidos[0]).toMatchObject({ url: 'http://localhost:54321/resend/emails', cuerpo: { headers: { 'List-Unsubscribe': '<u>' } } });
    expect(pedidos[1]!.url).toBe('https://api.resend.com/emails');
    expect(pedidos[1]!.cuerpo['headers']).toBeUndefined();
  });
});
