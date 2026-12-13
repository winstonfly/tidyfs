import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { TidyDB } from '../src/db/sqlite.js';
import { LocalStore, TRASH_DIR_NAME } from '../src/store/local.js';
import type { Capabilities, FileNode, Store } from '../src/store/store.js';
import { SyncEngine } from '../src/sync/engine.js';

async function mkTempWorkspace(): Promise<{ root: string; dirA: string; dirB: string; db: TidyDB }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'tidyfs-syncv2-'));
  const dirA = path.join(root, 'A');
  const dirB = path.join(root, 'B');
  await fs.mkdir(dirA, { recursive: true });
  await fs.mkdir(dirB, { recursive: true });
  const db = new TidyDB(path.join(root, 'test.db'));
  return { root, dirA, dirB, db };
}

describe('tidyfs v0.2.0 universal sync & 3-way bisync', () => {
  it('supports copy mode (additive, updates changed files, keeps extra dst files)', async () => {
    const { root, dirA, dirB, db } = await mkTempWorkspace();
    try {
      await fs.writeFile(path.join(dirA, 'a.txt'), 'hello-v1');
      await fs.writeFile(path.join(dirB, 'extra.txt'), 'keep-me');

      const storeA = await LocalStore.create(dirA);
      const storeB = await LocalStore.create(dirB);
      const engine = new SyncEngine(db, storeA, storeB);

      const s1 = await engine.sync({ mode: 'copy' });
      expect(s1.uploaded).toBe(1);
      expect(await fs.readFile(path.join(dirB, 'a.txt'), 'utf8')).toBe('hello-v1');
      expect(await fs.readFile(path.join(dirB, 'extra.txt'), 'utf8')).toBe('keep-me');

      // Modify on A -> updates B
      await fs.writeFile(path.join(dirA, 'a.txt'), 'hello-v2-longer');
      const s2 = await engine.sync({ mode: 'copy' });
      expect(s2.uploaded).toBe(1);
      expect(await fs.readFile(path.join(dirB, 'a.txt'), 'utf8')).toBe('hello-v2-longer');
    } finally {
      db.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('supports mirror mode with zero hard-delete (moves extra dst files to .tidyfs_trash) and circuit breaker', async () => {
    const { root, dirA, dirB, db } = await mkTempWorkspace();
    try {
      await fs.writeFile(path.join(dirA, 'keep1.txt'), '1');
      await fs.writeFile(path.join(dirA, 'keep2.txt'), '2');
      await fs.writeFile(path.join(dirB, 'keep1.txt'), '1');
      await fs.writeFile(path.join(dirB, 'keep2.txt'), '2');
      await fs.writeFile(path.join(dirB, 'orphan.txt'), 'old');

      const storeA = await LocalStore.create(dirA);
      const storeB = await LocalStore.create(dirB);
      const engine = new SyncEngine(db, storeA, storeB);

      // 1/3 files trashed (33% <= 50%) -> allowed, moved to .tidyfs_trash
      const s1 = await engine.sync({ mode: 'mirror' });
      expect(s1.trashed).toBe(1);
      await expect(fs.stat(path.join(dirB, 'orphan.txt'))).rejects.toThrow();
      const trashEntries = await fs.readdir(path.join(dirB, TRASH_DIR_NAME));
      expect(trashEntries.some((f) => f.endsWith('_orphan.txt'))).toBe(true);

      // Delete both files on A -> 2/2 (100% > 50%) -> circuit breaker trips!
      await fs.unlink(path.join(dirA, 'keep1.txt'));
      await fs.unlink(path.join(dirA, 'keep2.txt'));
      await expect(engine.sync({ mode: 'mirror' })).rejects.toThrow(/circuit breaker/i);

      // With --force -> proceeds safely to trash
      const sForce = await engine.sync({ mode: 'mirror', force: true });
      expect(sForce.trashed).toBe(2);
    } finally {
      db.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('supports 3-way bisync: bootstrap merge, two-way edits, safe delete-to-trash, and conflict preservation', async () => {
    const { root, dirA, dirB, db } = await mkTempWorkspace();
    try {
      await fs.writeFile(path.join(dirA, 'fromA.txt'), 'alpha');
      await fs.writeFile(path.join(dirA, 'shared.txt'), 'shared-v1');
      await fs.writeFile(path.join(dirB, 'fromB.txt'), 'beta');
      await fs.writeFile(path.join(dirB, 'shared.txt'), 'shared-v1');

      const storeA = await LocalStore.create(dirA);
      const storeB = await LocalStore.create(dirB);
      const engine = new SyncEngine(db, storeA, storeB);

      // Run 1: initial bootstrap merges A and B safely
      const r1 = await engine.sync({ mode: 'bisync' });
      expect(r1.uploaded).toBe(2);
      expect(r1.conflicts).toBe(0);
      expect(await fs.readFile(path.join(dirB, 'fromA.txt'), 'utf8')).toBe('alpha');
      expect(await fs.readFile(path.join(dirA, 'fromB.txt'), 'utf8')).toBe('beta');

      // Run 2: edit fromA on B, delete fromB on A -> propagates both ways safely
      await fs.writeFile(path.join(dirB, 'fromA.txt'), 'alpha-edited-on-B');
      await fs.unlink(path.join(dirA, 'fromB.txt'));

      const r2 = await engine.sync({ mode: 'bisync' });
      expect(r2.uploaded).toBe(1);
      expect(r2.trashed).toBe(1);
      expect(await fs.readFile(path.join(dirA, 'fromA.txt'), 'utf8')).toBe('alpha-edited-on-B');
      await expect(fs.stat(path.join(dirB, 'fromB.txt'))).rejects.toThrow();
      const bTrash = await fs.readdir(path.join(dirB, TRASH_DIR_NAME));
      expect(bTrash.some((f) => f.endsWith('_fromB.txt'))).toBe(true);

      // Run 3: conflicting edits on BOTH A and B -> preserves both versions!
      await fs.writeFile(path.join(dirA, 'shared.txt'), 'edit-from-A-version');
      await fs.writeFile(path.join(dirB, 'shared.txt'), 'edit-from-B-different-version');

      const r3 = await engine.sync({ mode: 'bisync' });
      expect(r3.conflicts).toBe(1);
      const aFiles = await fs.readdir(dirA);
      const bFiles = await fs.readdir(dirB);
      expect(aFiles.some((f) => f.startsWith('shared.conflict-B-'))).toBe(true);
      expect(bFiles.some((f) => f.startsWith('shared.conflict-A-'))).toBe(true);
    } finally {
      db.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('uses constant-memory streaming (openReadStream -> putStream) without calling Buffer read()', async () => {
    const { root, dirA, db } = await mkTempWorkspace();
    try {
      const payload = Buffer.alloc(3 * 1024 * 1024, 0xab); // 3 MiB
      await fs.writeFile(path.join(dirA, 'movie.mkv'), payload);

      const storeA = await LocalStore.create(dirA);
      // Wrap storeA to fail if read() is ever called (proving openReadStream is used)
      const streamingSrc: Store = {
        id: 'mock-stream-src',
        root: dirA,
        capabilities: (): Capabilities => storeA.capabilities(),
        list: (o) => storeA.list(o),
        mkdir: (p, n) => storeA.mkdir(p, n),
        move: (id, dp, nn) => storeA.move(id, dp, nn),
        rename: (id, nn) => storeA.rename(id, nn),
        put: (p, n, d) => storeA.put(p, n, d),
        remove: (id) => storeA.remove(id),
        exists: (id) => storeA.exists(id),
        read: async () => {
          throw new Error('Buffer read() must NOT be called when streaming is supported!');
        },
        openReadStream: (id) => storeA.openReadStream(id),
      };

      let receivedBytes = 0;
      let streamUsed = false;
      const streamingDst: Store = {
        id: 'mock-stream-dst',
        root: '/remote',
        capabilities: (): Capabilities => ({ idBased: false, batchMove: false, instantUpload: false, serverSideMove: true }),
        list: async (): Promise<FileNode[]> => [],
        mkdir: async (p, n) => ({ nodeId: path.posix.join(p, n), existed: true }),
        move: async () => '/',
        rename: async () => '/',
        put: async () => {
          throw new Error('Buffer put() must NOT be called when putStream is supported!');
        },
        putStream: async (_p, _n, stream: Readable) => {
          streamUsed = true;
          for await (const chunk of stream) {
            receivedBytes += (chunk as Buffer).length;
          }
          return '/movie.mkv';
        },
        remove: async () => {},
        exists: async () => false,
      };

      const engine = new SyncEngine(db, streamingSrc, streamingDst);
      const summary = await engine.sync({ mode: 'copy' });
      expect(streamUsed).toBe(true);
      expect(summary.uploaded).toBe(1);
      expect(receivedBytes).toBe(payload.length);
    } finally {
      db.close();
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
