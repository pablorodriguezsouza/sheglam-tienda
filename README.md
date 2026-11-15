# SHE GLAM — Tienda online

Tienda de ropa deportiva (Uruguay). Astro 7 (SSR en Cloudflare Workers) + islas React + Supabase + Mercado Pago.

> **Estado:** Fase 2 de 8 (catálogo público: home, listados con filtros, búsqueda y ficha de producto). Ver [`docs/propuesta-inicial.md`](docs/propuesta-inicial.md).
> El README completo (deploy, Mercado Pago, backups) se termina en la fase 8.

## Requisitos

- Node 22.23+ (probado con Node 24)
- Una cuenta de Supabase (no hace falta Docker: los tests de base corren en Postgres en memoria con PGlite)

## Correr en local

```bash
npm install
cp .env.example .env   # completar con los datos del proyecto de Supabase de desarrollo
npm run dev            # http://localhost:4321
```

## Base de datos

- Migraciones: [`supabase/migrations/`](supabase/migrations) (esquema → RLS → storage).
- Datos de ejemplo: [`supabase/seed.sql`](supabase/seed.sql) (12 productos). **Solo en desarrollo.**

Para aplicarlas a un proyecto de Supabase: SQL Editor → pegar cada migración en orden, y después el seed. (O con la CLI de Supabase: `supabase link` + `supabase db push`.)

Crear la primera administradora:

```bash
npm run create-admin -- admin@sheglam.uy
```

### Sin Supabase (modo demo)

Si no están `PUBLIC_SUPABASE_URL` y `PUBLIC_SUPABASE_ANON_KEY`, en desarrollo la tienda usa [`src/data/catalogo-demo.json`](src/data/catalogo-demo.json): el resultado de correr las migraciones + seed en Postgres en memoria y llamar a `catalogo_publico()` como anónimo. Si cambiás el seed o las migraciones:

```bash
npm run datos-demo     # regenera el JSON (un test avisa si quedó desactualizado)
npm run placeholders   # regenera las imágenes de ejemplo de public/placeholders
```

En producción, sin esas variables el sitio falla a propósito (nunca muestra datos demo).

### Cómo se arma el catálogo

La función SQL `catalogo_publico()` devuelve el catálogo publicado entero en un JSON (respetando RLS). El Worker lo cachea 30 s y filtra, ordena y busca en TypeScript ([`src/lib/catalogo/consultas.ts`](src/lib/catalogo/consultas.ts)). Para una tienda de cientos de productos es más rápido y simple que una consulta por filtro.

## Tests

| Comando | Qué corre |
|---|---|
| `npm test` | Unit (Vitest) + base de datos y RLS (PGlite, con las migraciones reales). Exige 100% de cobertura en `src/lib/precios` |
| `npm run test:e2e` | Playwright en mobile y desktop + accesibilidad con axe |
| `npm run test:all` | Lint + tipos + todo lo anterior (lo mismo que corre el CI) |

## Marca

Los colores, tipografías y radios se definen **solo** en [`src/config/brand.ts`](src/config/brand.ts).
Después de cambiarlos: `npm run brand` (regenera `src/styles/theme.css`). Un test avisa si quedaron desincronizados y otro verifica el contraste WCAG AA de los pares de colores que usa el sitio.

## GitHub Actions

- **CI** (`ci.yml`): lint + typecheck + tests en cada push.
- **Keep-alive** (`keep-alive.yml`): consulta liviana a Supabase cada 3 días. Secrets: `PUBLIC_SUPABASE_URL`, `PUBLIC_SUPABASE_ANON_KEY`.
- **Backup** (`backup.yml`): `pg_dump` semanal cifrado, guardado 90 días como artifact. Secrets: `SUPABASE_DB_URL`, `BACKUP_PASSPHRASE`. **El repo tiene que ser privado.**
