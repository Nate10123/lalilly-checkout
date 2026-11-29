import { siteAccess, protectResponse } from './_shared/site-access.js';

const PRIMARY_HOST = 'lillypug.com';
const OLD_ORIGIN = 'https://lalilly-checkout.pages.dev';
const PRIMARY_ORIGIN = `https://${PRIMARY_HOST}`;

export async function onRequest(context) {
  const url = new URL(context.request.url);
  // The Pages static output is the repository root. Keep internal material
  // private even if an accidental static artifact is included in a build.
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); }
  catch { return new Response('Bad request', { status: 400, headers: { 'Cache-Control': 'no-store' } }); }
  const segments = pathname.split('/');
  if (segments.some(part => part.startsWith('.') && part !== '.well-known') ||
      /^\/(?:deploy|docs|tests|scripts|functions|node_modules)(?:\/|$)/i.test(pathname) ||
      /^\/(?:wrangler\.toml|package(?:-lock)?\.json|README\.md|_headers|_routes\.json|fix-poster-prices\.sh)(?:\/|$)/i.test(pathname)) {
    return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  }

  // Keep a single, permanent public origin so Google does not split ranking
  // signals between the Cloudflare Pages subdomain and lillypug.com.
  if (url.hostname.endsWith('.pages.dev')) {
    const destination = new URL(url.pathname + url.search, PRIMARY_ORIGIN);
    return Response.redirect(destination.toString(), 301);
  }

  const gate = await siteAccess(context);
  if (gate) return gate;
  const originalResponse = await context.next();
  const response = context.env?.SITE_PASSWORD_ENABLED === 'true'
    ? protectResponse(originalResponse) : originalResponse;
  const contentType = response.headers.get('content-type') || '';

  if (!contentType.includes('text/html')) {
    return response;
  }

  // Older static templates still contain the Pages origin in canonical,
  // Open Graph and JSON-LD URLs. Rewrite those signals at the edge while
  // preserving the rest of the response exactly as served.
  let html = (await response.text()).split(OLD_ORIGIN).join(PRIMARY_ORIGIN);

  // New launches can live in product-extra.js without rewriting the large
  // legacy store.js catalog. Inject it immediately after store.js, before
  // each page's inline renderer runs and reads PRODUCTS.
  const storeScript = '<script src="store.js"></script>';
  if (html.includes(storeScript) && !html.includes('product-extra.js')) {
    html = html.replace(storeScript, `<script src="store.js?v=20261129-shipping-progress2"></script>\n<script src="product-extra.js?v=20261027-sage-bg"></script>`);
  }

  html = html.replace('href="style.css"', 'href="style.css?v=20261129-shipping-progress"');

  const headers = new Headers(response.headers);
  headers.delete('content-length');
  if (/^\/donations(?:\.html)?\/?$/.test(url.pathname)) {
    headers.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    headers.set('Cache-Control', 'private, no-store');
  }

  return new Response(html, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
