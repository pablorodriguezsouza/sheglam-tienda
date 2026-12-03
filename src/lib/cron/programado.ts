/**
 * Tareas programadas con Cron Triggers de Cloudflare (la entrada del Worker es src/worker.ts). Cada trigger
 * llama a UN endpoint de la propia tienda, el mismo que llaman los workflows de GitHub (que quedan de respaldo),
 * con `Authorization: Bearer <CRON_SECRET>` y por el handler del adaptador: no sale a la red.
 *
 * Un trigger por tarea (no uno solo para las dos): así cada una es una invocación aparte, con su propio cupo de
 * CPU y de subrequests (plan free: 10 ms y 50), y el fallo de una no puede impedir la otra.
 *
 * Lógica sin Astro ni `cloudflare:workers`, para testearla sin red.
 *
 * Logs: el status y los contadores de la respuesta (solo números y sí/no). Nunca el secreto, el cuerpo crudo ni
 * el mensaje de un error.
 */

/** Los mismos textos que wrangler.jsonc → triggers.crons (tests/unit/cron-programado.test.ts los compara). */
export const CRON_RECONCILIAR_MP = '*/15 * * * *';
export const CRON_AVISOS_STOCK = '7,37 * * * *';

interface Tarea {
  nombre: string;
  ruta: string;
  /** Contador de la respuesta que dice cuánto quedó sin resolver: si no es 0, el resumen sale como error. */
  sinResolver: string;
}

const TAREAS: ReadonlyMap<string, Tarea> = new Map([
  [CRON_RECONCILIAR_MP, { nombre: 'reconciliar mercadopago', ruta: '/api/mercadopago/reconciliar', sinResolver: 'errores' }],
  [CRON_AVISOS_STOCK, { nombre: 'avisos de stock', ruta: '/api/avisos-stock/enviar', sinResolver: 'fallidos' }],
]);

export interface EntornoProgramado {
  /** CRON_SECRET del Worker. */
  secreto: string | null | undefined;
  /** Dirección pública de la tienda: `import.meta.env.SITE` (PUBLIC_SITE_URL del build). Va en los links de los emails. */
  sitio: string | undefined;
  produccion: boolean;
  /** El mismo handler que atiende la web. */
  atender: (peticion: Request) => Promise<Response>;
}

const esLoopback = (host: string) => host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]';

/** El origen del sitio público, o null si no sirve. En producción: https y nunca esta misma computadora. */
export function origenPublico(sitio: string | undefined, produccion: boolean): string | null {
  let url: URL;
  try {
    url = new URL(sitio ?? '');
  } catch {
    return null;
  }
  if (produccion) return url.protocol === 'https:' && !esLoopback(url.hostname) ? url.origin : null;
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.origin : null;
}

/** Error en el log y excepción: Cloudflare marca la invocación como fallida. */
function fallar(mensaje: string): never {
  console.error(mensaje);
  throw new Error(mensaje);
}

function soloContadores(cuerpo: unknown): Record<string, number | boolean> {
  if (typeof cuerpo !== 'object' || cuerpo === null) return {};
  return Object.fromEntries(
    Object.entries(cuerpo).filter((par): par is [string, number | boolean] => typeof par[1] === 'number' || typeof par[1] === 'boolean'),
  );
}

/**
 * Una invocación del Cron Trigger `cron`. Sin CRON_SECRET no hace nada (queda el error en el log). Tira si la
 * tarea no se pudo hacer (cron desconocido, sitio público inválido, el handler falló o no respondió 200 ok).
 */
export async function ejecutarTareaProgramada(cron: string, entorno: EntornoProgramado): Promise<void> {
  const tarea = TAREAS.get(cron);
  if (!tarea) fallar(`cron desconocido "${cron}": revisá triggers.crons (wrangler.jsonc) y src/lib/cron/programado.ts`);
  const etiqueta = `cron ${tarea.nombre}`;

  const secreto = entorno.secreto?.trim();
  if (!secreto) {
    console.error(`${etiqueta}: falta CRON_SECRET en el Worker: no se hace nada`);
    return;
  }
  const origen = origenPublico(entorno.sitio, entorno.produccion);
  if (!origen) fallar(`${etiqueta}: el build no tiene la dirección pública de la tienda (PUBLIC_SITE_URL: publicá con npm run publicar): no se hace nada`);

  let respuesta: Response;
  try {
    respuesta = await entorno.atender(new Request(new URL(tarea.ruta, origen), { method: 'POST', headers: { authorization: `Bearer ${secreto}` } }));
  } catch (error) {
    fallar(`${etiqueta}: la llamada interna falló (${error instanceof Error ? error.name : 'error'})`);
  }
  const contadores = soloContadores(await respuesta.json().catch(() => null));
  const resumen = `${etiqueta}: status ${String(respuesta.status)} ${JSON.stringify(contadores)}`;
  if (respuesta.status !== 200 || contadores['ok'] !== true) fallar(resumen);
  if (contadores[tarea.sinResolver] !== 0) console.error(resumen);
  // eslint-disable-next-line no-console -- el registro de cada corrida (observability) no es un error ni un aviso.
  else console.log(resumen);
}
