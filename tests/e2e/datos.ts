/**
 * Datos para e2e: se leen del Supabase local (PGlite) que levanta Playwright,
 * así los ids coinciden con lo que sirve el sitio.
 */
import { CatalogoSchema, type Catalogo } from '../../src/lib/catalogo/tipos';

export const SUPABASE_LOCAL = process.env['SUPABASE_LOCAL_URL'] ?? 'http://localhost:54321';
export const CLAVE_ANON = 'local-anon-key';

export async function catalogoLocal(): Promise<Catalogo> {
  const r = await fetch(`${SUPABASE_LOCAL}/rest/v1/rpc/catalogo_publico`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', apikey: CLAVE_ANON, authorization: `Bearer ${CLAVE_ANON}` },
    body: '{}',
  });
  if (!r.ok) throw new Error(`Supabase local respondió ${r.status}`);
  return CatalogoSchema.parse(await r.json());
}

/** SQL como superusuario (solo existe en el servidor local de pruebas). */
export async function sqlLocal<T = Record<string, unknown>>(sql: string): Promise<T[]> {
  const r = await fetch(`${SUPABASE_LOCAL}/__test/sql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sql }),
  });
  if (!r.ok) throw new Error(`SQL local falló: ${r.status} ${await r.text()}`);
  return ((await r.json()) as { rows: T[] }).rows;
}

export function slugColor(color: string): string {
  return color
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/** Primera variante con al menos `minimo` unidades de un producto. */
export function varianteConStock(catalogo: Catalogo, slug: string, minimo = 2) {
  const p = catalogo.productos.find((x) => x.slug === slug);
  const v = p?.variantes.find((x) => x.disponible >= minimo);
  if (!p || !v) throw new Error(`Sin variante con stock para ${slug}`);
  return { producto: p, variante: v };
}

/**
 * IPv6 de un /48 al azar para mandar como cf-connecting-ip: cada test cuenta como una conexión distinta
 * (si no, todos comparten el límite de pedidos pendientes y el rate limit por IP, que también cuentan
 * por /56 y /48).
 */
export function ipUnica(): string {
  const grupo = () => Math.floor(Math.random() * 0x10000).toString(16);
  return `2001:db8:${grupo()}:${grupo()}::1`;
}

/** Otra dirección del mismo /64 (cuenta como la misma conexión). */
export function mismaConexion(ip: string, n: number): string {
  return ip.replace(/::1$/, `::${(n + 2).toString(16)}`);
}

/** Email y celular uruguayo al azar (con 3+ pendientes del mismo contacto el pedido queda para revisar). */
export function contactoUnico(nombre = 'Prueba Playwright') {
  const n = String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0');
  return { nombre, email: `e2e-${n}-${String(Date.now() % 100_000)}@test.uy`, telefono: `09${n}` };
}
