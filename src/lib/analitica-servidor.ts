/**
 * Configuración de analítica, leída en RUNTIME (variables del Worker: se activan o cambian sin rebuild).
 * Se declaran 'secret' en astro.config.mjs por lo mismo que la site key de Turnstile (ver ahí), aunque son
 * públicas: terminan en el HTML.
 */
import { PUBLIC_CF_ANALYTICS_TOKEN, PUBLIC_GA4_ID, PUBLIC_META_PIXEL_ID } from 'astro:env/server';
import { validarConfigAnalitica, type ConfigAnalitica } from './analitica';

let avisado = false;

export function configAnalitica(): ConfigAnalitica {
  const crudo = { cfToken: PUBLIC_CF_ANALYTICS_TOKEN, metaPixelId: PUBLIC_META_PIXEL_ID, ga4Id: PUBLIC_GA4_ID };
  const config = validarConfigAnalitica(crudo);
  if (!avisado) {
    for (const clave of Object.keys(config) as (keyof ConfigAnalitica)[]) {
      if (crudo[clave] && !config[clave]) console.error(`analítica: ${clave} con formato inválido, queda desactivado`);
    }
    avisado = true;
  }
  return config;
}
