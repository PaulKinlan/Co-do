/**
 * Client-side Provider Registry
 *
 * Re-exports the provider registry from server/providers.ts and adds
 * client-side cookie utilities for setting/reading the provider selection.
 *
 * The cookie is read by the server (Cloudflare Worker or Vite) to build a
 * per-request CSP header that restricts connect-src to only the selected provider.
 */

// Re-export server-side registry for client use
export {
  PROVIDER_REGISTRY,
  PROVIDER_COOKIE_NAME,
  ENDPOINT_COOKIE_NAME,
  PROVIDER_COOKIE_MAX_AGE,
  validateCustomEndpointOrigin,
  type ProviderDefinition,
} from '../server/providers';

import {
  PROVIDER_REGISTRY,
  PROVIDER_COOKIE_NAME,
  ENDPOINT_COOKIE_NAME,
  PROVIDER_COOKIE_MAX_AGE,
  validateCustomEndpointOrigin,
  parseCookies,
} from '../server/providers';

/**
 * Set the provider cookie (and optional custom endpoint cookie) on the client side.
 *
 * Uses SameSite=Strict for security and a 1-year expiry.
 * In production (HTTPS), the Secure flag is also set.
 *
 * The cookie value is validated against PROVIDER_REGISTRY to prevent
 * setting invalid values that could affect the server-side CSP generation.
 *
 * If the provider or custom endpoint changes, the page is reloaded to pick
 * up the new CSP header from the server.
 */
export function setProviderCookie(
  providerId: string,
  skipReload = false,
  customEndpoint?: string,
): void {
  // Only set cookie for known providers to prevent any injection
  if (!PROVIDER_REGISTRY[providerId]) {
    console.warn(`Unknown provider ID "${providerId}" -- not setting cookie`);
    return;
  }

  const validatedOrigin = validateCustomEndpointOrigin(customEndpoint) ?? undefined;
  const currentProvider = getProviderCookie();
  const currentEndpoint = getEndpointCookie();
  const needsReload =
    currentProvider !== providerId || currentEndpoint !== validatedOrigin;

  const isSecure = globalThis.location?.protocol === 'https:';
  const secureFlag = isSecure ? '; Secure' : '';

  document.cookie =
    `${PROVIDER_COOKIE_NAME}=${encodeURIComponent(providerId)}; ` +
    `path=/; SameSite=Strict; max-age=${PROVIDER_COOKIE_MAX_AGE}${secureFlag}`;

  if (validatedOrigin) {
    document.cookie =
      `${ENDPOINT_COOKIE_NAME}=${encodeURIComponent(validatedOrigin)}; ` +
      `path=/; SameSite=Strict; max-age=${PROVIDER_COOKIE_MAX_AGE}${secureFlag}`;
  } else {
    document.cookie =
      `${ENDPOINT_COOKIE_NAME}=; path=/; SameSite=Strict; max-age=0${secureFlag}`;
  }

  // Reload to pick up new CSP header from server
  if (needsReload && !skipReload) {
    setTimeout(() => {
      globalThis.location.reload();
    }, 100);
  }
}

/**
 * Read the current provider cookie value on the client side.
 *
 * @returns The provider ID string, or undefined if not set.
 */
export function getProviderCookie(): string | undefined {
  const cookies = parseCookies(document.cookie);
  return cookies[PROVIDER_COOKIE_NAME] || undefined;
}

/**
 * Read the current validated custom endpoint origin cookie on the client side.
 */
export function getEndpointCookie(): string | undefined {
  const cookies = parseCookies(document.cookie);
  const raw = cookies[ENDPOINT_COOKIE_NAME];
  return validateCustomEndpointOrigin(raw) ?? undefined;
}
