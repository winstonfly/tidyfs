import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as path from 'node:path';
import { normalizeNodeId, TRASH_DIR_NAME } from './local.js';
import { RateLimiter, withBackoff } from './ratelimit.js';
import type { Capabilities, FileNode, ScanOptions, Store } from './store.js';

export interface Cloud115Config {
  accessToken: string; // 115 OpenAPI Bearer token (TIDYFS_115_TOKEN)
  rootCid: string; // Root folder CID (default "0" for drive root)
  baseUrl?: string; // Default https://proapi.115.com/open
  qps?: number; // Default 1.5 req/s to stay safely under 115 anti-risk limits
}

export interface File115Hashes {
  sha1: string; // Uppercase 40-char SHA1 of full file
  preSha1: string; // Uppercase 40-char SHA1 of first 128KB (131072 bytes)
  size: number;
}

export interface RapidUploadResult {
  instant: boolean; // true if 115 rapid-upload succeeded immediately (0 bytes uploaded)
  fileId?: string;
  uploadUrl?: string;
}

/**
 * Single-pass streaming hash for 115 rapid upload: computes BOTH full SHA1
 * and first-128KB pre_sha1 without reading the file twice.
 */
export function hashFileFor115(absPath: string): Promise<File115Hashes> {
  const PRE_BYTES = 128 * 1024;
  return new Promise((resolve, reject) => {
    const fullHash = createHash('sha1');
    const preHash = createHash('sha1');
    let totalSize = 0;
    let preRemaining = PRE_BYTES;

    const stream = createReadStream(absPath, { highWaterMark: 256 * 1024 });
    stream.on('data', (chunk: string | Buffer) => {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      totalSize += buf.length;
      fullHash.update(buf);
      if (preRemaining > 0) {
        const slice = buf.length <= preRemaining ? buf : buf.subarray(0, preRemaining);
        preHash.update(slice);
        preRemaining -= slice.length;
      }
    });
    stream.on('error', reject);
    stream.on('end', () => {
      resolve({
        sha1: fullHash.digest('hex').toUpperCase(),
        preSha1: preHash.digest('hex').toUpperCase(),
        size: totalSize,
      });
    });
  });
}

export function loadCloud115ConfigFromEnv(rootCid = '0'): Cloud115Config {
  const token = (process.env.TIDYFS_115_TOKEN || '').trim();
  return {
    accessToken: token,
    rootCid: rootCid || '0',
    baseUrl: (process.env.TIDYFS_115_BASE_URL || 'https://proapi.115.com/open').trim().replace(/\/+$/, ''),
    qps: Number(process.env.TIDYFS_115_QPS) || 1.5,
  };
}

/**
 * Store115 implements the tidyfs Storage VFS for 115 Cloud OpenAPI.
 * Features:
 *  - ID-based addressing (fid/cid)
 *  - Built-in token-bucket rate limiter & risk backoff
 *  - Batch move coalescing
 *  - Single-pass SHA1 + 128KB rapid upload
 */
export class Store115 implements Store {
  readonly id: string;
  readonly root: string;
  private readonly baseUrl: string;
  private readonly limiter: RateLimiter;

  constructor(private cfg: Cloud115Config) {
    if (!cfg.accessToken) {
      throw new Error('115 access token missing. Set TIDYFS_115_TOKEN.');
    }
    this.root = cfg.rootCid || '0';
    this.id = `115:${this.root}`;
    this.baseUrl = (cfg.baseUrl || 'https://proapi.115.com/open').replace(/\/+$/, '');
    this.limiter = new RateLimiter(cfg.qps ?? 1.5);
  }

  capabilities(): Capabilities {
    return {
      idBased: true,
      batchMove: true,
      instantUpload: true,
      serverSideMove: true,
    };
  }

  private async api<T>(method: 'GET' | 'POST', endpoint: string, params?: Record<string, string>): Promise<T> {
    return withBackoff(
      async () => {
        await this.limiter.acquire();
        const url = new URL(`${this.baseUrl}${endpoint}`);
        const headers: Record<string, string> = {
          Authorization: `Bearer ${this.cfg.accessToken}`,
          Accept: 'application/json',
        };

        let body: string | undefined;
        if (method === 'GET' && params) {
          for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
        } else if (method === 'POST' && params) {
          headers['Content-Type'] = 'application/x-www-form-urlencoded';
          body = new URLSearchParams(params).toString();
        }

        const res = await fetch(url.toString(), { method, headers, body });
        if (res.status === 429 || res.status >= 500) {
          throw new Error(`115 rate-limited/transient HTTP ${res.status}`);
        }
        if (!res.ok) {
          throw new Error(`115 HTTP ${res.status}: ${await res.text()}`);
        }
        const json = (await res.json()) as { state?: boolean; message?: string; code?: number; data?: T };
        if (json.state === false) {
          throw new Error(`115 API error (${json.code ?? 0}): ${json.message ?? 'unknown'}`);
        }
        return (json.data ?? json) as T;
      },
      {
        maxRetries: 4,
        baseDelayMs: 800,
        shouldRetry: (err) => /429|transient|network|fetch/i.test(String(err)),
      },
    );
  }

