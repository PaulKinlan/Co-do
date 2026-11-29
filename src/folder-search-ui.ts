/**
 * Local Folder Search quick panel (Cmd/Ctrl+K).
 *
 * Opt-in UI over `folderSearchService`: enable/rebuild/clear the on-device
 * index and run searches. All rendering uses DOM APIs + textContent only.
 */

import { folderSearchService } from './folder-search/service';
import type { FolderSearchHit } from './folder-search/folder-index';

export interface FolderSearchUIOptions {
  /** Called when the user picks a result (e.g. to reference it in the prompt). */
  onPick?: (hit: FolderSearchHit) => void;
}

function byId<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number): (...args: A) => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (...args: A) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

export class FolderSearchUI {
  private readonly dialog: HTMLDialogElement;
  private readonly input: HTMLInputElement;
  private readonly results: HTMLOListElement;
  private readonly status: HTMLElement;
  private readonly optIn: HTMLElement;
  private readonly enableBtn: HTMLButtonElement;
  private readonly rebuildBtn: HTMLButtonElement;
  private readonly clearBtn: HTMLButtonElement;
  private readonly onPick?: (hit: FolderSearchHit) => void;
  private hits: FolderSearchHit[] = [];
  private activeIndex = -1;
  private searchSeq = 0;

  private constructor(dialog: HTMLDialogElement, options: FolderSearchUIOptions) {
    this.dialog = dialog;
    this.input = byId<HTMLInputElement>('folder-search-input')!;
    this.results = byId<HTMLOListElement>('folder-search-results')!;
    this.status = byId('folder-search-status')!;
    this.optIn = byId('folder-search-optin')!;
    this.enableBtn = byId<HTMLButtonElement>('folder-search-enable-btn')!;
    this.rebuildBtn = byId<HTMLButtonElement>('folder-search-rebuild-btn')!;
    this.clearBtn = byId<HTMLButtonElement>('folder-search-clear-btn')!;
    this.onPick = options.onPick;
    this.bind();
  }

  /** Wire up the panel if its markup is present. */
  static init(options: FolderSearchUIOptions = {}): FolderSearchUI | null {
    const dialog = byId<HTMLDialogElement>('folder-search-dialog');
    if (!dialog) return null;
    return new FolderSearchUI(dialog, options);
  }

  private bind(): void {
    // Show the platform-appropriate shortcut hint on the sidebar button.
    const kbd = document.querySelector('.folder-search-kbd');
    if (kbd && !/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)) {
      kbd.textContent = 'Ctrl K';
    }

