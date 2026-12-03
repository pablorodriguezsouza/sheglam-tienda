/**
 * Cron Triggers de Cloudflare (src/worker.ts → scheduled): qué endpoint llama cada trigger, con qué request y
 * qué queda en los logs. Sin red: `atender` (el handler del adaptador) es de mentira.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { CRON_AVISOS_STOCK, CRON_RECONCILIAR_MP, ejecutarTareaProgramada, origenPublico, type EntornoProgramado } from '../../src/lib/cron/programado';

const SECRETO = 'secreto-del-cron-de-prueba-0123456789abcdef';
const SITIO = 'https://tienda.ejemplo.test';
const OK_RECONCILIAR = { ok: true, revisados: 2, pagados: 1, cancelados: 1, sinCambios: 0, errores: 0 };
const OK_AVISOS = { ok: true, enviados: 3, fallidos: 0, cuotaAgotada: false, quedan: 0 };

const json = (status: number, cuerpo: unknown) => new Response(JSON.stringify(cuerpo), { status, headers: { 'content-type': 'application/json' } });

let info: MockInstance;
let errores: MockInstance;
beforeEach(() => {
  info = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  errores = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const logDe = (espia: MockInstance) => espia.mock.calls.flat().map(String).join('\n');
const todoElLog = () => `${logDe(info)}\n${logDe(errores)}`;

function entorno(responder: (peticion: Request) => Response | Promise<Response>, cambios: Partial<EntornoProgramado> = {}) {
  const peticiones: Request[] = [];
  const e: EntornoProgramado = {
    secreto: SECRETO,
    sitio: SITIO,
    produccion: true,
    atender: async (peticion) => {
      peticiones.push(peticion);
      return responder(peticion);
    },
    ...cambios,
  };
  return { e, peticiones };
}

describe('configuración', () => {
  it('wrangler.jsonc tiene la entrada propia y exactamente los triggers que atiende el código', () => {
    const ruta = join(import.meta.dirname, '..', '..', 'wrangler.jsonc');
    const { config, error } = ts.parseConfigFileTextToJson(ruta, readFileSync(ruta, 'utf8'));
    expect(error).toBeUndefined();
    const wrangler = config as { main?: string; triggers?: { crons?: string[] } };
    expect(wrangler.main).toBe('./src/worker.ts');
    expect(wrangler.triggers?.crons).toEqual([CRON_RECONCILIAR_MP, CRON_AVISOS_STOCK]);
  });

  it('la reconciliación corre cada 15 minutos y los avisos cada 30, sin coincidir en el mismo minuto', () => {
    expect(CRON_RECONCILIAR_MP).toBe('*/15 * * * *');
    expect(CRON_AVISOS_STOCK).toBe('7,37 * * * *');
  });
});

describe('cada trigger llama a su endpoint', () => {
  it.each([
    [CRON_RECONCILIAR_MP, '/api/mercadopago/reconciliar', OK_RECONCILIAR],
    [CRON_AVISOS_STOCK, '/api/avisos-stock/enviar', OK_AVISOS],
  ])('%s → POST %s con el Bearer y el origen público; loguea status y contadores', async (cron, ruta, cuerpo) => {
    const { e, peticiones } = entorno(() => json(200, cuerpo));
    await expect(ejecutarTareaProgramada(cron, e)).resolves.toBeUndefined();
    expect(peticiones).toHaveLength(1);
    const p = peticiones[0]!;
    expect(p.method).toBe('POST');
    expect(p.url).toBe(`${SITIO}${ruta}`);
    expect(p.headers.get('authorization')).toBe(`Bearer ${SECRETO}`);
    // Sin cuerpo ni Content-Type: como el curl del workflow (el origin check de Astro la deja pasar).
    expect(p.headers.get('content-type')).toBeNull();
    expect(p.body).toBeNull();
    expect(logDe(info)).toContain(`status 200 ${JSON.stringify(cuerpo)}`);
    expect(errores).not.toHaveBeenCalled();
    expect(todoElLog()).not.toContain(SECRETO);
  });

  it('el origen sale del sitio público aunque venga con barra o con path', async () => {
    const { e, peticiones } = entorno(() => json(200, OK_RECONCILIAR), { sitio: `${SITIO}/algo/` });
    await ejecutarTareaProgramada(CRON_RECONCILIAR_MP, e);
    expect(peticiones[0]!.url).toBe(`${SITIO}/api/mercadopago/reconciliar`);
  });

  it('el secreto con espacios alrededor se recorta (como en el endpoint)', async () => {
    const { e, peticiones } = entorno(() => json(200, OK_RECONCILIAR), { secreto: `  ${SECRETO}\n` });
    await ejecutarTareaProgramada(CRON_RECONCILIAR_MP, e);
    expect(peticiones[0]!.headers.get('authorization')).toBe(`Bearer ${SECRETO}`);
  });

  it('un cron que el código no conoce no llama a nada y falla', async () => {
    const { e, peticiones } = entorno(() => json(200, OK_RECONCILIAR));
    await expect(ejecutarTareaProgramada('0 3 * * *', e)).rejects.toThrow(/cron desconocido/);
    expect(peticiones).toHaveLength(0);
    expect(logDe(errores)).toContain('0 3 * * *');
  });
});

