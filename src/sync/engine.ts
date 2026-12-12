import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { TidyDB } from '../db/sqlite.js';
import type { MovePayload, PutPayload, RenamePayload } from '../harness/types.js';
import { generatePlan } from '../planner/planner.js';
import type { CompiledRuleSet } from '../planner/rules.js';
import type { TMDBConfig } from '../planner/tmdb.js';
import { hashFileFor115, Store115 } from '../store/cloud115.js';
import { LocalStore, normalizeNodeId } from '../store/local.js';
import type { Store } from '../store/store.js';

export interface SyncProgressEvent {
  index: number;
  total: number;
  srcRel: string;
  dstRel: string;
  status: 'hashing' | 'instant' | 'uploaded' | 'skipped' | 'failed';
  size: number;
  error?: string;
}

export interface SyncOptions {
  concurrency?: number;
  organizePack?: string; // e.g. "media" | "general" to reorganize on-the-fly without mutating source
  ruleSet?: CompiledRuleSet;
  tmdb?: TMDBConfig;
  dryRun?: boolean;
  onProgress?: (ev: SyncProgressEvent) => void;
}

export interface SyncSummary {
  total: number;
  instant: number;
  uploaded: number;
  skipped: number;
  failed: number;
  bytesTransferred: number;
  bytesInstantSaved: number;
}

interface SyncItem {
  srcAbs?: string; // Local file path (undefined for generated artifacts like NFO)
  srcRel: string;
  dstRel: string;
  size: number;
  inlineContent?: string;
}

function makeTaskId(srcUri: string, dstUri: string): string {
  return createHash('sha1').update(`${srcUri}=>${dstUri}`).digest('hex').slice(0, 16);
}

/**
 * High-speed concurrent SyncEngine:
 * - Streams single-pass SHA1 + 128KB pre-hash for 115 rapid upload
 * - Persists transfer state in SQLite sync_tasks for instant resume
 * - Supports --organize to transform messy local folders into clean remote layouts on the fly
 */
export class SyncEngine {
  constructor(
    private db: TidyDB,
    private src: LocalStore,
    private dst: Store,
  ) {}

