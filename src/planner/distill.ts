import * as path from 'node:path';
import YAML from 'yaml';
import type { OpRecord } from '../db/sqlite.js';
import type { MovePayload, TrashPayload } from '../harness/types.js';
import { normalizeNodeId } from '../store/local.js';
import type { FileNode } from '../store/store.js';
import { isLLMEnabled, type LLMConfig } from './llm.js';
import { parseRuleSet, type RuleDef, type RuleSet } from './rules.js';

export interface DistillResult {
  yaml: string;
  ruleCount: number;
  source: 'llm' | 'plan-heuristic';
}

export interface DistillFromPromptOptions {
  instruction: string;
  nodes: FileNode[];
  existingYaml?: string;
  llm: LLMConfig;
}

export interface DistillFromPlanOptions {
  ops: OpRecord[];
  excludedOpIds?: Set<string>;
  existingYaml?: string;
  nodes?: FileNode[];
  llm?: LLMConfig;
}

function parseRawRuleSet(existingYaml?: string): RuleSet {
  if (!existingYaml?.trim()) {
    return {
      version: 1,
      pack: 'general',
      options: {
        top_level_only: true,
        dedup_sha1: true,
        ignore: ['*.crdownload', '*.part', '*.download'],
      },
      rules: [],
    };
  }
  const parsed = YAML.parse(existingYaml) as Partial<RuleSet> | null;
  return {
    version: parsed?.version ?? 1,
    pack: parsed?.pack ?? 'general',
    options: {
      top_level_only: parsed?.options?.top_level_only ?? true,
      dedup_sha1: parsed?.options?.dedup_sha1 ?? true,
      fallback_pack: parsed?.options?.fallback_pack,
      ignore: [...(parsed?.options?.ignore ?? [])],
    },
    rules: [...(parsed?.rules ?? [])],
  };
}

function mergeRuleSets(base: RuleSet, additions: RuleDef[], extraIgnores: string[]): RuleSet {
  const ignoreSet = new Set(base.options?.ignore ?? []);
  for (const ig of extraIgnores) {
    if (ig.trim()) ignoreSet.add(ig.trim());
  }

  const existingByName = new Map(base.rules.map((r, idx) => [r.name.toLowerCase(), idx]));
  const merged = [...base.rules];
  for (const rule of additions) {
    const key = rule.name.toLowerCase();
    const idx = existingByName.get(key);
    if (idx !== undefined) {
      merged[idx] = rule;
    } else {
      merged.push(rule);
    }
  }

  return {
    version: base.version || 1,
    pack: base.pack || 'general',
    options: {
      ...base.options,
      ignore: [...ignoreSet],
    },
    rules: merged,
  };
}

function serializeRuleSet(rs: RuleSet): string {
  const header = '# Generated & distilled by tidyfs (0-token deterministic rules)\n';
  return header + YAML.stringify(rs, { indent: 2, lineWidth: 100 });
}

/**
 * Distills a natural-language instruction (and sample directory files) into a
 * validated, deterministic 0-token tidyfs.yaml using an OpenAI-compatible LLM.
 */
