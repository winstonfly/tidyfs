import type { OpRecord, PlanRecord } from '../db/sqlite.js';
import {
  DEFAULT_CONFIDENCE_THRESHOLD,
  type MkdirPayload,
  type MovePayload,
  type PutPayload,
  type RenamePayload,
  type TrashPayload,
} from './types.js';

export interface DiffLine {
  opId: string;
  tag: string;
  confidence: number;
  isWarning: boolean;
  summary: string;
  detail?: string;
  reason?: string;
}

export function buildDiffLines(ops: OpRecord[]): DiffLine[] {
  return ops.map((op) => {
    const isWarning = op.confidence < DEFAULT_CONFIDENCE_THRESHOLD;
    switch (op.kind) {
      case 'mkdir': {
        const p = JSON.parse(op.payloadJson) as MkdirPayload;
        return {
          opId: op.opId,
          tag: 'MKDIR',
          confidence: op.confidence,
          isWarning,
          summary: `+ dir  ${p.dstPath}`,
        };
      }
      case 'move': {
        const p = JSON.parse(op.payloadJson) as MovePayload;
        return {
          opId: op.opId,
          tag: 'MOVE',
          confidence: op.confidence,
          isWarning,
          summary: `${p.srcPath} -> ${p.dstPath}`,
          reason: op.reason,
        };
      }
      case 'rename': {
        const p = JSON.parse(op.payloadJson) as RenamePayload;
        return {
          opId: op.opId,
          tag: 'RENAME',
          confidence: op.confidence,
          isWarning,
          summary: `${p.srcPath} -> ${p.dstPath}`,
          reason: op.reason,
        };
      }
      case 'put': {
        const p = JSON.parse(op.payloadJson) as PutPayload;
        return {
          opId: op.opId,
          tag: 'CREATE',
          confidence: op.confidence,
          isWarning,
          summary: `+ file ${p.dstPath} (${p.content.length} bytes)`,
          reason: op.reason,
        };
      }
      case 'trash': {
        const p = JSON.parse(op.payloadJson) as TrashPayload;
        return {
          opId: op.opId,
          tag: 'TRASH',
          confidence: op.confidence,
          isWarning,
          summary: `~ ${p.srcPath} -> ${p.trashPath}`,
          reason: op.reason,
        };
      }
    }
  });
}

export function formatDiff(plan: PlanRecord, ops: OpRecord[]): string {
  const lines: string[] = [];
  const lowConf = ops.filter((o) => o.confidence < DEFAULT_CONFIDENCE_THRESHOLD).length;

  lines.push(`Plan ${plan.txId} [${plan.status}]  pack=${plan.pack}  target=${plan.rootPath}`);
  if (plan.prompt) lines.push(`Prompt: ${plan.prompt}`);
  lines.push(
    `Total ops: ${ops.length}` +
      (lowConf > 0 ? `  (WARNING: ${lowConf} low-confidence ops < ${Math.round(DEFAULT_CONFIDENCE_THRESHOLD * 100)}%)` : ''),
  );
  lines.push('─'.repeat(72));

  if (ops.length === 0) {
    lines.push('  (no changes proposed)');
    return lines.join('\n') + '\n';
  }

  for (const item of buildDiffLines(ops)) {
    const pct = String(Math.round(item.confidence * 100)).padStart(3, ' ');
    const warn = item.isWarning ? ' !WARN' : '';
    lines.push(`[${item.tag.padEnd(6, ' ')} ${pct}%${warn}] ${item.summary}`);
    if (item.reason) {
      lines.push(`                 reason: ${item.reason}`);
    }
  }
  return lines.join('\n') + '\n';
}
