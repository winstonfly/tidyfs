import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import YAML from 'yaml';
import type { PlanBuilder } from '../harness/types.js';
import { normalizeNodeId } from '../store/local.js';
import type { FileNode } from '../store/store.js';

export const DEFAULT_RULE_FILE_NAME = 'tidyfs.yaml';

export interface MatchCondition {
  ext?: string[];
  glob?: string;
  regex?: string;
  name_contains?: string[];
  min_size?: number;
  max_size?: number;
}

export interface RuleDef {
  name: string;
  match: MatchCondition;
  action: 'move' | 'trash' | 'skip';
  to?: string;
  confidence?: number;
}

export interface RuleOptions {
  top_level_only?: boolean;
  dedup_sha1?: boolean;
  fallback_pack?: boolean;
  ignore?: string[];
}

export interface RuleSet {
  version: number;
  pack?: string;
  options?: RuleOptions;
  rules: RuleDef[];
}

interface CompiledRule extends RuleDef {
  normExts?: Set<string>;
  compiledRegex?: RegExp;
  effectiveConfidence: number;
}

export interface CompiledRuleSet {
  version: number;
  pack?: string;
  topLevelOnly: boolean;
  dedupSha1: boolean;
  fallbackPack: boolean;
  ignore: string[];
  rules: CompiledRule[];
}

function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('*', '.*')
    .replaceAll('?', '.');
  return new RegExp(`^${escaped}$`, 'i');
}

export function parseRuleSet(raw: string): CompiledRuleSet {
  const parsed = YAML.parse(raw) as Partial<RuleSet> | null;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid YAML rule file');
  }

  const rules: CompiledRule[] = (parsed.rules ?? []).map((r) => {
    const action = r.action?.toLowerCase() as RuleDef['action'];
    if (action !== 'move' && action !== 'trash' && action !== 'skip') {
      throw new Error(`Rule "${r.name}": unsupported action "${String(r.action)}"`);
    }
    if (action === 'move' && !r.to?.trim()) {
      throw new Error(`Rule "${r.name}": move action requires "to" directory`);
    }

    let normExts: Set<string> | undefined;
    if (r.match?.ext && r.match.ext.length > 0) {
      normExts = new Set(
        r.match.ext
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean)
          .map((e) => (e.startsWith('.') ? e : `.${e}`)),
      );
    }

    const compiledRegex = r.match?.regex ? new RegExp(r.match.regex) : undefined;
    const conf = r.confidence && r.confidence > 0 && r.confidence <= 1 ? r.confidence : 0.98;

    return {
      ...r,
      action,
      normExts,
      compiledRegex,
      effectiveConfidence: conf,
    };
  });

  return {
    version: parsed.version ?? 1,
    pack: parsed.pack,
    topLevelOnly: parsed.options?.top_level_only ?? true,
    dedupSha1: parsed.options?.dedup_sha1 ?? true,
    fallbackPack: parsed.options?.fallback_pack ?? false,
    ignore: parsed.options?.ignore ?? [],
    rules,
  };
}

export async function loadRuleSet(filePath: string): Promise<CompiledRuleSet> {
  const raw = await fs.readFile(filePath, 'utf8');
  return parseRuleSet(raw);
}

function isIgnored(node: FileNode, patterns: string[]): boolean {
  const rel = normalizeNodeId(node.relPath).replace(/^\/+/, '');
  for (const rawPat of patterns) {
    const pat = rawPat.trim();
    if (!pat) continue;
    if (pat.endsWith('/**')) {
      const prefix = pat.slice(0, -3).replace(/^\/+/, '');
      if (rel === prefix || rel.startsWith(`${prefix}/`)) return true;
      continue;
    }
    const re = globToRegex(pat);
    if (re.test(node.name) || re.test(rel)) return true;
  }
  return false;
}

function ruleMatches(rule: CompiledRule, node: FileNode): boolean {
  const m = rule.match ?? {};
  if (rule.normExts && rule.normExts.size > 0) {
    const ext = path.posix.extname(node.name).toLowerCase();
    if (!rule.normExts.has(ext)) return false;
  }
  if (m.glob && !globToRegex(m.glob).test(node.name)) {
    return false;
  }
  if (rule.compiledRegex && !rule.compiledRegex.test(node.name)) {
    return false;
  }
  if (m.name_contains && m.name_contains.length > 0) {
    const lower = node.name.toLowerCase();
    const ok = m.name_contains.some((kw) => kw && lower.includes(kw.toLowerCase()));
    if (!ok) return false;
  }
  if (m.min_size && node.size < m.min_size) return false;
  if (m.max_size && node.size > m.max_size) return false;
  return true;
}

