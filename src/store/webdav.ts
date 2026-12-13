import * as path from 'node:path';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { normalizeNodeId, TRASH_DIR_NAME } from './local.js';
import type { Capabilities, FileNode, ScanOptions, Store } from './store.js';

export interface WebDAVConfig {
  endpoint: string; // e.g. https://nas.local:5006/dav/Movies
  username?: string;
  password?: string;
}

/**
 * Zero-dependency WebDAV Store (compatible with Alist/OpenList, Synology, Nextcloud).
 */
export class WebDAVStore implements Store {
  readonly id: string;
  readonly root: string;
  private readonly baseUrl: string;
  private readonly authHeader?: string;

  constructor(cfg: WebDAVConfig) {
    this.baseUrl = cfg.endpoint.replace(/\/+$/, '');
    this.root = this.baseUrl;
    this.id = `webdav:${this.baseUrl}`;
    if (cfg.username || cfg.password) {
      const token = Buffer.from(`${cfg.username ?? ''}:${cfg.password ?? ''}`).toString('base64');
      this.authHeader = `Basic ${token}`;
    }
  }

  capabilities(): Capabilities {
    return {
      idBased: false,
      batchMove: false,
      instantUpload: false,
      serverSideMove: true,
    };
  }

  private urlFor(nodeId: string): string {
    const norm = normalizeNodeId(nodeId);
    if (norm === '/') return `${this.baseUrl}/`;
    const encoded = norm
      .split('/')
      .filter(Boolean)
      .map((s) => encodeURIComponent(s))
      .join('/');
    return `${this.baseUrl}/${encoded}`;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      ...(this.authHeader ? { Authorization: this.authHeader } : {}),
      ...extra,
    };
  }

  async list(opts: ScanOptions = {}): Promise<FileNode[]> {
    const ignoreTrash = opts.ignoreTrash ?? true;
    const nodes: FileNode[] = [];
    const basePathname = new URL(this.baseUrl).pathname.replace(/\/+$/, '');

    const walk = async (relDir: string): Promise<void> => {
      const res = await fetch(this.urlFor(relDir), {
        method: 'PROPFIND',
        headers: this.headers({ Depth: '1', 'Content-Type': 'application/xml' }),
      });
      if (!res.ok && res.status !== 207) {
        throw new Error(`WebDAV PROPFIND ${relDir} failed: HTTP ${res.status}`);
      }
      const xml = await res.text();
      const responses = xml.match(/<[\w:]*response[\s\S]*?<\/[\w:]*response>/gi) ?? [];

      for (const block of responses) {
        const hrefMatch = /<[\w:]*href[^>]*>([\s\S]*?)<\/[\w:]*href>/i.exec(block);
        if (!hrefMatch) continue;
        const decodedHref = decodeURIComponent(hrefMatch[1].trim()).replace(/\/+$/, '');
        if (decodedHref === basePathname || decodedHref === `${basePathname}${relDir === '/' ? '' : relDir}`) {
          continue;
        }
        const rel = normalizeNodeId(decodedHref.startsWith(basePathname) ? decodedHref.slice(basePathname.length) : decodedHref);
        if (rel === '/' || rel === relDir) continue;

        const name = path.posix.basename(rel);
        const isDir = /<[\w:]*collection\b/i.test(block);
        if (ignoreTrash && isDir && name === TRASH_DIR_NAME) continue;

        const sizeMatch = /<[\w:]*getcontentlength[^>]*>(\d+)<\/[\w:]*getcontentlength>/i.exec(block);
        const modMatch = /<[\w:]*getlastmodified[^>]*>([\s\S]*?)<\/[\w:]*getlastmodified>/i.exec(block);

        nodes.push({
          storeId: this.id,
          nodeId: rel,
          parentId: path.posix.dirname(rel),
          relPath: rel,
          name,
          size: sizeMatch ? Number(sizeMatch[1]) : 0,
          sha1: '',
          isDir,
          modTime: modMatch ? new Date(modMatch[1].trim()).toISOString() : new Date().toISOString(),
        });

        if (isDir) await walk(rel);
      }
    };

    await walk('/');
    nodes.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    return nodes;
  }

  async mkdir(parentId: string, name: string): Promise<{ nodeId: string; existed: boolean }> {
    const targetId = normalizeNodeId(path.posix.join(normalizeNodeId(parentId), name));
    const res = await fetch(this.urlFor(targetId), { method: 'MKCOL', headers: this.headers() });
    if (res.status === 405) return { nodeId: targetId, existed: true };
    if (!res.ok) throw new Error(`WebDAV MKCOL ${targetId} failed: HTTP ${res.status}`);
    return { nodeId: targetId, existed: false };
  }

  async move(nodeId: string, dstParentId: string, newName?: string): Promise<string> {
    const srcId = normalizeNodeId(nodeId);
    const targetName = newName || path.posix.basename(srcId);
    const dstId = normalizeNodeId(path.posix.join(normalizeNodeId(dstParentId), targetName));
    const res = await fetch(this.urlFor(srcId), {
      method: 'MOVE',
      headers: this.headers({ Destination: this.urlFor(dstId), Overwrite: 'F' }),
    });
    if (!res.ok) throw new Error(`WebDAV MOVE ${srcId} -> ${dstId} failed: HTTP ${res.status}`);
    return dstId;
  }

  async rename(nodeId: string, newName: string): Promise<string> {
    const srcId = normalizeNodeId(nodeId);
    return this.move(srcId, path.posix.dirname(srcId), newName);
  }

  async put(parentId: string, name: string, data: string | Buffer): Promise<string> {
    const targetId = normalizeNodeId(path.posix.join(normalizeNodeId(parentId), name));
    const body = typeof data === 'string' ? data : new Uint8Array(data);
    const res = await fetch(this.urlFor(targetId), { method: 'PUT', headers: this.headers(), body });
    if (!res.ok) throw new Error(`WebDAV PUT ${targetId} failed: HTTP ${res.status}`);
    return targetId;
  }

  async putOverwrite(parentId: string, name: string, data: string | Buffer): Promise<string> {
    return this.put(parentId, name, data);
  }

  async read(nodeId: string): Promise<Buffer> {
    const res = await fetch(this.urlFor(nodeId), { method: 'GET', headers: this.headers() });
    if (!res.ok) throw new Error(`WebDAV GET ${nodeId} failed: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async openReadStream(nodeId: string): Promise<Readable> {
    const res = await fetch(this.urlFor(nodeId), { method: 'GET', headers: this.headers() });
    if (!res.ok || !res.body) throw new Error(`WebDAV GET stream ${nodeId} failed: HTTP ${res.status}`);
    return Readable.fromWeb(res.body as unknown as NodeWebReadableStream);
  }

  async putStream(parentId: string, name: string, stream: Readable, size: number): Promise<string> {
    const targetId = normalizeNodeId(path.posix.join(normalizeNodeId(parentId), name));
    const extra: Record<string, string> = size >= 0 ? { 'Content-Length': String(size) } : {};
    const res = await fetch(this.urlFor(targetId), {
      method: 'PUT',
      headers: this.headers(extra),
      body: Readable.toWeb(stream) as unknown as BodyInit,
      duplex: 'half',
    } as RequestInit);
    if (!res.ok) throw new Error(`WebDAV PUT stream ${targetId} failed: HTTP ${res.status}`);
    return targetId;
  }

  async remove(nodeId: string): Promise<void> {
    const res = await fetch(this.urlFor(nodeId), { method: 'DELETE', headers: this.headers() });
    if (!res.ok && res.status !== 404) {
      throw new Error(`WebDAV DELETE ${nodeId} failed: HTTP ${res.status}`);
    }
  }

  async exists(nodeId: string): Promise<boolean> {
    const res = await fetch(this.urlFor(nodeId), { method: 'HEAD', headers: this.headers() });
    return res.ok;
  }
}
