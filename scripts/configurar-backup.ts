/**
 * Carga en GitHub el secret SUPABASE_DB_URL del backup semanal (.github/workflows/backup.yml).
 *
 *   npm run configurar-backup
 *
 * Pide la contraseña de la base SIN mostrarla, la codifica para la URL (los símbolos como @ # / ? rompen
 * la dirección si van tal cual) y arma la conexión "Session pooler" de Supabase (la directa es solo IPv6
 * y no funciona desde GitHub). La contraseña no se imprime ni se guarda en disco: va directo a `gh secret set`.
 * Requiere `gh` logueado con permisos de admin en el repo.
 */
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

const REPO = 'pablorodriguezsouza/sheglam-tienda';
const PROYECTO = 'yrzxfchwqenyicneomqi';
const POOLER = 'aws-0-sa-east-1.pooler.supabase.com:5432';

function pedirOculto(pregunta: string): Promise<string> {
  let silenciar = false;
  const salida = new Writable({
    write(chunk: Buffer, _enc, listo) {
      if (!silenciar) process.stdout.write(chunk);
      listo();
    },
  });
  const rl = createInterface({ input: process.stdin, output: salida, terminal: true });
  return new Promise((resolver) => {
    process.stdout.write(pregunta);
    silenciar = true;
    rl.question('', (respuesta) => {
      rl.close();
      process.stdout.write('\n');
      resolver(respuesta);
    });
  });
}

const contrasena = (await pedirOculto('Contraseña de la base de Supabase (no se ve al escribir/pegar): ')).trim();
if (!contrasena || contrasena.includes('YOUR-') || contrasena.startsWith('[')) {
  console.error('Falta la contraseña real (no el texto [YOUR-PASSWORD]). No se cambió nada.');
  process.exit(1);
}
const url = `postgresql://postgres.${PROYECTO}:${encodeURIComponent(contrasena)}@${POOLER}/postgres`;
const r = spawnSync('gh', ['secret', 'set', 'SUPABASE_DB_URL', '-R', REPO], {
  input: url,
  stdio: ['pipe', 'inherit', 'inherit'],
});
if (r.status !== 0) {
  console.error('No se pudo cargar el secret en GitHub.');
  process.exit(r.status ?? 1);
}
console.log('Listo: SUPABASE_DB_URL cargado en GitHub.');
