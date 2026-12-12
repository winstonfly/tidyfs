import type { OpRecord, PlanRecord } from '../db/sqlite.js';
import { PlanBuilder } from '../harness/types.js';
import { validatePlan, type ValidationReport } from '../harness/validator.js';
import { normalizeNodeId } from '../store/local.js';
import type { FileNode } from '../store/store.js';
import { applyLLMSuggestions, isLLMEnabled, type LLMConfig } from './llm.js';
import { planGeneral } from './pack_general.js';
import { planMedia } from './pack_media.js';
import { applyRuleSet, type CompiledRuleSet } from './rules.js';
import type { TMDBClient, TMDBConfig } from './tmdb.js';

export interface PlanRequest {
  storeId: string;
  rootPath: string;
  pack?: string;
  prompt: string;
  generateNfo?: boolean;
  ruleSet?: CompiledRuleSet;
  llm?: LLMConfig;
  tmdb?: TMDBConfig;
  tmdbClient?: TMDBClient;
}

export interface PlanResult {
  plan: PlanRecord;
  ops: OpRecord[];
  report: ValidationReport;
}

export async function generatePlan(req: PlanRequest, shadowNodes: FileNode[]): Promise<PlanResult> {
  const pack = (req.pack || req.ruleSet?.pack || 'general').trim().toLowerCase();
  const builder = new PlanBuilder(req.storeId, req.rootPath, pack, req.prompt, shadowNodes);

  if (req.ruleSet) {
    const unmatched = applyRuleSet(req.ruleSet, shadowNodes, builder);
    if (req.ruleSet.fallbackPack && unmatched.length > 0) {
      if (pack === 'media') {
        await planMedia(req, unmatched, builder);
      } else {
        await planGeneral(req, unmatched, builder);
      }
    } else if (unmatched.length > 0 && isLLMEnabled(req.llm)) {
      const map = new Map(unmatched.map((n) => [normalizeNodeId(n.relPath), n]));
      await applyLLMSuggestions(req.llm, pack, req.prompt, unmatched, map, builder);
    }
  } else if (pack === 'media') {
    await planMedia(req, shadowNodes, builder);
  } else if (pack === 'general') {
    await planGeneral(req, shadowNodes, builder);
  } else {
    throw new Error(`Unknown pack "${pack}" (supported: media, general)`);
  }

  const { plan, ops } = builder.build();
  const report = validatePlan(ops, shadowNodes);
  return { plan, ops, report };
}
