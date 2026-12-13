import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FileNode } from '../store/store.js';
import { fuzzyScore } from './fuzzy.js';

export type PlanStatus = 'draft' | 'applying' | 'applied' | 'reverted' | 'failed';
export type OpKind = 'mkdir' | 'move' | 'rename' | 'put' | 'trash';
export type OpStatus = 'pending' | 'done' | 'skipped' | 'failed' | 'reverted';

export interface PlanRecord {
  txId: string;
  storeId: string;
  rootPath: string;
  pack: string;
  prompt: string;
  status: PlanStatus;
  createdAt: string;
  appliedAt?: string;
}

export interface OpRecord {
  opId: string;
  txId: string;
  seq: number;
  kind: OpKind;
  confidence: number;
  reason: string;
  payloadJson: string;
  inverseJson: string;
  status: OpStatus;
  error: string;
}

export interface SearchOptions {
  query?: string; // Space-separated keywords (AND match against name & rel_path)
  storeId?: string; // Optional: restrict to a specific store; omit to search across all indexed dirs
  ext?: string; // Optional: filter by extension (e.g. ".pdf" or "pdf")
  limit?: number;
}

export interface SearchHit extends FileNode {
  rootPath: string; // Derived local/remote root for display
  score?: number; // Fuzzy relevance score (0-100)
}

export interface DuplicateGroup {
  sha1: string;
  size: number;
  files: SearchHit[];
}

export type SyncTaskStatus = 'pending' | 'hashing' | 'uploading' | 'instant' | 'done' | 'failed';

export interface SyncTaskRecord {
  taskId: string;
  srcUri: string;
  dstUri: string;
  size: number;
  sha1: string;
  preSha1: string;
  uploadedParts: string;
  status: SyncTaskStatus;
  updatedAt: string;
}

export interface BisyncStateRecord {
  pairId: string;
  relPath: string;
  aSize: number;
  aMtime: string;
  aHash: string;
  bSize: number;
  bMtime: string;
  bHash: string;
  syncedAt: string;
}
export function defaultDbPath(): string {
  return path.join(homedir(), '.tidyfs', 'tidyfs.db');
}

export class TidyDB {
  private db: DatabaseSync;

