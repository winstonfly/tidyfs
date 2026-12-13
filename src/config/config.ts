import { readFileSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import YAML from 'yaml';

export interface RemoteConfig {
  /** External driver executable (e.g. "tidyfs-driver-115" or "node ./driver.mjs") */
  driver?: string;
  /** Optional arguments passed to the driver executable */
  args?: string[];
  /** Arbitrary JSON config object passed to driver.handshake */
  config?: Record<string, unknown>;
  /** Or a built-in URI alias (e.g. "115://0", "s3://bucket", "webdav://...", "/local/path") */
  uri?: string;
}

export interface LLMSettings {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

export interface TMDBSettings {
  apiKey?: string;
  language?: string;
}

export interface DefaultSettings {
  pack?: string;
  watchIntervalSec?: number;
  minConfidence?: number;
}

export interface GlobalConfig {
  llm?: LLMSettings;
  tmdb?: TMDBSettings;
  defaults?: DefaultSettings;
  remotes?: Record<string, RemoteConfig>;
}

export function defaultConfigPath(): string {
  return process.env.TIDYFS_CONFIG?.trim() || path.join(homedir(), '.tidyfs', 'config.yaml');
}

function expandEnvStrings(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => process.env[name] ?? '');
  }
  if (Array.isArray(value)) {
    return value.map(expandEnvStrings);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = expandEnvStrings(v);
    }
    return out;
  }
  return value;
}

export async function loadGlobalConfig(configPath: string = defaultConfigPath()): Promise<GlobalConfig> {
  let raw: string;
  try {
    raw = await fs.readFile(configPath, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { remotes: {} };
    throw err;
  }
  const parsed = YAML.parse(raw) as GlobalConfig | null;
  if (!parsed || typeof parsed !== 'object') return { remotes: {} };
  return expandEnvStrings(parsed) as GlobalConfig;
}

/** Synchronous raw config reader used by env-fallback helpers (LLM / TMDB). */
export function loadGlobalConfigSync(configPath: string = defaultConfigPath()): GlobalConfig {
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed = YAML.parse(raw) as GlobalConfig | null;
    if (!parsed || typeof parsed !== 'object') return { remotes: {} };
    return expandEnvStrings(parsed) as GlobalConfig;
  } catch {
    return { remotes: {} };
  }
}

async function loadRawConfigForWrite(configPath: string): Promise<Record<string, unknown>> {
  try {
    const raw = await fs.readFile(configPath, 'utf8');
    const parsed = YAML.parse(raw) as Record<string, unknown> | null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
}

export async function saveGlobalConfig(cfg: Record<string, unknown>, configPath: string = defaultConfigPath()): Promise<void> {
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  const header = '# Managed by tidyfs settings (safe to edit manually too)\n';
  await fs.writeFile(configPath, header + YAML.stringify(cfg, { indent: 2, lineWidth: 100 }), {
    encoding: 'utf8',
    mode: 0o600,
  });
}

function coerceValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  return raw;
}

/**
 * Dynamically sets a dotted key path (e.g. "llm.model", "tmdb.apiKey",
 * "remotes.my115_inbox.config.qps") and persists it to config.yaml.
 */
export async function setConfigValue(
  dottedKey: string,
  rawValue: string,
  configPath: string = defaultConfigPath(),
): Promise<unknown> {
  const parts = dottedKey
    .split('.')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) throw new Error('Setting key cannot be empty');

  const cfg = await loadRawConfigForWrite(configPath);
  let cur: Record<string, unknown> = cfg;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (!cur[k] || typeof cur[k] !== 'object' || Array.isArray(cur[k])) {
      cur[k] = {};
    }
    cur = cur[k] as Record<string, unknown>;
  }
  const val = coerceValue(rawValue);
  cur[parts[parts.length - 1]] = val;
  await saveGlobalConfig(cfg, configPath);
  return val;
}

export async function unsetConfigValue(dottedKey: string, configPath: string = defaultConfigPath()): Promise<boolean> {
  const parts = dottedKey
    .split('.')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return false;

  const cfg = await loadRawConfigForWrite(configPath);
  let cur: Record<string, unknown> = cfg;
  for (let i = 0; i < parts.length - 1; i++) {
    const next = cur[parts[i]];
    if (!next || typeof next !== 'object' || Array.isArray(next)) return false;
    cur = next as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1];
  if (!(leaf in cur)) return false;
  delete cur[leaf];
  await saveGlobalConfig(cfg, configPath);
  return true;
}

export async function upsertRemote(
  alias: string,
  remote: RemoteConfig,
  configPath: string = defaultConfigPath(),
): Promise<void> {
  const cleanAlias = alias.trim().replace(/:$/, '');
  if (!/^[A-Za-z0-9_-]+$/.test(cleanAlias)) {
    throw new Error(`Invalid remote alias "${alias}" (use letters, digits, _ or -)`);
  }
  const cfg = await loadRawConfigForWrite(configPath);
  if (!cfg.remotes || typeof cfg.remotes !== 'object') {
    cfg.remotes = {};
  }
  (cfg.remotes as Record<string, unknown>)[cleanAlias] = remote;
  await saveGlobalConfig(cfg, configPath);
}

export async function removeRemote(alias: string, configPath: string = defaultConfigPath()): Promise<boolean> {
  const cleanAlias = alias.trim().replace(/:$/, '');
  return unsetConfigValue(`remotes.${cleanAlias}`, configPath);
}

function maskSecretString(s: string): string {
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}***${s.slice(-4)}`;
}

/** Returns a deep copy of config with sensitive fields masked for safe terminal display. */
export function maskConfigSecrets(value: unknown, keyName = ''): unknown {
  if (typeof value === 'string') {
    if (/key|token|secret|cookie|pass/i.test(keyName) && value.length > 0 && !value.startsWith('${')) {
      return maskSecretString(value);
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => maskConfigSecrets(v));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = maskConfigSecrets(v, k);
    }
    return out;
  }
  return value;
}

export function formatSettingsYAML(cfg: GlobalConfig): string {
  const masked = maskConfigSecrets(cfg);
  return YAML.stringify(masked, { indent: 2, lineWidth: 100 });
}