    document.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (this.dialog.open) this.close();
        else this.open();
      }
    });

    byId('folder-search-btn')?.addEventListener('click', () => this.open());
    byId('folder-search-close')?.addEventListener('click', () => this.close());

    // Click on the backdrop (outside the content box) closes the panel.
    this.dialog.addEventListener('click', (e) => {
      if (e.target === this.dialog) this.close();
    });

    this.enableBtn.addEventListener('click', () => {
      folderSearchService.setEnabled(true);
      this.refreshState();
      void this.rebuild();
    });
    this.rebuildBtn.addEventListener('click', () => void this.rebuild());
    this.clearBtn.addEventListener('click', () => void this.disableAndClear());

    const run = debounce(() => void this.search(), 150);
    this.input.addEventListener('input', run);
    this.input.addEventListener('keydown', (e) => this.onInputKeydown(e));
  }

  open(): void {
    if (!this.dialog.open) this.dialog.showModal();
    this.refreshState();
    this.input.focus();
    this.input.select();
  }

  close(): void {
    if (this.dialog.open) this.dialog.close();
  }

  private setStatus(text: string): void {
    this.status.textContent = text;
  }

  private refreshState(): void {
    const enabled = folderSearchService.isEnabled();
    const hasFolder = folderSearchService.hasFolder();
    this.optIn.hidden = enabled;
    this.input.disabled = !enabled || !hasFolder;
    this.rebuildBtn.hidden = !enabled;
    this.clearBtn.hidden = !enabled;
    this.rebuildBtn.disabled = !hasFolder;

    if (!hasFolder) {
      this.setStatus('Open a folder to search it.');
      this.renderResults([]);
      return;
    }
    if (!enabled) {
      this.setStatus('');
      return;
    }
    void folderSearchService.stats().then((s) => {
      if (s && !this.input.value.trim()) {
        this.setStatus(
          s.chunks > 0
            ? `${s.files} files · ${s.chunks} chunks indexed on this device`
            : 'Index is empty — choose “Rebuild index”.'
        );
      }
    }).catch(() => undefined);
  }

  private async rebuild(): Promise<void> {
    if (!folderSearchService.hasFolder()) return;
    this.rebuildBtn.disabled = true;
    try {
      const stats = await folderSearchService.build((p) => {
        if (p.total > 0) this.setStatus(`Indexing ${p.processed}/${p.total} files…`);
      });
      this.setStatus(
        `Indexed ${stats.filesSeen} files (${stats.filesIndexed} updated, ${stats.filesReused} unchanged) · ${stats.chunks} chunks in ${stats.durationMs} ms`
      );
      if (this.input.value.trim()) await this.search();
    } catch (error) {
      this.setStatus(`Indexing failed: ${(error as Error).message}`);
    } finally {
      this.rebuildBtn.disabled = false;
    }
  }

  private async disableAndClear(): Promise<void> {
    try {
      await folderSearchService.clear();
    } catch (error) {
      console.debug('Failed to clear folder index:', error);
    }
    folderSearchService.setEnabled(false);
    this.renderResults([]);
    this.input.value = '';
    this.refreshState();
    this.setStatus('Local index deleted and search disabled.');
  }

  private async search(): Promise<void> {
    const query = this.input.value.trim();
    const seq = ++this.searchSeq;
    if (!query) {
      this.renderResults([]);
      this.refreshState();
      return;
    }
    try {
      this.setStatus('Searching…');
      const hits = await folderSearchService.search(query, 12);
      if (seq !== this.searchSeq) return; // a newer query superseded this one
      this.renderResults(hits);
      this.setStatus(hits.length ? `${hits.length} result${hits.length === 1 ? '' : 's'}` : 'No matches.');
    } catch (error) {
      if (seq === this.searchSeq) this.setStatus(`Search failed: ${(error as Error).message}`);
    }
  }

  private renderResults(hits: FolderSearchHit[]): void {
    this.hits = hits;
    this.activeIndex = hits.length ? 0 : -1;
    this.results.replaceChildren();
    this.input.setAttribute('aria-expanded', String(hits.length > 0));
    hits.forEach((hit, i) => {
      const li = document.createElement('li');
      li.className = 'folder-search-result';
      li.id = `folder-search-result-${i}`;
      li.setAttribute('role', 'option');
      li.setAttribute('aria-selected', String(i === this.activeIndex));

      const head = document.createElement('div');
      head.className = 'folder-search-result-head';
      const path = document.createElement('span');
      path.className = 'folder-search-result-path';
      path.textContent = hit.path;
      const lines = document.createElement('span');
      lines.className = 'folder-search-result-lines';
      lines.textContent = `L${hit.startLine}–${hit.endLine}`;
      const score = document.createElement('span');
      score.className = 'folder-search-result-score';
      score.textContent = `${Math.round(hit.score * 100)}%`;
      score.setAttribute('aria-label', `relevance ${Math.round(hit.score * 100)} percent`);
      head.append(path, lines, score);

      const snippet = document.createElement('pre');
      snippet.className = 'folder-search-result-snippet';
      snippet.textContent = hit.snippet;

      li.append(head, snippet);
      li.addEventListener('click', () => this.pick(i));
      this.results.appendChild(li);
    });
    this.syncActive();
  }

  private syncActive(): void {
    [...this.results.children].forEach((child, i) => {
      child.setAttribute('aria-selected', String(i === this.activeIndex));
    });
    if (this.activeIndex >= 0) {
      this.input.setAttribute('aria-activedescendant', `folder-search-result-${this.activeIndex}`);
      this.results.children[this.activeIndex]?.scrollIntoView({ block: 'nearest' });
    } else {
      this.input.removeAttribute('aria-activedescendant');
    }
  }

  private onInputKeydown(e: KeyboardEvent): void {
    if (!this.hits.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.activeIndex = (this.activeIndex + 1) % this.hits.length;
      this.syncActive();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      this.activeIndex = (this.activeIndex - 1 + this.hits.length) % this.hits.length;
      this.syncActive();
    } else if (e.key === 'Enter' && this.activeIndex >= 0) {
      e.preventDefault();
      this.pick(this.activeIndex);
    }
  }

  private pick(i: number): void {
    const hit = this.hits[i];
    if (!hit) return;
    this.close();
    this.onPick?.(hit);
  }
}
