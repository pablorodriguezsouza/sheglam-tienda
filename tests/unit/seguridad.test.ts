/**
 * Helpers de seguridad de pedidos: IPs (M1), claves HMAC derivadas con HKDF (B2, B6), JSON canónico
 * (hash de la solicitud) y la cookie del pedido (B1).
 */
import { describe, expect, it } from 'vitest';
import {
  LIMITE_CUPONES_FALLIDOS_CHECKOUT,
  LIMITES_IP,
  NIVELES_INDIVIDUALES,
  NIVELES_IP,
  esNivelIndividual,
  mensajeMuchosIntentos,
} from '../../src/lib/checkout/limites';
import { WHATSAPP_RESPALDO, esPseudoIpv4, ipDe, respuestaLimiteHtml } from '../../src/lib/pedidos/http';
import {
  DURACION_COOKIE_PEDIDO,
  nombreCookiePedido,
  opcionesCookiePedido,
  puedeCancelarCliente,
  rutaPedido,
  urlPedidoConToken,
} from '../../src/lib/pedidos/consulta';
import {
  LARGO_TOKEN,
  TOKEN_VALIDO,
  claveTasa,
  claveTasaIndividual,
  clavesServidor,
  hashClaveIdempotencia,
  hashIp,
  hmacHex,
  jsonCanonico,
  limitarEnNiveles,
  limitesPorIp,
  nivelIndividual,
  nivelesIp,
  normalizarIp,
  sha256Hex,
  tokenDePedido,
} from '../../src/lib/pedidos/seguridad';

describe('M1: normalizarIp', () => {
  it.each([
    ['190.64.1.2', '190.64.1.2'],
    [' 190.064.001.002 ', '190.64.1.2'],
    ['2001:db8:1:2:aaaa:bbbb:cccc:dddd', '2001:db8:1:2::/64'],
    ['2001:0DB8:0001:0002::1', '2001:db8:1:2::/64'],
    ['2001:db8:1:2::', '2001:db8:1:2::/64'],
    ['[2001:db8::1]', '2001:db8:0:0::/64'],
    ['fe80::1%eth0', 'fe80:0:0:0::/64'],
    ['::1', '0:0:0:0::/64'],
    ['::', '0:0:0:0::/64'],
    ['::ffff:190.64.1.2', '190.64.1.2'],
    ['::ffff:be40:102', '190.64.1.2'],
    ['2001:db8:1:2:3:4:5.6.7.8', '2001:db8:1:2::/64'],
  ])('%s → %s', (ip, esperado) => {
    expect(normalizarIp(ip)).toBe(esperado);
  });

  it('todas las IPv6 de un /64 dan lo mismo; otro /64, otra cosa', () => {
    const a = normalizarIp('2001:db8:aa:bb:1::1');
    expect(normalizarIp('2001:db8:aa:bb:ffff:ffff:ffff:ffff')).toBe(a);
    expect(normalizarIp('2001:db8:aa:bc::1')).not.toBe(a);
  });

  it.each(['', 'hola', '256.1.1.1', '1.2.3', '1:2:3:4:5:6:7:8:9', '1::2::3', '12345::', '1:2:3:4:5:6:7', '::1.2.3', 'g::1'])(
    'algo que no es una IP queda marcado: %j',
    (ip) => {
      expect(normalizarIp(ip)).toMatch(/^invalida:/);
    },
  );
});

