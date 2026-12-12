import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { FileNode } from '../store/store.js';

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
}
