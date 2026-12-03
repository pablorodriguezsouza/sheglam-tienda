/**
 * La entrada del Worker (src/worker.ts): `fetch` es el handler del adaptador sin envolver (misma CSP y mismos
 * headers) y `scheduled` pasa por ese mismo handler, con el env y el contexto de la invocación.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const { handle, secretoCron } = vi.hoisted(() => ({
  handle: vi.fn<(peticion: Request, env: unknown, contexto: unknown) => Promise<Response>>(),
  secretoCron: vi.fn<() => string | null>(),
}));
vi.mock('@astrojs/cloudflare/handler', () => ({ handle }));
vi.mock('../../src/lib/pedidos/repositorio-supabase', () => ({ secretoCron }));

const { default: worker } = await import('../../src/worker');
const { CRON_RECONCILIAR_MP } = await import('../../src/lib/cron/programado');

const SECRETO = 'secreto-del-cron-de-prueba-0123456789abcdef';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  handle.mockReset();
  secretoCron.mockReset();
});

describe('src/worker.ts', () => {
  it('fetch es el handler del adaptador, sin envolver', () => {
    expect(worker.fetch).toBe(handle);
  });

  it('scheduled llama al endpoint por el mismo handler, con env, contexto, CRON_SECRET y el sitio del build', async () => {
    vi.stubEnv('SITE', 'https://tienda.ejemplo.test');
    vi.stubEnv('PROD', true);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    secretoCron.mockReturnValue(SECRETO);
    handle.mockResolvedValue(new Response(JSON.stringify({ ok: true, errores: 0 }), { status: 200 }));
    const env = { ASSETS: {} };
    const contexto = { waitUntil: vi.fn(), passThroughOnException: vi.fn() };
    const red = vi.spyOn(globalThis, 'fetch');
    await worker.scheduled({ cron: CRON_RECONCILIAR_MP }, env as never, contexto as never);
    expect(handle).toHaveBeenCalledTimes(1);
    const [peticion, envRecibido, contextoRecibido] = handle.mock.calls[0]!;
    expect(peticion.url).toBe('https://tienda.ejemplo.test/api/mercadopago/reconciliar');
    expect(peticion.headers.get('authorization')).toBe(`Bearer ${SECRETO}`);
    expect(envRecibido).toBe(env);
    expect(contextoRecibido).toBe(contexto);
    expect(red).not.toHaveBeenCalled();
  });

  it('en producción, un build sin PUBLIC_SITE_URL (localhost) no llama a nada', async () => {
    vi.stubEnv('SITE', 'http://localhost:4321');
    vi.stubEnv('PROD', true);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    secretoCron.mockReturnValue(SECRETO);
    await expect(worker.scheduled({ cron: CRON_RECONCILIAR_MP }, {} as never, {} as never)).rejects.toThrow(/PUBLIC_SITE_URL/);
    expect(handle).not.toHaveBeenCalled();
  });
});
