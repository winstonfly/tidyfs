#!/usr/bin/env node
/**
 * Reference TSP v1 Storage Driver Plugin (zero dependencies, ~110 lines).
 * Fork this template in any language (Go, Rust, Python, Node) to build drivers
 * for 115, Quark, Baidu, Google Drive, OpenList, etc.
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as readline from 'node:readline';

let rootAbs = process.cwd();

function norm(p) {
  const c = path.posix.normalize('/' + String(p || '/').replaceAll('\\', '/'));
  return c.length > 1 && c.endsWith('/') ? c.slice(0, -1) : c || '/';
}

function toAbs(nodeId) {
  const rel = norm(nodeId).replace(/^\/+/, '');
  const full = path.resolve(rootAbs, rel);
  const check = path.relative(rootAbs, full);
  if (check === '..' || check.startsWith(`..${path.sep}`)) {
    throw new Error(`Path escapes root: ${nodeId}`);
  }
  return full;
}

async function listWalk(curAbs, out) {
  const entries = await fs.readdir(curAbs, { withFileTypes: true });
  for (const e of entries) {
    if (e.name === '.DS_Store' || e.name === '.tidyfs') continue;
    const abs = path.join(curAbs, e.name);
    const rel = norm(path.relative(rootAbs, abs).split(path.sep).join('/'));
    const stat = await fs.lstat(abs);
    out.push({
      nodeId: rel,
      parentId: path.posix.dirname(rel),
      relPath: rel,
      name: e.name,
      size: stat.size,
      sha1: '',
      isDir: stat.isDirectory(),
      modTime: stat.mtime.toISOString(),
    });
    if (stat.isDirectory()) await listWalk(abs, out);
  }
}

async function handle(method, params) {
  switch (method) {
    case 'driver.handshake': {
      rootAbs = path.resolve(String(params?.config?.root || process.cwd()));
      await fs.mkdir(rootAbs, { recursive: true });
      return {
        protocolVersion: '1.0',
        name: 'tidyfs-driver-local-ref',
        version: '0.1.0',
        storeId: `plugin-local:${rootAbs}`,
        root: rootAbs,
        capabilities: { idBased: false, batchMove: false, instantUpload: false, serverSideMove: true },
      };
    }
    case 'fs.list': {
      const nodes = [];
      await listWalk(rootAbs, nodes);
      return { nodes };
    }
    case 'fs.mkdir': {
      const targetId = norm(path.posix.join(norm(params.parentId), params.name));
      const abs = toAbs(targetId);
      const exists = await fs.stat(abs).then(() => true).catch(() => false);
      if (exists) return { nodeId: targetId, existed: true };
      await fs.mkdir(abs);
      return { nodeId: targetId, existed: false };
    }
    case 'fs.put': {
      const targetId = norm(path.posix.join(norm(params.parentId), params.name));
      await fs.writeFile(toAbs(targetId), Buffer.from(params.dataBase64 || '', 'base64'));
      return { nodeId: targetId };
    }
    case 'fs.rename': {
      const srcId = norm(params.nodeId);
      const dstId = norm(path.posix.join(path.posix.dirname(srcId), params.newName));
      await fs.rename(toAbs(srcId), toAbs(dstId));
      return { nodeId: dstId };
    }
    case 'fs.move': {
      const srcId = norm(params.nodeId);
      const name = params.newName || path.posix.basename(srcId);
      const dstId = norm(path.posix.join(norm(params.dstParentId), name));
      await fs.rename(toAbs(srcId), toAbs(dstId));
      return { nodeId: dstId };
    }
    case 'fs.remove': {
      const abs = toAbs(params.nodeId);
      const stat = await fs.lstat(abs).catch(() => null);
      if (!stat) return { ok: true };
      if (stat.isDirectory()) await fs.rmdir(abs);
      else await fs.unlink(abs);
      return { ok: true };
    }
    case 'fs.exists': {
      const exists = await fs.stat(toAbs(params.nodeId)).then(() => true).catch(() => false);
      return { exists };
    }
    default:
      throw new Error(`Unknown method: ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
    const result = await handle(req.method, req.params || {});
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n');
  } catch (err) {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: req?.id ?? null,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
      }) + '\n',
    );
  }
});
