import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Capabilities, FileNode, ScanOptions, Store } from './store.js';

export const TRASH_DIR_NAME = '.tidyfs_trash';

export function normalizeNodeId(p: string): string {
  const replaced = p.trim().replaceAll('\\', '/');
  const cleaned = path.posix.normalize('/' + replaced);
  if (!cleaned || cleaned === '.') return '/';
  if (cleaned.length > 1 && cleaned.endsWith('/')) {
    return cleaned.slice(0, -1);
  }
  return cleaned;
}

export function hashFileSha1(absPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha1');
    const stream = createReadStream(absPath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export class LocalStore implements Store {
  readonly id: string;
  readonly root: string;

  private constructor(rootAbs: string) {
    this.root = rootAbs;
    this.id = `local:${rootAbs}`;
  }

  static async create(rootDir: string): Promise<LocalStore> {
    const abs = path.resolve(rootDir);
    const stat = await fs.stat(abs);
    if (!stat.isDirectory()) {
      throw new Error(`Target path is not a directory: ${abs}`);
    }
    return new LocalStore(abs);
  }

  capabilities(): Capabilities {
    return {
      idBased: false,
      batchMove: false,
      instantUpload: false,
      serverSideMove: true,
    };
  }

  private safeAbs(nodeId: string): string {
    const norm = normalizeNodeId(nodeId);
    const rel = norm.replace(/^\/+/, '');
    const full = path.resolve(this.root, rel);
    const check = path.relative(this.root, full);
    if (check === '..' || check.startsWith(`..${path.sep}`)) {
      throw new Error(`Path escapes store root: ${nodeId}`);
    }
    return full;
  }

  async list(opts: ScanOptions = {}): Promise<FileNode[]> {
    const ignoreTrash = opts.ignoreTrash ?? true;
    const computeSha1 = opts.computeSha1 ?? false;
    const nodes: FileNode[] = [];

    const walk = async (curAbs: string): Promise<void> => {
      const entries = await fs.readdir(curAbs, { withFileTypes: true });
      for (const entry of entries) {
        const name = entry.name;
        if (
          entry.isDirectory() &&
          (name === '.tidyfs' ||
            name === '.git' ||
            name === 'node_modules' ||
            name === '__pycache__' ||
            name === '.build' ||
            name === 'target' ||
            name === '.venv')
        ) {
          continue;
        }
        if (ignoreTrash && entry.isDirectory() && name === TRASH_DIR_NAME) continue;
        if (name === '.DS_Store' || name === '.localized') continue;

        const abs = path.join(curAbs, name);
        const relOs = path.relative(this.root, abs);
        const relPosix = normalizeNodeId(relOs.split(path.sep).join('/'));
        const parentPosix = path.posix.dirname(relPosix);

        let stat;
        try {
          stat = await fs.lstat(abs);
        } catch {
          continue;
        }
        if (stat.isSymbolicLink()) continue;

        let sha1 = '';
        if (!stat.isDirectory() && computeSha1) {
          sha1 = await hashFileSha1(abs);
        }

        nodes.push({
          storeId: this.id,
          nodeId: relPosix,
          parentId: parentPosix,
          relPath: relPosix,
          name,
          size: stat.size,
          sha1,
          isDir: stat.isDirectory(),
          modTime: stat.mtime.toISOString(),
        });

        if (stat.isDirectory()) {
          await walk(abs);
        }
      }
    };

    await walk(this.root);
    nodes.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
    return nodes;
  }

  async mkdir(parentId: string, name: string): Promise<{ nodeId: string; existed: boolean }> {
    if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) {
      throw new Error(`Invalid directory name: ${name}`);
    }
    const targetId = normalizeNodeId(path.posix.join(normalizeNodeId(parentId), name));
    const abs = this.safeAbs(targetId);

    try {
      const stat = await fs.stat(abs);
      if (!stat.isDirectory()) {
        throw new Error(`Target exists and is not a directory: ${targetId}`);
      }
      return { nodeId: targetId, existed: true };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    await fs.mkdir(abs);
    return { nodeId: targetId, existed: false };
  }

  async move(nodeId: string, dstParentId: string, newName?: string): Promise<string> {
    const srcId = normalizeNodeId(nodeId);
    const srcAbs = this.safeAbs(srcId);
    const targetName = newName && newName.length > 0 ? newName : path.posix.basename(srcId);
    if (targetName === '.' || targetName === '..' || /[\\/]/.test(targetName)) {
      throw new Error(`Invalid target name: ${targetName}`);
    }

    const dstParentNorm = normalizeNodeId(dstParentId);
    const dstParentAbs = this.safeAbs(dstParentNorm);
    const parentStat = await fs.stat(dstParentAbs).catch(() => null);
    if (!parentStat || !parentStat.isDirectory()) {
      throw new Error(`Destination parent directory does not exist: ${dstParentNorm}`);
    }

    const dstId = normalizeNodeId(path.posix.join(dstParentNorm, targetName));
    const dstAbs = this.safeAbs(dstId);
    if (srcAbs === dstAbs) return dstId;

    const existing = await fs.stat(dstAbs).catch(() => null);
    if (existing) {
      throw new Error(`Destination already exists: ${dstId}`);
    }

    await fs.rename(srcAbs, dstAbs);
    return dstId;
  }

  async rename(nodeId: string, newName: string): Promise<string> {
    const srcId = normalizeNodeId(nodeId);
    const parentId = path.posix.dirname(srcId);
    return this.move(srcId, parentId, newName);
  }

  async put(parentId: string, name: string, data: string | Buffer): Promise<string> {
    if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) {
      throw new Error(`Invalid file name: ${name}`);
    }
    const targetId = normalizeNodeId(path.posix.join(normalizeNodeId(parentId), name));
    const abs = this.safeAbs(targetId);

    const existing = await fs.stat(abs).catch(() => null);
    if (existing) {
      throw new Error(`File already exists: ${targetId}`);
    }
    await fs.writeFile(abs, data);
    return targetId;
  }

  async putOverwrite(parentId: string, name: string, data: string | Buffer): Promise<string> {
    if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) {
      throw new Error(`Invalid file name: ${name}`);
    }
    const targetId = normalizeNodeId(path.posix.join(normalizeNodeId(parentId), name));
    const abs = this.safeAbs(targetId);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, data);
    return targetId;
  }

  async read(nodeId: string): Promise<Buffer> {
    const abs = this.safeAbs(nodeId);
    return fs.readFile(abs);
  }

  async openReadStream(nodeId: string): Promise<Readable> {
    const abs = this.safeAbs(nodeId);
    return createReadStream(abs, { highWaterMark: 1024 * 1024 });
  }

  async putStream(parentId: string, name: string, stream: Readable, _size: number): Promise<string> {
    if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) {
      throw new Error(`Invalid file name: ${name}`);
    }
    const targetId = normalizeNodeId(path.posix.join(normalizeNodeId(parentId), name));
    const abs = this.safeAbs(targetId);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    const tmpAbs = `${abs}.tidyfs-tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      await pipeline(stream, createWriteStream(tmpAbs, { highWaterMark: 1024 * 1024 }));
      await fs.rename(tmpAbs, abs);
    } catch (err) {
      await fs.unlink(tmpAbs).catch(() => {});
      throw err;
    }
    return targetId;
  }

  /** Fast OS-level file copy (APFS clonefile on macOS, copy_file_range on Linux). */
  async copyFromLocal(srcAbs: string, parentId: string, name: string): Promise<string> {
    if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) {
      throw new Error(`Invalid file name: ${name}`);
    }
    const targetId = normalizeNodeId(path.posix.join(normalizeNodeId(parentId), name));
    const abs = this.safeAbs(targetId);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    const tmpAbs = `${abs}.tidyfs-tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      await fs.copyFile(srcAbs, tmpAbs);
      await fs.rename(tmpAbs, abs);
    } catch (err) {
      await fs.unlink(tmpAbs).catch(() => {});
      throw err;
    }
    return targetId;
  }

  async remove(nodeId: string): Promise<void> {
    const norm = normalizeNodeId(nodeId);
    if (norm === '/') {
      throw new Error('Refusing to remove store root');
    }
    const abs = this.safeAbs(norm);
    try {
      const stat = await fs.lstat(abs);
      if (stat.isDirectory()) {
        await fs.rmdir(abs);
      } else {
        await fs.unlink(abs);
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
  }

  async exists(nodeId: string): Promise<boolean> {
    const abs = this.safeAbs(nodeId);
    try {
      await fs.stat(abs);
      return true;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {}
}
