/**
 * Unit tests for the Cloudflare Worker entrypoint (server/main.ts)
 * and dynamic per-provider CSP generation (server/csp.ts).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { handleRequest } from '../../server/main';
import { buildCspHeaderForProvider, isWasmWorkerRequest } from '../../server/csp';

/** Create a mock Cloudflare Env with an in-memory ASSETS fetcher. */
function createMockEnv(files: Record<string, { body: string | Uint8Array; contentType: string }>) {
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const pathname = new URL(urlStr).pathname;
    const lookupKey = pathname === '/' ? '/index.html' : pathname;

    const entry = files[lookupKey];
    if (!entry) {
      return new Response('Not Found', { status: 404 });
    }

    const bytes = typeof entry.body === 'string' ? new TextEncoder().encode(entry.body) : entry.body;
    const headers = new Headers({
      'Content-Type': entry.contentType,
      'Content-Length': String(bytes.byteLength),
    });

    return new Response(method === 'HEAD' ? null : bytes, {
      status: 200,
      headers,
    });
  });

  return {
    ASSETS: { fetch: fetcher } as unknown as Fetcher,
  } as Env;
}

describe('Cloudflare Worker handleRequest', () => {
  let env: Env;

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    env = createMockEnv({
      '/index.html': {
        body: '<!DOCTYPE html><html><body>Co-do</body></html>',
        contentType: 'text/html; charset=utf-8',
      },
      '/assets/main-abc12345.js': {
        body: 'console.log("app");',
        contentType: 'application/javascript; charset=utf-8',
      },
      '/assets/wasm-worker-def67890.js': {
        body: 'console.log("worker");',
        contentType: 'application/javascript; charset=utf-8',
      },
      '/assets/style-11223344.css': {
        body: 'body { margin: 0; }',
        contentType: 'text/css; charset=utf-8',
      },
      '/wasm-tools/binaries/base64-12345678.wasm': {
        body: new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
        contentType: 'application/wasm',
      },
      '/wasm-tools/binaries/ffmpeg-core-aabbccdd.wasm.part0': {
        body: new Uint8Array([0x00, 0x61, 0x73, 0x6d]),
        contentType: 'application/octet-stream',
      },
      '/wasm-tools/binaries/ffmpeg-core-aabbccdd.wasm.part1': {
        body: new Uint8Array([0x01, 0x00, 0x00, 0x00]),
        contentType: 'application/octet-stream',
      },
      '/icon.svg': {
        body: '<svg></svg>',
        contentType: 'image/svg+xml',
      },
    });
  });

  describe('/api/health', () => {
    it('returns 200 JSON health payload with security headers', async () => {
      const res = await handleRequest(new Request('https://co-do.kinlan-test.workers.dev/api/health'), env);

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toContain('application/json');
      expect(res.headers.get('Cache-Control')).toBe('no-store');
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(res.headers.get('X-Frame-Options')).toBe('DENY');

      const data = (await res.json()) as Record<string, unknown>;
      expect(data.status).toBe('ok');
      expect(data.service).toBe('co-do');
      expect(data.runtime).toBe('cloudflare-workers');
      expect(typeof data.timestamp).toBe('string');
    });

    it('rejects non-GET/HEAD methods with 405', async () => {
      const res = await handleRequest(
        new Request('https://co-do.kinlan-test.workers.dev/api/health', { method: 'POST' }),
        env,
      );
      expect(res.status).toBe(405);
      expect(res.headers.get('Allow')).toBe('GET, HEAD');
    });
  });

  describe('Dynamic per-provider CSP', () => {
    it('defaults to connect-src self only when no provider is specified', async () => {
      const res = await handleRequest(new Request('https://co-do.kinlan-test.workers.dev/'), env);

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toContain('text/html');
      expect(res.headers.get('Cache-Control')).toBe('private, no-cache');
      expect(res.headers.get('Vary')).toBe('Cookie');

      const csp = res.headers.get('Content-Security-Policy') ?? '';
      expect(csp).toContain("connect-src 'self';");
      expect(csp).not.toContain('api.anthropic.com');
      expect(csp).not.toContain('api.openai.com');
    });

    it('sets Anthropic connect-src from ?provider=anthropic query param', async () => {
      const res = await handleRequest(
        new Request('https://co-do.kinlan-test.workers.dev/?provider=anthropic'),
        env,
      );

      const csp = res.headers.get('Content-Security-Policy') ?? '';
      expect(csp).toContain("connect-src 'self' https://api.anthropic.com;");
    });

    it('sets OpenAI connect-src from co-do-provider cookie', async () => {
      const res = await handleRequest(
        new Request('https://co-do.kinlan-test.workers.dev/', {
          headers: { Cookie: 'foo=bar; co-do-provider=openai' },
        }),
        env,
      );

      const csp = res.headers.get('Content-Security-Policy') ?? '';
      expect(csp).toContain("connect-src 'self' https://api.openai.com;");
    });

    it('sets Google connect-src from x-co-do-provider header', async () => {
      const res = await handleRequest(
        new Request('https://co-do.kinlan-test.workers.dev/', {
          headers: { 'x-co-do-provider': 'google' },
        }),
        env,
      );

      const csp = res.headers.get('Content-Security-Policy') ?? '';
      expect(csp).toContain("connect-src 'self' https://generativelanguage.googleapis.com;");
    });

    it('sets OpenRouter connect-src when selected', async () => {
      const res = await handleRequest(
        new Request('https://co-do.kinlan-test.workers.dev/?co-do-provider=openrouter'),
        env,
      );

      const csp = res.headers.get('Content-Security-Policy') ?? '';
      expect(csp).toContain("connect-src 'self' https://openrouter.ai;");
    });

    it('allows validated custom endpoint origin alongside provider', async () => {
      const res = await handleRequest(
        new Request('https://co-do.kinlan-test.workers.dev/', {
          headers: {
            Cookie: 'co-do-provider=openai; co-do-endpoint=https%3A%2F%2Fgateway.ai.cloudflare.com',
          },
        }),
        env,
      );

      const csp = res.headers.get('Content-Security-Policy') ?? '';
      expect(csp).toContain("connect-src 'self' https://api.openai.com https://gateway.ai.cloudflare.com;");
    });

    it('fails closed to self on unknown provider or malicious CSP injection attempt', async () => {
      const res = await handleRequest(
        new Request("https://co-do.kinlan-test.workers.dev/?provider=evil;script-src%20'unsafe-inline'"),
        env,
      );

      const csp = res.headers.get('Content-Security-Policy') ?? '';
      expect(csp).toContain("connect-src 'self';");
      expect(csp).not.toContain('evil');
      expect(csp).not.toContain('unsafe-inline;');
    });

    it('adds wasm-unsafe-eval to script-src for wasm-worker script requests', async () => {
      const res = await handleRequest(
        new Request('https://co-do.kinlan-test.workers.dev/assets/wasm-worker-def67890.js', {
          headers: { Cookie: 'co-do-provider=anthropic' },
        }),
        env,
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('private, max-age=31536000, immutable');
      const csp = res.headers.get('Content-Security-Policy') ?? '';
      expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
      expect(csp).toContain("connect-src 'self' https://api.anthropic.com");
    });
  });

  describe('Static assets, SPA routing, and security', () => {
    it('serves hashed JS assets with immutable public caching', async () => {
      const res = await handleRequest(
        new Request('https://co-do.kinlan-test.workers.dev/assets/main-abc12345.js'),
        env,
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toContain('application/javascript');
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    });

    it('serves WASM binaries with application/wasm content-type', async () => {
      const res = await handleRequest(
        new Request('https://co-do.kinlan-test.workers.dev/wasm-tools/binaries/base64-12345678.wasm'),
        env,
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('application/wasm');
      expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    });

    it('reassembles chunked large WASM assets seamlessly', async () => {
      const res = await handleRequest(
        new Request('https://co-do.kinlan-test.workers.dev/wasm-tools/binaries/ffmpeg-core-aabbccdd.wasm'),
        env,
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('application/wasm');
      expect(res.headers.get('Content-Length')).toBe('8');
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(Array.from(bytes)).toEqual([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    });

    it('falls back to index.html with dynamic CSP for unknown SPA routes', async () => {
      const res = await handleRequest(
        new Request('https://co-do.kinlan-test.workers.dev/workspace/12345?provider=anthropic'),
        env,
      );

      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toContain('text/html');
      expect(res.headers.get('Content-Security-Policy')).toContain('https://api.anthropic.com');
      expect(await res.text()).toContain('Co-do');
    });

    it('returns 404 for missing static asset extensions instead of HTML', async () => {
      const res = await handleRequest(
        new Request('https://co-do.kinlan-test.workers.dev/wasm-tools/binaries/missing.wasm'),
        env,
      );

      expect(res.status).toBe(404);
      expect(res.headers.get('Content-Type')).toContain('text/plain');
    });

    it('blocks directory traversal with 403', async () => {
      const res = await handleRequest(
        new Request('https://co-do.kinlan-test.workers.dev/assets/..%2Fsecret.txt'),
        env,
      );

      expect(res.status).toBe(403);
    });
  });

  describe('CSP helper functions', () => {
    it('isWasmWorkerRequest matches dev and prod worker URLs', () => {
      expect(isWasmWorkerRequest('/assets/wasm-worker-PqfdB06c.js')).toBe(true);
      expect(isWasmWorkerRequest('/src/wasm-tools/wasm-worker.ts?worker_file')).toBe(true);
      expect(isWasmWorkerRequest('/assets/main-abc.js')).toBe(false);
    });

    it('buildCspHeaderForProvider supports all providers', () => {
      expect(buildCspHeaderForProvider('anthropic')).toContain('https://api.anthropic.com');
      expect(buildCspHeaderForProvider('openai')).toContain('https://api.openai.com');
      expect(buildCspHeaderForProvider('google')).toContain('https://generativelanguage.googleapis.com');
      expect(buildCspHeaderForProvider('openrouter')).toContain('https://openrouter.ai');
      expect(buildCspHeaderForProvider('openai-compatible')).toContain('http://localhost:* http://127.0.0.1:*');
    });
  });
});
