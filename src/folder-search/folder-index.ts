/**
 * Local folder search index: chunking, incremental (re)indexing and hybrid
 * semantic + keyword ranking over the user's opened folder.
 *
 * Everything here is environment-agnostic: the folder is accessed through a
 * `FolderFileSource` and vectors are persisted through a `VectorDB`, so the
 * same code is unit-tested in Node and runs on the File System Access API +
 * IndexedDB in the browser. Nothing ever leaves the device.
 */

import { tokenize, type EmbeddingProvider } from './embedding';
import type { VectorDB } from './vector-store';

export interface FolderFileInfo {
  path: string;
  size?: number;
  lastModified?: number;
}

export interface FolderFileSource {
  listFiles(): Promise<FolderFileInfo[]>;
  readText(path: string): Promise<string>;
}

export interface IndexedChunk {
  [key: string]: unknown;
  id: string;
  scope: string;
  path: string;
  startLine: number;
  endLine: number;
  text: string;
  embedding: Float32Array;
  providerId: string;
  /** `${size}:${lastModified}` of the file when it was indexed. */
  fileSignature: string;
}

export interface FolderSearchHit {
  path: string;
  startLine: number;
  endLine: number;
  score: number;
  semanticScore: number;
  keywordScore: number;
  snippet: string;
}

export interface BuildStats {
  filesSeen: number;
  filesIndexed: number;
  filesReused: number;
  filesSkipped: number;
  filesRemoved: number;
  chunks: number;
  durationMs: number;
}

export interface BuildProgress {
  processed: number;
  total: number;
  path: string;
}

export interface FolderIndexOptions {
  chunkLines?: number;
  chunkOverlap?: number;
  maxFileBytes?: number;
  maxFiles?: number;
  maxChunkChars?: number;
}

export const IGNORED_DIRECTORIES = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', '.svelte-kit', 'coverage',
  '.cache', '.turbo', '.parcel-cache', 'vendor', 'target', '__pycache__', '.venv', 'venv',
  '.idea', '.vscode', '.DS_Store',
]);

const BINARY_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'ico', 'icns', 'tif', 'tiff', 'psd',
  'mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'mp3', 'wav', 'flac', 'ogg', 'm4a', 'aac', 'opus',
  'zip', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'tar', 'jar', 'war',
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'key', 'numbers', 'pages',
  'woff', 'woff2', 'ttf', 'otf', 'eot', 'wasm', 'so', 'dll', 'dylib', 'exe', 'bin', 'o', 'a',
  'class', 'pyc', 'sqlite', 'db', 'lock',
]);

/** Whether a path should be considered for text indexing. */
export function isIndexablePath(path: string): boolean {
  const segments = path.split('/');
  if (segments.some((s) => IGNORED_DIRECTORIES.has(s))) return false;
  const name = segments[segments.length - 1] ?? '';
  if (name === 'package-lock.json' || name === 'yarn.lock' || name === 'pnpm-lock.yaml') return false;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  if (name.endsWith('.map')) return false;
  if (name.endsWith('.min.js') || name.endsWith('.min.css')) return false;
  return !BINARY_EXTENSIONS.has(ext);
}

/** Heuristic: text containing NUL bytes is treated as binary. */
export function looksBinary(text: string): boolean {
  return text.slice(0, 8192).includes('\u0000');
}

export interface TextChunk {
  startLine: number;
  endLine: number;
  text: string;
}

/**
 * Split text into overlapping line windows. Whitespace-only windows are dropped.
 */
export function chunkText(text: string, chunkLines = 40, overlap = 10, maxChars = 2000): TextChunk[] {
  const lines = text.split('\n');
  const step = Math.max(1, chunkLines - Math.max(0, Math.min(overlap, chunkLines - 1)));
  const chunks: TextChunk[] = [];
  for (let start = 0; start < lines.length; start += step) {
    const end = Math.min(lines.length, start + chunkLines);
    const body = lines.slice(start, end).join('\n');
    if (body.trim()) {
      chunks.push({ startLine: start + 1, endLine: end, text: body.length > maxChars ? body.slice(0, maxChars) : body });
    }
    if (end >= lines.length) break;
  }
  return chunks;
}

