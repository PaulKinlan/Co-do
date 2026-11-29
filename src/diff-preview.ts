/**
 * Inline unified diff preview for the permission approval dialog.
 *
 * Two layers:
 *  - `buildDiffPreview()` — pure model builder (no DOM) that turns a
 *    before/after pair into numbered unified-diff rows. Unit-tested in Node.
 *  - `renderDiffPreview()` — builds the DOM using ONLY `createElement`,
 *    `textContent`, `className`, `setAttribute` and `append`. No `innerHTML`
 *    anywhere, so file content (which is attacker-controllable via prompt
 *    injection) can never become markup.
 */

import { computeLCS, generateDiffHunks } from './diff';

/** Request from a tool to show a before/after preview while asking permission. */
export interface DiffPreviewRequest {
  path: string;
  before: string;
  after: string;
  /** True when the file does not exist yet (create / write to new path). */
  isNewFile?: boolean;
}

export type DiffRowType = 'hunk' | 'context' | 'add' | 'remove';

export interface DiffRow {
  type: DiffRowType;
  /** 1-based line number in the old file (context/remove rows). */
  oldLine?: number;
  /** 1-based line number in the new file (context/add rows). */
  newLine?: number;
  text: string;
}

export interface DiffPreviewModel {
  path: string;
  isNewFile: boolean;
  added: number;
  removed: number;
  rows: DiffRow[];
  /** Rows omitted because the preview hit `maxRows`. */
  hiddenRowCount: number;
  /** The changed region was too large for an LCS diff; only stats are shown. */
  tooLarge: boolean;
  identical: boolean;
}

export interface BuildDiffPreviewOptions {
  contextLines?: number;
  /** Maximum number of rows rendered (default 400). */
  maxRows?: number;
  /** Maximum LCS table size (old × new lines of the changed region). */
  maxCells?: number;
}

export const DEFAULT_MAX_PREVIEW_ROWS = 400;
export const DEFAULT_MAX_DIFF_CELLS = 2_000_000;

const HUNK_HEADER_RE = /^@@ -(\d+),\d+ \+(\d+),\d+ @@$/;

function splitLines(text: string): string[] {
  return text.split('\n');
}

/**
 * Build a unified diff model for `before` → `after`.
 *
 * Common leading/trailing lines are trimmed before running the O(n·m) LCS so
 * that small edits to large files still get a full preview.
 */
export function buildDiffPreview(
  request: DiffPreviewRequest,
  options: BuildDiffPreviewOptions = {}
): DiffPreviewModel {
  const contextLines = options.contextLines ?? 3;
  const maxRows = options.maxRows ?? DEFAULT_MAX_PREVIEW_ROWS;
  const maxCells = options.maxCells ?? DEFAULT_MAX_DIFF_CELLS;
  const { path, before, after } = request;
  const isNewFile = request.isNewFile ?? false;

  const base: DiffPreviewModel = {
    path,
    isNewFile,
    added: 0,
    removed: 0,
    rows: [],
    hiddenRowCount: 0,
    tooLarge: false,
    identical: false,
  };

  if (before === after) {
    return { ...base, identical: true };
  }

  const allRows: DiffRow[] = [];

  if (before === '' || after === '') {
    // Whole-file add or delete — no LCS needed.
    const lines = splitLines(before === '' ? after : before);
    const type: DiffRowType = before === '' ? 'add' : 'remove';
    allRows.push({ type: 'hunk', text: type === 'add' ? `@@ -0,0 +1,${lines.length} @@` : `@@ -1,${lines.length} +0,0 @@` });
    lines.forEach((text, i) => {
      allRows.push(type === 'add' ? { type, newLine: i + 1, text } : { type, oldLine: i + 1, text });
    });
    if (type === 'add') base.added = lines.length;
    else base.removed = lines.length;
  } else {
    const oldLines = splitLines(before);
    const newLines = splitLines(after);

    // Trim the common prefix/suffix, keeping `contextLines` of each so the
    // hunks still carry surrounding context.
    let prefix = 0;
    const minLen = Math.min(oldLines.length, newLines.length);
    while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;
    let suffix = 0;
    while (
      suffix < minLen - prefix &&
      oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) {
      suffix++;
    }
    const keepPrefix = Math.min(prefix, contextLines);
    const keepSuffix = Math.min(suffix, contextLines);
    const start = prefix - keepPrefix;
    const oldSlice = oldLines.slice(start, oldLines.length - suffix + keepSuffix);
    const newSlice = newLines.slice(start, newLines.length - suffix + keepSuffix);

    const changedOld = oldLines.length - prefix - suffix;
    const changedNew = newLines.length - prefix - suffix;

    if (oldSlice.length * newSlice.length > maxCells) {
      return {
        ...base,
        tooLarge: true,
        // Upper-bound estimate: every line in the changed region differs.
        added: changedNew,
        removed: changedOld,
      };
    }

    const dp = computeLCS(oldSlice, newSlice);
    const hunks = generateDiffHunks(oldSlice, newSlice, dp, contextLines);

    for (const hunk of hunks) {
      const m = HUNK_HEADER_RE.exec(hunk.header);
      let oldNo = (m ? Number(m[1]) : 1) + start;
      let newNo = (m ? Number(m[2]) : 1) + start;
      const counts = hunk.header.match(/,(\d+)/g) ?? [];
      const oldCount = counts[0] ? Number(counts[0].slice(1)) : 0;
      const newCount = counts[1] ? Number(counts[1].slice(1)) : 0;
      allRows.push({ type: 'hunk', text: `@@ -${oldNo},${oldCount} +${newNo},${newCount} @@` });

      for (const line of hunk.lines) {
        const sign = line[0];
        const text = line.slice(1);
        if (sign === '+') {
          allRows.push({ type: 'add', newLine: newNo++, text });
          base.added++;
        } else if (sign === '-') {
          allRows.push({ type: 'remove', oldLine: oldNo++, text });
          base.removed++;
        } else {
          allRows.push({ type: 'context', oldLine: oldNo++, newLine: newNo++, text });
        }
      }
    }
  }

  if (allRows.length > maxRows) {
    return { ...base, rows: allRows.slice(0, maxRows), hiddenRowCount: allRows.length - maxRows };
  }
  return { ...base, rows: allRows };
}

