import { watch as fsWatch, type FSWatcher } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { TidyDB } from '../db/sqlite.js';
import { Executor } from '../harness/executor.js';
import { DEFAULT_CONFIDENCE_THRESHOLD } from '../harness/types.js';
import { generatePlan } from '../planner/planner.js';
import { DEFAULT_RULE_FILE_NAME, loadRuleSet } from '../planner/rules.js';
import { loadTMDBConfigFromEnv } from '../planner/tmdb.js';
import { openStore } from '../store/factory.js';
import { LocalStore, TRASH_DIR_NAME } from '../store/local.js';
import type { FileNode, Store } from '../store/store.js';

export interface WatchOptions {
  target: string; // Local dir OR remote URI / alias (e.g. "115://0", "my115:")
  dbPath?: string;
  configPath?: string;
  pack?: string;
  rulesPath?: string;
  debounceMs?: number; // Local fs.watch debounce (default 2500ms)
  intervalSec?: number; // Remote polling interval in seconds (default 60s)
  minConfidence?: number;
  computeSha1?: boolean;
  onLog?: (line: string) => void;
}

export interface WatchCycleResult {
  txId?: string;
  done: number;
  skipped: number;
  changed: boolean;
}

const TEMP_SUFFIXES = ['.crdownload', '.part', '.download', '.tmp', '.!qb'];

function snapshotSignature(nodes: FileNode[]): string {
  return nodes
    .filter((n) => !n.isDir)
    .map((n) => `${n.nodeId}:${n.relPath}:${n.size}`)
    .sort()
    .join('|');
}

/**
 * Runs a single deterministic watch cycle against any Store (local or remote):
 * scan -> diff snapshot -> plan (0-token + optional TMDB) -> validate -> apply.
 */
export async function runWatchCycle(
  opts: WatchOptions,
  preopenedStore?: Store,
  lastSignature?: string,
): Promise<{ result: WatchCycleResult; signature: string }> {
  const st = preopenedStore ?? (await openStore(opts.target, opts.configPath));
  const ownStore = !preopenedStore;
  const db = new TidyDB(opts.dbPath);
  try {
    const nodes = await st.list({
      computeSha1: Boolean(opts.computeSha1),
      ignoreTrash: true,
    });
    const sig = snapshotSignature(nodes);

    // If caller tracks snapshots (remote polling), skip planning when nothing changed.
    if (lastSignature !== undefined && sig === lastSignature) {
      return { result: { done: 0, skipped: 0, changed: false }, signature: sig };
    }

    db.replaceStoreNodes(st.id, nodes);

    let effectiveRules = opts.rulesPath;
    if (!effectiveRules && st instanceof LocalStore) {
      const candidate = path.join(st.root, DEFAULT_RULE_FILE_NAME);
      const exists = await fs
        .stat(candidate)
        .then(() => true)
        .catch(() => false);
      if (exists) effectiveRules = candidate;
    }
    const ruleSet = effectiveRules ? await loadRuleSet(effectiveRules) : undefined;

    const planRes = await generatePlan(
      {
        storeId: st.id,
        rootPath: opts.target,
        pack: opts.pack ?? 'general',
        prompt: '',
        generateNfo: true,
        ruleSet,
        tmdb: loadTMDBConfigFromEnv(),
      },
      nodes,
    );

    if (!planRes.report.ok || planRes.ops.length === 0) {
      return { result: { done: 0, skipped: 0, changed: true }, signature: sig };
    }

    db.savePlan(planRes.plan, planRes.ops);
    const exec = new Executor(db, st);
    const summary = await exec.apply(planRes.plan.txId, {
      minConfidence: opts.minConfidence ?? DEFAULT_CONFIDENCE_THRESHOLD,
    });

    const refreshed = await st.list({ ignoreTrash: true });
    db.replaceStoreNodes(st.id, refreshed);

    return {
      result: {
        txId: summary.txId,
        done: summary.done,
        skipped: summary.skipped,
        changed: true,
      },
      signature: snapshotSignature(refreshed),
    };
  } finally {
    db.close();
    if (ownStore) await st.close?.();
  }
}

/**
 * Starts a background watcher:
 * - For local directories: uses OS fs.watch with debouncing (open-source Hazel).
 * - For remote drives / TSP v1 plugins (115, WebDAV, S3, alias:): uses low-frequency
 *   anti-risk polling with snapshot diffing.
 */
export async function startWatcher(opts: WatchOptions): Promise<{ stop: () => Promise<void> }> {
  const log = opts.onLog ?? ((msg) => console.log(msg));
  const st = await openStore(opts.target, opts.configPath);

  if (st instanceof LocalStore) {
    const debounceMs = opts.debounceMs ?? 2500;
    const absDir = st.root;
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
        const { result } = await runWatchCycle(opts, st);
        if (result.txId && result.done > 0) {
          log(
            `[${new Date().toLocaleTimeString()}] Auto-organized ${result.done} ops (${result.txId}) · undo: tidyfs undo ${result.txId}`,
          );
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

    log(`Watching local ${absDir} (debounce=${debounceMs}ms, 0-token mode). Press Ctrl+C to stop.`);
    return {
      stop: async () => {
        if (timer) clearTimeout(timer);
        watcher.close();
        await st.close?.();
      },
    };
  }

  // Remote / External Plugin low-frequency polling watch (enforce >= 60s anti-risk floor)
  const requestedSec = opts.intervalSec ?? 60;
  let intervalSec = requestedSec;
  if (intervalSec < 60) {
    log(`[Safety Guardrail] Remote watch interval ${intervalSec}s is too aggressive; clamped to 60s to prevent cloud rate-limit/risk triggers.`);
    intervalSec = 60;
  }
  let lastSig: string | undefined;
  let polling = false;

  const poll = async (): Promise<void> => {
    if (polling) return;
    polling = true;
    try {
      const { result, signature } = await runWatchCycle(opts, st, lastSig);
      lastSig = signature;
      if (result.txId && result.done > 0) {
        log(
          `[${new Date().toLocaleTimeString()}] Remote auto-organized ${result.done} ops (${result.txId}) · undo: tidyfs undo ${result.txId}`,
        );
      }
    } catch (err) {
      log(`[${new Date().toLocaleTimeString()}] Remote poll error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      polling = false;
    }
  };

  log(`Watching remote ${opts.target} (${st.id}) via low-frequency polling every ${intervalSec}s. Press Ctrl+C to stop.`);
  void poll();
  const interval = setInterval(() => {
    void poll();
  }, intervalSec * 1000);

  return {
    stop: async () => {
      clearInterval(interval);
      await st.close?.();
    },
  };
}
