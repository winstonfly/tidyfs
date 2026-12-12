import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { OpRecord, TidyDB } from '../db/sqlite.js';
import { normalizeNodeId, TRASH_DIR_NAME } from '../store/local.js';
import type { Store } from '../store/store.js';
import {
  REF_PREFIX,
  type MkdirInverse,
  type MkdirPayload,
  type MoveInverse,
  type MovePayload,
  type PutInverse,
  type PutPayload,
  type RenameInverse,
  type RenamePayload,
  type TrashInverse,
  type TrashPayload,
} from './types.js';

export interface OpProgressEvent {
  phase: 'apply' | 'undo';
  index: number; // 1-based
  total: number;
  op: OpRecord;
  state: 'running' | 'done' | 'skipped' | 'failed' | 'reverted';
  durationMs?: number;
  error?: string;
}

export interface ApplyOptions {
  minConfidence?: number;
  resume?: boolean;
  excludedOpIds?: Set<string>;
  onProgress?: (event: OpProgressEvent) => void;
}

export interface UndoOptions {
  onProgress?: (event: OpProgressEvent) => void;
}

export interface ApplySummary {
  txId: string;
  done: number;
  skipped: number;
  failed: number;
}

export interface UndoSummary {
  txId: string;
  reverted: number;
}

function resolveRef(id: string, refs: Map<string, string>): string {
  if (!id.startsWith(REF_PREFIX)) return id;
  const resolved = refs.get(id);
  if (!resolved) {
    throw new Error(`Missing resolved node ID for ${id}`);
  }
  return resolved;
}

export class Executor {
  constructor(
    private db: TidyDB,
    private store: Store,
  ) {}

  async apply(txId: string, opts: ApplyOptions = {}): Promise<ApplySummary> {
    const plan = this.db.getPlan(txId);
    if (!plan) throw new Error(`Plan not found: ${txId}`);
    if (plan.status === 'applied' && !opts.resume) {
      throw new Error(`Plan ${txId} is already applied`);
    }
    if (plan.status === 'reverted') {
      throw new Error(`Plan ${txId} was already reverted; create a new plan instead`);
    }

    const ops = this.db.getOps(txId);
    this.db.updatePlanStatus(txId, 'applying');

    const refs = new Map<string, string>();
    const summary: ApplySummary = { txId, done: 0, skipped: 0, failed: 0 };
    const minConf = opts.minConfidence ?? 0;
    const excluded = opts.excludedOpIds;
    const total = ops.length;

    for (let idx = 0; idx < ops.length; idx++) {
      const op = ops[idx];
      const seqNum = idx + 1;

      if (op.status === 'done') {
        if (op.kind === 'mkdir' && op.inverseJson) {
          const inv = JSON.parse(op.inverseJson) as MkdirInverse;
          if (inv.createdNodeId) refs.set(REF_PREFIX + op.opId, inv.createdNodeId);
        }
        summary.done++;
        opts.onProgress?.({ phase: 'apply', index: seqNum, total, op, state: 'done', durationMs: 0 });
        continue;
      }

      if (excluded?.has(op.opId) && op.kind !== 'mkdir') {
        this.db.updateOpResult(op.opId, 'skipped', '', 'deselected by user');
        summary.skipped++;
        opts.onProgress?.({ phase: 'apply', index: seqNum, total, op, state: 'skipped' });
        continue;
      }

      if (minConf > 0 && op.confidence < minConf && op.kind !== 'mkdir') {
        this.db.updateOpResult(op.opId, 'skipped', '', `below min confidence ${minConf}`);
        summary.skipped++;
        opts.onProgress?.({ phase: 'apply', index: seqNum, total, op, state: 'skipped' });
        continue;
      }

      opts.onProgress?.({ phase: 'apply', index: seqNum, total, op, state: 'running' });
      const t0 = Date.now();
      try {
        const invJson = await this.execOne(txId, op, refs);
        const durationMs = Date.now() - t0;
        this.db.updateOpResult(op.opId, 'done', invJson, '');
        summary.done++;
        opts.onProgress?.({ phase: 'apply', index: seqNum, total, op, state: 'done', durationMs });
      } catch (err) {
        const durationMs = Date.now() - t0;
        const msg = err instanceof Error ? err.message : String(err);
        this.db.updateOpResult(op.opId, 'failed', '', msg);
        this.db.updatePlanStatus(txId, 'failed');
        summary.failed++;
        opts.onProgress?.({ phase: 'apply', index: seqNum, total, op, state: 'failed', durationMs, error: msg });
        throw new Error(`op ${op.opId} (${op.kind}) failed: ${msg}`);
      }
    }

    this.db.updatePlanStatus(txId, 'applied', new Date().toISOString());
    return summary;
  }

