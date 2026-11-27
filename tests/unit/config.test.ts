/**
 * Configuración de seguridad de los pedidos (src/lib/pedidos/config.ts): PEDIDOS_HMAC_SECRET y Turnstile
 * fallan CERRADO en producción (#1, #3 y secreto propio).
 */
import { describe, expect, it } from 'vitest';
import {
  LARGO_MINIMO_SECRETO_HMAC,
  WHATSAPP_PLACEHOLDER,
  disponibilidadCheckout,
  errorEntornoPedidos,
  errorWhatsappTienda,
  esClavePruebaTurnstile,
  resolverSecretoHmac,
  resolverTurnstile,
} from '../../src/lib/pedidos/config';
import { clavesServidor, hmacHex } from '../../src/lib/pedidos/seguridad';

const SECRETO = 'b'.repeat(44); // como `openssl rand -base64 32`

describe('PEDIDOS_HMAC_SECRET', () => {
  it('con el secreto propio se usa ese (en cualquier entorno), sin avisos', () => {
    for (const produccion of [true, false]) {
      expect(resolverSecretoHmac({ produccion, hmacSecret: ` ${SECRETO} `, serviceRoleKey: 'service' })).toEqual({
        ok: true,
        secreto: SECRETO,
        aviso: null,
      });
    }
  });

  it('producción: obligatorio y de 32+ caracteres (falla cerrada, aunque esté la service role)', () => {
    const falta = resolverSecretoHmac({ produccion: true, serviceRoleKey: 'service-role' });
    expect(falta).toEqual({ ok: false, error: expect.stringMatching(/falta PEDIDOS_HMAC_SECRET.*openssl rand -base64 32/) });
    const corto = resolverSecretoHmac({ produccion: true, hmacSecret: 'x'.repeat(LARGO_MINIMO_SECRETO_HMAC - 1) });
    expect(corto).toEqual({ ok: false, error: expect.stringMatching(/demasiado corto/) });
    expect(resolverSecretoHmac({ produccion: true, hmacSecret: '   ' }).ok).toBe(false);
    // El mensaje nombra la variable, nunca el valor.
    expect(JSON.stringify(corto)).not.toContain('xxxx');
  });

  it('desarrollo: si falta, se deriva de SUPABASE_SERVICE_ROLE_KEY con un aviso (y con otras claves HKDF)', async () => {
    const r = resolverSecretoHmac({ produccion: false, serviceRoleKey: 'local-service-key' });
    expect(r).toEqual({ ok: true, secreto: expect.any(String), aviso: expect.stringMatching(/falta PEDIDOS_HMAC_SECRET/) });
    if (!r.ok) throw new Error('inesperado');
    expect(r.secreto).not.toBe('local-service-key');
    expect(r.secreto).toContain('local-service-key');
    // Derivado del secreto de servicio pero distinto: las claves no coinciden con usar la service role directo.
    const [derivada, directa] = await Promise.all([clavesServidor(r.secreto), clavesServidor('local-service-key')]);
    expect(await hmacHex(derivada.tasa, 'x')).not.toBe(await hmacHex(directa.tasa, 'x'));
    // Corto en desarrollo: se acepta con aviso.
    expect(resolverSecretoHmac({ produccion: false, hmacSecret: 'corto' })).toEqual({
      ok: true,
      secreto: 'corto',
      aviso: expect.stringMatching(/menos de 32/),
    });
    expect(resolverSecretoHmac({ produccion: false })).toEqual({ ok: false, error: expect.any(String) });
  });
});

