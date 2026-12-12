import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import type { OpRecord, PlanRecord } from '../db/sqlite.js';
import { normalizeNodeId } from '../store/local.js';
import type { FileNode } from '../store/store.js';

export const REF_PREFIX = '$ref:';
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.85;

export interface MkdirPayload {
  parentId: string;
  name: string;
  dstPath: string;
}

export interface MovePayload {
  nodeId: string;
  srcPath: string;
  oldParentId: string;
  oldName: string;
  dstParentId: string;
  newName: string;
  dstPath: string;
}

export interface RenamePayload {
  nodeId: string;
  srcPath: string;
  oldName: string;
  newName: string;
  dstPath: string;
}

export interface PutPayload {
  parentId: string;
  name: string;
  dstPath: string;
  content: string;
}

export interface TrashPayload {
  nodeId: string;
  srcPath: string;
  oldParentId: string;
  oldName: string;
  trashPath: string;
}

export interface MkdirInverse {
  createdNodeId: string;
  existed: boolean;
}

export interface MoveInverse {
  newNodeId: string;
  oldParentId: string;
  oldName: string;
}

export interface RenameInverse {
  newNodeId: string;
  oldName: string;
}

export interface PutInverse {
  createdNodeId: string;
}

export interface TrashInverse {
  trashedNodeId: string;
  oldParentId: string;
  oldName: string;
  createdDirs?: string[];
}

export function newTxId(): string {
  return 'tx_' + randomUUID().replaceAll('-', '').slice(0, 8);
}

export class PlanBuilder {
  readonly txId: string;
  private knownDirs = new Map<string, string>();
  private ops: OpRecord[] = [];

  constructor(
    private storeId: string,
    private rootPath: string,
    private pack: string,
    private prompt: string,
    shadowNodes: FileNode[],
  ) {
    this.txId = newTxId();
    this.knownDirs.set('/', '/');
    for (const n of shadowNodes) {
      if (n.isDir) {
        this.knownDirs.set(normalizeNodeId(n.relPath), n.nodeId);
      }
    }
  }

  private nextOpId(): string {
    return `${this.txId}_op_${String(this.ops.length + 1).padStart(4, '0')}`;
  }

  ensureDir(relDir: string, confidence: number, reason: string): string {
    const norm = normalizeNodeId(relDir);
    const existing = this.knownDirs.get(norm);
    if (existing) return existing;

    const parent = path.posix.dirname(norm);
    const name = path.posix.basename(norm);
    const parentRef = this.ensureDir(parent, confidence, reason);

    const opId = this.nextOpId();
    const payload: MkdirPayload = {
      parentId: parentRef,
      name,
      dstPath: norm,
    };
    this.ops.push({
      opId,
      txId: this.txId,
      seq: this.ops.length + 1,
      kind: 'mkdir',
      confidence,
      reason,
      payloadJson: JSON.stringify(payload),
      inverseJson: '',
      status: 'pending',
      error: '',
    });

    const ref = REF_PREFIX + opId;
    this.knownDirs.set(norm, ref);
    return ref;
  }

  move(node: FileNode, dstRelDir: string, newName: string | undefined, confidence: number, reason: string): void {
    const targetName = newName && newName.length > 0 ? newName : node.name;
    const dstDirNorm = normalizeNodeId(dstRelDir);
    const dstFull = normalizeNodeId(path.posix.join(dstDirNorm, targetName));
    if (dstFull === normalizeNodeId(node.relPath)) return;

    if (dstDirNorm === normalizeNodeId(path.posix.dirname(node.relPath))) {
      this.rename(node, targetName, confidence, reason);
      return;
    }

    const dstParentRef = this.ensureDir(dstDirNorm, confidence, 'Create target directory');
    const opId = this.nextOpId();
    const payload: MovePayload = {
      nodeId: node.nodeId,
      srcPath: node.relPath,
      oldParentId: node.parentId,
      oldName: node.name,
      dstParentId: dstParentRef,
      newName: targetName,
      dstPath: dstFull,
    };
    this.ops.push({
      opId,
      txId: this.txId,
      seq: this.ops.length + 1,
      kind: 'move',
      confidence,
      reason,
      payloadJson: JSON.stringify(payload),
      inverseJson: '',
      status: 'pending',
      error: '',
    });
  }

  rename(node: FileNode, newName: string, confidence: number, reason: string): void {
    if (!newName || newName === node.name) return;
    const dstFull = normalizeNodeId(path.posix.join(path.posix.dirname(node.relPath), newName));
    const opId = this.nextOpId();
    const payload: RenamePayload = {
      nodeId: node.nodeId,
      srcPath: node.relPath,
      oldName: node.name,
      newName,
      dstPath: dstFull,
    };
    this.ops.push({
      opId,
      txId: this.txId,
      seq: this.ops.length + 1,
      kind: 'rename',
      confidence,
      reason,
      payloadJson: JSON.stringify(payload),
      inverseJson: '',
      status: 'pending',
      error: '',
    });
  }

  put(dstRelDir: string, name: string, content: string, confidence: number, reason: string): void {
    const dstDirNorm = normalizeNodeId(dstRelDir);
    const dstParentRef = this.ensureDir(dstDirNorm, confidence, 'Create target directory');
    const dstFull = normalizeNodeId(path.posix.join(dstDirNorm, name));
    const opId = this.nextOpId();
    const payload: PutPayload = {
      parentId: dstParentRef,
      name,
      dstPath: dstFull,
      content,
    };
    this.ops.push({
      opId,
      txId: this.txId,
      seq: this.ops.length + 1,
      kind: 'put',
      confidence,
      reason,
      payloadJson: JSON.stringify(payload),
      inverseJson: '',
      status: 'pending',
      error: '',
    });
  }

  trash(node: FileNode, confidence: number, reason: string): void {
    const relClean = normalizeNodeId(node.relPath).replace(/^\/+/, '');
    const trashPath = normalizeNodeId(path.posix.join('/', '.tidyfs_trash', this.txId, relClean));
    const opId = this.nextOpId();
    const payload: TrashPayload = {
      nodeId: node.nodeId,
      srcPath: node.relPath,
      oldParentId: node.parentId,
      oldName: node.name,
      trashPath,
    };
    this.ops.push({
      opId,
      txId: this.txId,
      seq: this.ops.length + 1,
      kind: 'trash',
      confidence,
      reason,
      payloadJson: JSON.stringify(payload),
      inverseJson: '',
      status: 'pending',
      error: '',
    });
  }

  build(): { plan: PlanRecord; ops: OpRecord[] } {
    return {
      plan: {
        txId: this.txId,
        storeId: this.storeId,
        rootPath: this.rootPath,
        pack: this.pack,
        prompt: this.prompt,
        status: 'draft',
        createdAt: new Date().toISOString(),
      },
      ops: this.ops,
    };
  }
}
