# SHE GLAM — Tienda online

Tienda de ropa deportiva (Uruguay). Astro 7 (SSR en Cloudflare Workers) + islas React + Supabase + Mercado Pago.

> **Estado:** Fase 1 de 8 (setup, marca, layout, base de datos y CI). Ver [`docs/propuesta-inicial.md`](docs/propuesta-inicial.md).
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

## Tests

| Comando | Qué corre |
|---|---|
| `npm test` | Unit (Vitest) + base de datos y RLS (PGlite, con las migraciones reales) |
| `npm run test:e2e` | Playwright en mobile y desktop + accesibilidad con axe |
| `npm run test:all` | Lint + tipos + todo lo anterior (lo mismo que corre el CI) |

## Marca

Los colores, tipografías y radios se definen **solo** en [`src/config/brand.ts`](src/config/brand.ts).
Después de cambiarlos: `npm run brand` (regenera `src/styles/theme.css`). Un test avisa si quedaron desincronizados y otro verifica el contraste WCAG AA de los pares de colores que usa el sitio.

## GitHub Actions

- **CI** (`ci.yml`): lint + typecheck + tests en cada push.
- **Keep-alive** (`keep-alive.yml`): consulta liviana a Supabase cada 3 días. Secrets: `PUBLIC_SUPABASE_URL`, `PUBLIC_SUPABASE_ANON_KEY`.
- **Backup** (`backup.yml`): `pg_dump` semanal cifrado, guardado 90 días como artifact. Secrets: `SUPABASE_DB_URL`, `BACKUP_PASSPHRASE`. **El repo tiene que ser privado.**
