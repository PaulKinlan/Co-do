/**
 * Tiny client-side vector store with an `idb-vector`-style contract:
 *
 *   const db = new VectorDB({ vectorPath: 'embedding', backend });
 *   const key = await db.insert({ id, embedding, ...metadata });
 *   await db.update(key, object);
 *   await db.delete(key);
 *   const hits = await db.query(queryVector, { limit: 10 });
 *   // → [{ object, key, similarity }]
 *
 * Storage is pluggable (`VectorBackend`) so the same class runs against
 * IndexedDB in the browser and an in-memory map in unit tests. Queries are an
 * exact brute-force cosine scan, which is fast for the tens of thousands of
 * chunks a local folder produces and avoids any approximate-index drift.
 */

import { cosineSimilarity } from './embedding';

export type VectorObject = Record<string, unknown>;

export interface VectorQueryResult<T extends VectorObject> {
  object: T;
  key: string;
  similarity: number;
}

export interface VectorQueryOptions<T extends VectorObject> {
  limit?: number;
  /** Optional pre-filter applied before scoring. */
  filter?: (object: T) => boolean;
  /** Drop results below this similarity. */
  minSimilarity?: number;
}

export interface VectorBackend<T extends VectorObject> {
  putMany(entries: Array<{ key: string; value: T }>): Promise<void>;
  getAll(): Promise<Array<{ key: string; value: T }>>;
  deleteMany(keys: string[]): Promise<void>;
  clear(): Promise<void>;
}

/** In-memory backend (tests, or ephemeral sessions without IndexedDB). */
export class MemoryVectorBackend<T extends VectorObject> implements VectorBackend<T> {
  private readonly map = new Map<string, T>();

  async putMany(entries: Array<{ key: string; value: T }>): Promise<void> {
    for (const { key, value } of entries) this.map.set(key, value);
  }
  async getAll(): Promise<Array<{ key: string; value: T }>> {
    return [...this.map].map(([key, value]) => ({ key, value }));
  }
  async deleteMany(keys: string[]): Promise<void> {
    for (const key of keys) this.map.delete(key);
  }
  async clear(): Promise<void> {
    this.map.clear();
  }
}

export interface VectorDBOptions<T extends VectorObject> {
  backend: VectorBackend<T>;
  /** Property holding the embedding vector (default `embedding`). */
  vectorPath?: string;
  /** Property holding the primary key (default `id`). */
  keyPath?: string;
}

function makeKey(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export class VectorDB<T extends VectorObject> {
  private readonly backend: VectorBackend<T>;
  private readonly vectorPath: string;
  private readonly keyPath: string;
  /** Lazily-loaded read cache so repeated queries don't hit storage. */
  private cache: Map<string, T> | null = null;

  constructor(options: VectorDBOptions<T>) {
    this.backend = options.backend;
    this.vectorPath = options.vectorPath ?? 'embedding';
    this.keyPath = options.keyPath ?? 'id';
  }

  private async load(): Promise<Map<string, T>> {
    if (!this.cache) {
      const all = await this.backend.getAll();
      this.cache = new Map(all.map(({ key, value }) => [key, value]));
    }
    return this.cache;
  }

  private vectorOf(object: T): ArrayLike<number> {
    const vec = object[this.vectorPath];
    if (!(vec instanceof Float32Array) && !Array.isArray(vec)) {
      throw new TypeError(`VectorDB: object is missing a numeric "${this.vectorPath}" array`);
    }
    return vec as ArrayLike<number>;
  }

  private keyOf(object: T): string {
    const existing = object[this.keyPath];
    return typeof existing === 'string' && existing ? existing : makeKey();
  }

  async insert(object: T): Promise<string> {
    const [key] = await this.insertMany([object]);
    return key!;
  }

  async insertMany(objects: T[]): Promise<string[]> {
    const cache = await this.load();
    const entries = objects.map((object) => {
      this.vectorOf(object); // validate
      const key = this.keyOf(object);
      return { key, value: { ...object, [this.keyPath]: key } as T };
    });
    await this.backend.putMany(entries);
    for (const { key, value } of entries) cache.set(key, value);
    return entries.map((e) => e.key);
  }

  async update(key: string, object: T): Promise<void> {
    this.vectorOf(object);
    const cache = await this.load();
    const value = { ...object, [this.keyPath]: key } as T;
    await this.backend.putMany([{ key, value }]);
    cache.set(key, value);
  }

  async delete(key: string): Promise<void> {
    await this.deleteMany([key]);
  }

  async deleteMany(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    const cache = await this.load();
    await this.backend.deleteMany(keys);
    for (const key of keys) cache.delete(key);
  }

  async clear(): Promise<void> {
    await this.backend.clear();
    this.cache = new Map();
  }

  async getAll(): Promise<T[]> {
    return [...(await this.load()).values()];
  }

  async count(): Promise<number> {
    return (await this.load()).size;
  }

  async query(queryVector: ArrayLike<number>, options: VectorQueryOptions<T> = {}): Promise<VectorQueryResult<T>[]> {
    const limit = Math.max(1, options.limit ?? 10);
    const minSimilarity = options.minSimilarity ?? -Infinity;
    const results: VectorQueryResult<T>[] = [];

    for (const [key, object] of await this.load()) {
      if (options.filter && !options.filter(object)) continue;
      const similarity = cosineSimilarity(queryVector, this.vectorOf(object));
      if (similarity < minSimilarity) continue;
      results.push({ object, key, similarity });
    }

    results.sort((a, b) => b.similarity - a.similarity || a.key.localeCompare(b.key));
    return results.slice(0, limit);
  }
}