describe('#1: niveles jerárquicos de la IP', () => {
  const bloques = (ip: string) =>
    nivelesIp(ip).map((n) => [n.nivel, n.bloque, n.maxPendientes, n.rechazaPendientes, n.maxIntentos]);

  it('IPv6: /64 (4 pendientes, rechaza), /56 (8) y /48 (16) solo acortan la reserva; del más específico al menos', () => {
    expect(bloques('2001:db8:aa:bbcc:1:2:3:4')).toEqual([
      ['v6-64', '2001:db8:aa:bbcc::/64', 4, true, 20],
      ['v6-56', '2001:db8:aa:bb00::/56', 8, false, 150],
      ['v6-48', '2001:db8:aa::/48', 16, false, 300],
    ]);
    // Dentro del mismo /56 pero en otro /64: comparte /56 y /48, no /64.
    const [a64, a56, a48] = nivelesIp('2001:db8:aa:bb01::1');
    const [b64, b56, b48] = nivelesIp('2001:db8:aa:bbff::1');
    expect(a64!.bloque).not.toBe(b64!.bloque);
    expect(a56!.bloque).toBe(b56!.bloque);
    expect(a48!.bloque).toBe(b48!.bloque);
    // Otro /56 del mismo /48.
    expect(nivelesIp('2001:db8:aa:cc00::1')[1]!.bloque).not.toBe(a56!.bloque);
    expect(nivelesIp('2001:db8:aa:cc00::1')[2]!.bloque).toBe(a48!.bloque);
  });

  it('IPv4: /32 (10 pendientes por CGNAT, rechaza) y /24 (20, solo acorta); la IPv4 mapeada en IPv6 cuenta como IPv4', () => {
    expect(bloques('190.64.1.2')).toEqual([
      ['v4-32', '190.64.1.2', 10, true, 30],
      ['v4-24', '190.64.1.0/24', 20, false, 300],
    ]);
    expect(nivelesIp('::ffff:190.64.1.200').map((n) => n.bloque)).toEqual(['190.64.1.200', '190.64.1.0/24']);
    expect(nivelesIp('[2001:db8::1]')[0]!.bloque).toBe(normalizarIp('2001:db8::1'));
  });

  it('algo que no es una IP: un solo bloque con los topes de una IPv4 /32', () => {
    expect(bloques('hola')).toEqual([['v4-32', 'invalida:hola', 10, true, 30]]);
  });

  it('M1 / M2: solo la conexión individual rechaza; los niveles amplios tienen topes de intentos muy altos (CGNAT)', () => {
    expect(NIVELES_IP.ipv6.map((n) => n.rechazaPendientes)).toEqual([true, false, false]);
    expect(NIVELES_IP.ipv4.map((n) => n.rechazaPendientes)).toEqual([true, false]);
    // N1 / B1: TODOS los pendientes (con o sin comprobante) tienen un tope aparte, 2× el de sin comprobante, en
    // todos los niveles (la conexión individual rechaza; las redes amplias degradan).
    expect([...NIVELES_IP.ipv6, ...NIVELES_IP.ipv4].map((n) => [n.nivel, n.maxPendientesTotales])).toEqual([
      ['v6-64', 8],
      ['v6-56', 16],
      ['v6-48', 32],
      ['v4-32', 20],
      ['v4-24', 40],
    ]);
    for (const n of [...NIVELES_IP.ipv6, ...NIVELES_IP.ipv4]) expect(n.maxPendientesTotales).toBe(2 * n.maxPendientes);
    // La conexión individual (la única que rechaza) es exactamente NIVELES_INDIVIDUALES, el primer nivel de cada familia.
    expect([...NIVELES_IP.ipv6, ...NIVELES_IP.ipv4].filter((n) => n.rechazaPendientes).map((n) => n.nivel)).toEqual([...NIVELES_INDIVIDUALES]);
    expect([NIVELES_IP.ipv6[0]!.nivel, NIVELES_IP.ipv4[0]!.nivel]).toEqual([...NIVELES_INDIVIDUALES]);
    expect((['v6-64', 'v6-56', 'v6-48', 'v4-32', 'v4-24'] as const).map((n) => esNivelIndividual(n))).toEqual([true, false, false, true, false]);
    expect(LIMITES_IP.checkout.max).toEqual({ 'v6-64': 20, 'v6-56': 150, 'v6-48': 300, 'v4-32': 30, 'v4-24': 300 });
    // Los endpoints mantienen el tope de siempre en la conexión individual y suben (mucho) en los amplios.
    for (const limite of [LIMITES_IP.checkout, LIMITES_IP.cupon]) {
      expect(limite.max['v6-64']).toBeLessThan(limite.max['v6-56']);
      expect(limite.max['v6-56']).toBeLessThanOrEqual(limite.max['v6-48']);
      expect(limite.max['v4-32']).toBeLessThan(limite.max['v4-24']);
    }
    expect([LIMITES_IP.cupon.max['v6-64'], LIMITES_IP.sesion.max['v4-32'], LIMITES_IP.cancelar.max['v6-64'], LIMITES_IP.comprobante.max['v4-32']]).toEqual([
      20, 20, 10, 10,
    ]);
    // M1: lo que se cuenta antes de costar algo (Turnstile antes de siteverify, cupones fallidos del checkout)
    // es SOLO de la conexión individual: ni siquiera tiene topes para las redes amplias.
    expect(Object.keys(LIMITES_IP.turnstile.max).sort()).toEqual([...NIVELES_INDIVIDUALES].sort());
    expect(Object.keys(LIMITE_CUPONES_FALLIDOS_CHECKOUT.max).sort()).toEqual([...NIVELES_INDIVIDUALES].sort());
    // B6: sesión, cancelar y comprobante (un token de pedido es reutilizable) tampoco alimentan las redes amplias.
    for (const limite of [LIMITES_IP.sesion, LIMITES_IP.cancelar, LIMITES_IP.comprobante]) {
      expect(Object.keys(limite.max).sort()).toEqual([...NIVELES_INDIVIDUALES].sort());
    }
    // Cada intento de checkout pasa primero por el contador de Turnstile: tiene al menos ese tope.
    expect(LIMITES_IP.turnstile.max['v6-64']).toBeGreaterThanOrEqual(LIMITES_IP.checkout.max['v6-64']);
    expect(LIMITES_IP.turnstile.max['v4-32']).toBeGreaterThanOrEqual(LIMITES_IP.checkout.max['v4-32']);
  });

  it('M1: limitesPorIp por alcance: la conexión individual sola, solo los amplios o todos (los amplios, marcados)', async () => {
    const claves = await clavesServidor('secreto-a');
    const ip = '2001:db8:aa:bbcc::1';
    const forma = (l: Awaited<ReturnType<typeof limitesPorIp>>) => l.map((x) => [x.clave.split(':')[0], x.max, x.amplio]);
    expect(forma(await limitesPorIp(claves, 'turnstile', ip, LIMITES_IP.turnstile, 'individual'))).toEqual([['turnstile-v6-64', 30, false]]);
    expect(forma(await limitesPorIp(claves, 'sesion', ip, LIMITES_IP.cupon, 'amplios'))).toEqual([
      ['sesion-v6-56', 100, true],
      ['sesion-v6-48', 300, true],
    ]);
    expect(forma(await limitesPorIp(claves, 'checkout', '190.64.1.2', LIMITES_IP.checkout))).toEqual([
      ['checkout-v4-32', 30, false],
      ['checkout-v4-24', 300, true],
    ]);
    // Algo que no es una IP: solo la "conexión individual" (sin amplios) y limitarEnNiveles no consulta nada.
    expect(await limitesPorIp(claves, 'sesion', 'hola', LIMITES_IP.cupon, 'amplios')).toEqual([]);
    let llamadas = 0;
    const repo = { limitarTasas: () => Promise.resolve(++llamadas) };
    expect(await limitarEnNiveles(repo, [])).toBe(0);
    expect(llamadas).toBe(0);
    expect(await limitarEnNiveles(repo, await limitesPorIp(claves, 'sesion', ip, LIMITES_IP.cupon, 'amplios'))).toBe(1);
    // La clave de la conexión individual (cupones fallidos del checkout, bytes de comprobantes).
    expect(nivelIndividual('190.64.1.2')).toMatchObject({ nivel: 'v4-32', bloque: '190.64.1.2' });
    expect(nivelIndividual('hola')).toMatchObject({ nivel: 'v4-32', bloque: 'invalida:hola' });
    expect(await claveTasaIndividual(claves, 'cupon-checkout', ip)).toBe(await claveTasa(claves, 'cupon-checkout-v6-64', '2001:db8:aa:bbcc::/64'));
    // Un límite sin el tope de un nivel es un error de programación (no se inventa uno).
    await expect(limitesPorIp(claves, 'x', ip, LIMITES_IP.turnstile as never, 'todos')).rejects.toThrow(/falta el tope de v6-56/);
  });

  it('M1 (c): todo 429 trae el link de WhatsApp de la tienda; el de cancelar es una página con el link', async () => {
    expect(WHATSAPP_RESPALDO).toMatch(/^https:\/\/wa\.me\/\d+$/);
    expect(mensajeMuchosIntentos(61)).toBe('Hiciste muchos intentos. Probá de nuevo en 2 min o escribinos por WhatsApp 🤎');
    expect(mensajeMuchosIntentos(1)).toContain('en 1 min');
    const r = respuestaLimiteHtml('Hiciste <muchos> intentos', 90);
    expect(r.status).toBe(429);
    expect(r.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(r.headers.get('retry-after')).toBe('90');
    const html = await r.text();
    expect(html).toContain(`<a href="${WHATSAPP_RESPALDO}"`);
    expect(html).toContain('Escribinos por WhatsApp');
    expect(html).toContain('Hiciste &lt;muchos&gt; intentos');
  });

  it('M3: limitesPorIp arma un límite por nivel (claves HMAC con el nivel), en orden', async () => {
    const claves = await clavesServidor('secreto-a');
    const v6 = await limitesPorIp(claves, 'cupon', '2001:db8:aa:bbcc::1', LIMITES_IP.cupon);
    expect(v6.map((l) => [l.clave.split(':')[0], l.max, l.ventanaSegundos])).toEqual([
      ['cupon-v6-64', 20, 600],
      ['cupon-v6-56', 100, 600],
      ['cupon-v6-48', 300, 600],
    ]);
    expect(v6[0]!.clave).toBe(await claveTasa(claves, 'cupon-v6-64', '2001:db8:aa:bbcc::/64'));
    expect(JSON.stringify(v6)).not.toContain('2001');
    const v4 = await limitesPorIp(claves, 'checkout', '190.64.1.2', LIMITES_IP.checkout);
    expect(v4.map((l) => [l.clave.split(':')[0], l.max])).toEqual([
      ['checkout-v4-32', 30],
      ['checkout-v4-24', 300],
    ]);
    // B6: el comprobante, solo la conexión individual.
    const comprobante = await limitesPorIp(claves, 'comprobante', '190.64.1.2', LIMITES_IP.comprobante, 'individual');
    expect(comprobante.map((l) => [l.clave.split(':')[0], l.max, l.amplio])).toEqual([['comprobante-v4-32', 10, false]]);
  });
});

describe('B2 / B6: claves derivadas del secreto del servidor (HKDF) y HMAC', () => {
  it('son deterministas por secreto, distintas entre usos (salt) y entre secretos', async () => {
    const a = await clavesServidor('secreto-a');
    expect(await clavesServidor('secreto-a')).toBe(a); // cacheadas
    const b = await clavesServidor('secreto-b');
    const texto = 'ip:190.64.1.2';
    expect(await hmacHex(a.tasa, texto)).toMatch(/^[0-9a-f]{64}$/);
    // Una clave por uso (rate limit, token del pedido, idempotencia): todas distintas.
    const firmas = await Promise.all([a.tasa, a.token, a.idempotencia].map((k) => hmacHex(k, texto)));
    expect(new Set(firmas).size).toBe(3);
    expect(await hmacHex(a.tasa, texto)).not.toBe(await hmacHex(b.tasa, texto));
    await expect(clavesServidor('')).rejects.toThrow(/falta el secreto/);
  });

  it('coinciden con HKDF-SHA256 (salt fijo, info vacía) + HMAC-SHA256 hechos a mano', async () => {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode('secreto-a'), 'HKDF', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: new TextEncoder().encode('sg-rate-limit'), info: new Uint8Array(0) },
      base,
      256,
    );
    const clave = await crypto.subtle.importKey('raw', bits, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const firma = new Uint8Array(await crypto.subtle.sign('HMAC', clave, new TextEncoder().encode('x')));
    const hex = Array.from(firma, (byte) => byte.toString(16).padStart(2, '0')).join('');
    expect(await hmacHex((await clavesServidor('secreto-a')).tasa, 'x')).toBe(hex);
  });

  it('claves de rate limit: prefijo + 32 hex, sin el dato ni su SHA-256', async () => {
    const claves = await clavesServidor('secreto-a');
    const clave = await claveTasa(claves, 'checkout-v4-32', '190.64.1.2');
    expect(clave).toMatch(/^checkout-v4-32:[0-9a-f]{32}$/);
    expect(clave).not.toContain('190.64');
    expect(clave).not.toContain((await sha256Hex('190.64.1.2')).slice(0, 32));
    expect(await claveTasa(claves, 'cupon', '190.64.1.2')).not.toBe(clave.replace('checkout-v4-32', 'cupon'));
    // El hash de cada nivel es distinto aunque el bloque se escriba igual.
    const h = await hashIp(claves, 'v4-32', '190.64.1.2');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashIp(claves, 'v4-24', '190.64.1.2')).not.toBe(h);
  });

  it('token del pedido: 43 caracteres base64url, sale de la clave (sin importar mayúsculas)', async () => {
    const claves = await clavesServidor('secreto-a');
    const clave = '3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5b';
    const token = await tokenDePedido(claves, clave);
    expect(token).toHaveLength(LARGO_TOKEN);
    expect(TOKEN_VALIDO.test(token)).toBe(true);
    expect(await tokenDePedido(claves, clave.toUpperCase())).toBe(token);
    expect(await tokenDePedido(claves, '3f1c2b4a-5d6e-4f70-8a9b-0c1d2e3f4a5c')).not.toBe(token);
    expect(await tokenDePedido(await clavesServidor('secreto-b'), clave)).not.toBe(token);
    const hash = await hashClaveIdempotencia(claves, clave);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toBe(await sha256Hex(clave));
    // La idempotencia usa su propia clave derivada (no la del token).
    expect(hash).not.toBe(await hmacHex(claves.token, `idempotencia:${clave}`));
    expect(hash).toBe(await hmacHex(claves.idempotencia, `idempotencia:${clave}`));
  });

  it('jsonCanonico ordena las claves (a cualquier profundidad) y deja los arrays como están', () => {
    expect(jsonCanonico({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } })).toBe(
      '{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}',
    );
    expect(jsonCanonico({ a: undefined, b: 'x' })).toBe('{"b":"x"}');
  });
});

