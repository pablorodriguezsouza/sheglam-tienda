/**
 * Crea (o promueve) la usuaria administradora.
 *
 *   npm run create-admin -- admin@sheglam.uy
 *
 * Pide la contraseña por consola (no queda en el historial de la terminal).
 * Usa la service role: correr solo desde una máquina de confianza.
 */
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { createClient } from '@supabase/supabase-js';

const url = process.env['PUBLIC_SUPABASE_URL'];
const serviceKey = process.env['SUPABASE_SERVICE_ROLE_KEY'];
const email = process.argv[2]?.trim().toLowerCase();

if (!url || !serviceKey) {
  console.error('Faltan PUBLIC_SUPABASE_URL y/o SUPABASE_SERVICE_ROLE_KEY (cargá el .env: node --env-file=.env ...).');
  process.exit(1);
}
if (['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)) {
  // El Supabase local no emula /auth/v1/admin/*: la admin de prueba la crea `npm run dev:local` (README).
  console.error('Este script es para el Supabase real. En local, `npm run dev:local` ya crea la admin de PRUEBA (ver README → Panel de administración).');
  process.exit(1);
}
if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
  console.error('Uso: npm run create-admin -- email@dominio.com');
  process.exit(1);
}

const supabase = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

async function buscarUsuario(correo: string) {
  for (let page = 1; ; page++) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 200 });
    if (error) throw error;
    const encontrado = data.users.find((u) => u.email?.toLowerCase() === correo);
    if (encontrado || data.users.length < 200) return encontrado ?? null;
  }
}

let usuario = await buscarUsuario(email);

if (!usuario) {
  const rl = createInterface({ input: stdin, output: stdout });
  const password = await rl.question('Contraseña nueva (mínimo 12 caracteres): ');
  rl.close();
  if (password.length < 12) {
    console.error('La contraseña tiene que tener al menos 12 caracteres.');
    process.exit(1);
  }
  const { data, error } = await supabase.auth.admin.createUser({ email, password, email_confirm: true });
  if (error) throw error;
  usuario = data.user;
  console.log(`Usuaria creada: ${email}`);
} else {
  console.log(`La usuaria ${email} ya existía; se le asigna el rol admin.`);
}

const { error } = await supabase.from('profiles').upsert({ id: usuario.id, rol: 'admin' });
if (error) throw error;
console.log('Listo: rol admin asignado 🤎');
