/**
 * GET /robots.txt — bloquea panel, APIs, checkout, pedidos, pagos, seguimiento, favoritos, newsletter y avisos
 * de stock, y apunta al sitemap. La URL sale de PUBLIC_SITE_URL (`site` en astro.config.mjs) al hacer el build:
 * se genera estático.
 */
import type { APIRoute } from 'astro';
import { robotsTxt } from '../lib/seo/sitemap';

export const prerender = true;

export const GET: APIRoute = ({ site }) =>
  new Response(robotsTxt(site ?? 'http://localhost:4321'), {
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
