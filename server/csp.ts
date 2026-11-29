/**
 * Content Security Policy configuration for Co-do.
 *
 * Single source of truth for CSP directives, shared by:
 * - server/main.ts  (Cloudflare Workers production server - HTTP header)
 * - vite.config.ts  (Vite development server - HTTP header)
 *
 * The full policy is delivered via HTTP header, which enables directives
 * that <meta> tags cannot enforce: frame-ancestors, worker-src, and
 * upgrade-insecure-requests.
 *
 * ## Dynamic Per-Provider CSP
 *
 * The connect-src directive is set dynamically based on the user's selected
 * AI provider (from query/header/cookie). This ensures that at any point in time,
 * the browser can only connect to the active provider's API domain -- not all of them.
 * See docs/models-csp-report.md for the full rationale.
 */

import { buildConnectSrc } from './providers.ts';

/**
 * CSP directives as a structured record.
 * Keys are directive names, values are the directive value (empty string
 * for boolean directives like upgrade-insecure-requests).
 *
 * Note: connect-src is set to 'self' only by default. The server reads the
 * co-do-provider selection and uses buildCspHeaderForProvider() to build a CSP
 * with the selected provider's API domain.
 */
export const cspDirectives: Record<string, string> = {
  'default-src': "'self'",
  'script-src': "'self'",
  // 'unsafe-inline' is required for Vite HMR in development and inline style attributes.
  'style-src': "'self' 'unsafe-inline'",
  // Dynamic: set per-request based on the provider selection.
  // Default to 'self' only (no external connections until provider is selected).
  'connect-src': "'self'",
  'img-src': "'self' data:",
  'font-src': "'self'",
  'object-src': "'none'",
  'base-uri': "'self'",
  'form-action': "'self'",
  // frame-ancestors is ignored in <meta> tags - HTTP header required
  'frame-ancestors': "'none'",
  // worker-src is ignored in <meta> tags - HTTP header required
  'worker-src': "'self'",
  // upgrade-insecure-requests is ignored in <meta> tags - HTTP header required
  'upgrade-insecure-requests': '',
};

/**
 * Build a CSP header string from the directives.
 *
 * @param overrides - Optional partial overrides to merge on top of the
 *   base directives. Pass a value of `null` to remove a directive.
 * @returns A semicolon-separated CSP header value.
 */
export function buildCspHeader(
  overrides?: Record<string, string | null>,
): string {
  const merged: Record<string, string> = { ...cspDirectives };

  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === null) {
        delete merged[key];
      } else {
        merged[key] = value;
      }
    }
  }

  return Object.entries(merged)
    .map(([key, value]) => (value ? `${key} ${value}` : key))
    .join('; ');
}

/**
 * Directives that are only effective in HTTP headers.
 * The CSP spec ignores these when delivered via a <meta> tag.
 */
const HTTP_ONLY_DIRECTIVES = new Set([
  'frame-ancestors',
  'report-uri',
  'report-to',
  'sandbox',
]);

/**
 * Build a CSP string suitable for a <meta http-equiv="Content-Security-Policy">
 * tag. This strips directives that the spec ignores in meta tags so the
 * output is clean and predictable.
 */
export function buildMetaTagCsp(
  overrides?: Record<string, string | null>,
): string {
  return buildCspHeader({
    ...Object.fromEntries(
      [...HTTP_ONLY_DIRECTIVES].map((d) => [d, null]),
    ),
    'connect-src': null,
    ...overrides,
  });
}

/**
 * Check whether a request pathname is for the WASM worker script.
 *
 * In production, Vite bundles the worker as an asset with a hashed filename
 * like `/assets/wasm-worker-PqfdB06c.js`. In development, module workers
 * created from `wasm-worker.ts` may be requested as a `.ts` URL with a
 * `?worker_file...` query. We match any filename containing `wasm-worker`
 * with a `.js` or `.ts` extension.
 */
export function isWasmWorkerRequest(pathname: string): boolean {
  const normalizedPath = pathname.split(/[?#]/, 1)[0]!;
  const lastSegment = normalizedPath.split('/').pop() ?? '';
  return (
    lastSegment.includes('wasm-worker') &&
    (lastSegment.endsWith('.js') || lastSegment.endsWith('.ts'))
  );
}

/**
 * Build a CSP header string for a specific provider.
 *
 * Reads the provider ID (e.g. 'anthropic', 'openai', 'google', 'openrouter',
 * 'openai-compatible') and builds a CSP with connect-src restricted to only
 * that provider's API domain (plus optional validated custom endpoint origin).
 * If the provider ID is unknown or absent, connect-src defaults to 'self'
 * only (no external connections).
 *
 * @param providerId - The provider ID from query/header/cookie.
 * @param isWorker - If true, adds 'wasm-unsafe-eval' to script-src so the
 *   worker can compile WebAssembly modules.
 * @param customEndpoint - Optional custom API base URL or origin.
 * @returns A semicolon-separated CSP header value.
 */
export function buildCspHeaderForProvider(
  providerId: string | undefined,
  isWorker = false,
  customEndpoint?: string | null,
): string {
  const connectSrc = buildConnectSrc(providerId, customEndpoint);
  const overrides: Record<string, string> = { 'connect-src': connectSrc };
  if (isWorker) {
    overrides['script-src'] = "'self' 'wasm-unsafe-eval'";
  }
  return buildCspHeader(overrides);
}