/** Fraction of distinct query tokens present in the chunk (or its path). */
export function keywordScore(queryTokens: string[], chunkText: string, path: string): number {
  const unique = [...new Set(queryTokens)];
  if (unique.length === 0) return 0;
  const haystack = new Set(tokenize(chunkText));
  const pathTokens = new Set(tokenize(path));
  let score = 0;
  for (const t of unique) {
    if (haystack.has(t)) score += 1;
    else if (pathTokens.has(t)) score += 0.75;
    else if ([...haystack].some((h) => h.length > 3 && (h.startsWith(t) || t.startsWith(h)))) score += 0.5;
  }
  return score / unique.length;
}

/** Pick the most relevant few lines of a chunk as a display snippet. */
export function makeSnippet(text: string, queryTokens: string[], maxLines = 3, maxChars = 300): string {
  const lines = text.split('\n');
  const tokens = new Set(queryTokens);
  let best = 0;
  let bestScore = -1;
  lines.forEach((line, i) => {
    const s = tokenize(line).filter((t) => tokens.has(t)).length;
    if (s > bestScore) {
      bestScore = s;
      best = i;
    }
  });
  const from = Math.max(0, best - (bestScore > 0 ? 1 : 0));
  const snippet = lines.slice(from, from + maxLines).join('\n').trim();
  return snippet.length > maxChars ? `${snippet.slice(0, maxChars)}…` : snippet;
}

const SEMANTIC_WEIGHT = 0.65;
const KEYWORD_WEIGHT = 0.35;

export class FolderSearchIndex {
  readonly scope: string;
  private readonly source: FolderFileSource;
  private readonly db: VectorDB<IndexedChunk>;
  private readonly provider: EmbeddingProvider;
  private readonly options: Required<FolderIndexOptions>;

  constructor(params: {
    scope: string;
    source: FolderFileSource;
    db: VectorDB<IndexedChunk>;
    provider: EmbeddingProvider;
    options?: FolderIndexOptions;
  }) {
    this.scope = params.scope;
    this.source = params.source;
    this.db = params.db;
    this.provider = params.provider;
    this.options = {
      chunkLines: params.options?.chunkLines ?? 40,
      chunkOverlap: params.options?.chunkOverlap ?? 10,
      maxFileBytes: params.options?.maxFileBytes ?? 256 * 1024,
      maxFiles: params.options?.maxFiles ?? 5000,
      maxChunkChars: params.options?.maxChunkChars ?? 2000,
    };
  }

  /** Number of chunks currently indexed (for this provider). */
  async size(): Promise<number> {
    return (await this.db.getAll()).filter((c) => c.providerId === this.provider.id).length;
  }

  /** Distinct files currently indexed. */
  async fileCount(): Promise<number> {
    return new Set((await this.db.getAll()).map((c) => c.path)).size;
  }

