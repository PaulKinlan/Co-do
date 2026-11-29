import { describe, it, expect } from 'vitest';
import { applyEdits } from '../../src/file-edits';
import { buildDiffPreview, renderDiffPreview, type DiffDocument } from '../../src/diff-preview';

/**
 * Minimal fake DOM used to prove the renderer only uses safe APIs.
 * Setting `innerHTML`/`outerHTML` throws, so any regression to raw HTML
 * injection fails these tests.
 */
class FakeElement {
  tagName: string;
  className = '';
  children: FakeElement[] = [];
  attributes: Record<string, string> = {};
  private _text = '';
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  set textContent(v: string) {
    this._text = v;
    this.children = [];
  }
  get textContent(): string {
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set innerHTML(_v: string) {
    throw new Error('innerHTML must not be used');
  }
  set outerHTML(_v: string) {
    throw new Error('outerHTML must not be used');
  }
  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }
  append(...nodes: FakeElement[]) {
    this.children.push(...nodes);
  }
  appendChild(node: FakeElement) {
    this.children.push(node);
    return node;
  }
  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      if (predicate(el)) out.push(el);
      el.children.forEach(walk);
    };
    walk(this);
    return out;
  }
}

const fakeDoc: DiffDocument = {
  createElement: (tag: string) => new FakeElement(tag) as unknown as HTMLElement,
};

describe('applyEdits', () => {
  it('applies a unique search/replace edit', () => {
    const r = applyEdits('a\nb\nc', [{ old_text: 'b', new_text: 'B' }]);
    expect(r).toEqual({ ok: true, content: 'a\nB\nc', editResults: [{ editIndex: 0, mode: 'search_replace', description: 'Replaced 1 occurrence' }] });
  });

  it('rejects ambiguous matches unless replace_all is set', () => {
    expect(applyEdits('x x', [{ old_text: 'x', new_text: 'y' }])).toMatchObject({ ok: false });
    expect(applyEdits('x x', [{ old_text: 'x', new_text: 'y', replace_all: true }])).toMatchObject({ ok: true, content: 'y y' });
  });

  it('rejects missing / empty old_text and conflicting modes', () => {
    expect(applyEdits('abc', [{ old_text: 'zzz', new_text: '' }])).toMatchObject({ ok: false, error: expect.stringContaining('not found') });
    expect(applyEdits('abc', [{ old_text: '', new_text: 'x' }])).toMatchObject({ ok: false, error: expect.stringContaining('must not be empty') });
    expect(applyEdits('abc', [{ old_text: 'a', line: 1, new_text: 'x' }])).toMatchObject({ ok: false, error: expect.stringContaining('not both') });
    expect(applyEdits('abc', [{ new_text: 'x' }])).toMatchObject({ ok: false, error: expect.stringContaining('Must provide') });
  });

  it('supports line-based replace and delete with range validation', () => {
    expect(applyEdits('1\n2\n3\n4', [{ line: 2, end_line: 3, new_text: 'two\nthree\nmore' }])).toMatchObject({ ok: true, content: '1\ntwo\nthree\nmore\n4' });
    expect(applyEdits('1\n2\n3', [{ line: 2, new_text: '' }])).toMatchObject({ ok: true, content: '1\n3' });
    expect(applyEdits('1\n2', [{ line: 5, new_text: 'x' }])).toMatchObject({ ok: false });
    expect(applyEdits('1\n2', [{ line: 1, end_line: 9, new_text: 'x' }])).toMatchObject({ ok: false });
    expect(applyEdits('1\n2\n3', [{ line: 3, end_line: 2, new_text: 'x' }])).toMatchObject({ ok: false });
  });

  it('applies edits sequentially', () => {
    const r = applyEdits('foo bar', [
      { old_text: 'foo', new_text: 'baz' },
      { old_text: 'baz bar', new_text: 'done' },
    ]);
    expect(r).toMatchObject({ ok: true, content: 'done' });
  });
});

