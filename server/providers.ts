/**
 * AI Provider Registry
 *
 * Single source of truth for provider metadata, shared by:
 * - server/main.ts  (Cloudflare Workers production server)
 * - server/csp.ts   (CSP header building)
 * - vite.config.ts  (Vite development server)
 * - src/provider-registry.ts (client-side cookie utilities)
 *
 * Each provider entry defines the CSP connect-src origins required for that
 * provider's API. The dynamic CSP system uses this to restrict outbound
 * connections to only the user's selected provider.
 */

export interface ProviderDefinition {
  /** Globally unique identifier (stored in the provider cookie). */
  id: string;
  /** Human-readable name shown in the UI. */
  name: string;
  /** CSP connect-src origins required by this provider. */
  connectSrc: string[];
  /** URL where the user can obtain an API key (empty for local endpoints). */
  apiKeyUrl: string;
}

/**
 * Name of the cookie that stores the active provider ID.
 * Readable by the server to set a per-provider CSP header.
 */
export const PROVIDER_COOKIE_NAME = 'co-do-provider';

/**
 * Name of the cookie that stores an optional validated custom endpoint origin
 * (e.g. for Cloudflare AI Gateway, self-hosted OpenAI-compatible proxies, or Ollama).
 */
export const ENDPOINT_COOKIE_NAME = 'co-do-endpoint';

/**
 * Max-age for the provider cookie (1 year in seconds).
 */
export const PROVIDER_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/**
 * Registry of all known providers, keyed by their unique ID.
 *
 * To add a new provider:
 * 1. Add an entry here with the correct connectSrc domains.
 * 2. Add the provider's models to AVAILABLE_MODELS in src/ai.ts.
 * 3. Add a case to the dynamic import switch in AIManager.getProvider().
 * 4. Add the provider value to the AIProvider type in src/ai.ts.
 */
export const PROVIDER_REGISTRY: Record<string, ProviderDefinition> = {
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic (Claude)',
    connectSrc: ['https://api.anthropic.com'],
    apiKeyUrl: 'https://console.anthropic.com/settings/keys',
  },
  openai: {
    id: 'openai',
    name: 'OpenAI (GPT)',
    connectSrc: ['https://api.openai.com'],
    apiKeyUrl: 'https://platform.openai.com/api-keys',
  },
  google: {
    id: 'google',
    name: 'Google (Gemini)',
    connectSrc: ['https://generativelanguage.googleapis.com'],
    apiKeyUrl: 'https://aistudio.google.com/apikey',
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    connectSrc: ['https://openrouter.ai'],
    apiKeyUrl: 'https://openrouter.ai/keys',
  },
  'openai-compatible': {
    id: 'openai-compatible',
    name: 'OpenAI-Compatible / Local',
    connectSrc: ['http://localhost:*', 'http://127.0.0.1:*'],
    apiKeyUrl: '',
  },
};

const STRICT_ORIGIN_RE = /^https?:\/\/(?:\[::1\]|[a-zA-Z0-9.-]+)(?::\d{1,5})?$/;

/**
 * Validate and normalize a custom endpoint URL to a clean CSP origin.
 *
 * Only allows `https://` origins (for any valid host) or `http://` origins on
 * loopback addresses (`localhost`, `127.0.0.1`, `[::1]`). Rejects credentials,
 * paths/queries in the returned origin, and any characters that could inject
 * CSP directives.
 */
export function validateCustomEndpointOrigin(
  rawUrl: string | null | undefined,
): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      return null;
    }

    const isLoopback =
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]';

    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
      return null;
    }

    const origin = parsed.origin;
    if (!STRICT_ORIGIN_RE.test(origin)) {
      return null;
    }

    return origin;
  } catch {
    return null;
  }
}

/**
 * Build the connect-src value for a given provider ID and optional custom endpoint.
 *
 * @param providerId - The provider ID from the query/header/cookie, or undefined for first-visit.
 * @param customEndpoint - Optional custom API base URL or origin (validated strictly).
 * @returns A string suitable for the connect-src CSP directive.
 *          Always includes 'self'. If the provider is unknown or absent,
 *          no external origins are included (maximum restriction).
 */
export function buildConnectSrc(
  providerId: string | undefined,
  customEndpoint?: string | null,
): string {
  if (!providerId) {
    return "'self'";
  }

  const provider = PROVIDER_REGISTRY[providerId];
  if (!provider) {
    // Unknown provider ID -- treat as absent to prevent CSP injection
    return "'self'";
  }

  const origins = ["'self'", ...provider.connectSrc];
  const validatedOrigin = validateCustomEndpointOrigin(customEndpoint);
  if (validatedOrigin && !origins.includes(validatedOrigin)) {
    origins.push(validatedOrigin);
  }

  return origins.join(' ');
}

/**
 * Parse a cookie header string into a key→value map.
 * Works in Cloudflare Workers, Node.js (Vite), and browsers.
 */
export function parseCookies(
  cookieHeader: string | null | undefined,
): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;

  for (const pair of cookieHeader.split(';')) {
    const eqIndex = pair.indexOf('=');
    if (eqIndex === -1) continue;
    const key = pair.substring(0, eqIndex).trim();
    const value = pair.substring(eqIndex + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(value);
      } catch {
        cookies[key] = value;
      }
    }
  }

  return cookies;
}
