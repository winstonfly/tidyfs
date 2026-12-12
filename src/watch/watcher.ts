import { watch as fsWatch, type FSWatcher } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { TidyDB } from '../db/sqlite.js';
import { Executor } from '../harness/executor.js';
import { DEFAULT_CONFIDENCE_THRESHOLD } from '../harness/types.js';
import { generatePlan } from '../planner/planner.js';
import { DEFAULT_RULE_FILE_NAME, loadRuleSet } from '../planner/rules.js';
import { LocalStore, TRASH_DIR_NAME } from '../store/local.js';

export interface WatchOptions {
  dir: string;
  dbPath?: string;
  pack?: string;
  rulesPath?: string;
  debounceMs?: number;
  minConfidence?: number;
  computeSha1?: boolean;
  onLog?: (line: string) => void;
}

export interface WatchCycleResult {
  txId?: string;
  done: number;
  skipped: number;
}

const TEMP_SUFFIXES = ['.crdownload', '.part', '.download', '.tmp'];

/**
 * Runs a single deterministic watch cycle: scan -> plan (0-token) -> validate -> apply.
 * Every auto-organized batch is journaled in SQLite and reversible via `tidyfs undo`.
 */
export async function runWatchCycle(opts: WatchOptions): Promise<WatchCycleResult> {
  const st = await LocalStore.create(opts.dir);
  const db = new TidyDB(opts.dbPath);
  try {
    const nodes = await st.list({
      computeSha1: Boolean(opts.computeSha1),
      ignoreTrash: true,
    });
    db.replaceStoreNodes(st.id, nodes);

    let effectiveRules = opts.rulesPath;
    if (!effectiveRules) {
      const candidate = path.join(st.root, DEFAULT_RULE_FILE_NAME);
      const exists = await fs
        .stat(candidate)
        .then(() => true)
        .catch(() => false);
      if (exists) effectiveRules = candidate;
    }
    const ruleSet = effectiveRules ? await loadRuleSet(effectiveRules) : undefined;

    const result = await generatePlan(
      {
        storeId: st.id,
        rootPath: st.root,
        pack: opts.pack ?? 'general',
        prompt: '',
        generateNfo: true,
        ruleSet,
      },
      nodes,
    );

    if (!result.report.ok || result.ops.length === 0) {
      return { done: 0, skipped: 0 };
    }

    db.savePlan(result.plan, result.ops);
    const exec = new Executor(db, st);
    const summary = await exec.apply(result.plan.txId, {
      minConfidence: opts.minConfidence ?? DEFAULT_CONFIDENCE_THRESHOLD,
    });

    const refreshed = await st.list({ ignoreTrash: true });
    db.replaceStoreNodes(st.id, refreshed);

    return {
      txId: summary.txId,
      done: summary.done,
      skipped: summary.skipped,
    };
  } finally {
    db.close();
  }
}

/**
 * Starts a debounced background file watcher (open-source Hazel alternative).
 * Returns a stop() function to cleanly shut down the watcher.
 */
export function startWatcher(opts: WatchOptions): { stop: () => void } {
  const log = opts.onLog ?? ((msg) => console.log(msg));
  const debounceMs = opts.debounceMs ?? 2500;
  const absDir = path.resolve(opts.dir);

  let timer: NodeJS.Timeout | null = null;
  let running = false;
  let queued = false;

  const trigger = async (): Promise<void> => {
    if (running) {
      queued = true;
      return;
    }
    running = true;
    try {
      const res = await runWatchCycle(opts);
      if (res.txId && res.done > 0) {
        log(`[${new Date().toLocaleTimeString()}] Auto-organized ${res.done} ops (${res.txId}) · undo: tidyfs undo ${res.txId}`);
      }
    } catch (err) {
      log(`[${new Date().toLocaleTimeString()}] Watch cycle error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      running = false;
      if (queued) {
        queued = false;
        schedule();
      }
    }
  };

  const schedule = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void trigger();
    }, debounceMs);
  };

  const watcher: FSWatcher = fsWatch(absDir, (_event, filename) => {
    if (running) return;
    if (filename) {
      const lower = filename.toLowerCase();
      if (
        lower === '.ds_store' ||
        lower === DEFAULT_RULE_FILE_NAME ||
        lower.startsWith(TRASH_DIR_NAME) ||
        TEMP_SUFFIXES.some((s) => lower.endsWith(s))
      ) {
        return;
      }
    }
    schedule();
  });

  log(`Watching ${absDir} (debounce=${debounceMs}ms, 0-token mode). Press Ctrl+C to stop.`);

  return {
    stop: () => {
      if (timer) clearTimeout(timer);
      watcher.close();
    },
  };
}