export function applyRuleSet(rs: CompiledRuleSet, nodes: FileNode[], b: PlanBuilder): FileNode[] {
  const seenSha1 = new Map<string, FileNode>();
  const unmatched: FileNode[] = [];

  // Prefer shorter filenames (original files over "_copy" / "(1)" duplicates) when deduplicating.
  const ordered = [...nodes].sort((a, b) => a.name.length - b.name.length || (a.relPath < b.relPath ? -1 : 1));

  for (const node of ordered) {
    if (node.isDir) continue;
    if (node.name.toLowerCase() === DEFAULT_RULE_FILE_NAME) continue;
    if (isIgnored(node, rs.ignore)) continue;

    const curDir = normalizeNodeId(path.posix.dirname(node.relPath));
    if (rs.topLevelOnly && curDir !== '/') continue;

    if (rs.dedupSha1 && node.sha1) {
      const orig = seenSha1.get(node.sha1);
      if (orig) {
        b.trash(node, 0.99, `Exact SHA1 duplicate of ${orig.relPath}`);
        continue;
      }
      seenSha1.set(node.sha1, node);
    }

    let matched = false;
    for (const rule of rs.rules) {
      if (!ruleMatches(rule, node)) continue;
      matched = true;
      const reason = `Rule: ${rule.name}`;
      if (rule.action === 'move' && rule.to) {
        const dstDir = normalizeNodeId(rule.to);
        if (curDir !== dstDir) {
          b.move(node, dstDir, node.name, rule.effectiveConfidence, reason);
        }
      } else if (rule.action === 'trash') {
        b.trash(node, rule.effectiveConfidence, reason);
      }
      break;
    }

    if (!matched) unmatched.push(node);
  }

  return unmatched;
}

export function defaultRuleSetTemplate(): string {
  return `# tidyfs declarative rules (0 tokens, deterministic, reversible)
version: 1
pack: general

options:
  top_level_only: true   # Only organize loose top-level files; preserve existing subdirectories
  dedup_sha1: true       # Quarantine exact SHA1 duplicates (requires: tidyfs scan --sha1)
  ignore:
    - "*.crdownload"
    - "*.part"
    - "*.download"

rules:
  - name: Screenshots
    match:
      glob: "Screenshot*"
      ext: [".png", ".jpg", ".jpeg", ".webp"]
    action: move
    to: "/Images/Screenshots"

  - name: Office Documents (Word / PDF / Pages)
    match:
      ext: [".doc", ".docx", ".pdf", ".pages", ".rtf", ".odt"]
    action: move
    to: "/Documents/Docs"

  - name: Spreadsheets (Excel / CSV / Numbers)
    match:
      ext: [".xls", ".xlsx", ".csv", ".tsv", ".numbers", ".ods"]
    action: move
    to: "/Documents/Spreadsheets"

  - name: Presentations (PowerPoint / Keynote)
    match:
      ext: [".ppt", ".pptx", ".key", ".odp"]
    action: move
    to: "/Documents/Slides"

  - name: Text & Markdown Notes
    match:
      ext: [".md", ".txt", ".json", ".yaml", ".yml", ".xml", ".log"]
    action: move
    to: "/Documents/Notes"

  - name: Ebooks
    match:
      ext: [".epub", ".mobi", ".azw3"]
    action: move
    to: "/Documents/Ebooks"

  - name: Images & Photos
    match:
      ext: [".jpg", ".jpeg", ".png", ".heic", ".webp", ".gif", ".svg", ".raw", ".dng"]
    action: move
    to: "/Images"

  - name: Videos
    match:
      ext: [".mkv", ".mp4", ".mov", ".avi", ".ts", ".m2ts", ".webm"]
    action: move
    to: "/Videos"

  - name: Audio
    match:
      ext: [".mp3", ".flac", ".wav", ".m4a", ".aac", ".ogg"]
    action: move
    to: "/Audio"

  - name: Archives
    match:
      ext: [".zip", ".tar", ".gz", ".tgz", ".7z", ".rar", ".bz2", ".xz"]
    action: move
    to: "/Archives"

  - name: Installers & Disk Images
    match:
      ext: [".dmg", ".pkg", ".exe", ".msi", ".deb", ".rpm", ".appimage", ".apk", ".ipa"]
    action: move
    to: "/Installers"
`;
}
