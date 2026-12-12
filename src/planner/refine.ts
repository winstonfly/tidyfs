import * as path from 'node:path';
import type { OpRecord, PlanRecord } from '../db/sqlite.js';
import { PlanBuilder, type MovePayload, type PutPayload, type RenamePayload, type TrashPayload } from '../harness/types.js';
import { validatePlan, type ValidationReport } from '../harness/validator.js';
import { normalizeNodeId } from '../store/local.js';
import type { FileNode } from '../store/store.js';

export interface RefineResult {
  plan: PlanRecord;
  ops: OpRecord[];
  excludedOpIds: Set<string>;
  report: ValidationReport;
  summary: string;
  handledDeterministically: boolean;
}

function matchesPattern(name: string, relPath: string, pattern: string): boolean {
  const p = pattern.trim().toLowerCase();
  if (!p) return false;
  const nLower = name.toLowerCase();
  const rLower = relPath.toLowerCase();
  if (p.startsWith('*.')) {
    return nLower.endsWith(p.slice(1));
  }
  if (p.startsWith('.') && !p.includes('/')) {
    return nLower.endsWith(p);
  }
  return nLower.includes(p) || rLower.includes(p);
}

/**
 * Applies fast, 0-token deterministic inline refinements to an existing draft Plan.
 * Supported patterns (English & Chinese):
 *   - Exclude: "别动 房产证.jpg" / "忽略 *.dmg" / "exclude 房产证" / "skip .jpg"
 *   - Include: "恢复 房产证" / "include 房产证"
 *   - Move/override: "把 .torrent 放到 /Torrents" / "把 房产证 移到 /重要证件" / "move *.torrent -> /Torrents"
 */
