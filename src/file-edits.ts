/**
 * Pure edit-application logic shared by the `edit_file` tool and the
 * permission dialog's inline diff preview.
 *
 * Keeping this free of any File System Access / DOM dependencies means the
 * exact same transformation that will be written to disk can be previewed
 * (and unit-tested) before the user approves it.
 */

export interface FileEdit {
  old_text?: string;
  new_text: string;
  replace_all?: boolean;
  line?: number;
  end_line?: number;
}

export interface EditResult {
  editIndex: number;
  mode: 'search_replace' | 'line';
  description: string;
}

export type ApplyEditsOutcome =
  | { ok: true; content: string; editResults: EditResult[] }
  | { ok: false; error: string };

/**
 * Apply a sequence of search/replace or line-based edits to `original`.
 * Edits are applied in order; the first invalid edit aborts with an error.
 */
export function applyEdits(original: string, edits: readonly FileEdit[]): ApplyEditsOutcome {
  let content = original;
  const editResults: EditResult[] = [];

  for (let i = 0; i < edits.length; i++) {
    const edit = edits[i]!;

    if (edit.old_text !== undefined && edit.line !== undefined) {
      return {
        ok: false,
        error: `Edit ${i + 1}: Provide either old_text (search/replace) or line (line-based), not both.`,
      };
    }
    if (edit.old_text === undefined && edit.line === undefined) {
      return {
        ok: false,
        error: `Edit ${i + 1}: Must provide either old_text (search/replace) or line (line-based).`,
      };
    }

    if (edit.old_text !== undefined) {
      if (edit.old_text === '') {
        return {
          ok: false,
          error: `Edit ${i + 1}: old_text must not be empty. Provide the exact text to find and replace.`,
        };
      }

      const occurrences = content.split(edit.old_text).length - 1;
      if (occurrences === 0) {
        return {
          ok: false,
          error: `Edit ${i + 1}: old_text not found in file. The text to find must match exactly (including whitespace and indentation).`,
        };
      }
      if (occurrences > 1 && !edit.replace_all) {
        return {
          ok: false,
          error: `Edit ${i + 1}: old_text found ${occurrences} times. Provide more surrounding context to make it unique, or set replace_all to true.`,
        };
      }

      if (edit.replace_all) {
        content = content.split(edit.old_text).join(edit.new_text);
        editResults.push({
          editIndex: i,
          mode: 'search_replace',
          description: `Replaced ${occurrences} occurrence(s)`,
        });
      } else {
        const idx = content.indexOf(edit.old_text);
        content = content.slice(0, idx) + edit.new_text + content.slice(idx + edit.old_text.length);
        editResults.push({ editIndex: i, mode: 'search_replace', description: 'Replaced 1 occurrence' });
      }
    } else if (edit.line !== undefined) {
      const lines = content.split('\n');
      const startLine = edit.line;
      const endLine = edit.end_line ?? startLine;

      if (startLine > lines.length) {
        return { ok: false, error: `Edit ${i + 1}: line ${startLine} is beyond end of file (${lines.length} lines).` };
      }
      if (endLine > lines.length) {
        return { ok: false, error: `Edit ${i + 1}: end_line ${endLine} is beyond end of file (${lines.length} lines).` };
      }
      if (endLine < startLine) {
        return { ok: false, error: `Edit ${i + 1}: end_line (${endLine}) must be >= line (${startLine}).` };
      }

      const newLines = edit.new_text === '' ? [] : edit.new_text.split('\n');
      lines.splice(startLine - 1, endLine - startLine + 1, ...newLines);
      content = lines.join('\n');

      const lineRange = startLine === endLine ? `line ${startLine}` : `lines ${startLine}-${endLine}`;
      editResults.push({
        editIndex: i,
        mode: 'line',
        description:
          edit.new_text === ''
            ? `Deleted ${lineRange}`
            : `Replaced ${lineRange} with ${newLines.length} line(s)`,
      });
    }
  }

  return { ok: true, content, editResults };
}
