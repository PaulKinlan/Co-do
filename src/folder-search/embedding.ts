/**
 * Embedding providers for local folder search.
 *
 * The default provider is a deterministic, zero-download, fully offline
 * "hashed TF + character-trigram" embedding. It captures lexical and
 * sub-word similarity (e.g. `parseConfig` ≈ "config parser") well enough for
 * code/document search, and can be swapped for a real model-backed provider
 * (e.g. a WebGPU/WASM transformer or the built-in Prompt API) through
 * `EmbeddingProvider` without touching the index or the tool.
 */

export interface EmbeddingProvider {
  /** Stable identifier; persisted with each vector so stale indexes are detected. */
  readonly id: string;
  readonly dimensions: number;
  embed(texts: string[]): Promise<Float32Array[]>;
}

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'has', 'have', 'if', 'in',
  'into', 'is', 'it', 'its', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'was', 'were',
  'will', 'with', 'we', 'you', 'your', 'our', 'can', 'do', 'does', 'not', 'no', 'so', 'than',
  'then', 'there', 'these', 'they', 'those', 'what', 'when', 'where', 'which', 'who', 'why', 'how',
]);

/**
 * Split text into lower-cased search tokens. Splits on non-alphanumerics and
 * on camelCase / PascalCase boundaries so identifiers match natural language.
 */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const words = text.match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const word of words) {
    const parts = word
      .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
      .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
      .split(' ');
    for (const part of parts) {
      const t = part.toLowerCase();
      if (t.length < 2 || STOPWORDS.has(t)) continue;
      tokens.push(t);
    }
  }
  return tokens;
}

/** 32-bit FNV-1a hash. */
export function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** L2-normalise in place and return the vector. Zero vectors are left as-is. */
export function normalize(vec: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i]! * vec[i]!;
  if (sum === 0) return vec;
  const inv = 1 / Math.sqrt(sum);
  for (let i = 0; i < vec.length; i++) vec[i]! *= inv;
  return vec;
}

/** Cosine similarity of two vectors (does not assume normalisation). */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export interface LocalEmbeddingOptions {
  dimensions?: number;
  /** Relative weight of character trigrams vs. whole tokens. */
  trigramWeight?: number;
}

/**
 * Deterministic local embedding: feature hashing (with sign) of whole tokens
 * and padded character trigrams, sub-linear TF weighting, L2-normalised.
 */
export class LocalHashedEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  readonly dimensions: number;
  private readonly trigramWeight: number;

  constructor(options: LocalEmbeddingOptions = {}) {
    this.dimensions = options.dimensions ?? 512;
    this.trigramWeight = options.trigramWeight ?? 0.35;
    this.id = `local-tf-trigram-v1-${this.dimensions}`;
  }

  embedOne(text: string): Float32Array {
    const counts = new Map<string, number>();
    const bump = (feature: string, w: number) => counts.set(feature, (counts.get(feature) ?? 0) + w);

    for (const token of tokenize(text)) {
      bump(`t:${token}`, 1);
      const padded = `^${token}$`;
      for (let i = 0; i + 3 <= padded.length; i++) {
        bump(`g:${padded.slice(i, i + 3)}`, this.trigramWeight);
      }
    }

    const vec = new Float32Array(this.dimensions);
    for (const [feature, tf] of counts) {
      const h = fnv1a(feature);
      const bucket = h % this.dimensions;
      const sign = (h >>> 31) === 1 ? -1 : 1;
      // Sub-linear TF so repeated identifiers don't dominate a chunk.
      vec[bucket]! += sign * Math.log1p(tf);
    }
    return normalize(vec);
  }

  async embed(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.embedOne(t));
  }
}