export async function distillFromPrompt(opts: DistillFromPromptOptions): Promise<DistillResult> {
  if (!isLLMEnabled(opts.llm)) {
    throw new Error(
      'LLM API key not configured. Set OPENAI_API_KEY (or TIDYFS_LLM_API_KEY) to distill natural language into tidyfs.yaml, or distill directly from a generated Plan.',
    );
  }

  const sampleFiles = opts.nodes
    .filter((n) => !n.isDir)
    .slice(0, 60)
    .map((n) => ({ path: n.relPath, name: n.name, size: n.size }));

  const systemPrompt = `You are tidyfs Rule Distiller.
Convert the user's file organization preference into a clean, reusable, 0-token tidyfs.yaml configuration.
Output ONLY valid YAML (no markdown code fences, no prose) matching this exact schema:

version: 1
pack: general
options:
  top_level_only: true
  dedup_sha1: true
  ignore:
    - "*.crdownload"
rules:
  - name: "Short descriptive rule name"
    match:
      ext: [".docx", ".pdf"]         # optional: list of extensions
      glob: "Screenshot*"            # optional: filename glob
      regex: "^..."                  # optional: filename regex
      name_contains: ["keyword"]     # optional: case-insensitive substring list
      min_size: 0                    # optional: bytes
      max_size: 0                    # optional: bytes
    action: move                     # "move" | "trash" | "skip"
    to: "/Target/Dir"                # required when action == "move"

Guidelines:
- Merge with any existing YAML rules provided instead of dropping them unless the user asks to replace them.
- Put more specific rules (e.g. name_contains, glob) BEFORE broad extension rules.
- Never invent unsupported fields. Never output hard deletes; use "trash" for quarantine.
- Output pure YAML only.`;

  const userMsg = [
    `User preference: ${opts.instruction}`,
    opts.existingYaml ? `\nExisting tidyfs.yaml:\n${opts.existingYaml}` : '',
    `\nSample files in target directory:\n${JSON.stringify(sampleFiles, null, 2)}`,
  ]
    .filter(Boolean)
    .join('\n');

  const res = await fetch(`${opts.llm.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${opts.llm.apiKey}`,
    },
    body: JSON.stringify({
      model: opts.llm.model,
      temperature: 0.1,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMsg },
      ],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`LLM HTTP ${res.status}: ${errText.trim()}`);
  }

  const data = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    error?: { message?: string };
  };
  if (data.error?.message) throw new Error(`LLM error: ${data.error.message}`);

  let rawYaml = (data.choices?.[0]?.message?.content ?? '').trim();
  rawYaml = rawYaml.replace(/^```ya?ml\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/, '').trim();

  // Strictly validate generated YAML against tidyfs rule parser before returning.
  const validated = parseRuleSet(rawYaml);
  return {
    yaml: rawYaml + '\n',
    ruleCount: validated.rules.length,
    source: 'llm',
  };
}

/**
 * Distills a reviewed Plan (including user-excluded ops) into a reusable tidyfs.yaml.
 * Works 100% offline (0 tokens) via deterministic grouping, or upgrades via LLM if configured.
 */
export async function distillFromPlan(opts: DistillFromPlanOptions): Promise<DistillResult> {
  const excluded = opts.excludedOpIds ?? new Set<string>();
  const base = parseRawRuleSet(opts.existingYaml);

  // Group MOVE ops by target directory -> collected extensions
  const extsByDst = new Map<string, Set<string>>();
  const extraIgnores: string[] = [];

  for (const op of opts.ops) {
    if (op.kind === 'move') {
      const p = JSON.parse(op.payloadJson) as MovePayload;
      if (excluded.has(op.opId)) {
        extraIgnores.push(p.oldName);
        continue;
      }
      const dstDir = normalizeNodeId(path.posix.dirname(p.dstPath));
      const ext = path.posix.extname(p.oldName).toLowerCase();
      if (!ext) continue;
      const set = extsByDst.get(dstDir) ?? new Set<string>();
      set.add(ext);
      extsByDst.set(dstDir, set);
    } else if (op.kind === 'trash' && excluded.has(op.opId)) {
      const p = JSON.parse(op.payloadJson) as TrashPayload;
      extraIgnores.push(p.oldName);
    }
  }

  const distilledRules: RuleDef[] = [];
  for (const [dstDir, extSet] of extsByDst.entries()) {
    const exts = [...extSet].sort();
    const label = dstDir.replace(/^\/+/, '').replaceAll('/', ' / ') || 'Root';
    distilledRules.push({
      name: `Auto: ${label}`,
      match: { ext: exts },
      action: 'move',
      to: dstDir,
    });
  }

  const merged = mergeRuleSets(base, distilledRules, extraIgnores);
  const yamlText = serializeRuleSet(merged);

  // Strictly verify output parses cleanly
  const validated = parseRuleSet(yamlText);
  return {
    yaml: yamlText,
    ruleCount: validated.rules.length,
    source: 'plan-heuristic',
  };
}
