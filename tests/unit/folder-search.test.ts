import { describe, it, expect } from 'vitest';
import {
  tokenize,
  fnv1a,
  normalize,
  cosineSimilarity,
  LocalHashedEmbeddingProvider,
} from '../../src/folder-search/embedding';
import { VectorDB, MemoryVectorBackend } from '../../src/folder-search/vector-store';
import {
  FolderSearchIndex,
  chunkText,
  isIndexablePath,
  looksBinary,
  keywordScore,
  makeSnippet,
  type FolderFileSource,
  type FolderFileInfo,
  type IndexedChunk,
} from '../../src/folder-search/folder-index';

describe('tokenize', () => {
  it('splits camelCase, snake_case and punctuation, dropping stopwords', () => {
    expect(tokenize('parseConfigFile(the_api_key) and HTTPServer')).toEqual([
      'parse', 'config', 'file', 'api', 'key', 'http', 'server',
    ]);
  });
  it('handles unicode letters and ignores 1-char tokens', () => {
    expect(tokenize('café a b über')).toEqual(['café', 'über']);
  });
});

describe('embedding primitives', () => {
  it('fnv1a is deterministic and 32-bit unsigned', () => {
    expect(fnv1a('hello')).toBe(fnv1a('hello'));
    expect(fnv1a('hello')).not.toBe(fnv1a('hellp'));
    expect(fnv1a('x')).toBeGreaterThanOrEqual(0);
    expect(fnv1a('x')).toBeLessThan(2 ** 32);
  });

  it('normalize produces unit vectors and leaves zero vectors alone', () => {
    const v = normalize(new Float32Array([3, 4]));
    expect(v[0]).toBeCloseTo(0.6);
    expect(v[1]).toBeCloseTo(0.8);
    expect([...normalize(new Float32Array(3))]).toEqual([0, 0, 0]);
  });

  it('cosineSimilarity handles orthogonal, identical and zero vectors', () => {
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarity([1, 2], [2, 4])).toBeCloseTo(1);
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0);
  });
});

describe('LocalHashedEmbeddingProvider', () => {
  const p = new LocalHashedEmbeddingProvider({ dimensions: 256 });

  it('is deterministic, normalised and sized', async () => {
    const [a, b] = await p.embed(['storage manager', 'storage manager']);
    expect(a).toHaveLength(256);
    expect([...a!]).toEqual([...b!]);
    expect(cosineSimilarity(a!, a!)).toBeCloseTo(1, 5);
    expect(p.id).toBe('local-tf-trigram-v1-256');
  });

  it('ranks lexically/sub-word related text above unrelated text', () => {
    const q = p.embedOne('config parser');
    const related = p.embedOne('function parseConfig(input) { return configParser.parse(input) }');
    const unrelated = p.embedOne('The quick brown fox jumps over the lazy dog');
    expect(cosineSimilarity(q, related)).toBeGreaterThan(cosineSimilarity(q, unrelated) + 0.1);
  });

  it('returns a zero vector for empty input', () => {
    expect([...p.embedOne('   ')].every((x) => x === 0)).toBe(true);
  });
});