describe('buildDiffPreview', () => {
  it('reports identical content', () => {
    const m = buildDiffPreview({ path: 'a.txt', before: 'same', after: 'same' });
    expect(m.identical).toBe(true);
    expect(m.rows).toHaveLength(0);
  });

  it('numbers added/removed/context rows correctly', () => {
    const before = ['l1', 'l2', 'l3', 'l4', 'l5'].join('\n');
    const after = ['l1', 'l2', 'L3', 'l4', 'l5', 'l6'].join('\n');
    const m = buildDiffPreview({ path: 'f.ts', before, after });
    expect(m.added).toBe(2);
    expect(m.removed).toBe(1);
    const remove = m.rows.find((r) => r.type === 'remove')!;
    const adds = m.rows.filter((r) => r.type === 'add');
    expect(remove).toMatchObject({ oldLine: 3, text: 'l3' });
    expect(adds.map((a) => [a.newLine, a.text])).toEqual([[3, 'L3'], [6, 'l6']]);
    const ctx = m.rows.find((r) => r.type === 'context' && r.text === 'l4')!;
    expect(ctx).toMatchObject({ oldLine: 4, newLine: 4 });
    expect(m.rows[0]!.type).toBe('hunk');
  });

  it('keeps correct absolute line numbers deep inside large files', () => {
    const lines = Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`);
    const before = lines.join('\n');
    const changed = [...lines];
    changed[3999] = 'CHANGED';
    const m = buildDiffPreview({ path: 'big.txt', before, after: changed.join('\n') });
    expect(m.tooLarge).toBe(false);
    expect(m.rows.find((r) => r.type === 'remove')).toMatchObject({ oldLine: 4000, text: 'line 4000' });
    expect(m.rows.find((r) => r.type === 'add')).toMatchObject({ newLine: 4000, text: 'CHANGED' });
    expect(m.rows[0]!.text).toBe('@@ -3997,7 +3997,7 @@');
    // 3 context + remove + add + 3 context
    expect(m.rows.filter((r) => r.type !== 'hunk')).toHaveLength(8);
  });

  it('treats new files as whole-file additions', () => {
    const m = buildDiffPreview({ path: 'new.md', before: '', after: '# Title\nbody', isNewFile: true });
    expect(m.isNewFile).toBe(true);
    expect(m.added).toBe(2);
    expect(m.removed).toBe(0);
    expect(m.rows.filter((r) => r.type === 'add').map((r) => r.newLine)).toEqual([1, 2]);
  });

  it('treats emptied files as whole-file removals', () => {
    const m = buildDiffPreview({ path: 'gone.txt', before: 'a\nb\nc', after: '' });
    expect(m.removed).toBe(3);
    expect(m.rows.every((r) => r.type === 'hunk' || r.type === 'remove')).toBe(true);
  });

  it('truncates long diffs and reports hidden rows', () => {
    const after = Array.from({ length: 50 }, (_, i) => `n${i}`).join('\n');
    const m = buildDiffPreview({ path: 'x', before: '', after }, { maxRows: 10 });
    expect(m.rows).toHaveLength(10);
    expect(m.hiddenRowCount).toBe(41); // 1 hunk + 50 adds - 10
  });

  it('bails out with stats when the changed region is too large', () => {
    const a = Array.from({ length: 300 }, (_, i) => `a${i}`).join('\n');
    const b = Array.from({ length: 300 }, (_, i) => `b${i}`).join('\n');
    const m = buildDiffPreview({ path: 'x', before: a, after: b }, { maxCells: 1000 });
    expect(m.tooLarge).toBe(true);
    expect(m.rows).toHaveLength(0);
    expect(m.added).toBe(300);
    expect(m.removed).toBe(300);
  });
});

describe('renderDiffPreview (XSS safety + structure)', () => {
  const payload = '<img src=x onerror="alert(1)"><script>alert(2)</script>';

  it('renders untrusted content as text only (no innerHTML)', () => {
    const model = buildDiffPreview({ path: `evil-${payload}.html`, before: 'safe', after: payload });
    const root = renderDiffPreview(model, fakeDoc) as unknown as FakeElement;
    // No element was created from the payload — only our own tags exist.
    const tags = new Set(root.findAll(() => true).map((e) => e.tagName));
    expect([...tags].sort()).toEqual(['DIV', 'SECTION', 'SPAN', 'TABLE', 'TBODY', 'TD', 'TR'].sort());
    expect(root.textContent).toContain(payload);
    expect(root.attributes['aria-label']).toBe(`Proposed changes to evil-${payload}.html`);
  });

  it('labels added/removed rows for screen readers and hides gutters', () => {
    const model = buildDiffPreview({ path: 'a', before: 'old', after: 'new' });
    const root = renderDiffPreview(model, fakeDoc) as unknown as FakeElement;
    const addRow = root.findAll((e) => e.className === 'diff-row diff-add')[0]!;
    const removeRow = root.findAll((e) => e.className === 'diff-row diff-remove')[0]!;
    expect(addRow.textContent).toContain('Added: new');
    expect(removeRow.textContent).toContain('Removed: old');
    const gutters = root.findAll((e) => e.className.startsWith('diff-ln') || e.className === 'diff-sign');
    expect(gutters.length).toBeGreaterThan(0);
    expect(gutters.every((g) => g.attributes['aria-hidden'] === 'true')).toBe(true);
    const stats = root.findAll((e) => e.className === 'diff-stat-add')[0]!;
    expect(stats.attributes['aria-label']).toBe('1 line added');
  });

  it('shows notes for identical, too-large and truncated previews', () => {
    const identical = renderDiffPreview(buildDiffPreview({ path: 'a', before: 'x', after: 'x' }), fakeDoc) as unknown as FakeElement;
    expect(identical.textContent).toContain('No changes');
    const big = renderDiffPreview(
      buildDiffPreview({ path: 'a', before: 'a\nb\nc', after: 'x\ny\nz' }, { maxCells: 1 }),
      fakeDoc
    ) as unknown as FakeElement;
    expect(big.textContent).toContain('too large to preview');
    const truncated = renderDiffPreview(
      buildDiffPreview({ path: 'a', before: '', after: 'a\nb\nc\nd' }, { maxRows: 2 }),
      fakeDoc
    ) as unknown as FakeElement;
    expect(truncated.textContent).toContain('3 more diff lines not shown');
  });

  it('marks new files with a badge', () => {
    const root = renderDiffPreview(buildDiffPreview({ path: 'n', before: '', after: 'x', isNewFile: true }), fakeDoc) as unknown as FakeElement;
    expect(root.findAll((e) => e.className === 'diff-preview-badge')[0]!.textContent).toBe('New file');
  });
});
