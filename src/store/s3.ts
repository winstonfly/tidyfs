import { createHash, createHmac } from 'node:crypto';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { normalizeNodeId, TRASH_DIR_NAME } from './local.js';
import type { Capabilities, FileNode, ScanOptions, Store } from './store.js';

export interface S3Config {
  endpoint: string; // e.g. https://<account>.r2.cloudflarestorage.com or https://s3.us-east-1.amazonaws.com
  region: string; // e.g. "auto" for R2, "us-east-1" for AWS
  bucket: string;
  prefix?: string; // Optional root prefix inside bucket
  accessKeyId: string;
  secretAccessKey: string;
}

function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

/**
 * Zero-dependency S3-compatible Store using native AWS Signature V4.
 * Compatible with AWS S3, Cloudflare R2, MinIO, and Aliyun OSS.
 */
export class S3Store implements Store {
  readonly id: string;
  readonly root: string;
  private readonly endpoint: string;
  private readonly prefix: string;

  constructor(private cfg: S3Config) {
    this.endpoint = cfg.endpoint.replace(/\/+$/, '');
    this.prefix = (cfg.prefix ?? '').replace(/^\/+|\/+$/g, '');
    this.root = this.prefix ? `s3://${cfg.bucket}/${this.prefix}` : `s3://${cfg.bucket}`;
    this.id = this.root;
  }

  capabilities(): Capabilities {
    return {
      idBased: false,
      batchMove: false,
      instantUpload: false,
      serverSideMove: false, // S3 move = CopyObject + DeleteObject
    };
  }

  private keyFor(nodeId: string): string {
    const rel = normalizeNodeId(nodeId).replace(/^\/+/, '');
    return this.prefix ? (rel ? `${this.prefix}/${rel}` : this.prefix) : rel;
  }

