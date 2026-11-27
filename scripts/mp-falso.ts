/**
 * Levanta el "Mercado Pago falso" (tests/mp/mp-falso.ts) en http://127.0.0.1:54329 para los tests e2e (lo
 * arranca Playwright) o para probar el pago en local sin internet:
 *
 *   npx tsx scripts/mp-falso.ts
 *   # y en el .env de desarrollo: MP_API_URL=http://127.0.0.1:54329  MP_ACCESS_TOKEN=<MP_FALSO_TOKEN>
 *
 * Variables: PUERTO (54329), MP_FALSO_TOKEN (el access token que acepta), MP_FALSO_WEBHOOK_URL y
 * MP_FALSO_SECRETO (si están, al aprobar / rechazar / dejar pendiente manda el webhook firmado a esa URL).
 * Solo escucha en loopback. MP_API_URL se ignora en producción (src/lib/mercadopago/config.ts).
 */
import { createServer } from 'node:http';
import { crearMpFalso } from '../tests/mp/mp-falso.ts';

const PUERTO = Number(process.env['PUERTO'] ?? 54329);
const HOST = '127.0.0.1';
const base = `http://${HOST}:${String(PUERTO)}`;
const webhookUrl = process.env['MP_FALSO_WEBHOOK_URL'];
const secreto = process.env['MP_FALSO_SECRETO'];

const mp = crearMpFalso({
  token: process.env['MP_FALSO_TOKEN'] ?? 'TEST-mp-falso-token',
  base,
  webhook: webhookUrl && secreto ? { url: webhookUrl, secreto } : null,
});

const DE_CONEXION = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'expect', 'upgrade']);

const servidor = createServer((req, res) => {
  void (async () => {
    try {
      const partes: Buffer[] = [];
      for await (const parte of req) partes.push(parte as Buffer);
      const cuerpo = Buffer.concat(partes);
      // Sin los headers de la conexión (transfer-encoding, content-length…): el cuerpo ya está leído entero.
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && !DE_CONEXION.has(k)) headers.set(k, v);
      const respuesta = await mp.manejar(
        new Request(`${base}${req.url ?? '/'}`, {
          method: req.method ?? 'GET',
          headers,
          ...(req.method === 'GET' || req.method === 'HEAD' ? {} : { body: cuerpo }),
        }),
      );
      res.writeHead(respuesta.status, Object.fromEntries(respuesta.headers.entries()));
      res.end(Buffer.from(await respuesta.arrayBuffer()));
    } catch (error) {
      console.error(`[mp-falso] ${req.method ?? ''} ${req.url ?? ''}: ${(error as Error).message}`);
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(`MP falso: ${(error as Error).message}`);
    }
  })();
});

servidor.listen(PUERTO, HOST, () => {
  console.log(`[mp-falso] Mercado Pago falso en ${base}${webhookUrl ? ` (webhook → ${webhookUrl})` : ''}`);
});
