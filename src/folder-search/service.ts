/**
 * Browser glue for local folder search: binds the environment-agnostic
 * `FolderSearchIndex` to the File System Access API (`fileSystemManager`),
 * IndexedDB (`storageManager`) and the user's opt-in preference.
 *
 * The index is strictly opt-in, per-device, and never uploads anything.
 */

import { fileSystemManager } from '../fileSystem';
import { storageManager, type FolderIndexRecord } from '../storage';
import { LocalHashedEmbeddingProvider, type EmbeddingProvider } from './embedding';
import { VectorDB, type VectorBackend } from './vector-store';
import {
  FolderSearchIndex,
  isIndexablePath,
  type BuildProgress,
  type BuildStats,
  type FolderFileSource,
  type FolderSearchHit,
  type IndexedChunk,
} from './folder-index';

const ENABLED_KEY = 'co-do-folder-search-enabled';

/** IndexedDB-backed `VectorBackend`, scoped to a single folder. */
export class IdbFolderVectorBackend implements VectorBackend<IndexedChunk> {
  constructor(private readonly scope: string) {}

  async putMany(entries: Array<{ key: string; value: IndexedChunk }>): Promise<void> {
    await storageManager.putFolderIndexRecords(
      entries.map(({ key, value }) => ({ ...value, id: key, scope: this.scope }) as FolderIndexRecord)
    );
  }
  async getAll(): Promise<Array<{ key: string; value: IndexedChunk }>> {
    const records = await storageManager.getFolderIndexRecords(this.scope);
    return records.map((r) => ({ key: r.id, value: r as unknown as IndexedChunk }));
  }
  async deleteMany(keys: string[]): Promise<void> {
    await storageManager.deleteFolderIndexRecords(keys);
  }
  async clear(): Promise<void> {
    await storageManager.clearFolderIndex(this.scope);
  }
}

/** `FolderFileSource` over the currently opened File System Access folder. */
export const fileSystemFolderSource: FolderFileSource = {
  async listFiles() {
    // Prefer the already-walked cache; fall back to a fresh walk.
    const cached = fileSystemManager.getAllEntries();
    const entries = cached.length > 0 ? cached : await fileSystemManager.listFiles();
    const files = [];
    for (const entry of entries) {
      if (entry.kind !== 'file' || !isIndexablePath(entry.path)) continue;
      try {
        const file = await entry.handle.getFile();
        files.push({ path: entry.path, size: file.size, lastModified: file.lastModified });
      } catch {
        // Unreadable entries are skipped.
      }
    }
    return files;
  },
  readText(path: string) {
    return fileSystemManager.readFile(path);
  },
};

class FolderSearchService {
  private provider: EmbeddingProvider = new LocalHashedEmbeddingProvider();
  private index: FolderSearchIndex | null = null;
  private building: Promise<BuildStats> | null = null;
  private lastBuiltAt = 0;

  isEnabled(): boolean {
    try {
      return typeof localStorage !== 'undefined' && localStorage.getItem(ENABLED_KEY) === 'true';
    } catch {
      return false;
    }
  }

  setEnabled(enabled: boolean): void {
    try {
      if (enabled) localStorage.setItem(ENABLED_KEY, 'true');
      else localStorage.removeItem(ENABLED_KEY);
    } catch {
      // Storage unavailable — treat as disabled.
    }
  }

  /** Swap in a different embedding provider (e.g. a model-backed one). */
  setEmbeddingProvider(provider: EmbeddingProvider): void {
    this.provider = provider;
    this.index = null;
  }

  getProviderId(): string {
    return this.provider.id;
  }

  hasFolder(): boolean {
    return fileSystemManager.getRootHandle() !== null;
  }

  /** Identify the open folder: workspace id when known, else folder name. */
  private async resolveScope(): Promise<string> {
    const root = fileSystemManager.getRootHandle();
    if (!root) throw new Error('No folder is open. Select a folder first.');
    try {
      for (const ws of await storageManager.getAllWorkspaces()) {
        if (await ws.handle.isSameEntry(root)) return `ws:${ws.id}`;
      }
    } catch {
      // Fall through to name-based scope.
    }
    return `name:${root.name}`;
  }

  private async getIndex(): Promise<FolderSearchIndex> {
    const scope = await this.resolveScope();
    if (!this.index || this.index.scope !== scope) {
      this.index = new FolderSearchIndex({
        scope,
        source: fileSystemFolderSource,
        db: new VectorDB<IndexedChunk>({ backend: new IdbFolderVectorBackend(scope) }),
        provider: this.provider,
      });
      this.lastBuiltAt = 0;
    }
    return this.index;
  }

  /** Build/refresh the index. Concurrent callers share one build. */
  async build(onProgress?: (p: BuildProgress) => void): Promise<BuildStats> {
    if (!this.isEnabled()) throw new Error('Local folder search is not enabled.');
    if (this.building) return this.building;
    const index = await this.getIndex();
    this.building = index
      .build({ onProgress })
      .then((stats) => {
        this.lastBuiltAt = Date.now();
        return stats;
      })
      .finally(() => {
        this.building = null;
      });
    return this.building;
  }

  /**
   * Ensure the index is reasonably fresh (incremental refresh at most every
   * `maxAgeMs`), then search.
   */
  async search(query: string, limit = 8, maxAgeMs = 30_000): Promise<FolderSearchHit[]> {
    if (!this.isEnabled()) throw new Error('Local folder search is not enabled.');
    const index = await this.getIndex();
    if (this.building) await this.building;
    else if (Date.now() - this.lastBuiltAt > maxAgeMs) await this.build();
    return index.search(query, { limit });
  }

  async stats(): Promise<{ chunks: number; files: number } | null> {
    if (!this.hasFolder()) return null;
    const index = await this.getIndex();
    return { chunks: await index.size(), files: await index.fileCount() };
  }

  /** Delete the stored index for the current folder. */
  async clear(): Promise<void> {
    if (!this.hasFolder()) return;
    const index = await this.getIndex();
    await index.clear();
    this.lastBuiltAt = 0;
  }
}

export const folderSearchService = new FolderSearchService();
