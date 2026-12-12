import type { Store } from './store.js';

export interface ConformanceCheck {
  name: string;
  ok: boolean;
  ms: number;
  detail?: string;
  error?: string;
}

export interface ConformanceReport {
  storeId: string;
  passed: number;
  failed: number;
  checks: ConformanceCheck[];
}

/**
 * Black-box TSP v1 conformance test harness for any Storage Driver plugin.
 * Creates an isolated temporary sandbox folder under "/", verifies every required
 * primitive (mkdir/put/exists/list/rename/move/remove), and cleans up after itself.
 */
export async function runDriverConformance(store: Store): Promise<ConformanceReport> {
  const checks: ConformanceCheck[] = [];
  const sandboxName = `.tidyfs_conformance_${Date.now()}`;

  const run = async (name: string, fn: () => Promise<string | void>): Promise<boolean> => {
    const t0 = Date.now();
    try {
      const detail = (await fn()) ?? undefined;
      checks.push({ name, ok: true, ms: Date.now() - t0, detail });
      return true;
    } catch (err) {
      checks.push({
        name,
        ok: false,
        ms: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  };

  let sandboxId = '';
  let subDirId = '';
  let fileId = '';

  try {
    await run('capabilities', async () => {
      const c = store.capabilities();
      return `idBased=${c.idBased} batchMove=${c.batchMove} instantUpload=${c.instantUpload}`;
    });

    const mkOk = await run('fs.mkdir (create + idempotent)', async () => {
      const first = await store.mkdir('/', sandboxName);
      if (!first.nodeId) throw new Error('mkdir returned empty nodeId');
      sandboxId = first.nodeId;

      const second = await store.mkdir('/', sandboxName);
      if (!second.existed) throw new Error('second mkdir on same dir must return existed=true');

      const sub = await store.mkdir(sandboxId, 'dest');
      subDirId = sub.nodeId;
      return `sandbox=${sandboxId}`;
    });

    if (mkOk) {
      await run('fs.put + fs.exists', async () => {
        fileId = await store.put(sandboxId, 'hello.txt', 'tidyfs-conformance-payload');
        if (!fileId) throw new Error('put returned empty nodeId');
        const ex = await store.exists(fileId);
        if (!ex) throw new Error('exists returned false immediately after put');
        return `file=${fileId}`;
      });

      await run('fs.list', async () => {
        const nodes = await store.list({ ignoreTrash: true });
        const found = nodes.some((n) => n.name === 'hello.txt');
        if (!found) throw new Error('list did not include newly created hello.txt');
        return `totalNodes=${nodes.length}`;
      });

      await run('fs.rename', async () => {
        fileId = await store.rename(fileId, 'renamed.txt');
        const ex = await store.exists(fileId);
        if (!ex) throw new Error('renamed file not found via exists');
        return `renamed=${fileId}`;
      });

      await run('fs.move', async () => {
        fileId = await store.move(fileId, subDirId, 'moved.txt');
        const ex = await store.exists(fileId);
        if (!ex) throw new Error('moved file not found via exists');
        return `moved=${fileId}`;
      });

      await run('fs.remove (cleanup file + dirs)', async () => {
        await store.remove(fileId);
        if (await store.exists(fileId)) throw new Error('file still exists after remove');
        await store.remove(subDirId);
        await store.remove(sandboxId);
        fileId = '';
        subDirId = '';
        sandboxId = '';
        return 'cleaned up';
      });
    }
  } finally {
    // Best-effort cleanup on partial failure
    if (fileId) await store.remove(fileId).catch(() => {});
    if (subDirId) await store.remove(subDirId).catch(() => {});
    if (sandboxId) await store.remove(sandboxId).catch(() => {});
  }

  const passed = checks.filter((c) => c.ok).length;
  return {
    storeId: store.id,
    passed,
    failed: checks.length - passed,
    checks,
  };
}
