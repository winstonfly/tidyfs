import { loadGlobalConfig } from '../config/config.js';
import { loadCloud115ConfigFromEnv, Store115 } from './cloud115.js';
import { ExternalDriverStore } from './external_driver.js';
import { LocalStore } from './local.js';
import { S3Store } from './s3.js';
import type { Store } from './store.js';
import { WebDAVStore } from './webdav.js';

/**
 * Opens any supported storage backend from a URI, named remote alias, or local path:
 *  - Named remote alias:  my115:  (configured in ~/.tidyfs/config.yaml)
 *  - Local path:          /Users/me/Downloads
 *  - 115 Cloud:           115://0  or  115://<folder_cid>
 *  - WebDAV:              webdav://user:pass@nas.local:5006/dav/Movies  or  https://...
 *  - S3 / R2 / MinIO:     s3://<bucket>[/<prefix>]
 */
export async function openStore(uri: string, configPath?: string): Promise<Store> {
  const trimmed = uri.trim();

  // Check named remote alias (e.g. "my115:" or bare "my115" when defined in config.yaml)
  const aliasMatch = /^([A-Za-z0-9_-]+):?$/.exec(trimmed);
  if (aliasMatch) {
    const alias = aliasMatch[1];
    const hasColon = trimmed.endsWith(':');
    const cfg = await loadGlobalConfig(configPath);
    const remote = cfg.remotes?.[alias];
    if (remote) {
      if (remote.driver) {
        return ExternalDriverStore.connect({
          command: remote.driver,
          args: remote.args,
          config: remote.config,
        });
      }
      if (remote.uri) {
        return openStore(remote.uri, configPath);
      }
      throw new Error(`Remote "${alias}" must define either "driver" or "uri"`);
    }
    if (hasColon) {
      throw new Error(`Remote alias "${alias}:" not found in tidyfs config.yaml`);
    }
  }

  if (trimmed.startsWith('115://') || trimmed.startsWith('115:')) {
    const cid = trimmed.replace(/^115:\/\/?/, '').replace(/^\/+/, '') || '0';
    return new Store115(loadCloud115ConfigFromEnv(cid));
  }

  if (trimmed.startsWith('webdav://') || trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    const normalized = trimmed.replace(/^webdav:\/\//, 'https://');
    const url = new URL(normalized);
    const username = decodeURIComponent(url.username || process.env.TIDYFS_WEBDAV_USER || '');
    const password = decodeURIComponent(url.password || process.env.TIDYFS_WEBDAV_PASS || '');
    url.username = '';
    url.password = '';
    return new WebDAVStore({
      endpoint: url.toString(),
      username: username || undefined,
      password: password || undefined,
    });
  }

  if (trimmed.startsWith('s3://')) {
    const rest = trimmed.slice('s3://'.length);
    const slashIdx = rest.indexOf('/');
    const bucket = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
    const prefix = slashIdx >= 0 ? rest.slice(slashIdx + 1) : '';
    const endpoint = (process.env.TIDYFS_S3_ENDPOINT || '').trim();
    const accessKeyId = (process.env.TIDYFS_S3_ACCESS_KEY || process.env.AWS_ACCESS_KEY_ID || '').trim();
    const secretAccessKey = (process.env.TIDYFS_S3_SECRET_KEY || process.env.AWS_SECRET_ACCESS_KEY || '').trim();
    const region = (process.env.TIDYFS_S3_REGION || process.env.AWS_REGION || 'auto').trim();
    if (!endpoint || !accessKeyId || !secretAccessKey) {
      throw new Error('S3 credentials missing. Set TIDYFS_S3_ENDPOINT, TIDYFS_S3_ACCESS_KEY, and TIDYFS_S3_SECRET_KEY.');
    }
    return new S3Store({ endpoint, region, bucket, prefix, accessKeyId, secretAccessKey });
  }

  return LocalStore.create(trimmed);
}
