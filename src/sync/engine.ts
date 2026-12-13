import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Transform } from 'node:stream';
import type { BisyncStateRecord, TidyDB } from '../db/sqlite.js';
import type { MovePayload, PutPayload, RenamePayload } from '../harness/types.js';
import { generatePlan } from '../planner/planner.js';
import type { CompiledRuleSet } from '../planner/rules.js';
import type { TMDBConfig } from '../planner/tmdb.js';
import { hashFileFor115, Store115 } from '../store/cloud115.js';
import { hashFileSha1, LocalStore, normalizeNodeId, TRASH_DIR_NAME } from '../store/local.js';
import type { FileNode, Store } from '../store/store.js';

export type SyncMode = 'copy' | 'mirror' | 'bisync';

export type SyncActionKind =
  | 'copy_a_to_b'
  | 'update_a_to_b'
  | 'copy_b_to_a'
  | 'update_b_to_a'
  | 'trash_b'
  | 'trash_a'
  | 'conflict'
  | 'skip';

export interface SyncAction {
  kind: SyncActionKind;
  relPath: string; // canonical relative path (for bisync) or dstRel (for copy/mirror)
  srcRel: string;
  dstRel: string;
  size: number;
  nodeA?: FileNode;
  nodeB?: FileNode;
  inlineContent?: string;
  reason: string;
}

export interface SyncPlan {
  mode: SyncMode;
  pairId: string;
  srcId: string;
  dstId: string;
  actions: SyncAction[];
  warnings: string[];
  abortedByCircuitBreaker?: string;
}

export interface SyncProgressEvent {
  index: number;
  total: number;
  srcRel: string;
  dstRel: string;
  action: SyncActionKind;
  status: 'hashing' | 'instant' | 'uploaded' | 'copied' | 'trashed' | 'conflict' | 'skipped' | 'failed';
  size: number;
  error?: string;
}

export interface SyncOptions {
  mode?: SyncMode; // default: 'copy'
  force?: boolean; // bypass >50% mass-delete circuit breaker
  concurrency?: number;
  organizePack?: string; // e.g. "media" | "general" to reorganize on-the-fly without mutating source
  ruleSet?: CompiledRuleSet;
  tmdb?: TMDBConfig;
  dryRun?: boolean;
  onProgress?: (ev: SyncProgressEvent) => void;
}

export interface SyncSummary {
  mode: SyncMode;
  total: number;
  instant: number;
  uploaded: number; // total files transferred (A->B and B->A)
  trashed: number;
  conflicts: number;
  skipped: number;
  failed: number;
  bytesTransferred: number;
  bytesInstantSaved: number;
}

function makeTaskId(srcUri: string, dstUri: string): string {
  return createHash('sha1').update(`${srcUri}=>${dstUri}`).digest('hex').slice(0, 16);
}

export function makePairId(aId: string, bId: string): string {
  return createHash('sha1').update(`${aId}<->${bId}`).digest('hex').slice(0, 16);
}

function sha1Hex(buf: Buffer | string): string {
  return createHash('sha1').update(buf).digest('hex');
}

function buildConflictName(relPath: string, side: 'A' | 'B'): string {
  const ext = path.posix.extname(relPath);
  const base = ext ? relPath.slice(0, -ext.length) : relPath;
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  return `${base}.conflict-${side}-${ts}${ext}`;
}

function nodesEquivalent(a: FileNode, b: FileNode): boolean {
  if (a.size !== b.size) return false;
  if (a.sha1 && b.sha1) return a.sha1.toLowerCase() === b.sha1.toLowerCase();
  return true;
}

function nodeChangedSince(node: FileNode, prevSize: number, prevMtime: string, prevHash: string): boolean {
  if (node.size !== prevSize) return true;
  if (node.sha1 && prevHash) {
    return node.sha1.toLowerCase() !== prevHash.toLowerCase();
  }
  return node.modTime !== prevMtime;
}

async function readNodeBytes(store: Store, node: FileNode): Promise<Buffer> {
  if (store.read) {
    return store.read(node.nodeId);
  }
  if (store instanceof LocalStore) {
    const abs = path.join(store.root, normalizeNodeId(node.relPath).replace(/^\/+/, ''));
    return fs.readFile(abs);
  }
  throw new Error(`Store ${store.id} does not support reading file content (read() not implemented)`);
}

