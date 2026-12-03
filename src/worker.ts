/**
 * Entrada del Worker (wrangler.jsonc → main).
 *
 * `fetch` es el handler del adaptador de Astro tal cual (lo mismo que exporta
 * @astrojs/cloudflare/entrypoints/server): la web no cambia. `scheduled` atiende los Cron Triggers
 * (src/lib/cron/programado.ts) llamando a los endpoints por ese mismo handler.
 */
import { handle } from '@astrojs/cloudflare/handler';
import { ejecutarTareaProgramada } from './lib/cron/programado';
import { secretoCron } from './lib/pedidos/repositorio-supabase';

export default {
  fetch: handle,
  async scheduled(evento: { cron: string }, env: Parameters<typeof handle>[1], contexto: Parameters<typeof handle>[2]): Promise<void> {
    await ejecutarTareaProgramada(evento.cron, {
      secreto: secretoCron(),
      sitio: import.meta.env.SITE,
      produccion: import.meta.env.PROD,
      atender: (peticion) => handle(peticion, env, contexto),
    });
  },
};