/** Minimal DOM surface used by the renderer (lets tests use a fake document). */
export interface DiffDocument {
  createElement(tagName: string): HTMLElement;
}

const SIGN: Record<DiffRowType, string> = { hunk: '', context: ' ', add: '+', remove: '-' };
const SR_LABEL: Record<DiffRowType, string> = { hunk: '', context: '', add: 'Added: ', remove: 'Removed: ' };

function el(doc: DiffDocument, tag: string, className?: string, text?: string): HTMLElement {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Render a diff model into a self-contained, XSS-safe DOM subtree.
 */
export function renderDiffPreview(model: DiffPreviewModel, doc: DiffDocument = document): HTMLElement {
  const section = el(doc, 'section', 'diff-preview');
  section.setAttribute('aria-label', `Proposed changes to ${model.path}`);

  const header = el(doc, 'div', 'diff-preview-header');
  header.append(el(doc, 'span', 'diff-preview-path', model.path));
  if (model.isNewFile) header.append(el(doc, 'span', 'diff-preview-badge', 'New file'));
  const stats = el(doc, 'span', 'diff-preview-stats');
  const addStat = el(doc, 'span', 'diff-stat-add', `+${model.added}`);
  addStat.setAttribute('aria-label', `${model.added} line${model.added === 1 ? '' : 's'} added`);
  const removeStat = el(doc, 'span', 'diff-stat-remove', `\u2212${model.removed}`);
  removeStat.setAttribute('aria-label', `${model.removed} line${model.removed === 1 ? '' : 's'} removed`);
  stats.append(addStat, removeStat);
  header.append(stats);
  section.append(header);

  if (model.identical) {
    section.append(el(doc, 'p', 'diff-preview-note', 'No changes — the new content is identical to the current file.'));
    return section;
  }
  if (model.tooLarge) {
    section.append(
      el(doc, 'p', 'diff-preview-note', 'This change is too large to preview inline. Review the raw arguments below before approving.')
    );
    return section;
  }

  const scroller = el(doc, 'div', 'diff-preview-body');
  scroller.setAttribute('tabindex', '0');
  scroller.setAttribute('role', 'region');
  scroller.setAttribute('aria-label', `Unified diff for ${model.path}`);

  const table = el(doc, 'table', 'diff-table');
  const tbody = el(doc, 'tbody');
  for (const row of model.rows) {
    const tr = el(doc, 'tr', `diff-row diff-${row.type}`);
    if (row.type === 'hunk') {
      const td = el(doc, 'td', 'diff-hunk-header', row.text);
      td.setAttribute('colspan', '4');
      tr.append(td);
    } else {
      const oldNo = el(doc, 'td', 'diff-ln diff-ln-old', row.oldLine !== undefined ? String(row.oldLine) : '');
      oldNo.setAttribute('aria-hidden', 'true');
      const newNo = el(doc, 'td', 'diff-ln diff-ln-new', row.newLine !== undefined ? String(row.newLine) : '');
      newNo.setAttribute('aria-hidden', 'true');
      const sign = el(doc, 'td', 'diff-sign', SIGN[row.type]);
      sign.setAttribute('aria-hidden', 'true');
      const code = el(doc, 'td', 'diff-code');
      if (SR_LABEL[row.type]) code.append(el(doc, 'span', 'visually-hidden', SR_LABEL[row.type]));
      code.append(el(doc, 'span', 'diff-text', row.text));
      tr.append(oldNo, newNo, sign, code);
    }
    tbody.append(tr);
  }
  table.append(tbody);
  scroller.append(table);
  section.append(scroller);

  if (model.hiddenRowCount > 0) {
    section.append(
      el(doc, 'p', 'diff-preview-note', `… ${model.hiddenRowCount} more diff line${model.hiddenRowCount === 1 ? '' : 's'} not shown.`)
    );
  }
  return section;
}
