/**
 * Rate limit de los formularios de acceso al panel (login, recuperar, contraseña nueva) por conexión
 * individual, con limitar_tasas y las claves HMAC de siempre (la IP nunca queda en claro). Falla CERRADO:
 * sin Supabase o sin el secreto HMAC (en producción), el formulario responde 503. Solo servidor.
 */
import { PEDIDOS_HMAC_SECRET, SUPABASE_SERVICE_ROLE_KEY } from 'astro:env/server';
import type { LimiteIndividual } from '../checkout/limites';
import { resolverSecretoHmac } from '../pedidos/config';
import { ipDe } from '../pedidos/http';
import { crearRepositorioSupabase } from '../pedidos/repositorio-supabase';
import { clavesServidor, describirError, limitesPorIp } from '../pedidos/seguridad';

export type ResultadoLimite = { ok: true } | { ok: false; motivo: 'limite'; reintentarEnSegundos: number } | { ok: false; motivo: 'no_disponible' };

export async function limitarIntentoAdmin(
  origen: string,
  request: Request,
  url: URL,
  prefijo: 'admin-login' | 'admin-recuperar' | 'admin-nueva',
  limite: LimiteIndividual,
): Promise<ResultadoLimite> {
  const repo = crearRepositorioSupabase(origen, url);
  if (!repo) {
    console.error(`${origen}: faltan PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY (o es un build de desarrollo fuera de localhost)`);
    return { ok: false, motivo: 'no_disponible' };
  }
  const secreto = resolverSecretoHmac({
    produccion: import.meta.env.PROD,
    hmacSecret: PEDIDOS_HMAC_SECRET,
    serviceRoleKey: SUPABASE_SERVICE_ROLE_KEY,
  });
  if (!secreto.ok) {
    console.error(`${origen}: ${secreto.error}`);
    return { ok: false, motivo: 'no_disponible' };
  }
  try {
    const claves = await clavesServidor(secreto.secreto);
    const espera = await repo.limitarTasas(await limitesPorIp(claves, prefijo, ipDe(request), limite, 'individual'));
    return espera > 0 ? { ok: false, motivo: 'limite', reintentarEnSegundos: espera } : { ok: true };
  } catch (error) {
    console.error(`${origen}: falló el rate limit (${describirError(error)})`);
    return { ok: false, motivo: 'no_disponible' };
  }
}
