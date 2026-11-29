/**
 * Unit tests for late-2026 model lists, provider registry, and custom endpoint validation.
 */
import { describe, it, expect } from 'vitest';
import { AVAILABLE_MODELS, aiManager } from '../../src/ai';
import {
  PROVIDER_REGISTRY,
  buildConnectSrc,
  validateCustomEndpointOrigin,
} from '../../server/providers';

describe('Late-2026 Model Catalog', () => {
  it('includes updated OpenAI GPT-6 and GPT-5 models', () => {
    const ids = AVAILABLE_MODELS.openai.map((m) => m.id);
    expect(ids).toContain('gpt-6.2-astra');
    expect(ids).toContain('gpt-6.2-sol');
    expect(ids).toContain('gpt-6.1-terra');
    expect(ids).toContain('gpt-6-luna');
    expect(ids).toContain('gpt-5.4-turbo');
    expect(ids).toContain('gpt-5');
    expect(ids).not.toContain('gpt-4o');
  });

  it('includes updated Anthropic Claude 5.5 / 5 models', () => {
    const ids = AVAILABLE_MODELS.anthropic.map((m) => m.id);
    expect(ids).toContain('claude-sonnet-5-5');
    expect(ids).toContain('claude-opus-5-5');
    expect(ids).toContain('claude-opus-5');
    expect(ids).toContain('claude-haiku-5-5');
    expect(ids).toContain('claude-fable-5-2');
  });

  it('includes updated Google Gemini 4 and 3.8/3.5 models', () => {
    const ids = AVAILABLE_MODELS.google.map((m) => m.id);
    expect(ids).toContain('gemini-4-carbon');
    expect(ids).toContain('gemini-4-hydrogen');
    expect(ids).toContain('gemini-4-neon');
    expect(ids).toContain('gemini-4-argon');
    expect(ids).toContain('gemini-3.8-pro');
    expect(ids).toContain('gemini-3.8-flash');
    expect(ids).toContain('gemini-3.5-flash-lite');
    expect(ids).not.toContain('gemini-1.5-pro');
  });

  it('includes updated OpenRouter and OpenAI-Compatible models', () => {
    const openRouterIds = AVAILABLE_MODELS.openrouter.map((m) => m.id);
    expect(openRouterIds).toContain('anthropic/claude-sonnet-5-5');
    expect(openRouterIds).toContain('openai/gpt-6.2-astra');
    expect(openRouterIds).toContain('google/gemini-4-carbon');

    expect(AVAILABLE_MODELS['openai-compatible'].length).toBeGreaterThan(0);
  });
});

describe('Provider Registry and Custom Endpoint CSP Validation', () => {
  it('registers all five provider types', () => {
    expect(Object.keys(PROVIDER_REGISTRY)).toEqual([
      'anthropic',
      'openai',
      'google',
      'openrouter',
      'openai-compatible',
    ]);
  });

  it('accepts valid HTTPS origins and loopback HTTP origins', () => {
    expect(validateCustomEndpointOrigin('https://gateway.ai.cloudflare.com/v1/acc/gw/openai')).toBe(
      'https://gateway.ai.cloudflare.com',
    );
    expect(validateCustomEndpointOrigin('http://localhost:11434/v1')).toBe(
      'http://localhost:11434',
    );
    expect(validateCustomEndpointOrigin('http://127.0.0.1:8080/v1')).toBe(
      'http://127.0.0.1:8080',
    );
  });

  it('rejects insecure non-localhost HTTP, credentials, and invalid URLs', () => {
    expect(validateCustomEndpointOrigin('http://api.example.com/v1')).toBeNull();
    expect(validateCustomEndpointOrigin('https://user:pass@example.com/v1')).toBeNull();
    expect(validateCustomEndpointOrigin('javascript:alert(1)')).toBeNull();
    expect(validateCustomEndpointOrigin('not a url')).toBeNull();
    expect(validateCustomEndpointOrigin('')).toBeNull();
  });

  it('builds connect-src safely with or without custom endpoints', () => {
    expect(buildConnectSrc(undefined, 'https://evil.com')).toBe("'self'");
    expect(buildConnectSrc('unknown', 'https://evil.com')).toBe("'self'");
    expect(buildConnectSrc('anthropic')).toBe("'self' https://api.anthropic.com");
    expect(buildConnectSrc('openai', 'https://gateway.ai.cloudflare.com/v1')).toBe(
      "'self' https://api.openai.com https://gateway.ai.cloudflare.com",
    );
    expect(buildConnectSrc('openai', 'http://insecure.example.com')).toBe(
      "'self' https://api.openai.com",
    );
  });

  it('validates API keys per provider including openai-compatible', () => {
    expect(aiManager.validateApiKey('anthropic', 'sk-ant-123')).toBe(true);
    expect(aiManager.validateApiKey('openai', 'sk-123')).toBe(true);
    expect(aiManager.validateApiKey('google', 'a'.repeat(25))).toBe(true);
    expect(aiManager.validateApiKey('openrouter', 'sk-or-123')).toBe(true);
    expect(aiManager.validateApiKey('openai-compatible', '')).toBe(true);
  });
});