describe('B1: cookie del pedido', () => {
  it('HttpOnly, SameSite=Lax, 30 días, Path del pedido; Secure salvo en http://localhost', () => {
    expect(nombreCookiePedido(123)).toBe('sg_pedido_123');
    expect(rutaPedido(123)).toBe('/pedido/SG-000123');
    expect(opcionesCookiePedido(new URL('https://sheglam.uy/pedido/SG-000123?t=x'), 123)).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/pedido/SG-000123',
      maxAge: DURACION_COOKIE_PEDIDO,
    });
    expect(DURACION_COOKIE_PEDIDO).toBe(30 * 24 * 3600);
    for (const local of ['http://localhost:4321/', 'http://127.0.0.1:4321/', 'http://[::1]:4321/']) {
      expect(opcionesCookiePedido(new URL(local), 1).secure).toBe(false);
    }
    // http en un dominio real (no debería pasar detrás de Cloudflare): igual Secure.
    expect(opcionesCookiePedido(new URL('http://sheglam.uy/'), 1).secure).toBe(true);
    expect(opcionesCookiePedido(new URL('https://localhost/'), 1).secure).toBe(true);
  });

  it('#6: el link del email lleva el token en el fragmento (nunca en la query)', () => {
    const token = 'a'.repeat(40) + '-_x';
    expect(urlPedidoConToken(123, token)).toBe(`/pedido/SG-000123#t=${token}`);
    expect(urlPedidoConToken(123, token, { cancelar: true })).toBe(`/pedido/SG-000123#t=${token}&cancelar=1`);
    expect(new URL(urlPedidoConToken(123, token), 'https://sheglam.uy').search).toBe('');
  });

  it('#2: se puede cancelar solo pendiente de pago por transferencia o efectivo', () => {
    expect(puedeCancelarCliente({ estado: 'pendiente_pago', metodoPago: 'transferencia' })).toBe(true);
    expect(puedeCancelarCliente({ estado: 'pendiente_pago', metodoPago: 'efectivo' })).toBe(true);
    expect(puedeCancelarCliente({ estado: 'pendiente_pago', metodoPago: 'mercadopago' })).toBe(false);
    expect(puedeCancelarCliente({ estado: 'pagado', metodoPago: 'transferencia' })).toBe(false);
    expect(puedeCancelarCliente({ estado: 'cancelado', metodoPago: 'efectivo' })).toBe(false);
  });
});

