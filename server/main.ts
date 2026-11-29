/**
 * Co-do production server for Cloudflare Workers.
 *
 * Serves pre-built static assets from `env.ASSETS` and attaches security
 * headers (including per-request dynamic Content-Security-Policy) to every
 * response.
 *
 * ## Dynamic Per-Provider CSP
 *
 * The Content-Security-Policy header is built per-request based on the
 * `co-do-provider` query parameter, header, or cookie (and optional validated
 * `co-do-endpoint` origin). This restricts `connect-src` to only the user's
 * selected AI provider rather than allowing all providers statically.
 * See docs/models-csp-report.md for the full rationale.
 */

import { buildCspHeaderForProvider, isWasmWorkerRequest } from './csp.ts';
import {
  ENDPOINT_COOKIE_NAME,
  PROVIDER_COOKIE_NAME,
  parseCookies,
} from './providers.ts';

/** Security headers applied to every response (except CSP which is dynamic). */
export const staticSecurityHeaders: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

/** Extensions treated as static assets (do NOT fall back to index.html on 404). */
const STATIC_ASSET_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.css',
  '.wasm',
  '.json',
  '.map',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.ico',
  '.webp',
  '.webmanifest',
  '.txt',
  '.xml',
  '.zip',
  '.woff',
  '.woff2',
]);

/** Map file extensions to fallback MIME types if ASSETS omits Content-Type. */
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.webp': 'image/webp',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'text/xml; charset=utf-8',
  '.zip': 'application/zip',
  '.map': 'application/json; charset=utf-8',
};

function getExtension(pathname: string): string {
  const lastSegment = pathname.split('/').pop() ?? '';
  const dotIdx = lastSegment.lastIndexOf('.');
  return dotIdx >= 0 ? lastSegment.slice(dotIdx).toLowerCase() : '';
}

/**
 * Determine the Cache-Control header for a request pathname and content type.
 *
 * HTML responses and the WASM worker script carry a dynamic per-provider CSP,
 * so they must use `private` caching (never shared CDN caching) and `Vary: Cookie`.
 */
export function getCacheControl(
  pathname: string,
  contentType: string | null,
  isWorker: boolean,
): string {
  if (
    contentType?.includes('text/html') ||
    pathname === '/' ||
    pathname.endsWith('/') ||
    pathname.endsWith('.html')
  ) {
    return 'private, no-cache';
  }

  if (pathname === '/version.json' || pathname === '/sw.js') {
    return 'no-cache';
  }

  if (
    pathname.startsWith('/assets/') ||
    /^\/wasm-tools\/binaries\/.+-[0-9a-f]{8}\.(wasm|js)$/.test(pathname)
  ) {
    return isWorker
      ? 'private, max-age=31536000, immutable'
      : 'public, max-age=31536000, immutable';
  }

  return 'public, max-age=3600';
}

/**
 * Resolve the active provider ID from query parameter, request header, or cookie.
 */
export function resolveProviderFromRequest(
  request: Request,
  url: URL,
): string | undefined {
  const queryProvider =
    url.searchParams.get('provider') ??
    url.searchParams.get(PROVIDER_COOKIE_NAME);
  if (queryProvider !== null && queryProvider !== '') {
    return queryProvider;
  }

  const headerProvider =
    request.headers.get('x-co-do-provider') ??
    request.headers.get(PROVIDER_COOKIE_NAME);
  if (headerProvider !== null && headerProvider !== '') {
    return headerProvider;
  }

  const cookies = parseCookies(request.headers.get('cookie'));
  return cookies[PROVIDER_COOKIE_NAME] || undefined;
}

/**
 * Resolve an optional custom endpoint from query parameter, header, or cookie.
 */
export function resolveCustomEndpointFromRequest(
  request: Request,
  url: URL,
): string | undefined {
  const queryEndpoint = url.searchParams.get('endpoint');
  if (queryEndpoint !== null && queryEndpoint !== '') {
    return queryEndpoint;
  }

  const headerEndpoint =
    request.headers.get('x-co-do-endpoint') ??
    request.headers.get(ENDPOINT_COOKIE_NAME);
  if (headerEndpoint !== null && headerEndpoint !== '') {
    return headerEndpoint;
  }

  const cookies = parseCookies(request.headers.get('cookie'));
  return cookies[ENDPOINT_COOKIE_NAME] || undefined;
}

function buildSecurityHeaders(
  base: HeadersInit | undefined,
  cspHeader: string,
  extra?: Record<string, string>,
): Headers {
  const headers = new Headers(base);
  for (const [k, v] of Object.entries(staticSecurityHeaders)) {
    headers.set(k, v);
  }
  headers.set('Content-Security-Policy', cspHeader);
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      headers.set(k, v);
    }
  }
  return headers;
}

function respond(
  body: BodyInit | null,
  status: number,
  cspHeader: string,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = buildSecurityHeaders(undefined, cspHeader, extraHeaders);
  return new Response(body, { status, headers });
}

/**
 * Reassemble a large static asset (e.g. >25 MiB ffmpeg-core.wasm) that was
 * split into `.part0`, `.part1`, ... files at CF build time to fit within
 * Cloudflare Workers Assets' 25 MiB per-file upload limit.
 */