  private normalizeCid(nodeId: string): string {
    return nodeId === '/' || nodeId === '' ? this.root : nodeId;
  }

  async list(opts: ScanOptions = {}): Promise<FileNode[]> {
    const ignoreTrash = opts.ignoreTrash ?? true;
    const nodes: FileNode[] = [];

    const walk = async (cid: string, relDir: string): Promise<void> => {
      let offset = 0;
      const limit = 200;
      while (true) {
        const items = await this.api<
          Array<{
            fid?: string;
            cid?: string;
            fn?: string;
            fs?: number;
            sha1?: string;
            fc?: string; // "0" = dir, "1" = file
            upt?: number;
          }>
        >('GET', '/ufile/files', {
          cid,
          limit: String(limit),
          offset: String(offset),
          show_dir: '1',
        });

        const list = Array.isArray(items) ? items : [];
        for (const item of list) {
          const name = item.fn || '';
          if (!name) continue;
          const isDir = item.fc === '0' || (!item.fid && Boolean(item.cid));
          if (ignoreTrash && isDir && name === TRASH_DIR_NAME) continue;

          const nodeId = String(item.fid || item.cid || '');
          const relPath = normalizeNodeId(path.posix.join(relDir, name));
          nodes.push({
            storeId: this.id,
            nodeId,
            parentId: cid === this.root ? '/' : cid,
            relPath,
            name,
            size: Number(item.fs ?? 0),
            sha1: String(item.sha1 ?? '').toLowerCase(),
            isDir,
            modTime: item.upt ? new Date(item.upt * 1000).toISOString() : new Date().toISOString(),
          });

          if (isDir && nodeId) {
            await walk(nodeId, relPath);
          }
        }

        if (list.length < limit) break;
        offset += limit;
      }
    };

    await walk(this.root, '/');
    nodes.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    return nodes;
  }

  async mkdir(parentId: string, name: string): Promise<{ nodeId: string; existed: boolean }> {
    const pid = this.normalizeCid(parentId);
    const data = await this.api<{ file_id?: string; cid?: string; existed?: boolean }>('POST', '/folder/add', {
      pid,
      file_name: name,
    });
    const nodeId = String(data.file_id || data.cid || '');
    return { nodeId, existed: Boolean(data.existed) };
  }

  async move(nodeId: string, dstParentId: string, newName?: string): Promise<string> {
    const toCid = this.normalizeCid(dstParentId);
    await this.api('POST', '/ufile/move', {
      file_ids: nodeId,
      to_cid: toCid,
    });
    if (newName) {
      await this.rename(nodeId, newName);
    }
    return nodeId;
  }

  /**
   * 115-specific batch move coalescing (moves up to 100 files in 1 API call).
   */
  async batchMove(nodeIds: string[], dstParentId: string): Promise<void> {
    if (nodeIds.length === 0) return;
    const toCid = this.normalizeCid(dstParentId);
    for (let i = 0; i < nodeIds.length; i += 100) {
      const chunk = nodeIds.slice(i, i + 100);
      await this.api('POST', '/ufile/move', {
        file_ids: chunk.join(','),
        to_cid: toCid,
      });
    }
  }

  async rename(nodeId: string, newName: string): Promise<string> {
    await this.api('POST', '/ufile/update', {
      file_id: nodeId,
      file_name: newName,
    });
    return nodeId;
  }

  async put(parentId: string, name: string, data: string | Buffer): Promise<string> {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    const sha1 = createHash('sha1').update(buf).digest('hex').toUpperCase();
    const res = await this.rapidUpload(parentId, name, buf.length, sha1, sha1);
    if (res.instant && res.fileId) return res.fileId;
    if (res.uploadUrl) {
      const putRes = await fetch(res.uploadUrl, { method: 'PUT', body: new Uint8Array(buf) });
      if (!putRes.ok) throw new Error(`115 put upload failed: HTTP ${putRes.status}`);
      return res.fileId || `${this.normalizeCid(parentId)}/${name}`;
    }
    throw new Error(`115 put failed: no upload URL returned for ${name}`);
  }

  async rapidUpload(
    parentId: string,
    name: string,
    size: number,
    sha1: string,
    preSha1: string,
  ): Promise<RapidUploadResult> {
    const target = `U_1_${this.normalizeCid(parentId)}`;
    const data = await this.api<{
      status?: number; // 2 = instant rapid upload hit, 1 = upload needed
      file_id?: string;
      pick_code?: string;
      upload_url?: string;
    }>('POST', '/upload/init', {
      file_name: name,
      file_size: String(size),
      target,
      fileid: sha1.toUpperCase(),
      preid: preSha1.toUpperCase(),
    });
    return {
      instant: data.status === 2,
      fileId: data.file_id ? String(data.file_id) : undefined,
      uploadUrl: data.upload_url,
    };
  }

  async remove(nodeId: string): Promise<void> {
    await this.api('POST', '/ufile/delete', { file_ids: nodeId });
  }

  async exists(nodeId: string): Promise<boolean> {
    try {
      await this.api('GET', '/ufile/info', { file_id: nodeId });
      return true;
    } catch {
      return false;
    }
  }
}