describe('N3: ipDe (cf-connecting-ipv6 solo con la Pseudo IPv4 de Cloudflare)', () => {
  const pedir = (headers: Record<string, string>) => new Request('https://sheglam.uy/api/checkout', { method: 'POST', headers });

  it('con cf-connecting-ip en 240.0.0.0/4 (Pseudo IPv4), la IP real es cf-connecting-ipv6', () => {
    expect(ipDe(pedir({ 'cf-connecting-ip': '240.0.0.1', 'cf-connecting-ipv6': '2001:db8:1:2::9' }))).toBe('2001:db8:1:2::9');
    expect(ipDe(pedir({ 'cf-connecting-ip': ' 255.255.255.254 ', 'cf-connecting-ipv6': ' 2001:db8::1 ' }))).toBe('2001:db8::1');
    // Pseudo IPv4 sin la IPv6 (no debería pasar): queda la que hay.
    expect(ipDe(pedir({ 'cf-connecting-ip': '240.1.2.3' }))).toBe('240.1.2.3');
  });

  it('con una IPv4 o IPv6 real, cf-connecting-ipv6 se IGNORA (sin Pseudo IPv4 la mandaría la clienta)', () => {
    // Header inyectado: rotándolo esquivaría todos los límites por conexión.
    for (const inyectada of ['2001:db8:dead:beef::1', '2001:db8:dead:bef0::1', 'basura']) {
      expect(ipDe(pedir({ 'cf-connecting-ip': '190.64.1.2', 'cf-connecting-ipv6': inyectada }))).toBe('190.64.1.2');
      expect(ipDe(pedir({ 'cf-connecting-ip': '2001:db8:aa::5', 'cf-connecting-ipv6': inyectada }))).toBe('2001:db8:aa::5');
    }
    // Justo antes de 240.0.0.0/4.
    expect(ipDe(pedir({ 'cf-connecting-ip': '239.255.255.255', 'cf-connecting-ipv6': '2001:db8::1' }))).toBe('239.255.255.255');
    // Sin cf-connecting-ip (desarrollo): ni siquiera se mira la IPv6.
    expect(ipDe(pedir({ 'cf-connecting-ipv6': '2001:db8::1' }))).toBe('0.0.0.0');
    expect(ipDe(pedir({}))).toBe('0.0.0.0');
  });

  it.each([
    ['240.0.0.0', true],
    ['247.10.20.30', true],
    ['255.255.255.255', true],
    ['239.255.255.255', false],
    ['10.0.0.1', false],
    ['256.0.0.1', false],
    ['240.0.0.256', false],
    ['240.0.0', false],
    ['::ffff:240.0.0.1', false],
    ['', false],
  ])('esPseudoIpv4(%j) = %s', (ip, esperado) => {
    expect(esPseudoIpv4(ip)).toBe(esperado);
  });
});