  async sync(opts: SyncOptions = {}): Promise<SyncSummary> {
    const nodes = await this.src.list({ ignoreTrash: true });
    const items = await this.buildSyncItems(nodes, opts);

    const summary: SyncSummary = {
      total: items.length,
      instant: 0,
      uploaded: 0,
      skipped: 0,
      failed: 0,
      bytesTransferred: 0,
      bytesInstantSaved: 0,
    };

    if (opts.dryRun || items.length === 0) {
      return summary;
    }

    // Cache created destination dirs to avoid redundant Mkdir calls across concurrent workers
    const dirCache = new Map<string, Promise<string>>();
    dirCache.set('/', Promise.resolve('/'));

    const ensureDstDir = (relDir: string): Promise<string> => {
      const norm = normalizeNodeId(relDir);
      const cached = dirCache.get(norm);
      if (cached) return cached;

      const p = (async () => {
        const parent = path.posix.dirname(norm);
        const name = path.posix.basename(norm);
        const parentId = await ensureDstDir(parent);
        const { nodeId } = await this.dst.mkdir(parentId, name);
        return nodeId;
      })();
      dirCache.set(norm, p);
      return p;
    };

    const concurrency = Math.max(1, opts.concurrency ?? 4);
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (true) {
        const myIdx = cursor++;
        if (myIdx >= items.length) return;
        const item = items[myIdx];
        const taskId = makeTaskId(`${this.src.id}${item.srcRel}`, `${this.dst.id}${item.dstRel}`);

        const existingTask = this.db.getSyncTask(taskId);
        if (existingTask && (existingTask.status === 'done' || existingTask.status === 'instant')) {
          summary.skipped++;
          opts.onProgress?.({
            index: myIdx + 1,
            total: items.length,
            srcRel: item.srcRel,
            dstRel: item.dstRel,
            status: 'skipped',
            size: item.size,
          });
          continue;
        }

        try {
          const dstDir = path.posix.dirname(item.dstRel);
          const dstName = path.posix.basename(item.dstRel);
          const dstParentId = await ensureDstDir(dstDir);

          // Generated inline artifact (e.g. .nfo)
          if (item.inlineContent !== undefined) {
            await this.dst.put(dstParentId, dstName, item.inlineContent);
            this.db.upsertSyncTask({
              taskId,
              srcUri: `${this.src.id}${item.srcRel}`,
              dstUri: `${this.dst.id}${item.dstRel}`,
              size: item.size,
              sha1: '',
              preSha1: '',
              uploadedParts: '',
              status: 'done',
              updatedAt: new Date().toISOString(),
            });
            summary.uploaded++;
            summary.bytesTransferred += item.size;
            opts.onProgress?.({
              index: myIdx + 1,
              total: items.length,
              srcRel: item.srcRel,
              dstRel: item.dstRel,
              status: 'uploaded',
              size: item.size,
            });
            continue;
          }

          const srcAbs = item.srcAbs!;
          opts.onProgress?.({
            index: myIdx + 1,
            total: items.length,
            srcRel: item.srcRel,
            dstRel: item.dstRel,
            status: 'hashing',
            size: item.size,
          });

          const hashes = await hashFileFor115(srcAbs);

          // 115 rapid upload fast path
          if (this.dst instanceof Store115) {
            const rapid = await this.dst.rapidUpload(dstParentId, dstName, hashes.size, hashes.sha1, hashes.preSha1);
            if (rapid.instant) {
              this.db.upsertSyncTask({
                taskId,
                srcUri: `${this.src.id}${item.srcRel}`,
                dstUri: `${this.dst.id}${item.dstRel}`,
                size: hashes.size,
                sha1: hashes.sha1,
                preSha1: hashes.preSha1,
                uploadedParts: '',
                status: 'instant',
                updatedAt: new Date().toISOString(),
              });
              summary.instant++;
              summary.bytesInstantSaved += hashes.size;
              opts.onProgress?.({
                index: myIdx + 1,
                total: items.length,
                srcRel: item.srcRel,
                dstRel: item.dstRel,
                status: 'instant',
                size: hashes.size,
              });
              continue;
            }
          }

          // Standard transfer via Store.put
          const buf = await fs.readFile(srcAbs);
          await this.dst.put(dstParentId, dstName, buf);
          this.db.upsertSyncTask({
            taskId,
            srcUri: `${this.src.id}${item.srcRel}`,
            dstUri: `${this.dst.id}${item.dstRel}`,
            size: hashes.size,
            sha1: hashes.sha1,
            preSha1: hashes.preSha1,
            uploadedParts: '',
            status: 'done',
            updatedAt: new Date().toISOString(),
          });
          summary.uploaded++;
          summary.bytesTransferred += hashes.size;
          opts.onProgress?.({
            index: myIdx + 1,
            total: items.length,
            srcRel: item.srcRel,
            dstRel: item.dstRel,
            status: 'uploaded',
            size: hashes.size,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.db.upsertSyncTask({
            taskId,
            srcUri: `${this.src.id}${item.srcRel}`,
            dstUri: `${this.dst.id}${item.dstRel}`,
            size: item.size,
            sha1: '',
            preSha1: '',
            uploadedParts: '',
            status: 'failed',
            updatedAt: new Date().toISOString(),
          });
          summary.failed++;
          opts.onProgress?.({
            index: myIdx + 1,
            total: items.length,
            srcRel: item.srcRel,
            dstRel: item.dstRel,
            status: 'failed',
            size: item.size,
            error: msg,
          });
        }
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
    return summary;
  }

  private async buildSyncItems(nodes: Awaited<ReturnType<LocalStore['list']>>, opts: SyncOptions): Promise<SyncItem[]> {
    const dstOverride = new Map<string, string>();
    const skippedSrc = new Set<string>();
    const generatedItems: SyncItem[] = [];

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
        nodes,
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
          // Do not upload duplicates marked for trash!
          skippedSrc.add(normalizeNodeId(p.srcPath));
        } else if (op.kind === 'put') {
          const p = JSON.parse(op.payloadJson) as PutPayload;
          generatedItems.push({
            srcRel: p.dstPath,
            dstRel: normalizeNodeId(p.dstPath),
            size: Buffer.byteLength(p.content, 'utf8'),
            inlineContent: p.content,
          });
        }
      }
    }

    const items: SyncItem[] = [];
    for (const n of nodes) {
      if (n.isDir) continue;
      const norm = normalizeNodeId(n.relPath);
      if (skippedSrc.has(norm)) continue;
      items.push({
        srcAbs: path.join(this.src.root, norm.replace(/^\/+/, '')),
        srcRel: norm,
        dstRel: dstOverride.get(norm) ?? norm,
        size: n.size,
      });
    }
    return [...items, ...generatedItems];
  }
}
