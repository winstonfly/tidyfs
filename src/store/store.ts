import type { Readable } from 'node:stream';

export interface Capabilities {
  idBased: boolean; // true for 115/GDrive, false for Local/S3
  batchMove: boolean; // true for 115 coalesced batch move
  instantUpload: boolean; // true for 115 SHA1 rapid upload
  serverSideMove: boolean; // false for S3 (copy+delete)
}

export interface FileNode {
  storeId: string;
  nodeId: string; // Normalized POSIX rel path for Local/S3, remote ID for 115
  parentId: string;
  relPath: string; // Always normalized POSIX path rooted at "/"
  name: string;
  size: number;
  sha1: string;
  isDir: boolean;
  modTime: string; // ISO-8601 UTC
}

export interface ScanOptions {
  computeSha1?: boolean;
  ignoreTrash?: boolean;
}

export interface Store {
  readonly id: string;
  readonly root: string;
  capabilities(): Capabilities;
  list(opts?: ScanOptions): Promise<FileNode[]>;
  mkdir(parentId: string, name: string): Promise<{ nodeId: string; existed: boolean }>;
  move(nodeId: string, dstParentId: string, newName?: string): Promise<string>;
  rename(nodeId: string, newName: string): Promise<string>;
  put(parentId: string, name: string, data: string | Buffer): Promise<string>;
  /** Write or overwrite a file (used by sync/bisync updates). Defaults to `put` when omitted. */
  putOverwrite?(parentId: string, name: string, data: string | Buffer): Promise<string>;
  /** Read raw file bytes (small files / fallback). */
  read?(nodeId: string): Promise<Buffer>;
  /** Open a constant-memory readable stream for large-file sync (e.g. multi-GB video/ISO). */
  openReadStream?(nodeId: string): Promise<Readable>;
  /** Stream-write a file with constant memory (overwriting if it exists). */
  putStream?(parentId: string, name: string, stream: Readable, size: number): Promise<string>;
  remove(nodeId: string): Promise<void>;
  exists(nodeId: string): Promise<boolean>;
  close?(): Promise<void> | void;
}