  constructor(dbPath: string = defaultDbPath()) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS nodes (
  store_id   TEXT NOT NULL,
  node_id    TEXT NOT NULL,
  parent_id  TEXT NOT NULL,
  rel_path   TEXT NOT NULL,
  name       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  sha1       TEXT NOT NULL DEFAULT '',
  is_dir     INTEGER NOT NULL,
  mod_time   TEXT NOT NULL,
  scanned_at TEXT NOT NULL,
  PRIMARY KEY (store_id, node_id)
);

CREATE INDEX IF NOT EXISTS idx_nodes_store_parent ON nodes(store_id, parent_id);
CREATE INDEX IF NOT EXISTS idx_nodes_store_sha1 ON nodes(store_id, sha1);

CREATE TABLE IF NOT EXISTS plans (
  tx_id      TEXT PRIMARY KEY,
  store_id   TEXT NOT NULL,
  root_path  TEXT NOT NULL,
  pack       TEXT NOT NULL,
  prompt     TEXT NOT NULL,
  status     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  applied_at TEXT
);

CREATE TABLE IF NOT EXISTS ops (
  op_id        TEXT PRIMARY KEY,
  tx_id        TEXT NOT NULL,
  seq          INTEGER NOT NULL,
  kind         TEXT NOT NULL,
  confidence   REAL NOT NULL,
  reason       TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  inverse_json TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL,
  error        TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (tx_id) REFERENCES plans(tx_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_ops_tx_seq ON ops(tx_id, seq);

CREATE TABLE IF NOT EXISTS sync_tasks (
  task_id        TEXT PRIMARY KEY,
  src_uri        TEXT NOT NULL,
  dst_uri        TEXT NOT NULL,
  size           INTEGER NOT NULL,
  sha1           TEXT NOT NULL DEFAULT '',
  pre_sha1       TEXT NOT NULL DEFAULT '',
  uploaded_parts TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bisync_state (
  pair_id    TEXT NOT NULL,
  rel_path   TEXT NOT NULL,
  a_size     INTEGER NOT NULL,
  a_mtime    TEXT NOT NULL,
  a_hash     TEXT NOT NULL DEFAULT '',
  b_size     INTEGER NOT NULL,
  b_mtime    TEXT NOT NULL,
  b_hash     TEXT NOT NULL DEFAULT '',
  synced_at  TEXT NOT NULL,
  PRIMARY KEY (pair_id, rel_path)
);
`);
  }

  replaceStoreNodes(storeId: string, nodes: FileNode[]): void {
    const now = new Date().toISOString();
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM nodes WHERE store_id = ?').run(storeId);
      const stmt = this.db.prepare(`
        INSERT INTO nodes (store_id, node_id, parent_id, rel_path, name, size, sha1, is_dir, mod_time, scanned_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const n of nodes) {
        stmt.run(
          storeId,
          n.nodeId,
          n.parentId,
          n.relPath,
          n.name,
          n.size,
          n.sha1,
          n.isDir ? 1 : 0,
          n.modTime,
          now,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  listNodes(storeId: string): FileNode[] {
    const rows = this.db
      .prepare(
        `SELECT store_id, node_id, parent_id, rel_path, name, size, sha1, is_dir, mod_time
         FROM nodes WHERE store_id = ? ORDER BY rel_path ASC`,
      )
      .all(storeId) as Record<string, unknown>[];

    return rows.map((r) => ({
      storeId: String(r.store_id),
      nodeId: String(r.node_id),
      parentId: String(r.parent_id),
      relPath: String(r.rel_path),
      name: String(r.name),
      size: Number(r.size),
      sha1: String(r.sha1 ?? ''),
      isDir: Number(r.is_dir) === 1,
      modTime: String(r.mod_time),
    }));
  }

  savePlan(plan: PlanRecord, ops: OpRecord[]): void {
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO plans (tx_id, store_id, root_path, pack, prompt, status, created_at, applied_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          plan.txId,
          plan.storeId,
          plan.rootPath,
          plan.pack,
          plan.prompt,
          plan.status,
          plan.createdAt,
          plan.appliedAt ?? null,
        );

      const stmt = this.db.prepare(`
        INSERT INTO ops (op_id, tx_id, seq, kind, confidence, reason, payload_json, inverse_json, status, error)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const op of ops) {
        stmt.run(
          op.opId,
          plan.txId,
          op.seq,
          op.kind,
          op.confidence,
          op.reason,
          op.payloadJson,
          op.inverseJson,
          op.status,
          op.error,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  getPlan(txId: string): PlanRecord | null {
    const r = this.db
      .prepare(
        `SELECT tx_id, store_id, root_path, pack, prompt, status, created_at, applied_at
         FROM plans WHERE tx_id = ?`,
      )
      .get(txId) as Record<string, unknown> | undefined;

    if (!r) return null;
    return {
      txId: String(r.tx_id),
      storeId: String(r.store_id),
      rootPath: String(r.root_path),
      pack: String(r.pack),
      prompt: String(r.prompt),
      status: String(r.status) as PlanStatus,
      createdAt: String(r.created_at),
      appliedAt: r.applied_at ? String(r.applied_at) : undefined,
    };
  }

  listPlans(limit = 20): PlanRecord[] {
    const rows = this.db
      .prepare(
        `SELECT tx_id, store_id, root_path, pack, prompt, status, created_at, applied_at
         FROM plans ORDER BY created_at DESC LIMIT ?`,
      )
      .all(limit) as Record<string, unknown>[];

    return rows.map((r) => ({
      txId: String(r.tx_id),
      storeId: String(r.store_id),
      rootPath: String(r.root_path),
      pack: String(r.pack),
      prompt: String(r.prompt),
      status: String(r.status) as PlanStatus,
      createdAt: String(r.created_at),
      appliedAt: r.applied_at ? String(r.applied_at) : undefined,
    }));
  }

  getOps(txId: string): OpRecord[] {
    const rows = this.db
      .prepare(
        `SELECT op_id, tx_id, seq, kind, confidence, reason, payload_json, inverse_json, status, error
         FROM ops WHERE tx_id = ? ORDER BY seq ASC`,
      )
      .all(txId) as Record<string, unknown>[];

    return rows.map((r) => ({
      opId: String(r.op_id),
      txId: String(r.tx_id),
      seq: Number(r.seq),
      kind: String(r.kind) as OpKind,
      confidence: Number(r.confidence),
      reason: String(r.reason),
      payloadJson: String(r.payload_json),
      inverseJson: String(r.inverse_json ?? ''),
      status: String(r.status) as OpStatus,
      error: String(r.error ?? ''),
    }));
  }

  updatePlanStatus(txId: string, status: PlanStatus, appliedAt?: string): void {
    this.db
      .prepare(
        `UPDATE plans SET status = ?, applied_at = COALESCE(?, applied_at) WHERE tx_id = ?`,
      )
      .run(status, appliedAt ?? null, txId);
  }

  updateOpResult(opId: string, status: OpStatus, inverseJson = '', error = ''): void {
    this.db
      .prepare(
        `UPDATE ops
         SET status = ?,
             inverse_json = CASE WHEN ? != '' THEN ? ELSE inverse_json END,
             error = ?
         WHERE op_id = ?`,
      )
      .run(status, inverseJson, inverseJson, error, opId);
  }

  /**
   * Millisecond-level fuzzy search against the local SQLite Shadow FS index.
   * Supports multi-keyword AND matching, subsequence abbreviations, typo tolerance,
   * extension filtering, and relevance ranking.
   */
  searchNodes(opts: SearchOptions = {}): SearchHit[] {
    const where: string[] = [];
    const params: (string | number)[] = [];

    if (opts.storeId) {
      where.push('store_id = ?');
      params.push(opts.storeId);
    }

    if (opts.ext) {
      where.push('is_dir = 0');
      const cleanExt = opts.ext.trim().toLowerCase();
      const normExt = cleanExt.startsWith('.') ? cleanExt : `.${cleanExt}`;
      where.push('LOWER(name) LIKE ?');
      params.push(`%${normExt}`);
    }

    const limit = opts.limit && opts.limit > 0 ? opts.limit : 50;
    const query = (opts.query ?? '').trim();
    const whereSQL = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

    const rows = this.db
      .prepare(
        `SELECT store_id, node_id, parent_id, rel_path, name, size, sha1, is_dir, mod_time
         FROM nodes
         ${whereSQL}
         ORDER BY is_dir DESC, rel_path ASC`,
      )
      .all(...params) as Record<string, unknown>[];

    const hits: SearchHit[] = [];
    for (const r of rows) {
      const name = String(r.name);
      const relPath = String(r.rel_path);
      const score = query ? fuzzyScore(query, name, relPath) : 100;
      if (score <= 0) continue;

      const storeId = String(r.store_id);
      const rootPath = storeId.startsWith('local:') ? storeId.slice('local:'.length) : storeId;
      hits.push({
        storeId,
        rootPath,
        nodeId: String(r.node_id),
        parentId: String(r.parent_id),
        relPath,
        name,
        size: Number(r.size),
        sha1: String(r.sha1 ?? ''),
        isDir: Number(r.is_dir) === 1,
        modTime: String(r.mod_time),
        score,
      });
    }

    if (query) {
      hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || (a.relPath < b.relPath ? -1 : 1));
    }
    return hits.slice(0, limit);
  }

  /**
   * Returns groups of exact SHA1 duplicates from the Shadow FS index.
   */
  findDuplicates(storeId?: string): DuplicateGroup[] {
    const where = storeId ? `is_dir = 0 AND sha1 != '' AND store_id = ?` : `is_dir = 0 AND sha1 != ''`;
    const dupShaRows = (
      storeId
        ? this.db
            .prepare(`SELECT sha1 FROM nodes WHERE ${where} GROUP BY sha1 HAVING COUNT(*) > 1`)
            .all(storeId)
        : this.db.prepare(`SELECT sha1 FROM nodes WHERE ${where} GROUP BY sha1 HAVING COUNT(*) > 1`).all()
    ) as Array<{ sha1: string }>;

    const groups: DuplicateGroup[] = [];
    for (const { sha1 } of dupShaRows) {
      const rows = (
        storeId
          ? this.db
              .prepare(
                `SELECT store_id, node_id, parent_id, rel_path, name, size, sha1, is_dir, mod_time
                 FROM nodes WHERE store_id = ? AND sha1 = ? AND is_dir = 0 ORDER BY LENGTH(name) ASC, rel_path ASC`,
              )
              .all(storeId, sha1)
          : this.db
              .prepare(
                `SELECT store_id, node_id, parent_id, rel_path, name, size, sha1, is_dir, mod_time
                 FROM nodes WHERE sha1 = ? AND is_dir = 0 ORDER BY LENGTH(name) ASC, rel_path ASC`,
              )
              .all(sha1)
      ) as Record<string, unknown>[];

      const files: SearchHit[] = rows.map((r) => {
        const sid = String(r.store_id);
        return {
          storeId: sid,
          rootPath: sid.startsWith('local:') ? sid.slice('local:'.length) : sid,
          nodeId: String(r.node_id),
          parentId: String(r.parent_id),
          relPath: String(r.rel_path),
          name: String(r.name),
          size: Number(r.size),
          sha1: String(r.sha1 ?? ''),
          isDir: false,
          modTime: String(r.mod_time),
        };
      });
      if (files.length > 1) {
        groups.push({ sha1, size: files[0].size, files });
      }
    }
    return groups;
  }

  upsertSyncTask(task: SyncTaskRecord): void {
    this.db
      .prepare(
        `INSERT INTO sync_tasks (task_id, src_uri, dst_uri, size, sha1, pre_sha1, uploaded_parts, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET
           sha1 = excluded.sha1,
           pre_sha1 = excluded.pre_sha1,
           uploaded_parts = excluded.uploaded_parts,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        task.taskId,
        task.srcUri,
        task.dstUri,
        task.size,
        task.sha1,
        task.preSha1,
        task.uploadedParts,
        task.status,
        task.updatedAt,
      );
  }

  getSyncTask(taskId: string): SyncTaskRecord | null {
    const r = this.db
      .prepare(
        `SELECT task_id, src_uri, dst_uri, size, sha1, pre_sha1, uploaded_parts, status, updated_at
         FROM sync_tasks WHERE task_id = ?`,
      )
      .get(taskId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      taskId: String(r.task_id),
      srcUri: String(r.src_uri),
      dstUri: String(r.dst_uri),
      size: Number(r.size),
      sha1: String(r.sha1 ?? ''),
      preSha1: String(r.pre_sha1 ?? ''),
      uploadedParts: String(r.uploaded_parts ?? ''),
      status: String(r.status) as SyncTaskStatus,
      updatedAt: String(r.updated_at),
    };
  }

  listBisyncState(pairId: string): Map<string, BisyncStateRecord> {
    const rows = this.db
      .prepare(
        `SELECT pair_id, rel_path, a_size, a_mtime, a_hash, b_size, b_mtime, b_hash, synced_at
         FROM bisync_state WHERE pair_id = ?`,
      )
      .all(pairId) as Record<string, unknown>[];
    const map = new Map<string, BisyncStateRecord>();
    for (const r of rows) {
      const rec: BisyncStateRecord = {
        pairId: String(r.pair_id),
        relPath: String(r.rel_path),
        aSize: Number(r.a_size),
        aMtime: String(r.a_mtime),
        aHash: String(r.a_hash ?? ''),
        bSize: Number(r.b_size),
        bMtime: String(r.b_mtime),
        bHash: String(r.b_hash ?? ''),
        syncedAt: String(r.synced_at),
      };
      map.set(rec.relPath, rec);
    }
    return map;
  }

  upsertBisyncState(rec: BisyncStateRecord): void {
    this.db
      .prepare(
        `INSERT INTO bisync_state (pair_id, rel_path, a_size, a_mtime, a_hash, b_size, b_mtime, b_hash, synced_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(pair_id, rel_path) DO UPDATE SET
           a_size = excluded.a_size,
           a_mtime = excluded.a_mtime,
           a_hash = excluded.a_hash,
           b_size = excluded.b_size,
           b_mtime = excluded.b_mtime,
           b_hash = excluded.b_hash,
           synced_at = excluded.synced_at`,
      )
      .run(
        rec.pairId,
        rec.relPath,
        rec.aSize,
        rec.aMtime,
        rec.aHash,
        rec.bSize,
        rec.bMtime,
        rec.bHash,
        rec.syncedAt,
      );
  }

  deleteBisyncState(pairId: string, relPath: string): void {
    this.db.prepare('DELETE FROM bisync_state WHERE pair_id = ? AND rel_path = ?').run(pairId, relPath);
  }
}