async function writeNodeBytes(
  store: Store,
  parentId: string,
  name: string,
  data: Buffer | string,
): Promise<string> {
  if (store.putOverwrite) {
    return store.putOverwrite(parentId, name, data);
  }
  return store.put(parentId, name, data);
}

/**
 * Constant-memory file transfer between ANY two Stores:
 * 1. Local -> Local: OS-level copyFile (instant APFS clonefile / Linux copy_file_range)
 * 2. Streaming: src.openReadStream() -> single-pass SHA1 Transform -> dst.putStream() (<32MB RAM even for 100GB ISO)
 * 3. Fallback: Buffer read/write for custom stores without streaming support
 */
async function transferNode(
  srcStore: Store,
  srcNode: FileNode,
  dstStore: Store,
  dstParentId: string,
  dstName: string,
  needHash: boolean,
): Promise<{ size: number; sha1: string }> {
  // Fast path 1: Local -> Local OS-level copy (zero RAM buffering)
  if (srcStore instanceof LocalStore && dstStore instanceof LocalStore) {
    const srcAbs = path.join(srcStore.root, normalizeNodeId(srcNode.relPath).replace(/^\/+/, ''));
    await dstStore.copyFromLocal(srcAbs, dstParentId, dstName);
    const sha1 = srcNode.sha1 || (needHash ? await hashFileSha1(srcAbs) : '');
    return { size: srcNode.size, sha1 };
  }

  // Fast path 2: Constant-memory streaming pipeline with single-pass SHA1
  if (srcStore.openReadStream && dstStore.putStream) {
    const rawStream = await srcStore.openReadStream(srcNode.nodeId);
    let bytes = 0;
    const hasher = needHash && !srcNode.sha1 ? createHash('sha1') : null;
    const tap = new Transform({
      transform(chunk, _enc, cb) {
        bytes += chunk.length;
        hasher?.update(chunk);
        cb(null, chunk);
      },
    });
    rawStream.on('error', (err) => tap.destroy(err));
    const piped = rawStream.pipe(tap);
    await dstStore.putStream(dstParentId, dstName, piped, srcNode.size);
    return {
      size: bytes || srcNode.size,
      sha1: srcNode.sha1 || (hasher ? hasher.digest('hex') : ''),
    };
  }

  // Fallback: Buffer transfer
  const buf = await readNodeBytes(srcStore, srcNode);
  const sha1 = srcNode.sha1 || (needHash ? sha1Hex(buf) : '');
  await writeNodeBytes(dstStore, dstParentId, dstName, buf);
  return { size: buf.length, sha1 };
}

/**
 * Universal, reversible SyncEngine (v0.2.0):
 * - Works across ANY Store pair (Local <-> Local, Local <-> WebDAV/S3/115, Remote A <-> Remote B)
 * - Modes:
 *   - `copy`: incremental additive A -> B (default, never deletes)
 *   - `mirror`: exact A -> B mirror; extra files on B are safely moved to `.tidyfs_trash`
 *   - `bisync`: 3-way bidirectional A <-> B using SQLite `bisync_state`, with conflict preservation
 * - Supports `--organize` on-the-fly layout transformation without mutating source
 * - Includes >50% mass-delete circuit breaker (override with `--force`)
 */
export class SyncEngine {
  constructor(
    private db: TidyDB,
    private src: Store,
    private dst: Store,
  ) {}