  private async signedFetch(
    method: string,
    objectPath: string,
    query: Record<string, string> = {},
    extraHeaders: Record<string, string> = {},
    body: string | Buffer | Readable = '',
  ): Promise<Response> {
    const url = new URL(`${this.endpoint}/${this.cfg.bucket}${objectPath ? `/${objectPath}` : ''}`);
    const sortedQuery = Object.entries(query).sort(([a], [b]) => a.localeCompare(b));
    for (const [k, v] of sortedQuery) url.searchParams.set(k, v);

    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const isStream = body instanceof Readable;
    const payloadHash = isStream ? 'UNSIGNED-PAYLOAD' : sha256Hex(body);

    const headers: Record<string, string> = {
      host: url.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      ...Object.fromEntries(Object.entries(extraHeaders).map(([k, v]) => [k.toLowerCase(), v])),
    };

    const signedHeaderKeys = Object.keys(headers).sort();
    const canonicalHeaders = signedHeaderKeys.map((k) => `${k}:${headers[k].trim()}\n`).join('');
    const signedHeaders = signedHeaderKeys.join(';');
    const canonicalQuery = sortedQuery
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');

    const canonicalRequest = [
      method,
      url.pathname,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const scope = `${dateStamp}/${this.cfg.region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');

    const kDate = hmac(`AWS4${this.cfg.secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, this.cfg.region);
    const kService = hmac(kRegion, 's3');
    const kSigning = hmac(kService, 'aws4_request');
    const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');

    headers.authorization = `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const fetchBody = method === 'GET' || method === 'HEAD' || method === 'DELETE'
      ? undefined
      : isStream
        ? (Readable.toWeb(body) as unknown as BodyInit)
        : typeof body === 'string'
          ? body
          : new Uint8Array(body);

    const init: RequestInit & { duplex?: 'half' } = { method, headers, body: fetchBody };
    if (isStream) init.duplex = 'half';
    return fetch(url.toString(), init);
  }

  async list(opts: ScanOptions = {}): Promise<FileNode[]> {
    const ignoreTrash = opts.ignoreTrash ?? true;
    const nodes: FileNode[] = [];
    let continuationToken = '';

    while (true) {
      const query: Record<string, string> = { 'list-type': '2' };
      if (this.prefix) query.prefix = `${this.prefix}/`;
      if (continuationToken) query['continuation-token'] = continuationToken;

      const res = await this.signedFetch('GET', '', query);
      if (!res.ok) throw new Error(`S3 ListObjectsV2 failed: HTTP ${res.status}`);
      const xml = await res.text();

      const contents = xml.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? [];
      for (const block of contents) {
        const key = /<Key>([\s\S]*?)<\/Key>/.exec(block)?.[1] ?? '';
        if (!key || key.endsWith('/')) continue;
        const stripped = this.prefix && key.startsWith(`${this.prefix}/`) ? key.slice(this.prefix.length + 1) : key;
        const rel = normalizeNodeId(stripped);
        if (ignoreTrash && rel.startsWith(`/${TRASH_DIR_NAME}/`)) continue;

        const size = Number(/<Size>(\d+)<\/Size>/.exec(block)?.[1] ?? 0);
        const mod = /<LastModified>([\s\S]*?)<\/LastModified>/.exec(block)?.[1] ?? new Date().toISOString();

        nodes.push({
          storeId: this.id,
          nodeId: rel,
          parentId: path.posix.dirname(rel),
          relPath: rel,
          name: path.posix.basename(rel),
          size,
          sha1: '',
          isDir: false,
          modTime: mod,
        });
      }

      const nextToken = /<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1];
      if (!nextToken) break;
      continuationToken = nextToken;
    }

    nodes.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    return nodes;
  }

  async mkdir(parentId: string, name: string): Promise<{ nodeId: string; existed: boolean }> {
    // S3 prefixes are virtual; return deterministic normalized path without extra PUT.
    const targetId = normalizeNodeId(path.posix.join(normalizeNodeId(parentId), name));
    return { nodeId: targetId, existed: true };
  }

  async move(nodeId: string, dstParentId: string, newName?: string): Promise<string> {
    const srcId = normalizeNodeId(nodeId);
    const targetName = newName || path.posix.basename(srcId);
    const dstId = normalizeNodeId(path.posix.join(normalizeNodeId(dstParentId), targetName));
    if (srcId === dstId) return dstId;

    const srcKey = this.keyFor(srcId);
    const dstKey = this.keyFor(dstId);
    const copyRes = await this.signedFetch('PUT', dstKey, {}, {
      'x-amz-copy-source': encodeURI(`/${this.cfg.bucket}/${srcKey}`),
    });
    if (!copyRes.ok) throw new Error(`S3 CopyObject failed: HTTP ${copyRes.status}`);

    await this.remove(srcId);
    return dstId;
  }

  async rename(nodeId: string, newName: string): Promise<string> {
    const srcId = normalizeNodeId(nodeId);
    return this.move(srcId, path.posix.dirname(srcId), newName);
  }

  async put(parentId: string, name: string, data: string | Buffer): Promise<string> {
    const targetId = normalizeNodeId(path.posix.join(normalizeNodeId(parentId), name));
    const key = this.keyFor(targetId);
    const res = await this.signedFetch('PUT', key, {}, {}, data);
    if (!res.ok) throw new Error(`S3 PutObject failed: HTTP ${res.status}`);
    return targetId;
  }

  async putOverwrite(parentId: string, name: string, data: string | Buffer): Promise<string> {
    return this.put(parentId, name, data);
  }

  async read(nodeId: string): Promise<Buffer> {
    const key = this.keyFor(nodeId);
    const res = await this.signedFetch('GET', key);
    if (!res.ok) throw new Error(`S3 GetObject failed: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async openReadStream(nodeId: string): Promise<Readable> {
    const key = this.keyFor(nodeId);
    const res = await this.signedFetch('GET', key);
    if (!res.ok || !res.body) throw new Error(`S3 GetObject stream failed: HTTP ${res.status}`);
    return Readable.fromWeb(res.body as unknown as NodeWebReadableStream);
  }

  async putStream(parentId: string, name: string, stream: Readable, size: number): Promise<string> {
    const targetId = normalizeNodeId(path.posix.join(normalizeNodeId(parentId), name));
    const key = this.keyFor(targetId);
    const extra: Record<string, string> = size >= 0 ? { 'content-length': String(size) } : {};
    const res = await this.signedFetch('PUT', key, {}, extra, stream);
    if (!res.ok) throw new Error(`S3 PutObject stream failed: HTTP ${res.status}`);
    return targetId;
  }

  async remove(nodeId: string): Promise<void> {
    const key = this.keyFor(nodeId);
    const res = await this.signedFetch('DELETE', key);
    if (!res.ok && res.status !== 404) {
      throw new Error(`S3 DeleteObject failed: HTTP ${res.status}`);
    }
  }

  async exists(nodeId: string): Promise<boolean> {
    const key = this.keyFor(nodeId);
    const res = await this.signedFetch('HEAD', key);
    return res.ok;
  }
}
