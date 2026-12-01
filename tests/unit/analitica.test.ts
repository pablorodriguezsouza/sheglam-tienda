import { describe, expect, it, vi } from 'vitest';
import {
  cargaGa4,
  cargaMeta,
  crearAnalitica,
  registrarCompraUnaVez,
  sanearItem,
  validarConfigAnalitica,
  type EntornoAnalitica,
  type EventoAnalitica,
  type ItemAnalitica,
  type VentanaAnalitica,
} from '../../src/lib/analitica';

const ITEM: ItemAnalitica = { id: '11111111-1111-4111-8111-111111111111', nombre: 'Calza Scrunch', precio: 1990, cantidad: 2, variante: 'M / Negro' };
const EVENTOS: EventoAnalitica[] = [
  { tipo: 'ver_producto', item: { ...ITEM, cantidad: 1 } },
  { tipo: 'agregar_al_carrito', items: [ITEM] },
  { tipo: 'iniciar_checkout', items: [ITEM], valor: 3980 },
  { tipo: 'compra', pedido: 'SG-000123', items: [{ nombre: 'Calza Scrunch', precio: 1990, cantidad: 2 }], valor: 3790, envio: 0 },
];
const ACTIVADAS = { metaPixelId: '1234567890', ga4Id: 'G-ABC1234' };

function entorno(config: EntornoAnalitica['config'], consentimiento: boolean) {
  const ventana: VentanaAnalitica = {};
  const scripts: string[] = [];
  const notificados: EventoAnalitica[] = [];
  const analitica = crearAnalitica({
    config,
    consentimiento: () => consentimiento,
    cargarScript: (src) => scripts.push(src),
    ventana,
    notificar: (e) => notificados.push(e),
  });
  return { analitica, ventana, scripts, notificados };
}

describe('analítica: sin consentimiento no se envía nada', () => {
  it('Meta Pixel y GA4 activados pero sin "Aceptar": no carga scripts ni define fbq/gtag', () => {
    const { analitica, ventana, scripts, notificados } = entorno(ACTIVADAS, false);
    for (const e of EVENTOS) analitica.registrar(e);
    expect(analitica.activar()).toBe(false);
    expect(scripts).toEqual([]);
    expect(ventana.fbq).toBeUndefined();
    expect(ventana.gtag).toBeUndefined();
    expect(ventana.dataLayer).toBeUndefined();
    // El aviso local (CustomEvent dentro de la página) sí sale: no es un envío a terceros.
    expect(notificados).toHaveLength(EVENTOS.length);
  });

  it('sin herramientas activadas tampoco, aunque haya consentimiento', () => {
    const { analitica, ventana, scripts } = entorno({ metaPixelId: null, ga4Id: null }, true);
    for (const e of EVENTOS) analitica.registrar(e);
    expect(scripts).toEqual([]);
    expect(ventana).toEqual({});
  });

  it('con consentimiento y activadas: carga cada herramienta una vez y manda los eventos estándar', () => {
    const { analitica, ventana, scripts } = entorno(ACTIVADAS, true);
    for (const e of EVENTOS) analitica.registrar(e);
    expect(scripts).toEqual(['https://connect.facebook.net/en_US/fbevents.js', 'https://www.googletagmanager.com/gtag/js?id=G-ABC1234']);
    const cola = (ventana.fbq?.queue ?? []) as unknown[][];
    expect(cola.map((args) => args.slice(0, 2))).toEqual([
      ['init', '1234567890'],
      ['track', 'PageView'],
      ['track', 'ViewContent'],
      ['track', 'AddToCart'],
      ['track', 'InitiateCheckout'],
      ['track', 'Purchase'],
    ]);
    expect(cola.at(-1)?.[3]).toEqual({ eventID: 'SG-000123' });
    const eventosGa4 = (ventana.dataLayer ?? []).map((a) => Array.from(a as ArrayLike<unknown>)).filter((a) => a[0] === 'event').map((a) => a[1]);
    expect(eventosGa4).toEqual(['view_item', 'add_to_cart', 'begin_checkout', 'purchase']);
  });
});

