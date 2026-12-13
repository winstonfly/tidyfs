import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { appendHistory, loadHistory, navigateHistory } from '../src/tui/history.js';

describe('TUI command history', () => {
  it('persists entries, deduplicates consecutive duplicates, and reloads cleanly', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tidyfs-hist-'));
    const file = path.join(dir, 'history.json');

    let h = loadHistory(file);
    expect(h).toEqual([]);

    h = appendHistory(h, '/use my115_inbox', file);
    h = appendHistory(h, '/use my115_inbox', file); // consecutive dup ignored
    h = appendHistory(h, '   ', file); // blank ignored
    h = appendHistory(h, '/plan', file);

    expect(h).toEqual(['/use my115_inbox', '/plan']);
    expect(loadHistory(file)).toEqual(['/use my115_inbox', '/plan']);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('navigates up and down while preserving and restoring the current draft', () => {
    const hist = ['/use my115_inbox', '/pack media', '/plan'];

    // Up from draft -> saves draft, recalls latest
    const s1 = navigateHistory(hist, -1, '/find 庆余', '', 'up');
    expect(s1).toEqual({ index: 2, input: '/plan', draft: '/find 庆余', changed: true });

    // Up again -> older entry
    const s2 = navigateHistory(hist, s1.index, s1.input, s1.draft, 'up');
    expect(s2).toEqual({ index: 1, input: '/pack media', draft: '/find 庆余', changed: true });

    // Up to oldest
    const s3 = navigateHistory(hist, s2.index, s2.input, s2.draft, 'up');
    expect(s3).toEqual({ index: 0, input: '/use my115_inbox', draft: '/find 庆余', changed: true });

    // Up at oldest -> no change
    const s4 = navigateHistory(hist, s3.index, s3.input, s3.draft, 'up');
    expect(s4.changed).toBe(false);

    // Down -> step back forward
    const s5 = navigateHistory(hist, s3.index, s3.input, s3.draft, 'down');
    expect(s5).toEqual({ index: 1, input: '/pack media', draft: '/find 庆余', changed: true });

    const s6 = navigateHistory(hist, s5.index, s5.input, s5.draft, 'down');
    expect(s6).toEqual({ index: 2, input: '/plan', draft: '/find 庆余', changed: true });

    // Down past latest -> restores original draft
    const s7 = navigateHistory(hist, s6.index, s6.input, s6.draft, 'down');
    expect(s7).toEqual({ index: -1, input: '/find 庆余', draft: '', changed: true });
  });
});
