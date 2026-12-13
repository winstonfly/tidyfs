import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import * as readline from 'node:readline';
import type { Capabilities, FileNode, ScanOptions, Store } from './store.js';

export interface ExternalDriverOptions {
  command: string; // Executable or command line (e.g. "tidyfs-driver-115" or "node ./driver.mjs")
  args?: string[];
  config?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface HandshakeResult {
  protocolVersion: string;
  name: string;
  version: string;
  storeId: string;
  root: string;
  capabilities: Capabilities;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

function splitCommand(command: string, extraArgs?: string[]): { bin: string; args: string[] } {
  const parts = command.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) throw new Error('Empty driver command');
  return {
    bin: parts[0],
    args: [...parts.slice(1), ...(extraArgs ?? [])],
  };
}

/**
 * ExternalDriverStore implements Store by communicating with any out-of-process
 * TSP v1 plugin over newline-delimited JSON-RPC 2.0 (stdin/stdout).
 */
export class ExternalDriverStore implements Store {
  readonly id: string;
  readonly root: string;
  readonly handshake: HandshakeResult;

  private proc: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private readonly timeoutMs: number;
  private stderrChunks: string[] = [];

  private constructor(
    proc: ChildProcessWithoutNullStreams,
    handshake: HandshakeResult,
    timeoutMs: number,
    pending: Map<number, PendingRequest>,
    stderrChunks: string[],
  ) {
    this.proc = proc;
    this.handshake = handshake;
    this.id = handshake.storeId;
    this.root = handshake.root;
    this.timeoutMs = timeoutMs;
    this.pending = pending;
    this.stderrChunks = stderrChunks;
  }

  static async connect(opts: ExternalDriverOptions): Promise<ExternalDriverStore> {
    const { bin, args } = splitCommand(opts.command, opts.args);
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const proc = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });

    const pending = new Map<number, PendingRequest>();
    const stderrChunks: string[] = [];

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk: string) => {
      stderrChunks.push(chunk);
      if (stderrChunks.length > 30) stderrChunks.shift();
    });

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: { id?: number; result?: unknown; error?: { code?: number; message?: string } };
      try {
        msg = JSON.parse(trimmed) as typeof msg;
      } catch {
        return;
      }
      if (msg.id === undefined) return;
      const req = pending.get(msg.id);
      if (!req) return;
      clearTimeout(req.timer);
      pending.delete(msg.id);
      if (msg.error) {
        req.reject(new Error(`Driver RPC error (${msg.error.code ?? -32000}): ${msg.error.message ?? 'unknown'}`));
      } else {
        req.resolve(msg.result);
      }
    });

    proc.on('exit', (code, signal) => {
      const stderrTail = stderrChunks.join('').trim();
      const reason = `Driver process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${stderrTail ? `: ${stderrTail}` : ''}`;
      for (const req of pending.values()) {
        clearTimeout(req.timer);
        req.reject(new Error(reason));
      }
      pending.clear();
    });

    const callRaw = <T>(id: number, method: string, params: Record<string, unknown>): Promise<T> => {
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Driver RPC timeout after ${timeoutMs}ms on ${method}`));
        }, timeoutMs);
        pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    };

    const hs = await callRaw<HandshakeResult>(0, 'driver.handshake', { config: opts.config ?? {} });
    if (!hs || !hs.storeId || !hs.capabilities) {
      proc.kill();
      throw new Error('Invalid driver.handshake response: missing storeId or capabilities');
    }

    return new ExternalDriverStore(proc, hs, timeoutMs, pending, stderrChunks);
  }

  private call<T>(method: string, params: Record<string, unknown> = {}, customTimeoutMs?: number): Promise<T> {
    const id = this.nextId++;
    const timeout = customTimeoutMs ?? this.timeoutMs;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Driver RPC timeout after ${timeout}ms on ${method}`));
      }, timeout);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  capabilities(): Capabilities {
    return this.handshake.capabilities;
  }

  async list(opts: ScanOptions = {}): Promise<FileNode[]> {
    // Cloud drives with anti-risk QPS throttling can take >30s on deep folders.
    const res = await this.call<{ nodes: FileNode[] }>(
      'fs.list',
      {
        computeSha1: Boolean(opts.computeSha1),
        ignoreTrash: opts.ignoreTrash ?? true,
      },
      300_000,
    );
    return (res.nodes ?? []).map((n) => ({
      ...n,
      storeId: n.storeId || this.id,
      sha1: n.sha1 ?? '',
    }));
  }

  async mkdir(parentId: string, name: string): Promise<{ nodeId: string; existed: boolean }> {
    return this.call<{ nodeId: string; existed: boolean }>('fs.mkdir', { parentId, name });
  }

  async move(nodeId: string, dstParentId: string, newName?: string): Promise<string> {
    const res = await this.call<{ nodeId: string }>('fs.move', {
      nodeId,
      dstParentId,
      newName: newName ?? '',
    });
    return res.nodeId;
  }

  async rename(nodeId: string, newName: string): Promise<string> {
    const res = await this.call<{ nodeId: string }>('fs.rename', { nodeId, newName });
    return res.nodeId;
  }

  async put(parentId: string, name: string, data: string | Buffer): Promise<string> {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    const res = await this.call<{ nodeId: string }>('fs.put', {
      parentId,
      name,
      dataBase64: buf.toString('base64'),
    });
    return res.nodeId;
  }

  async remove(nodeId: string): Promise<void> {
    await this.call('fs.remove', { nodeId });
  }

  async exists(nodeId: string): Promise<boolean> {
    const res = await this.call<{ exists: boolean }>('fs.exists', { nodeId });
    return Boolean(res.exists);
  }

  async close(): Promise<void> {
    if (!this.proc.killed) {
      this.proc.stdin.end();
      this.proc.kill();
    }
  }
}