  async plan(opts: SyncOptions = {}): Promise<SyncPlan> {
    const mode: SyncMode = opts.mode ?? 'copy';
    const pairId = makePairId(this.src.id, this.dst.id);
    const warnings: string[] = [];

    if (mode === 'bisync' && (opts.organizePack || opts.ruleSet)) {
      warnings.push('bisync ignores --organize/--rules to keep symmetric paths between A and B.');
    }

    const computeSha1 = mode === 'bisync';
    const [srcNodes, dstNodes] = await Promise.all([
      this.src.list({ ignoreTrash: true, computeSha1 }),
      this.dst.list({ ignoreTrash: true, computeSha1 }),
    ]);

    const actions: SyncAction[] =
      mode === 'bisync'
        ? this.planBisync(pairId, srcNodes, dstNodes, warnings)
        : await this.planOneWay(mode, srcNodes, dstNodes, opts);

    // Mass-deletion circuit breaker: protect against unmounted drive or accidental empty source
    const trashCount = actions.filter((a) => a.kind === 'trash_a' || a.kind === 'trash_b').length;
    const dstFileCount = dstNodes.filter((n) => !n.isDir).length;
    const srcFileCount = srcNodes.filter((n) => !n.isDir).length;
    const baselineCount = mode === 'bisync' ? Math.max(srcFileCount, dstFileCount) : dstFileCount;
    let abortedByCircuitBreaker: string | undefined;

    if (!opts.force && trashCount > 0 && baselineCount >= 2 && trashCount / baselineCount > 0.5) {
      abortedByCircuitBreaker =
        `Safety circuit breaker tripped: plan would trash ${trashCount}/${baselineCount} files (>50%). ` +
        `Check if a drive is unmounted, or re-run with --force to proceed.`;
      warnings.push(abortedByCircuitBreaker);
    }

    return {
      mode,
      pairId,
      srcId: this.src.id,
      dstId: this.dst.id,
      actions,
      warnings,
      abortedByCircuitBreaker,
    };
  }

  private async planOneWay(
    mode: 'copy' | 'mirror',
    srcNodes: FileNode[],
    dstNodes: FileNode[],
    opts: SyncOptions,
  ): Promise<SyncAction[]> {
    const dstOverride = new Map<string, string>();
    const skippedSrc = new Set<string>();
    const generated: { dstRel: string; content: string }[] = [];

    if (opts.organizePack || opts.ruleSet) {
      const planRes = await generatePlan(
        {
          storeId: this.src.id,
          rootPath: this.src.root,
          pack: opts.organizePack,
          prompt: '',
          generateNfo: true,
          ruleSet: opts.ruleSet,
          tmdb: opts.tmdb,
        },
        srcNodes,
      );

      for (const op of planRes.ops) {
        if (op.kind === 'move') {
          const p = JSON.parse(op.payloadJson) as MovePayload;
          dstOverride.set(normalizeNodeId(p.srcPath), normalizeNodeId(p.dstPath));
        } else if (op.kind === 'rename') {
          const p = JSON.parse(op.payloadJson) as RenamePayload;
          dstOverride.set(normalizeNodeId(p.srcPath), normalizeNodeId(p.dstPath));
        } else if (op.kind === 'trash') {
          const p = JSON.parse(op.payloadJson) as { srcPath: string };
          skippedSrc.add(normalizeNodeId(p.srcPath));
        } else if (op.kind === 'put') {
          const p = JSON.parse(op.payloadJson) as PutPayload;
          generated.push({ dstRel: normalizeNodeId(p.dstPath), content: p.content });
        }
      }
    }

    const dstFileMap = new Map<string, FileNode>();
    for (const n of dstNodes) {
      if (!n.isDir) dstFileMap.set(normalizeNodeId(n.relPath), n);
    }

    const actions: SyncAction[] = [];
    const expectedDstPaths = new Set<string>();

    for (const n of srcNodes) {
      if (n.isDir) continue;
      const srcRel = normalizeNodeId(n.relPath);
      if (skippedSrc.has(srcRel)) continue;
      const dstRel = dstOverride.get(srcRel) ?? srcRel;
      expectedDstPaths.add(dstRel);

      const existingDst = dstFileMap.get(dstRel);
      const taskId = makeTaskId(`${this.src.id}${srcRel}`, `${this.dst.id}${dstRel}`);
      const existingTask = this.db.getSyncTask(taskId);

      if (!existingDst) {
        // If dst is 115 or remote where task was already completed and size matches, skip
        if (existingTask && (existingTask.status === 'done' || existingTask.status === 'instant') && existingTask.size === n.size && this.dst instanceof Store115) {
          actions.push({
            kind: 'skip',
            relPath: dstRel,
            srcRel,
            dstRel,
            size: n.size,
            nodeA: n,
            reason: 'Already synced in journal',
          });
        } else {
          actions.push({
            kind: 'copy_a_to_b',
            relPath: dstRel,
            srcRel,
            dstRel,
            size: n.size,
            nodeA: n,
            reason: 'New file on source',
          });
        }
      } else if (!nodesEquivalent(n, existingDst) || (n.modTime > existingDst.modTime && n.size !== existingDst.size)) {
        actions.push({
          kind: 'update_a_to_b',
          relPath: dstRel,
          srcRel,
          dstRel,
          size: n.size,
          nodeA: n,
          nodeB: existingDst,
          reason: 'Source differs from destination',
        });
      } else {
        actions.push({
          kind: 'skip',
          relPath: dstRel,
          srcRel,
          dstRel,
          size: n.size,
          nodeA: n,
          nodeB: existingDst,
          reason: 'Up to date',
        });
      }
    }

    for (const gen of generated) {
      expectedDstPaths.add(gen.dstRel);
      const size = Buffer.byteLength(gen.content, 'utf8');
      const existingDst = dstFileMap.get(gen.dstRel);
      if (existingDst && existingDst.size === size) {
        actions.push({
          kind: 'skip',
          relPath: gen.dstRel,
          srcRel: gen.dstRel,
          dstRel: gen.dstRel,
          size,
          nodeB: existingDst,
          inlineContent: gen.content,
          reason: 'Generated artifact up to date',
        });
      } else {
        actions.push({
          kind: existingDst ? 'update_a_to_b' : 'copy_a_to_b',
          relPath: gen.dstRel,
          srcRel: gen.dstRel,
          dstRel: gen.dstRel,
          size,
          nodeB: existingDst,
          inlineContent: gen.content,
          reason: 'Generated sidecar artifact',
        });
      }
    }

    if (mode === 'mirror') {
      for (const [dstRel, nodeB] of dstFileMap) {
        if (!expectedDstPaths.has(dstRel)) {
          actions.push({
            kind: 'trash_b',
            relPath: dstRel,
            srcRel: dstRel,
            dstRel,
            size: nodeB.size,
            nodeB,
            reason: 'Extra file on destination (mirror -> trash)',
          });
        }
      }
    }

    return actions;
  }

