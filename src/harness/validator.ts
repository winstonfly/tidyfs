import type { OpRecord } from '../db/sqlite.js';
import { normalizeNodeId } from '../store/local.js';
import type { FileNode } from '../store/store.js';
import {
  DEFAULT_CONFIDENCE_THRESHOLD,
  REF_PREFIX,
  type MkdirPayload,
  type MovePayload,
  type PutPayload,
  type RenamePayload,
  type TrashPayload,
} from './types.js';

export interface ValidationReport {
  ok: boolean;
  errors: string[];
  warnings: string[];
  lowConfidence: number;
}

function validateName(name: string): string | null {
  if (!name || !name.trim()) return 'empty filename';
  if (name === '.' || name === '..' || /[\\/]/.test(name)) {
    return `illegal filename "${name}"`;
  }
  return null;
}

function validateRef(id: string, declared: Set<string>): string | null {
  if (!id.startsWith(REF_PREFIX)) return null;
  const refOpId = id.slice(REF_PREFIX.length);
  if (!declared.has(refOpId)) {
    return `unresolved forward reference ${id}`;
  }
  return null;
}

export function validatePlan(ops: OpRecord[], existingNodes: FileNode[]): ValidationReport {
  const errors: string[] = [];
  const warnings: string[] = [];
  let lowConfidence = 0;

  const existingPaths = new Set(existingNodes.map((n) => normalizeNodeId(n.relPath)));
  const claimedDst = new Map<string, string>();
  const touchedSrc = new Map<string, string>();
  const declaredOps = new Set<string>();

  for (const op of ops) {
    if (op.confidence < 0 || op.confidence > 1) {
      errors.push(`${op.opId}: confidence ${op.confidence} out of [0,1]`);
    } else if (op.confidence < DEFAULT_CONFIDENCE_THRESHOLD) {
      lowConfidence++;
      warnings.push(`${op.opId} (${op.kind}): low confidence ${Math.round(op.confidence * 100)}% - ${op.reason}`);
    }

    switch (op.kind) {
      case 'mkdir': {
        const p = JSON.parse(op.payloadJson) as MkdirPayload;
        const nameErr = validateName(p.name);
        if (nameErr) errors.push(`${op.opId}: ${nameErr}`);
        const refErr = validateRef(p.parentId, declaredOps);
        if (refErr) errors.push(`${op.opId}: ${refErr}`);
        break;
      }
      case 'move': {
        const p = JSON.parse(op.payloadJson) as MovePayload;
        const nameErr = validateName(p.newName);
        if (nameErr) errors.push(`${op.opId}: ${nameErr}`);
        const refErr = validateRef(p.dstParentId, declaredOps);
        if (refErr) errors.push(`${op.opId}: ${refErr}`);
        if (touchedSrc.has(p.nodeId)) {
          errors.push(`${op.opId}: source ${p.srcPath} already mutated by ${touchedSrc.get(p.nodeId)}`);
        }
        touchedSrc.set(p.nodeId, op.opId);
        const dst = normalizeNodeId(p.dstPath);
        if (claimedDst.has(dst)) {
          errors.push(`${op.opId}: destination collision at ${dst} (claimed by ${claimedDst.get(dst)})`);
        }
        claimedDst.set(dst, op.opId);
        break;
      }
      case 'rename': {
        const p = JSON.parse(op.payloadJson) as RenamePayload;
        const nameErr = validateName(p.newName);
        if (nameErr) errors.push(`${op.opId}: ${nameErr}`);
        if (touchedSrc.has(p.nodeId)) {
          errors.push(`${op.opId}: source ${p.srcPath} already mutated by ${touchedSrc.get(p.nodeId)}`);
        }
        touchedSrc.set(p.nodeId, op.opId);
        const dst = normalizeNodeId(p.dstPath);
        if (claimedDst.has(dst)) {
          errors.push(`${op.opId}: destination collision at ${dst} (claimed by ${claimedDst.get(dst)})`);
        }
        claimedDst.set(dst, op.opId);
        break;
      }
      case 'put': {
        const p = JSON.parse(op.payloadJson) as PutPayload;
        const nameErr = validateName(p.name);
        if (nameErr) errors.push(`${op.opId}: ${nameErr}`);
        const refErr = validateRef(p.parentId, declaredOps);
        if (refErr) errors.push(`${op.opId}: ${refErr}`);
        const dst = normalizeNodeId(p.dstPath);
        if (claimedDst.has(dst)) {
          errors.push(`${op.opId}: destination collision at ${dst} (claimed by ${claimedDst.get(dst)})`);
        }
        if (existingPaths.has(dst)) {
          warnings.push(`${op.opId}: target file ${dst} already exists`);
        }
        claimedDst.set(dst, op.opId);
        break;
      }
      case 'trash': {
        const p = JSON.parse(op.payloadJson) as TrashPayload;
        if (touchedSrc.has(p.nodeId)) {
          errors.push(`${op.opId}: source ${p.srcPath} already mutated by ${touchedSrc.get(p.nodeId)}`);
        }
        touchedSrc.set(p.nodeId, op.opId);
        break;
      }
      default:
        errors.push(`${op.opId}: unsupported op kind "${String(op.kind)}" (hard deletes are forbidden)`);
    }

    declaredOps.add(op.opId);
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    lowConfidence,
  };
}