describe('Turnstile', () => {
  it('producción: obligatorio con las DOS claves (falla cerrada con un error que nombra lo que falta)', () => {
    expect(resolverTurnstile({ produccion: true })).toEqual({
      ok: false,
      error: expect.stringMatching(/PUBLIC_TURNSTILE_SITE_KEY y TURNSTILE_SECRET_KEY/),
    });
    expect(resolverTurnstile({ produccion: true, siteKey: 'site' })).toEqual({
      ok: false,
      error: expect.stringMatching(/falta TURNSTILE_SECRET_KEY/),
    });
    expect(resolverTurnstile({ produccion: true, secreto: 'sec' })).toEqual({
      ok: false,
      error: expect.stringMatching(/falta PUBLIC_TURNSTILE_SITE_KEY/),
    });
    expect(resolverTurnstile({ produccion: true, siteKey: ' site ', secreto: 'sec' })).toEqual({
      ok: true,
      verificar: { secreto: 'sec' },
      siteKey: 'site',
      aviso: null,
    });
  });

  it('B5: en producción las claves de PRUEBA de Cloudflare (1x…, 2x…, 3x…) fallan cerrado como si faltaran', () => {
    const sitePrueba = '1x00000000000000000000AA';
    const secretoPrueba = '1x0000000000000000000000000000000AA';
    for (const clave of [sitePrueba, '2x00000000000000000000AB', '3x00000000000000000000FF', secretoPrueba, ' 2x0000000000000000000000000000000AA']) {
      expect(esClavePruebaTurnstile(clave)).toBe(true);
    }
    for (const clave of ['0x4AAAAAAABkMYinukE8nzY', '1x4AAAAAAA', 'x00000', '', null, undefined]) {
      expect(esClavePruebaTurnstile(clave)).toBe(false);
    }
    expect(resolverTurnstile({ produccion: true, siteKey: sitePrueba, secreto: 'sec-real' })).toEqual({
      ok: false,
      error: expect.stringMatching(/PUBLIC_TURNSTILE_SITE_KEY es una clave de PRUEBA/),
    });
    expect(resolverTurnstile({ produccion: true, siteKey: 'site-real', secreto: secretoPrueba })).toEqual({
      ok: false,
      error: expect.stringMatching(/TURNSTILE_SECRET_KEY es una clave de PRUEBA/),
    });
    expect(disponibilidadCheckout({ produccion: true, hmacSecret: SECRETO, turnstileSiteKey: sitePrueba, turnstileSecreto: secretoPrueba })).toEqual({
      ok: false,
      errores: [expect.stringMatching(/PUBLIC_TURNSTILE_SITE_KEY y TURNSTILE_SECRET_KEY son claves de PRUEBA.*deshabilitado/)],
    });
    // El mensaje nombra las variables, nunca los valores.
    expect(JSON.stringify(resolverTurnstile({ produccion: true, siteKey: sitePrueba, secreto: secretoPrueba }))).not.toContain('1x0000');
    // En desarrollo sí se aceptan (para probar el widget en local).
    expect(resolverTurnstile({ produccion: false, siteKey: sitePrueba, secreto: secretoPrueba })).toMatchObject({ ok: true, siteKey: sitePrueba });
  });

  it('con TURNSTILE_SECRET_KEY el token se exige SIEMPRE, aunque falte la site key', () => {
    expect(resolverTurnstile({ produccion: false, secreto: 'sec' })).toEqual({
      ok: true,
      verificar: { secreto: 'sec' },
      siteKey: null,
      aviso: expect.stringMatching(/se exige el token/),
    });
  });

  it('desarrollo sin secreto: apagado (con aviso si quedó solo la site key)', () => {
    expect(resolverTurnstile({ produccion: false })).toEqual({ ok: true, verificar: null, siteKey: null, aviso: null });
    expect(resolverTurnstile({ produccion: false, siteKey: '', secreto: '' })).toEqual({
      ok: true,
      verificar: null,
      siteKey: null,
      aviso: null,
    });
    expect(resolverTurnstile({ produccion: false, siteKey: 'site' })).toMatchObject({
      ok: true,
      verificar: null,
      siteKey: null,
      aviso: expect.stringMatching(/no se verifica/),
    });
  });
});