  private planBisync(
    pairId: string,
    srcNodes: FileNode[],
    dstNodes: FileNode[],
    warnings: string[],
  ): SyncAction[] {
    const aMap = new Map<string, FileNode>();
    for (const n of srcNodes) {
      if (!n.isDir) aMap.set(normalizeNodeId(n.relPath), n);
    }
    const bMap = new Map<string, FileNode>();
    for (const n of dstNodes) {
      if (!n.isDir) bMap.set(normalizeNodeId(n.relPath), n);
    }
    const lastMap = this.db.listBisyncState(pairId);
    const isBootstrap = lastMap.size === 0;
    if (isBootstrap && aMap.size > 0 && bMap.size > 0) {
      warnings.push('Initial bisync bootstrap: merging A and B safely without deleting any files.');
    }

    const allPaths = new Set<string>([...aMap.keys(), ...bMap.keys(), ...lastMap.keys()]);
    const sortedPaths = [...allPaths].sort();
    const actions: SyncAction[] = [];

    for (const relPath of sortedPaths) {
      const a = aMap.get(relPath);
      const b = bMap.get(relPath);
      const last = lastMap.get(relPath);

      if (!last) {
        // Not in previous snapshot
        if (a && !b) {
          actions.push({ kind: 'copy_a_to_b', relPath, srcRel: relPath, dstRel: relPath, size: a.size, nodeA: a, reason: 'New on A' });
        } else if (!a && b) {
          actions.push({ kind: 'copy_b_to_a', relPath, srcRel: relPath, dstRel: relPath, size: b.size, nodeB: b, reason: 'New on B' });
        } else if (a && b) {
          if (nodesEquivalent(a, b)) {
            actions.push({ kind: 'skip', relPath, srcRel: relPath, dstRel: relPath, size: a.size, nodeA: a, nodeB: b, reason: 'Identical on A and B' });
          } else {
            actions.push({ kind: 'conflict', relPath, srcRel: relPath, dstRel: relPath, size: Math.max(a.size, b.size), nodeA: a, nodeB: b, reason: 'Created on both A and B with different content' });
          }
        }
        continue;
      }

      // Present in previous snapshot -> 3-way diff
      if (a && b) {
        const aChanged = nodeChangedSince(a, last.aSize, last.aMtime, last.aHash);
        const bChanged = nodeChangedSince(b, last.bSize, last.bMtime, last.bHash);
        if (!aChanged && !bChanged) {
          actions.push({ kind: 'skip', relPath, srcRel: relPath, dstRel: relPath, size: a.size, nodeA: a, nodeB: b, reason: 'Unchanged' });
        } else if (aChanged && !bChanged) {
          actions.push({ kind: 'update_a_to_b', relPath, srcRel: relPath, dstRel: relPath, size: a.size, nodeA: a, nodeB: b, reason: 'Modified on A' });
        } else if (!aChanged && bChanged) {
          actions.push({ kind: 'update_b_to_a', relPath, srcRel: relPath, dstRel: relPath, size: b.size, nodeA: a, nodeB: b, reason: 'Modified on B' });
        } else if (nodesEquivalent(a, b)) {
          actions.push({ kind: 'skip', relPath, srcRel: relPath, dstRel: relPath, size: a.size, nodeA: a, nodeB: b, reason: 'Both modified identically' });
        } else {
          actions.push({ kind: 'conflict', relPath, srcRel: relPath, dstRel: relPath, size: Math.max(a.size, b.size), nodeA: a, nodeB: b, reason: 'Modified on both A and B' });
        }
      } else if (!a && b) {
        const bChanged = nodeChangedSince(b, last.bSize, last.bMtime, last.bHash);
        if (bChanged) {
          actions.push({ kind: 'copy_b_to_a', relPath, srcRel: relPath, dstRel: relPath, size: b.size, nodeB: b, reason: 'Deleted on A, but modified on B (preserving edit)' });
        } else {
          actions.push({ kind: 'trash_b', relPath, srcRel: relPath, dstRel: relPath, size: b.size, nodeB: b, reason: 'Deleted on A (moving B to trash)' });
        }
      } else if (a && !b) {
        const aChanged = nodeChangedSince(a, last.aSize, last.aMtime, last.aHash);
        if (aChanged) {
          actions.push({ kind: 'copy_a_to_b', relPath, srcRel: relPath, dstRel: relPath, size: a.size, nodeA: a, reason: 'Deleted on B, but modified on A (preserving edit)' });
        } else {
          actions.push({ kind: 'trash_a', relPath, srcRel: relPath, dstRel: relPath, size: a.size, nodeA: a, reason: 'Deleted on B (moving A to trash)' });
        }
      } else {
        // Deleted on both sides -> clean up state record on execute
        actions.push({ kind: 'skip', relPath, srcRel: relPath, dstRel: relPath, size: 0, reason: 'Deleted on both A and B' });
      }
    }

    return actions;
  }

