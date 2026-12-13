import { loadGlobalConfigSync } from '../config/config.js';
import type { PlanBuilder } from '../harness/types.js';
import { normalizeNodeId } from '../store/local.js';
import type { FileNode } from '../store/store.js';

export interface LLMConfig {
  apiKey: string;
  baseUrl: string;
  model: string;
}

export function loadLLMConfigFromEnv(): LLMConfig {
  const cfg = loadGlobalConfigSync().llm;
  const apiKey = (process.env.TIDYFS_LLM_API_KEY || process.env.OPENAI_API_KEY || cfg?.apiKey || '').trim();
  const baseUrl = (
    process.env.TIDYFS_LLM_BASE_URL ||
    process.env.OPENAI_BASE_URL ||
    cfg?.baseUrl ||
    'https://api.openai.com/v1'
  )
    .trim()
    .replace(/\/+$/, '');
  const model = (process.env.TIDYFS_LLM_MODEL || cfg?.model || 'gpt-4o-mini').trim();
  return { apiKey, baseUrl, model };
}

export function isLLMEnabled(cfg?: LLMConfig): cfg is LLMConfig {
  return Boolean(cfg && cfg.apiKey.trim().length > 0);
}

export interface LLMSuggestion {
  src_path: string;
  action: 'move' | 'rename' | 'trash' | 'skip';
  dst_dir?: string;
  new_name?: string;
  confidence: number;
  reason: string;
}

export async function suggestWithLLM(
  cfg: LLMConfig,
  pack: string,
  userPrompt: string,
  candidates: FileNode[],
): Promise<LLMSuggestion[]> {
  const systemPrompt = `You are tidyfs, a careful file organization planner (pack=${pack}).
Given a JSON list of files and a user instruction, output ONLY a JSON object with this exact schema:
{
  "suggestions": [
    {
      "src_path": "/original/path/file.ext",
      "action": "move" | "rename" | "trash" | "skip",
      "dst_dir": "/Target/Folder",
      "new_name": "Clean Name.ext",
      "confidence": 0.95,
      "reason": "short explanation"
    }
  ]
}
Rules:
- Never hard delete; use "trash" only for obvious duplicates or junk.
- Preserve file extensions and keep sidecar subtitles paired with their video files.
- If unsure, set confidence below 0.80 and explain why.
- Output valid JSON only, no markdown fences.`;

  const fileSummary = JSON.stringify(
    candidates.map((n) => ({ path: n.relPath, name: n.name, size: n.size })),
    null,
    2,
  );

  const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.apiKey}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `Instruction: ${userPrompt || 'Organize cleanly'}\n\nFiles:\n${fileSummary}` },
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

  let content = (data.choices?.[0]?.message?.content ?? '').trim();
  content = content.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/, '').trim();

  const parsed = JSON.parse(content) as { suggestions?: LLMSuggestion[] };
  return parsed.suggestions ?? [];
}

export async function applyLLMSuggestions(
  cfg: LLMConfig,
  pack: string,
  prompt: string,
  candidates: FileNode[],
  nodeByPath: Map<string, FileNode>,
  b: PlanBuilder,
): Promise<void> {
  if (candidates.length === 0) return;
  const suggestions = await suggestWithLLM(cfg, pack, prompt, candidates);
  for (const s of suggestions) {
    const node = nodeByPath.get(normalizeNodeId(s.src_path));
    if (!node) continue;
    const conf = Math.min(1, Math.max(0.1, s.confidence || 0.7));
    switch (s.action) {
      case 'move':
        if (s.dst_dir) b.move(node, s.dst_dir, s.new_name, conf, s.reason || 'AI suggestion');
        break;
      case 'rename':
        if (s.new_name) b.rename(node, s.new_name, conf, s.reason || 'AI suggestion');
        break;
      case 'trash':
        b.trash(node, conf, s.reason || 'AI duplicate/junk');
        break;
      case 'skip':
        break;
    }
  }
}