describe('analítica: cargas sin datos personales', () => {
  it('sanearItem descarta todo campo que no sea del producto', () => {
    const conDatos = { ...ITEM, email: 'clienta@ejemplo.com', telefono: '099123456', nombreClienta: 'Ana' } as ItemAnalitica;
    const limpio = sanearItem(conDatos);
    expect(Object.keys(limpio).sort()).toEqual(['cantidad', 'id', 'nombre', 'precio', 'variante']);
    expect(JSON.stringify(cargaMeta({ tipo: 'agregar_al_carrito', items: [conDatos] }))).not.toMatch(/clienta|099|Ana/);
    expect(JSON.stringify(cargaGa4({ tipo: 'agregar_al_carrito', items: [conDatos] }))).not.toMatch(/clienta|099|Ana/);
  });

  it('montos y cantidades saneados; moneda UYU; ids de pedido en la compra', () => {
    expect(sanearItem({ nombre: ' x ', precio: -5, cantidad: 0 })).toEqual({ nombre: 'x', precio: 0, cantidad: 1 });
    expect(sanearItem({ nombre: 'x', precio: Number.NaN, cantidad: 1000 })).toEqual({ nombre: 'x', precio: 0, cantidad: 99 });
    const [nombre, datos] = cargaGa4(EVENTOS[3]!);
    expect(nombre).toBe('purchase');
    expect(datos).toMatchObject({ currency: 'UYU', value: 3790, transaction_id: 'SG-000123', shipping: 0 });
    expect(cargaMeta(EVENTOS[1]!)[1]).toMatchObject({ currency: 'UYU', value: 3980, content_ids: [ITEM.id], content_type: 'product' });
    expect(cargaGa4(EVENTOS[0]!)[1]).toMatchObject({ value: 1990, items: [{ item_id: ITEM.id, item_name: 'Calza Scrunch', price: 1990, quantity: 1 }] });
  });

  it('configuración: solo ids con el formato esperado', () => {
    expect(validarConfigAnalitica({ cfToken: '0123456789abcdef0123456789abcdef', metaPixelId: '1234567890', ga4Id: 'G-ABC1234' })).toEqual({
      cfToken: '0123456789abcdef0123456789abcdef',
      metaPixelId: '1234567890',
      ga4Id: 'G-ABC1234',
    });
    expect(validarConfigAnalitica({ cfToken: 'x"><script>', metaPixelId: '12ab', ga4Id: 'UA-123-1' })).toEqual({ cfToken: null, metaPixelId: null, ga4Id: null });
    expect(validarConfigAnalitica({})).toEqual({ cfToken: null, metaPixelId: null, ga4Id: null });
  });
});

describe('compra: una sola vez por pedido', () => {
  it('no se duplica al recargar la confirmación; storage bloqueado no rompe', () => {
    const datos = new Map<string, string>();
    const almacen = { getItem: (k: string) => datos.get(k) ?? null, setItem: (k: string, v: string) => void datos.set(k, v) };
    const registrar = vi.fn();
    const compra = EVENTOS[3] as Extract<EventoAnalitica, { tipo: 'compra' }>;
    expect(registrarCompraUnaVez(compra, almacen, registrar)).toBe(true);
    expect(registrarCompraUnaVez(compra, almacen, registrar)).toBe(false);
    expect(registrarCompraUnaVez({ ...compra, pedido: 'SG-000124' }, almacen, registrar)).toBe(true);
    expect(registrar).toHaveBeenCalledTimes(2);

    const roto = {
      getItem: () => {
        throw new Error('bloqueado');
      },
      setItem: () => {
        throw new Error('bloqueado');
      },
    };
    expect(registrarCompraUnaVez(compra, roto, registrar)).toBe(true);
    expect(registrarCompraUnaVez(compra, null, registrar)).toBe(true);
  });
});
