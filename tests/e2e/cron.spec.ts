/**
 * Cron Triggers sobre la tienda corriendo (src/worker.ts → scheduled → los endpoints, por el mismo handler).
 * El servidor de desarrollo expone /cdn-cgi/local/scheduled (solo local: en Cloudflare no existe). Contra el
 * Supabase local, el Mercado Pago falso y el emulador de Resend.
 */
import { randomUUID } from 'node:crypto';
import { expect, test, type APIRequestContext } from '@playwright/test';
import { CRON_AVISOS_STOCK, CRON_RECONCILIAR_MP } from '../../src/lib/cron/programado';
import { SUPABASE_LOCAL, catalogoLocal, contactoUnico, ipUnica, sqlLocal } from './datos';

/** Dispara un Cron Trigger como lo haría Cloudflare. outcome 'exception' si el handler tiró. */
async function disparar(request: APIRequestContext, cron: string): Promise<string> {
  const r = await request.get(`/cdn-cgi/local/scheduled?format=json&cron=${encodeURIComponent(cron)}`);
  expect(r.status(), await r.text()).toBe(200);
  return ((await r.json()) as { outcome: string }).outcome;
}

/** La variante con más unidades: reservar una un momento no le cambia nada a los otros tests. */
async function varianteHolgada() {
  const catalogo = await catalogoLocal();
  const [mejor] = catalogo.productos.flatMap((p) => p.variantes).sort((a, b) => b.disponible - a.disponible);
  return mejor!;
}

test('Cron de reconciliación: un pedido de Mercado Pago sin pagar y vencido se cancela y libera la reserva', async ({ request, baseURL }) => {
  const variante = await varianteHolgada();
  const headers = { origin: baseURL!, 'cf-connecting-ip': ipUnica() };
  const datos = {
    items: [{ varianteId: variante.id, cantidad: 1 }],
    contacto: contactoUnico(),
    envio: { metodo: 'retiro_salinas' },
    metodoPago: 'mercadopago',
    aceptaTerminos: true,
  };
  const previa = await request.post('/api/checkout/mercadopago', { headers, data: { ...datos, totalEsperado: 0, claveIdempotencia: randomUUID() } });
  expect(previa.status(), await previa.text()).toBe(409);
  const { totales } = (await previa.json()) as { totales: { total: number } };
  const alta = await request.post('/api/checkout/mercadopago', { headers, data: { ...datos, totalEsperado: totales.total, claveIdempotencia: randomUUID() } });
  expect(alta.status(), await alta.text()).toBe(201);
  const numero = Number(((await alta.json()) as { pedido: { numero: string } }).pedido.numero.slice(3));
  const estado = async () =>
    (await sqlLocal<{ estado: string; con_order: boolean }>(`select estado, mp_order_id is not null as con_order from public.orders where numero = ${String(numero)}`))[0];

  // Con la reserva vigente, el cron no lo toca.
  expect(await disparar(request, CRON_RECONCILIAR_MP)).toBe('ok');
  expect(await estado()).toEqual({ estado: 'pendiente_pago', con_order: true });

  await sqlLocal(`update public.orders set reserva_vence_at = now() - interval '1 hour' where numero = ${String(numero)}`);
  expect(await disparar(request, CRON_RECONCILIAR_MP)).toBe('ok');
  expect(await estado()).toEqual({ estado: 'cancelado', con_order: true });
});

test('Cron de avisos de stock: manda el aviso encolado, con links al sitio', async ({ request, baseURL }) => {
  const variante = await varianteHolgada();
  const { email } = contactoUnico();
  await sqlLocal(`insert into public.stock_alerts (variant_id, email, consentimiento_at, encolado_at) values ('${variante.id}', '${email}', now(), now())`);
  expect(await disparar(request, CRON_AVISOS_STOCK)).toBe('ok');
  const textos = async () => {
    const r = await fetch(`${SUPABASE_LOCAL}/__test/emails?para=${encodeURIComponent(email)}`, { headers: { 'content-type': 'application/json' } });
    return ((await r.json()) as { texto: string }[]).map((e) => e.texto);
  };
  await expect.poll(async () => (await textos()).length).toBe(1);
  expect((await textos())[0]).toContain(`${baseURL!}/avisos-stock/baja?id=`);
});