  /**
   * Build or incrementally refresh the index. Files whose size/mtime
   * signature is unchanged (and were embedded by the same provider) are reused.
   */
  async build(opts: { onProgress?: (p: BuildProgress) => void; signal?: AbortSignal } = {}): Promise<BuildStats> {
    const started = Date.now();
    const stats: BuildStats = {
      filesSeen: 0, filesIndexed: 0, filesReused: 0, filesSkipped: 0, filesRemoved: 0, chunks: 0, durationMs: 0,
    };

    const existing = await this.db.getAll();
    const byPath = new Map<string, IndexedChunk[]>();
    for (const chunk of existing) {
      const list = byPath.get(chunk.path) ?? [];
      list.push(chunk);
      byPath.set(chunk.path, list);
    }

    const files = (await this.source.listFiles())
      .filter((f) => isIndexablePath(f.path))
      .filter((f) => f.size === undefined || f.size <= this.options.maxFileBytes)
      .sort((a, b) => a.path.localeCompare(b.path))
      .slice(0, this.options.maxFiles);
    stats.filesSeen = files.length;

    const seen = new Set<string>();
    for (let i = 0; i < files.length; i++) {
      if (opts.signal?.aborted) throw new DOMException('Indexing aborted', 'AbortError');
      const file = files[i]!;
      seen.add(file.path);
      opts.onProgress?.({ processed: i, total: files.length, path: file.path });

      const signature = `${file.size ?? '?'}:${file.lastModified ?? '?'}`;
      const prior = byPath.get(file.path) ?? [];
      const reusable =
        prior.length > 0 &&
        file.lastModified !== undefined &&
        prior.every((c) => c.fileSignature === signature && c.providerId === this.provider.id);
      if (reusable) {
        stats.filesReused++;
        stats.chunks += prior.length;
        continue;
      }

      let text: string;
      try {
        text = await this.source.readText(file.path);
      } catch {
        stats.filesSkipped++;
        continue;
      }
      if (text.length > this.options.maxFileBytes || looksBinary(text)) {
        stats.filesSkipped++;
        if (prior.length) await this.db.deleteMany(prior.map((c) => c.id));
        continue;
      }

      const pieces = chunkText(text, this.options.chunkLines, this.options.chunkOverlap, this.options.maxChunkChars);
      // Include the path in the embedded text so filename queries match.
      const vectors = await this.provider.embed(pieces.map((p) => `${file.path}\n${p.text}`));
      const records: IndexedChunk[] = pieces.map((p, idx) => ({
        id: `${this.scope}::${file.path}::${p.startLine}`,
        scope: this.scope,
        path: file.path,
        startLine: p.startLine,
        endLine: p.endLine,
        text: p.text,
        embedding: vectors[idx]!,
        providerId: this.provider.id,
        fileSignature: signature,
      }));

      const newIds = new Set(records.map((r) => r.id));
      const stale = prior.filter((c) => !newIds.has(c.id)).map((c) => c.id);
      if (stale.length) await this.db.deleteMany(stale);
      if (records.length) await this.db.insertMany(records);
      stats.filesIndexed++;
      stats.chunks += records.length;
    }

    // Drop chunks for files that disappeared (or became unindexable).
    const removed: string[] = [];
    for (const [path, chunks] of byPath) {
      if (!seen.has(path)) {
        removed.push(...chunks.map((c) => c.id));
        stats.filesRemoved++;
      }
    }
    if (removed.length) await this.db.deleteMany(removed);

    opts.onProgress?.({ processed: files.length, total: files.length, path: '' });
    stats.durationMs = Date.now() - started;
    return stats;
  }

  /** Hybrid semantic + keyword search. */
  async search(query: string, options: { limit?: number } = {}): Promise<FolderSearchHit[]> {
    const limit = Math.min(Math.max(options.limit ?? 8, 1), 50);
    const trimmed = query.trim();
    if (!trimmed) return [];

    const queryTokens = tokenize(trimmed);
    const [queryVector] = await this.provider.embed([trimmed]);
    const candidates = await this.db.query(queryVector!, {
      limit: Math.max(limit * 6, 30),
      filter: (c) => c.providerId === this.provider.id,
    });

    const hits = candidates.map(({ object, similarity }) => {
      const semantic = Math.max(0, similarity);
      const keyword = keywordScore(queryTokens, object.text, object.path);
      return {
        path: object.path,
        startLine: object.startLine,
        endLine: object.endLine,
        semanticScore: round(semantic),
        keywordScore: round(keyword),
        score: round(SEMANTIC_WEIGHT * semantic + KEYWORD_WEIGHT * keyword),
        snippet: makeSnippet(object.text, queryTokens),
      };
    });

    hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.startLine - b.startLine);

    // Keep at most two hits per file so one large file doesn't crowd results.
    const perFile = new Map<string, number>();
    const out: FolderSearchHit[] = [];
    for (const hit of hits) {
      if (hit.score <= 0) continue;
      const n = perFile.get(hit.path) ?? 0;
      if (n >= 2) continue;
      perFile.set(hit.path, n + 1);
      out.push(hit);
      if (out.length >= limit) break;
    }
    return out;
  }

  async clear(): Promise<void> {
    await this.db.clear();
  }
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