describe('/checkout: ¿se ofrece el formulario?', () => {
  const completo = { hmacSecret: SECRETO, turnstileSiteKey: 'site', turnstileSecreto: 'sec' };

  it('producción con todo: sí, con la site key', () => {
    expect(disponibilidadCheckout({ produccion: true, ...completo })).toEqual({ ok: true, turnstileSiteKey: 'site' });
  });

  it('producción sin Turnstile o sin PEDIDOS_HMAC_SECRET: no (y junta todos los errores)', () => {
    expect(disponibilidadCheckout({ produccion: true, ...completo, turnstileSecreto: undefined })).toEqual({
      ok: false,
      errores: [expect.stringMatching(/Turnstile es obligatorio/)],
    });
    expect(disponibilidadCheckout({ produccion: true, serviceRoleKey: 'service' })).toEqual({
      ok: false,
      errores: [expect.stringMatching(/PEDIDOS_HMAC_SECRET/), expect.stringMatching(/Turnstile/)],
    });
  });

  it('desarrollo: sí sin nada (modo demo); no si hay secreto de Turnstile sin site key (nadie podría comprar)', () => {
    expect(disponibilidadCheckout({ produccion: false })).toEqual({ ok: true, turnstileSiteKey: null });
    // Solo la site key: el servidor no verifica, así que tampoco se muestra el widget.
    expect(disponibilidadCheckout({ produccion: false, turnstileSiteKey: 'site' })).toEqual({ ok: true, turnstileSiteKey: null });
    expect(disponibilidadCheckout({ produccion: false, turnstileSiteKey: 'site', turnstileSecreto: 'sec' })).toEqual({
      ok: true,
      turnstileSiteKey: 'site',
    });
    expect(disponibilidadCheckout({ produccion: false, turnstileSecreto: 'sec' })).toEqual({
      ok: false,
      errores: [expect.stringMatching(/sin PUBLIC_TURNSTILE_SITE_KEY/)],
    });
  });
});

describe('B7: WhatsApp de la tienda en los 429 (settings.whatsapp, el único)', () => {
  it('en producción, sin número, con el de ejemplo o uno inválido falla cerrado (503 + error en el log); el real o en desarrollo, no', () => {
    expect(WHATSAPP_PLACEHOLDER).toBe('59800000000');
    for (const malo of [null, WHATSAPP_PLACEHOLDER, ` ${WHATSAPP_PLACEHOLDER} `, '5989912345', '099123456']) {
      expect(errorWhatsappTienda({ produccion: true, whatsapp: malo }), String(malo)).toMatch(/settings.whatsapp.*503.*Configuración/);
    }
    expect(errorWhatsappTienda({ produccion: true, whatsapp: '59899123456' })).toBeNull();
    expect(errorWhatsappTienda({ produccion: false, whatsapp: WHATSAPP_PLACEHOLDER })).toBeNull();
    expect(errorWhatsappTienda({ produccion: false, whatsapp: null })).toBeNull();
    // /checkout tampoco se ofrece (junta el error con los demás).
    const completo = { hmacSecret: SECRETO, turnstileSiteKey: 'site', turnstileSecreto: 'sec' };
    expect(disponibilidadCheckout({ produccion: true, ...completo, whatsapp: null })).toEqual({
      ok: false,
      errores: [expect.stringMatching(/settings.whatsapp/)],
    });
    expect(disponibilidadCheckout({ produccion: true, ...completo, whatsapp: '59899123456' })).toEqual({ ok: true, turnstileSiteKey: 'site' });
    expect(disponibilidadCheckout({ produccion: false, whatsapp: WHATSAPP_PLACEHOLDER })).toEqual({ ok: true, turnstileSiteKey: null });
  });
});

describe('B8: un build de desarrollo no atiende pedidos fuera de localhost', () => {
  it.each(['localhost', '127.0.0.1', '[::1]', '::1', 'LOCALHOST'])('desarrollo en %s: sí', (hostname) => {
    expect(errorEntornoPedidos({ produccion: false, hostname })).toBeNull();
  });

  it.each(['sheglam.uy', '192.168.1.20', 'mi-pc.local', 'localhost.sheglam.uy', '127.0.0.1.nip.io'])('desarrollo en %s: no (error fuerte)', (hostname) => {
    expect(errorEntornoPedidos({ produccion: false, hostname })).toMatch(/BUILD DE DESARROLLO.*503/);
  });

  it('producción: en cualquier host; /checkout no se ofrece en un build de desarrollo expuesto', () => {
    expect(errorEntornoPedidos({ produccion: true, hostname: 'sheglam.uy' })).toBeNull();
    expect(disponibilidadCheckout({ produccion: false, hostname: 'sheglam.uy' })).toEqual({
      ok: false,
      errores: [expect.stringMatching(/BUILD DE DESARROLLO/)],
    });
    expect(disponibilidadCheckout({ produccion: false, hostname: 'localhost' })).toEqual({ ok: true, turnstileSiteKey: null });
  });
});