describe('VectorDB (idb-vector-style contract)', () => {
  type Doc = { id?: string; embedding: number[]; label: string };
  const make = () => new VectorDB<Doc>({ backend: new MemoryVectorBackend<Doc>() });

  it('insert/query/update/delete round-trip', async () => {
    const db = make();
    const k1 = await db.insert({ id: 'x', embedding: [1, 0], label: 'x-axis' });
    const k2 = await db.insert({ embedding: [0, 1], label: 'y-axis' });
    expect(k1).toBe('x');
    expect(typeof k2).toBe('string');
    expect(await db.count()).toBe(2);

    let hits = await db.query([0.9, 0.1], { limit: 1 });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ key: 'x', object: { label: 'x-axis' } });
    expect(hits[0]!.similarity).toBeGreaterThan(0.9);

    await db.update(k2, { embedding: [1, 0.01], label: 'moved' });
    hits = await db.query([1, 0], { limit: 2 });
    expect(hits.map((h) => h.object.label).sort()).toEqual(['moved', 'x-axis']);

    await db.delete('x');
    expect(await db.count()).toBe(1);
    await db.clear();
    expect(await db.count()).toBe(0);
  });

  it('supports filter and minSimilarity, and validates the vector path', async () => {
    const db = make();
    await db.insertMany([
      { id: 'a', embedding: [1, 0], label: 'keep' },
      { id: 'b', embedding: [1, 0], label: 'drop' },
      { id: 'c', embedding: [-1, 0], label: 'keep' },
    ]);
    const hits = await db.query([1, 0], { filter: (d) => d.label === 'keep', minSimilarity: 0 });
    expect(hits.map((h) => h.key)).toEqual(['a']);
    await expect(db.insert({ id: 'bad' } as unknown as Doc)).rejects.toThrow(/embedding/);
  });

  it('persists through the backend (new instance sees old data)', async () => {
    const backend = new MemoryVectorBackend<Doc>();
    await new VectorDB<Doc>({ backend }).insert({ id: 'p', embedding: [0, 1], label: 'persisted' });
    const reopened = new VectorDB<Doc>({ backend });
    expect((await reopened.query([0, 1]))[0]!.object.label).toBe('persisted');
  });

  it('accepts Float32Array vectors and custom vectorPath', async () => {
    type V = { id: string; vec: Float32Array };
    const db = new VectorDB<V>({ backend: new MemoryVectorBackend<V>(), vectorPath: 'vec' });
    await db.insert({ id: 'f', vec: new Float32Array([0.5, 0.5]) });
    expect((await db.query([1, 1]))[0]!.similarity).toBeCloseTo(1);
  });
});

describe('chunking and filtering helpers', () => {
  it('chunkText produces overlapping 1-based windows and skips blank windows', () => {
    const text = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
    const chunks = chunkText(text, 40, 10);
    expect(chunks.map((c) => [c.startLine, c.endLine])).toEqual([[1, 40], [31, 70], [61, 100]]);
    expect(chunkText('\n\n   \n')).toEqual([]);
    expect(chunkText('x'.repeat(5000), 40, 10, 100)[0]!.text).toHaveLength(100);
  });

  it('isIndexablePath skips vendored dirs, lockfiles, binaries and minified bundles', () => {
    expect(isIndexablePath('src/app.ts')).toBe(true);
    expect(isIndexablePath('README')).toBe(true);
    expect(isIndexablePath('node_modules/x/index.js')).toBe(false);
    expect(isIndexablePath('a/.git/config')).toBe(false);
    expect(isIndexablePath('package-lock.json')).toBe(false);
    expect(isIndexablePath('img/logo.PNG')).toBe(false);
    expect(isIndexablePath('dist2/app.min.js')).toBe(false);
    expect(isIndexablePath('src/app.js.map')).toBe(false);
  });

  it('looksBinary detects NUL bytes', () => {
    expect(looksBinary('hello\u0000world')).toBe(true);
    expect(looksBinary('plain text')).toBe(false);
  });

  it('keywordScore rewards exact, path and prefix matches', () => {
    expect(keywordScore(['storage', 'key'], 'apiKey stored in storage', 'src/x.ts')).toBe(1);
    expect(keywordScore(['storage'], 'nothing here', 'src/storage.ts')).toBe(0.75);
    expect(keywordScore(['stor'], 'storageManager', 'a.ts')).toBe(0.5);
    expect(keywordScore([], 'x', 'y')).toBe(0);
  });

  it('makeSnippet centres on the best-matching line', () => {
    const text = ['import x', 'const a = 1', 'export function saveApiKey() {}', 'other'].join('\n');
    expect(makeSnippet(text, ['api', 'key'])).toBe('const a = 1\nexport function saveApiKey() {}\nother');
  });
});

class FakeSource implements FolderFileSource {
  files = new Map<string, { text: string; lastModified: number }>();
  reads: string[] = [];
  set(path: string, text: string, lastModified = 1) {
    this.files.set(path, { text, lastModified });
  }
  async listFiles(): Promise<FolderFileInfo[]> {
    return [...this.files].map(([path, f]) => ({ path, size: f.text.length, lastModified: f.lastModified }));
  }
  async readText(path: string): Promise<string> {
    this.reads.push(path);
    const f = this.files.get(path);
    if (!f) throw new Error('missing');
    return f.text;
  }
}

