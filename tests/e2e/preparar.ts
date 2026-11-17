/** Antes de cada corrida: base limpia (migraciones + seed) en el Supabase local. */
import { SUPABASE_LOCAL } from './datos';

export default async function preparar() {
  // /__test/* exige content-type: application/json (y SUPABASE_LOCAL_TEST=1 en el servidor).
  const r = await fetch(`${SUPABASE_LOCAL}/__test/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  if (!r.ok) throw new Error(`No se pudo resetear la base local: ${r.status}`);
}
