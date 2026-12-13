import * as fsSync from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const MAX_HISTORY_ENTRIES = 200;

export function defaultHistoryPath(): string {
  return path.join(os.homedir(), '.tidyfs', 'history.json');
}

export function loadHistory(filePath = defaultHistoryPath()): string[] {
  try {
    const raw = fsSync.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      .slice(-MAX_HISTORY_ENTRIES);
  } catch {
    return [];
  }
}

export function appendHistory(
  entries: string[],
  raw: string,
  filePath = defaultHistoryPath(),
): string[] {
  const text = raw.trim();
  if (!text) return entries;
  if (entries.length > 0 && entries[entries.length - 1] === text) {
    return entries;
  }
  const next = [...entries, text].slice(-MAX_HISTORY_ENTRIES);
  try {
    fsSync.mkdirSync(path.dirname(filePath), { recursive: true });
    fsSync.writeFileSync(filePath, JSON.stringify(next, null, 2), 'utf8');
  } catch {
    // Best-effort persistence: never block or crash the TUI.
  }
  return next;
}

export interface HistoryNavState {
  index: number; // -1 = editing current draft, 0..history.length-1 = recalled entry
  input: string;
  draft: string;
  changed: boolean;
}

/**
 * Pure Up/Down arrow history navigation matching Claude Code / zsh behavior:
 * - Pressing Up from draft (-1) saves the current input as `draft` and recalls the latest entry.
 * - Pressing Up repeatedly walks backward toward index 0.
 * - Pressing Down walks forward and restores `draft` when stepping past the newest entry.
 */
export function navigateHistory(
  history: string[],
  currentIdx: number,
  currentInput: string,
  currentDraft: string,
  direction: 'up' | 'down',
): HistoryNavState {
  if (history.length === 0) {
    return { index: currentIdx, input: currentInput, draft: currentDraft, changed: false };
  }

  if (direction === 'up') {
    if (currentIdx === -1) {
      const nextIdx = history.length - 1;
      return {
        index: nextIdx,
        input: history[nextIdx],
        draft: currentInput,
        changed: true,
      };
    }
    if (currentIdx > 0) {
      const nextIdx = currentIdx - 1;
      return {
        index: nextIdx,
        input: history[nextIdx],
        draft: currentDraft,
        changed: true,
      };
    }
    return { index: currentIdx, input: currentInput, draft: currentDraft, changed: false };
  }

  // direction === 'down'
  if (currentIdx === -1) {
    return { index: -1, input: currentInput, draft: currentDraft, changed: false };
  }
  if (currentIdx < history.length - 1) {
    const nextIdx = currentIdx + 1;
    return {
      index: nextIdx,
      input: history[nextIdx],
      draft: currentDraft,
      changed: true,
    };
  }
  return {
    index: -1,
    input: currentDraft,
    draft: '',
    changed: true,
  };
}