async function tryServeChunkedAsset(
  request: Request,
  url: URL,
  pathname: string,
  env: Env,
  cspHeader: string,
): Promise<Response | null> {
  const part0Url = new URL(`${pathname}.part0`, url.origin);
  const firstPart = await env.ASSETS.fetch(new Request(part0Url, { method: request.method }));
  if (!firstPart.ok) {
    return null;
  }

  const parts: Response[] = [firstPart];
  for (let i = 1; i < 16; i++) {
    const partUrl = new URL(`${pathname}.part${i}`, url.origin);
    const partRes = await env.ASSETS.fetch(new Request(partUrl, { method: request.method }));
    if (!partRes.ok) {
      break;
    }
    parts.push(partRes);
  }

  const ext = getExtension(pathname);
  const contentType = MIME_TYPES[ext] ?? 'application/wasm';
  const totalBytes = parts.reduce((sum, p) => {
    const len = Number(p.headers.get('content-length') ?? '0');
    return Number.isFinite(len) ? sum + len : sum;
  }, 0);

  const extra: Record<string, string> = {
    'Content-Type': contentType,
    'Cache-Control': getCacheControl(pathname, contentType, false),
  };
  if (totalBytes > 0) {
    extra['Content-Length'] = String(totalBytes);
  }

  if (request.method === 'HEAD') {
    for (const p of parts) {
      await p.body?.cancel();
    }
    return respond(null, 200, cspHeader, extra);
  }

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for (const part of parts) {
          if (!part.body) continue;
          const reader = part.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) controller.enqueue(value);
          }
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });

  return respond(stream, 200, cspHeader, extra);
}

/**
 * Main Cloudflare Worker request handler. Exported for unit testing.
 */
export async function handleRequest(
  request: Request,
  env: Env,
): Promise<Response> {
  const url = new URL(request.url);
  // Check raw path before URL dot-segment resolution catches %2e%2e or .. traversal attempts
  const rawPathMatch = request.url.match(/^https?:\/\/[^/?#]+([^?#]*)/i);
  const rawPathname = rawPathMatch?.[1] ?? url.pathname;
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return respond(
      'Bad Request',
      400,
      buildCspHeaderForProvider(undefined, false),
    );
  }

  const providerId = resolveProviderFromRequest(request, url);
  const customEndpoint = resolveCustomEndpointFromRequest(request, url);
  const isWorker = isWasmWorkerRequest(pathname);
  const cspHeader = buildCspHeaderForProvider(providerId, isWorker, customEndpoint);

  console.log(
    JSON.stringify({
      message: 'request',
      method: request.method,
      pathname,
      isWorker,
      provider: providerId ?? null,
      hasCustomEndpoint: Boolean(customEndpoint),
      wasmUnsafeEval: cspHeader.includes('wasm-unsafe-eval'),
    }),
  );

  // Prevent directory traversal (both raw encoded %2e%2e and decoded ..)
  let decodedRawPathname = rawPathname;
  try {
    decodedRawPathname = decodeURIComponent(rawPathname);
  } catch {
    return respond('Bad Request', 400, cspHeader);
  }
  if (
    pathname.includes('..') ||
    decodedRawPathname.includes('..') ||
    rawPathname.toLowerCase().includes('%2e%2e')
  ) {
    return respond('Forbidden', 403, cspHeader);
  }

  // Health check endpoint
  if (pathname === '/api/health') {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return respond(JSON.stringify({ error: 'Method Not Allowed' }), 405, cspHeader, {
        'Content-Type': 'application/json; charset=utf-8',
        Allow: 'GET, HEAD',
      });
    }
    const body =
      request.method === 'HEAD'
        ? null
        : JSON.stringify({
            status: 'ok',
            service: 'co-do',
            runtime: 'cloudflare-workers',
            timestamp: new Date().toISOString(),
          });
    return respond(body, 200, cspHeader, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
  }

  // Attempt to serve static asset from Workers Assets
  let assetResponse = await env.ASSETS.fetch(request);
  let resolvedPathname = pathname;

  // Handle chunked large WASM binaries (e.g. ffmpeg-core-*.wasm) if not served directly
  if (assetResponse.status === 404 && pathname.startsWith('/wasm-tools/binaries/')) {
    const chunked = await tryServeChunkedAsset(request, url, pathname, env, cspHeader);
    if (chunked) {
      return chunked;
    }
  }

  // If not found, serve index.html as SPA fallback for non-asset routes
  if (assetResponse.status === 404) {
    const ext = getExtension(pathname);
    if (ext && STATIC_ASSET_EXTENSIONS.has(ext)) {
      return respond('Not Found', 404, cspHeader, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });
    }

    const indexRequest = new Request(new URL('/index.html', url.origin), {
      method: request.method === 'HEAD' ? 'HEAD' : 'GET',
      headers: request.headers,
    });
    assetResponse = await env.ASSETS.fetch(indexRequest);
    resolvedPathname = '/index.html';

    if (assetResponse.status === 404) {
      return respond('Not Found', 404, cspHeader, {
        'Content-Type': 'text/plain; charset=utf-8',
      });
    }
  }

  const ext = getExtension(resolvedPathname);
  const existingContentType = assetResponse.headers.get('Content-Type');
  const contentType =
    existingContentType ||
    MIME_TYPES[ext] ||
    (resolvedPathname === '/' ? 'text/html; charset=utf-8' : null);

  const cacheControl = getCacheControl(resolvedPathname, contentType, isWorker);
  const extra: Record<string, string> = {
    'Cache-Control': cacheControl,
  };
  if (contentType) {
    extra['Content-Type'] = contentType;
  }
  if (cacheControl.startsWith('private')) {
    extra['Vary'] = 'Cookie';
  }

  const headers = buildSecurityHeaders(assetResponse.headers, cspHeader, extra);
  return new Response(assetResponse.body, {
    status: assetResponse.status,
    statusText: assetResponse.statusText,
    headers,
  });
}

export default {
  fetch: handleRequest,
} satisfies ExportedHandler<Env>;
