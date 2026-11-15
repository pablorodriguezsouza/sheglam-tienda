/**
 * Genera src/data/catalogo-demo.json corriendo las migraciones + seed en Postgres en memoria
 * y llamando a catalogo_publico() como usuario anónimo (con RLS).
 * Se usa en desarrollo y e2e cuando no hay Supabase configurado.
 *
 *   npm run datos-demo
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { crearBase } from '../tests/db/base.ts';
import { CatalogoSchema } from '../src/lib/catalogo/tipos.ts';

export async function catalogoDesdeSeed() {
  const { db, como } = await crearBase();
  const { rows } = await como({ tipo: 'anon' }, () => db.query<{ c: unknown }>('select public.catalogo_publico() as c'));
  await db.close();
  return CatalogoSchema.parse(rows[0]!.c);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const catalogo = await catalogoDesdeSeed();
  const destino = fileURLToPath(new URL('../src/data/catalogo-demo.json', import.meta.url));
  writeFileSync(destino, JSON.stringify(catalogo, null, 2) + '\n');
  console.log(`catalogo-demo.json: ${catalogo.productos.length} productos`);
}