export function refinePlanDeterministically(
  currentPlan: PlanRecord,
  currentOps: OpRecord[],
  currentExcluded: Set<string>,
  shadowNodes: FileNode[],
  instruction: string,
): RefineResult {
  const text = instruction.trim();
  const nextExcluded = new Set(currentExcluded);

  // 1. Exclude / Skip command
  const excludeMatch = /^(?:别动|忽略|跳过|排除|exclude|skip|ignore)\s+(.+)$/i.exec(text);
  if (excludeMatch) {
    const pattern = excludeMatch[1].trim();
    let count = 0;
    for (const op of currentOps) {
      if (op.kind === 'mkdir') continue;
      const p = JSON.parse(op.payloadJson) as { srcPath?: string; oldName?: string; name?: string };
      const name = p.oldName || p.name || '';
      const srcPath = p.srcPath || '';
      if (matchesPattern(name, srcPath, pattern)) {
        nextExcluded.add(op.opId);
        count++;
      }
    }
    return {
      plan: currentPlan,
      ops: currentOps,
      excludedOpIds: nextExcluded,
      report: validatePlan(currentOps, shadowNodes),
      summary: count > 0 ? `Excluded ${count} op(s) matching "${pattern}"` : `No ops matched "${pattern}"`,
      handledDeterministically: true,
    };
  }

  // 2. Include / Restore command
  const includeMatch = /^(?:恢复|包含|取消排除|include|restore)\s+(.+)$/i.exec(text);
  if (includeMatch) {
    const pattern = includeMatch[1].trim();
    let count = 0;
    for (const op of currentOps) {
      if (!nextExcluded.has(op.opId)) continue;
      const p = JSON.parse(op.payloadJson) as { srcPath?: string; oldName?: string; name?: string };
      if (matchesPattern(p.oldName || p.name || '', p.srcPath || '', pattern)) {
        nextExcluded.delete(op.opId);
        count++;
      }
    }
    return {
      plan: currentPlan,
      ops: currentOps,
      excludedOpIds: nextExcluded,
      report: validatePlan(currentOps, shadowNodes),
      summary: count > 0 ? `Re-included ${count} op(s) matching "${pattern}"` : `No excluded ops matched "${pattern}"`,
      handledDeterministically: true,
    };
  }

  // 3. Move / Override destination command:
  //    "把 .torrent 放到 /Torrents" | "把 房产证 移到 /重要证件" | "move *.torrent -> /Torrents"
  const moveZh = /^把\s*(.+?)\s*(?:放到|移到|移动到|归类到|放进)\s*(\S+)$/i.exec(text);
  const moveEn = /^move\s+(.+?)\s*(?:->|to)\s*(\S+)$/i.exec(text);
  const moveMatch = moveZh || moveEn;
  if (moveMatch) {
    const pattern = moveMatch[1].trim();
    const dstDir = normalizeNodeId(moveMatch[2].trim());

    const nodeById = new Map(shadowNodes.map((n) => [n.nodeId, n]));
    const builder = new PlanBuilder(
      currentPlan.storeId,
      currentPlan.rootPath,
      currentPlan.pack,
      `${currentPlan.prompt} | ${text}`.trim(),
      shadowNodes,
    );

    const touchedNodeIds = new Set<string>();
    let overridden = 0;

    // Replay existing non-excluded ops, overriding destination for matching files
    for (const op of currentOps) {
      if (op.kind === 'mkdir') continue;
      if (nextExcluded.has(op.opId)) continue;

      if (op.kind === 'move') {
        const p = JSON.parse(op.payloadJson) as MovePayload;
        const node = nodeById.get(p.nodeId);
        if (!node) continue;
        touchedNodeIds.add(node.nodeId);
        if (matchesPattern(node.name, node.relPath, pattern)) {
          builder.move(node, dstDir, node.name, 0.99, `Refined: move "${pattern}" to ${dstDir}`);
          overridden++;
        } else {
          builder.move(node, path.posix.dirname(p.dstPath), p.newName, op.confidence, op.reason);
        }
      } else if (op.kind === 'rename') {
        const p = JSON.parse(op.payloadJson) as RenamePayload;
        const node = nodeById.get(p.nodeId);
        if (!node) continue;
        touchedNodeIds.add(node.nodeId);
        if (matchesPattern(node.name, node.relPath, pattern)) {
          builder.move(node, dstDir, node.name, 0.99, `Refined: move "${pattern}" to ${dstDir}`);
          overridden++;
        } else {
          builder.rename(node, p.newName, op.confidence, op.reason);
        }
      } else if (op.kind === 'trash') {
        const p = JSON.parse(op.payloadJson) as TrashPayload;
        const node = nodeById.get(p.nodeId);
        if (!node) continue;
        touchedNodeIds.add(node.nodeId);
        if (matchesPattern(node.name, node.relPath, pattern)) {
          builder.move(node, dstDir, node.name, 0.99, `Refined: move "${pattern}" to ${dstDir}`);
          overridden++;
        } else {
          builder.trash(node, op.confidence, op.reason);
        }
      } else if (op.kind === 'put') {
        const p = JSON.parse(op.payloadJson) as PutPayload;
        builder.put(path.posix.dirname(p.dstPath), p.name, p.content, op.confidence, op.reason);
      }
    }

    // Also pick up any top-level untouched files in Shadow FS matching the pattern!
    for (const node of shadowNodes) {
      if (node.isDir || touchedNodeIds.has(node.nodeId)) continue;
      const curDir = normalizeNodeId(path.posix.dirname(node.relPath));
      if (curDir !== '/') continue;
      if (matchesPattern(node.name, node.relPath, pattern)) {
        builder.move(node, dstDir, node.name, 0.99, `Refined: move "${pattern}" to ${dstDir}`);
        overridden++;
      }
    }

    const { plan, ops } = builder.build();
    return {
      plan,
      ops,
      excludedOpIds: new Set<string>(),
      report: validatePlan(ops, shadowNodes),
      summary:
        overridden > 0
          ? `Refined plan ${plan.txId}: routed ${overridden} file(s) matching "${pattern}" -> ${dstDir}`
          : `No files matched "${pattern}"`,
      handledDeterministically: true,
    };
  }

  return {
    plan: currentPlan,
    ops: currentOps,
    excludedOpIds: nextExcluded,
    report: validatePlan(currentOps, shadowNodes),
    summary: '',
    handledDeterministically: false,
  };
}