describe('FolderSearchIndex', () => {
  const provider = new LocalHashedEmbeddingProvider();
  const setup = () => {
    const source = new FakeSource();
    source.set('src/storage.ts', 'export class StorageManager {\n  async saveApiKey(key: string) { indexedDB.open("keys") }\n}');
    source.set('src/router.ts', 'export function route(path: string) {\n  history.pushState({}, "", path)\n}');
    source.set('docs/guide.md', '# Guide\nHow to configure the AI provider and paste your API key.');
    source.set('node_modules/lib/index.js', 'apiKey apiKey apiKey');
    source.set('assets/logo.png', 'binary');
    source.set('blob.dat', 'abc\u0000def');
    const backend = new MemoryVectorBackend<IndexedChunk>();
    const index = new FolderSearchIndex({
      scope: 'ws:test',
      source,
      db: new VectorDB<IndexedChunk>({ backend }),
      provider,
    });
    return { source, backend, index };
  };

  it('builds an index, skipping ignored/binary files, and searches by meaning', async () => {
    const { index } = setup();
    const progress: number[] = [];
    const stats = await index.build({ onProgress: (p) => progress.push(p.processed) });
    expect(stats).toMatchObject({ filesSeen: 4, filesIndexed: 3, filesSkipped: 1, filesReused: 0 });
    expect(progress.at(-1)).toBe(4);
    expect(await index.fileCount()).toBe(3);

    const hits = await index.search('where is the api key stored');
    expect(hits[0]!.path).toBe('src/storage.ts');
    expect(hits[0]).toMatchObject({ startLine: 1, endLine: 3 });
    expect(hits[0]!.snippet).toContain('saveApiKey');
    expect(hits.every((h) => !h.path.startsWith('node_modules'))).toBe(true);

    const routeHits = await index.search('navigation history pushState');
    expect(routeHits[0]!.path).toBe('src/router.ts');
  });

  it('reindexes incrementally: unchanged files reused, changed re-read, deleted removed', async () => {
    const { index, source } = setup();
    await index.build();
    source.reads = [];
    source.set('src/router.ts', 'export const navigate = (to: string) => location.assign(to)', 2);
    source.files.delete('docs/guide.md');
    const stats = await index.build();
    expect(stats).toMatchObject({ filesIndexed: 1, filesReused: 1, filesRemoved: 1 });
    expect(source.reads.sort()).toEqual(['blob.dat', 'src/router.ts']); // unchanged storage.ts not re-read
    expect((await index.search('configure provider guide')).some((h) => h.path === 'docs/guide.md')).toBe(false);
    expect((await index.search('navigate location'))[0]!.path).toBe('src/router.ts');
  });

  it('re-embeds when the embedding provider changes', async () => {
    const { source, backend, index } = setup();
    await index.build();
    const other = new FolderSearchIndex({
      scope: 'ws:test',
      source,
      db: new VectorDB<IndexedChunk>({ backend }),
      provider: new LocalHashedEmbeddingProvider({ dimensions: 128 }),
    });
    const stats = await other.build();
    expect(stats.filesReused).toBe(0);
    expect(stats.filesIndexed).toBe(3);
    expect(await other.size()).toBeGreaterThan(0);
  });

  it('returns nothing for empty queries, caps results, and supports abort + clear', async () => {
    const { index } = setup();
    await index.build();
    expect(await index.search('   ')).toEqual([]);
    expect((await index.search('export', { limit: 1 })).length).toBe(1);
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(index.build({ signal: ctrl.signal })).rejects.toThrow(/aborted/);
    await index.clear();
    expect(await index.size()).toBe(0);
  });

  it('limits results to two chunks per file', async () => {
    const source = new FakeSource();
    source.set('big.ts', Array.from({ length: 400 }, (_, i) => `const token${i} = "needle";`).join('\n'));
    source.set('small.ts', 'needle here');
    const index = new FolderSearchIndex({
      scope: 's',
      source,
      db: new VectorDB<IndexedChunk>({ backend: new MemoryVectorBackend<IndexedChunk>() }),
      provider,
    });
    await index.build();
    const hits = await index.search('needle', { limit: 10 });
    expect(hits.filter((h) => h.path === 'big.ts').length).toBeLessThanOrEqual(2);
    expect(hits.some((h) => h.path === 'small.ts')).toBe(true);
  });
});