describe('falta configuración', () => {
  it.each([undefined, null, '', '   '])('sin CRON_SECRET (%j): no hace nada y lo deja como error en el log', async (secreto) => {
    const { e, peticiones } = entorno(() => json(200, OK_RECONCILIAR), { secreto });
    await expect(ejecutarTareaProgramada(CRON_RECONCILIAR_MP, e)).resolves.toBeUndefined();
    expect(peticiones).toHaveLength(0);
    expect(logDe(errores)).toContain('falta CRON_SECRET');
  });

  it.each([undefined, '', 'no es una url', 'http://localhost:4321', 'https://localhost', 'https://127.0.0.1:8787', 'https://[::1]', 'https://algo.localhost', 'http://tienda.ejemplo.test'])(
    'en producción el sitio %j no sirve (los links de los emails): no llama a nada y falla',
    async (sitio) => {
      const { e, peticiones } = entorno(() => json(200, OK_RECONCILIAR), { sitio });
      await expect(ejecutarTareaProgramada(CRON_RECONCILIAR_MP, e)).rejects.toThrow(/PUBLIC_SITE_URL/);
      expect(peticiones).toHaveLength(0);
      expect(logDe(errores)).toContain('PUBLIC_SITE_URL');
      expect(todoElLog()).not.toContain(SECRETO);
    },
  );

  it('fuera de producción vale localhost', () => {
    expect(origenPublico('http://localhost:4321', false)).toBe('http://localhost:4321');
    expect(origenPublico('ftp://localhost', false)).toBeNull();
    expect(origenPublico(SITIO, true)).toBe(SITIO);
  });
});

describe('fallos', () => {
  it.each([
    [401, { ok: false }],
    [500, { ok: false }],
    [503, { ok: false }],
    [200, { ok: false }],
  ])('status %i con %j: error en el log y la invocación falla', async (status, cuerpo) => {
    const { e } = entorno(() => json(status, cuerpo));
    await expect(ejecutarTareaProgramada(CRON_RECONCILIAR_MP, e)).rejects.toThrow(`status ${String(status)}`);
    expect(logDe(errores)).toContain(`status ${String(status)} {"ok":false}`);
    expect(info).not.toHaveBeenCalled();
    expect(todoElLog()).not.toContain(SECRETO);
  });

  it('una respuesta que no es JSON: falla y el cuerpo no se loguea', async () => {
    const { e } = entorno(() => new Response('<html>clienta@ejemplo.uy</html>', { status: 200 }));
    await expect(ejecutarTareaProgramada(CRON_AVISOS_STOCK, e)).rejects.toThrow('status 200');
    expect(todoElLog()).not.toContain('clienta@ejemplo.uy');
  });

  it('si el handler tira, se loguea solo el tipo de error (ni el mensaje ni el secreto)', async () => {
    const { e } = entorno(() => Promise.reject(new TypeError(`clienta@ejemplo.uy ${SECRETO}`)));
    await expect(ejecutarTareaProgramada(CRON_RECONCILIAR_MP, e)).rejects.toThrow('TypeError');
    expect(logDe(errores)).toContain('TypeError');
    expect(todoElLog()).not.toContain('clienta@ejemplo.uy');
    expect(todoElLog()).not.toContain(SECRETO);
  });

  it('del JSON solo van al log los contadores (números y sí/no): nunca textos', async () => {
    const { e } = entorno(() => json(200, { ...OK_AVISOS, email: 'clienta@ejemplo.uy', detalle: { nombre: 'Noelia' }, secreto: SECRETO }));
    await ejecutarTareaProgramada(CRON_AVISOS_STOCK, e);
    expect(logDe(info)).toContain(JSON.stringify(OK_AVISOS));
    expect(todoElLog()).not.toContain('clienta@ejemplo.uy');
    expect(todoElLog()).not.toContain('Noelia');
    expect(todoElLog()).not.toContain(SECRETO);
  });

  it.each([
    [CRON_RECONCILIAR_MP, { ...OK_RECONCILIAR, errores: 1 }],
    [CRON_AVISOS_STOCK, { ...OK_AVISOS, fallidos: 2 }],
  ])('%s con algo sin resolver: queda como error en el log, sin marcar la invocación como fallida', async (cron, cuerpo) => {
    const { e } = entorno(() => json(200, cuerpo));
    await expect(ejecutarTareaProgramada(cron, e)).resolves.toBeUndefined();
    expect(logDe(errores)).toContain(JSON.stringify(cuerpo));
    expect(info).not.toHaveBeenCalled();
  });

  it('el fallo de una tarea no impide la otra', async () => {
    const { e, peticiones } = entorno((p) => (p.url.endsWith('/reconciliar') ? Promise.reject(new Error('caído')) : json(200, OK_AVISOS)));
    const r = await Promise.allSettled([ejecutarTareaProgramada(CRON_RECONCILIAR_MP, e), ejecutarTareaProgramada(CRON_AVISOS_STOCK, e)]);
    expect(r.map((x) => x.status)).toEqual(['rejected', 'fulfilled']);
    expect(peticiones).toHaveLength(2);
    expect(logDe(info)).toContain('avisos de stock: status 200');
  });
});