  private async execOne(txId: string, op: OpRecord, refs: Map<string, string>): Promise<string> {
    switch (op.kind) {
      case 'mkdir': {
        const p = JSON.parse(op.payloadJson) as MkdirPayload;
        const parentId = resolveRef(p.parentId, refs);
        const { nodeId, existed } = await this.store.mkdir(parentId, p.name);
        refs.set(REF_PREFIX + op.opId, nodeId);
        const inv: MkdirInverse = { createdNodeId: nodeId, existed };
        return JSON.stringify(inv);
      }
      case 'move': {
        const p = JSON.parse(op.payloadJson) as MovePayload;
        const dstParentId = resolveRef(p.dstParentId, refs);
        const newNodeId = await this.store.move(p.nodeId, dstParentId, p.newName);
        const inv: MoveInverse = {
          newNodeId,
          oldParentId: p.oldParentId,
          oldName: p.oldName,
        };
        return JSON.stringify(inv);
      }
      case 'rename': {
        const p = JSON.parse(op.payloadJson) as RenamePayload;
        const newNodeId = await this.store.rename(p.nodeId, p.newName);
        const inv: RenameInverse = { newNodeId, oldName: p.oldName };
        return JSON.stringify(inv);
      }
      case 'put': {
        const p = JSON.parse(op.payloadJson) as PutPayload;
        const parentId = resolveRef(p.parentId, refs);
        const createdNodeId = await this.store.put(parentId, p.name, p.content);
        const inv: PutInverse = { createdNodeId };
        return JSON.stringify(inv);
      }
      case 'trash': {
        const p = JSON.parse(op.payloadJson) as TrashPayload;
        const relParent = path.posix.dirname(normalizeNodeId(p.srcPath)).replace(/^\/+/, '');
        const segments = [TRASH_DIR_NAME, txId];
        if (relParent && relParent !== '.') {
          segments.push(...relParent.split('/').filter(Boolean));
        }

        let curParent = '/';
        const createdDirs: string[] = [];
        for (const seg of segments) {
          const { nodeId, existed } = await this.store.mkdir(curParent, seg);
          if (!existed) createdDirs.push(nodeId);
          curParent = nodeId;
        }

        const trashedNodeId = await this.store.move(p.nodeId, curParent, p.oldName);
        const inv: TrashInverse = {
          trashedNodeId,
          oldParentId: p.oldParentId,
          oldName: p.oldName,
          createdDirs,
        };
        return JSON.stringify(inv);
      }
    }
  }

  async undo(txId: string, opts: UndoOptions = {}): Promise<UndoSummary> {
    const plan = this.db.getPlan(txId);
    if (!plan) throw new Error(`Plan not found: ${txId}`);
    if (plan.status === 'reverted') throw new Error(`Plan ${txId} is already reverted`);
    if (plan.status === 'draft') throw new Error(`Plan ${txId} was never applied`);

    const ops = this.db.getOps(txId);
    const doneOps = ops.filter((o) => o.status === 'done');
    const total = doneOps.length;
    let reverted = 0;

    for (let i = ops.length - 1; i >= 0; i--) {
      const op = ops[i];
      if (op.status !== 'done') continue;
      const stepIdx = reverted + 1;
      opts.onProgress?.({ phase: 'undo', index: stepIdx, total, op, state: 'running' });
      const t0 = Date.now();
      await this.undoOne(op);
      const durationMs = Date.now() - t0;
      this.db.updateOpResult(op.opId, 'reverted', '', '');
      reverted++;
      opts.onProgress?.({ phase: 'undo', index: stepIdx, total, op, state: 'reverted', durationMs });
    }

    this.db.updatePlanStatus(txId, 'reverted');
    return { txId, reverted };
  }

  private async undoOne(op: OpRecord): Promise<void> {
    switch (op.kind) {
      case 'mkdir': {
        const inv = JSON.parse(op.inverseJson) as MkdirInverse;
        if (!inv.existed && inv.createdNodeId) {
          await this.store.remove(inv.createdNodeId);
        }
        break;
      }
      case 'move': {
        const inv = JSON.parse(op.inverseJson) as MoveInverse;
        await this.store.move(inv.newNodeId, inv.oldParentId, inv.oldName);
        break;
      }
      case 'rename': {
        const inv = JSON.parse(op.inverseJson) as RenameInverse;
        await this.store.rename(inv.newNodeId, inv.oldName);
        break;
      }
      case 'put': {
        const inv = JSON.parse(op.inverseJson) as PutInverse;
        if (inv.createdNodeId) {
          await this.store.remove(inv.createdNodeId);
        }
        break;
      }
      case 'trash': {
        const inv = JSON.parse(op.inverseJson) as TrashInverse;
        await this.store.move(inv.trashedNodeId, inv.oldParentId, inv.oldName);
        const dirs = inv.createdDirs ?? [];
        for (let i = dirs.length - 1; i >= 0; i--) {
          await this.store.remove(dirs[i]).catch(() => {});
        }
        break;
      }
    }
  }
}

export async function gcTrash(rootDir: string, olderThanMs = 0): Promise<number> {
  const trashRoot = path.join(path.resolve(rootDir), TRASH_DIR_NAME);
  let entries;
  try {
    entries = await fs.readdir(trashRoot, { withFileTypes: true });
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw err;
  }

  let removed = 0;
  const cutoff = Date.now() - olderThanMs;
  for (const entry of entries) {
    const full = path.join(trashRoot, entry.name);
    const stat = await fs.stat(full).catch(() => null);
    if (!stat) continue;
    if (olderThanMs > 0 && stat.mtimeMs > cutoff) continue;
    await fs.rm(full, { recursive: true, force: true });
    removed++;
  }

  const remaining = await fs.readdir(trashRoot).catch(() => []);
  if (remaining.length === 0) {
    await fs.rmdir(trashRoot).catch(() => {});
  }
  return removed;
}
