/** Antes de cada corrida: base limpia (migraciones + seed) en el Supabase local. */
import { ADMIN_PRUEBA } from '../../scripts/supabase-local-auth';
import { SUPABASE_LOCAL, sqlLocal } from './datos';

export default async function preparar() {
  // /__test/* exige content-type: application/json (y SUPABASE_LOCAL_TEST=1 en el servidor).
  const r = await fetch(`${SUPABASE_LOCAL}/__test/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  if (!r.ok) throw new Error(`No se pudo resetear la base local: ${r.status}`);
  // La admin de PRUEBA (solo local) la crea el Supabase local al arrancar (SUPABASE_LOCAL_ADMIN_PRUEBA=1 en
  // playwright.config.ts) y sobrevive al reset.
  const admins = await sqlLocal(
    `select 1 from auth.users u join public.profiles p on p.id = u.id where u.email = '${ADMIN_PRUEBA.email}' and p.rol = 'admin'`,
  );
  if (admins.length !== 1) throw new Error('Falta la admin de prueba en el Supabase local (SUPABASE_LOCAL_ADMIN_PRUEBA=1)');
  // Los e2e mandan emails al emulador de Resend: cuotas altas para que una corrida entera (cientos de pedidos)
  // no deje sin email a los tests de newsletter y avisos de stock.
  await sqlLocal(`update public.settings set max_emails_dia = 10000, max_emails_suscripciones_dia = 10000 where id = 1`);
}
