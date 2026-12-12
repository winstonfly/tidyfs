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

export interface GlobalConfig {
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