  async execute(syncPlan: SyncPlan, opts: SyncOptions = {}): Promise<SyncSummary> {
    if (syncPlan.abortedByCircuitBreaker && !opts.force) {
      throw new Error(syncPlan.abortedByCircuitBreaker);
    }

    const summary: SyncSummary = {
      mode: syncPlan.mode,
      total: syncPlan.actions.length,
      instant: 0,
      uploaded: 0,
      trashed: 0,
      conflicts: 0,
      skipped: 0,
      failed: 0,
      bytesTransferred: 0,
      bytesInstantSaved: 0,
    };

    if (opts.dryRun || syncPlan.actions.length === 0) {
      return summary;
    }

    const makeDirEnsurer = (store: Store): ((relDir: string) => Promise<string>) => {
      const cache = new Map<string, Promise<string>>();
      cache.set('/', Promise.resolve('/'));
      const ensure = (relDir: string): Promise<string> => {
        const norm = normalizeNodeId(relDir);
        const cached = cache.get(norm);
        if (cached) return cached;
        const p = (async () => {
          const parent = path.posix.dirname(norm);
          const name = path.posix.basename(norm);
          const parentId = await ensure(parent);
          const { nodeId } = await store.mkdir(parentId, name);
          return nodeId;
        })();
        cache.set(norm, p);
        return p;
      };
      return ensure;
    };

    const ensureSrcDir = makeDirEnsurer(this.src);
    const ensureDstDir = makeDirEnsurer(this.dst);

    const safeTrash = async (
      store: Store,
      ensureDir: (relDir: string) => Promise<string>,
      node: FileNode,
    ): Promise<void> => {
      const trashParent = await ensureDir(`/${TRASH_DIR_NAME}`);
      const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const safeName = `${ts}_${node.name}`;
      await store.move(node.nodeId, trashParent, safeName);
    };

    const recordBisync = (relPath: string, size: number, hash: string, aMtime: string, bMtime: string): void => {
      if (syncPlan.mode !== 'bisync') return;
      const rec: BisyncStateRecord = {
        pairId: syncPlan.pairId,
        relPath,
        aSize: size,
        aMtime,
        aHash: hash,
        bSize: size,
        bMtime,
        bHash: hash,
        syncedAt: new Date().toISOString(),
      };
      this.db.upsertBisyncState(rec);
    };

    const concurrency = Math.max(1, opts.concurrency ?? 4);
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (true) {
        const myIdx = cursor++;
        if (myIdx >= syncPlan.actions.length) return;
        const action = syncPlan.actions[myIdx];
        const emit = (status: SyncProgressEvent['status'], size = action.size, error?: string): void => {
          opts.onProgress?.({
            index: myIdx + 1,
            total: syncPlan.actions.length,
            srcRel: action.srcRel,
            dstRel: action.dstRel,
            action: action.kind,
            status,
            size,
            error,
          });
        };

        try {
          if (action.kind === 'skip') {
            if (syncPlan.mode === 'bisync') {
              if (action.nodeA && action.nodeB) {
                recordBisync(
                  action.relPath,
                  action.nodeA.size,
                  action.nodeA.sha1 || action.nodeB.sha1,
                  action.nodeA.modTime,
                  action.nodeB.modTime,
                );
              } else if (!action.nodeA && !action.nodeB) {
                this.db.deleteBisyncState(syncPlan.pairId, action.relPath);
              }
            }
            summary.skipped++;
            emit('skipped');
            continue;
          }

          if (action.kind === 'copy_a_to_b' || action.kind === 'update_a_to_b') {
            const dstDir = path.posix.dirname(action.dstRel);
            const dstName = path.posix.basename(action.dstRel);
            const dstParentId = await ensureDstDir(dstDir);
            const taskId = makeTaskId(`${this.src.id}${action.srcRel}`, `${this.dst.id}${action.dstRel}`);

            if (action.inlineContent !== undefined) {
              await writeNodeBytes(this.dst, dstParentId, dstName, action.inlineContent);
              const hash = sha1Hex(action.inlineContent);
              this.db.upsertSyncTask({
                taskId,
                srcUri: `${this.src.id}${action.srcRel}`,
                dstUri: `${this.dst.id}${action.dstRel}`,
                size: action.size,
                sha1: hash,
                preSha1: '',
                uploadedParts: '',
                status: 'done',
                updatedAt: new Date().toISOString(),
              });
              summary.uploaded++;
              summary.bytesTransferred += action.size;
              emit('uploaded');
              continue;
            }

            const nodeA = action.nodeA!;
            // 115 rapid upload fast path (Local -> Store115)
            if (this.src instanceof LocalStore && this.dst instanceof Store115) {
              const srcAbs = path.join(this.src.root, normalizeNodeId(nodeA.relPath).replace(/^\/+/, ''));
              emit('hashing');
              const hashes = await hashFileFor115(srcAbs);
              const rapid = await this.dst.rapidUpload(dstParentId, dstName, hashes.size, hashes.sha1, hashes.preSha1);
              if (rapid.instant) {
                this.db.upsertSyncTask({
                  taskId,
                  srcUri: `${this.src.id}${action.srcRel}`,
                  dstUri: `${this.dst.id}${action.dstRel}`,
                  size: hashes.size,
                  sha1: hashes.sha1,
                  preSha1: hashes.preSha1,
                  uploadedParts: '',
                  status: 'instant',
                  updatedAt: new Date().toISOString(),
                });
                summary.instant++;
                summary.bytesInstantSaved += hashes.size;
                emit('instant', hashes.size);
                continue;
              }
            }

            const { size, sha1: hash } = await transferNode(
              this.src,
              nodeA,
              this.dst,
              dstParentId,
              dstName,
              syncPlan.mode === 'bisync',
            );
            const nowIso = new Date().toISOString();
            this.db.upsertSyncTask({
              taskId,
              srcUri: `${this.src.id}${action.srcRel}`,
              dstUri: `${this.dst.id}${action.dstRel}`,
              size,
              sha1: hash,
              preSha1: '',
              uploadedParts: '',
              status: 'done',
              updatedAt: nowIso,
            });
            recordBisync(action.relPath, size, hash, nodeA.modTime, nowIso);
            summary.uploaded++;
            summary.bytesTransferred += size;
            emit('uploaded', size);
            continue;
          }

          if (action.kind === 'copy_b_to_a' || action.kind === 'update_b_to_a') {
            const nodeB = action.nodeB!;
            const srcDir = path.posix.dirname(action.srcRel);
            const srcName = path.posix.basename(action.srcRel);
            const srcParentId = await ensureSrcDir(srcDir);
            const { size, sha1: hash } = await transferNode(
              this.dst,
              nodeB,
              this.src,
              srcParentId,
              srcName,
              syncPlan.mode === 'bisync',
            );
            const nowIso = new Date().toISOString();
            recordBisync(action.relPath, size, hash, nowIso, nodeB.modTime);
            summary.uploaded++;
            summary.bytesTransferred += size;
            emit('copied', size);
            continue;
          }

          if (action.kind === 'trash_b') {
            await safeTrash(this.dst, ensureDstDir, action.nodeB!);
            if (syncPlan.mode === 'bisync') {
              this.db.deleteBisyncState(syncPlan.pairId, action.relPath);
            }
            summary.trashed++;
            emit('trashed');
            continue;
          }

          if (action.kind === 'trash_a') {
            await safeTrash(this.src, ensureSrcDir, action.nodeA!);
            if (syncPlan.mode === 'bisync') {
              this.db.deleteBisyncState(syncPlan.pairId, action.relPath);
            }
            summary.trashed++;
            emit('trashed');
            continue;
          }

          if (action.kind === 'conflict') {
            // Preserve both versions safely using constant-memory streaming without overwriting either side!
            const nodeA = action.nodeA!;
            const nodeB = action.nodeB!;
            const conflictOnA = buildConflictName(action.relPath, 'B');
            const conflictOnB = buildConflictName(action.relPath, 'A');
            const [parentA, parentB] = await Promise.all([
              ensureSrcDir(path.posix.dirname(conflictOnA)),
              ensureDstDir(path.posix.dirname(conflictOnB)),
            ]);
            const [resBtoA, resAtoB] = await Promise.all([
              transferNode(this.dst, nodeB, this.src, parentA, path.posix.basename(conflictOnA), false),
              transferNode(this.src, nodeA, this.dst, parentB, path.posix.basename(conflictOnB), false),
            ]);
            summary.conflicts++;
            summary.bytesTransferred += resBtoA.size + resAtoB.size;
            emit('conflict', resBtoA.size + resAtoB.size);
            continue;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          summary.failed++;
          emit('failed', action.size, msg);
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, syncPlan.actions.length) }, () => worker()));

    // In bisync mode, refresh exact post-sync mtimes so the next run sees clean unchanged state
    if (syncPlan.mode === 'bisync' && summary.failed === 0) {
      const [postA, postB] = await Promise.all([
        this.src.list({ ignoreTrash: true, computeSha1: true }),
        this.dst.list({ ignoreTrash: true, computeSha1: true }),
      ]);
      const postAMap = new Map<string, FileNode>();
      for (const n of postA) if (!n.isDir) postAMap.set(normalizeNodeId(n.relPath), n);
      const postBMap = new Map<string, FileNode>();
      for (const n of postB) if (!n.isDir) postBMap.set(normalizeNodeId(n.relPath), n);
      for (const [relPath, nA] of postAMap) {
        const nB = postBMap.get(relPath);
        if (nB && nodesEquivalent(nA, nB)) {
          recordBisync(relPath, nA.size, nA.sha1 || nB.sha1, nA.modTime, nB.modTime);
        }
      }
    }

    return summary;
  }

  async sync(opts: SyncOptions = {}): Promise<SyncSummary> {
    const syncPlan = await this.plan(opts);
    return this.execute(syncPlan, opts);
  }
}
