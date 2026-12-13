import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  formatSettingsYAML,
  loadGlobalConfig,
  removeRemote,
  setConfigValue,
  unsetConfigValue,
  upsertRemote,
} from '../src/config/config.js';
import { TidyDB } from '../src/db/sqlite.js';
import { Executor } from '../src/harness/executor.js';
import { generatePlan } from '../src/planner/planner.js';
import { parseRuleSet } from '../src/planner/rules.js';
import { getRuleTemplate, listTemplateNames } from '../src/planner/templates.js';
import type { TMDBClient } from '../src/planner/tmdb.js';
import { hashFileFor115 } from '../src/store/cloud115.js';
import { runDriverConformance } from '../src/store/conformance.js';
import { ExternalDriverStore } from '../src/store/external_driver.js';
import { openStore } from '../src/store/factory.js';
import { LocalStore } from '../src/store/local.js';
import { SyncEngine } from '../src/sync/engine.js';
import { runWatchCycle } from '../src/watch/watcher.js';

async function mkTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(tmpdir(), 'tidyfs-p12-'));
}

async function writeFile(root: string, rel: string, content: string | Buffer): Promise<void> {
  const full = path.join(root, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content);
}

async function exists(root: string, rel: string): Promise<boolean> {
  try {
    await fs.stat(path.join(root, rel));
    return true;
  } catch {
    return false;
  }
}

describe('tidyfs P1 & P2 features', () => {
  it('computes single-pass 115 SHA1 + 128KB pre_sha1 accurately', async () => {
    const dir = await mkTempDir();
    try {
      const buf = Buffer.alloc(200 * 1024, 0x41); // 200KB (> 128KB)
      buf.fill(0x42, 128 * 1024); // Distinct tail after 128KB
      const file = path.join(dir, 'sample.bin');
      await fs.writeFile(file, buf);

      const res = await hashFileFor115(file);
      expect(res.size).toBe(200 * 1024);
      expect(res.sha1).toHaveLength(40);
      expect(res.preSha1).toHaveLength(40);
      expect(res.sha1).not.toBe(res.preSha1);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('syncs with --organize media on the fly, leaves source untouched, and resumes cleanly', async () => {
    const srcDir = await mkTempDir();
    const dstDir = await mkTempDir();
    const dbDir = await mkTempDir();
    const dbPath = path.join(dbDir, 'tidyfs.db');

    await writeFile(srcDir, 'Inception.2010.2160p.mkv', '4k-inception');
    await writeFile(srcDir, 'Inception.2010.1080p.mp4', '1080p-dup');

    const src = await LocalStore.create(srcDir);
    const dst = await LocalStore.create(dstDir);
    const db = new TidyDB(dbPath);
    try {
      const engine = new SyncEngine(db, src, dst);
      const s1 = await engine.sync({ organizePack: 'media', concurrency: 2 });

      expect(s1.failed).toBe(0);
      expect(s1.uploaded).toBe(2); // 4K movie + generated NFO (1080p dup skipped)
      // Source remains completely untouched
      expect(await exists(srcDir, 'Inception.2010.2160p.mkv')).toBe(true);
      expect(await exists(srcDir, 'Inception.2010.1080p.mp4')).toBe(true);
      // Destination has clean organized layout + NFO
      expect(await exists(dstDir, 'Movies/Inception (2010)/Inception (2010) - 2160p.mkv')).toBe(true);
      expect(await exists(dstDir, 'Movies/Inception (2010)/Inception (2010) - 2160p.nfo')).toBe(true);
      expect(await exists(dstDir, 'Inception.2010.1080p.mp4')).toBe(false);

      // Re-running sync skips already completed tasks via SQLite resume table
      const s2 = await engine.sync({ organizePack: 'media', concurrency: 2 });
      expect(s2.skipped).toBe(2);
      expect(s2.uploaded).toBe(0);
    } finally {
      db.close();
      await fs.rm(srcDir, { recursive: true, force: true });
      await fs.rm(dstDir, { recursive: true, force: true });
      await fs.rm(dbDir, { recursive: true, force: true });
    }
  });

  it('enriches media plan and Emby/Jellyfin NFO via TMDB verification', async () => {
    const dir = await mkTempDir();
    const dbDir = await mkTempDir();
    await writeFile(dir, 'Wandering.Earth.2023.2160p.mkv', 'video');
    await writeFile(dir, 'Three.Body.S01E01.mkv', 'ep1');

    const mockTmdb = {
      searchMovie: async () => ({
        id: 842675,
        title: '流浪地球2',
        originalTitle: '流浪地球2',
        year: '2023',
        overview: '太阳即将毁灭，人类在地球表面建造出巨大的推进器。',
        releaseDate: '2023-01-22',
        voteAverage: 7.9,
      }),
      lookupEpisode: async () => ({
        showId: 215426,
        showTitle: '三体',
        season: 1,
        episode: 1,
        episodeName: '科学边界',
        overview: '',
        airDate: '2023-01-15',
      }),
    } as unknown as TMDBClient;

    const st = await LocalStore.create(dir);
    const db = new TidyDB(path.join(dbDir, 'tidyfs.db'));
    try {
      const nodes = await st.list({ ignoreTrash: true });
      const { plan, ops, report } = await generatePlan(
        {
          storeId: st.id,
          rootPath: st.root,
          pack: 'media',
          prompt: '',
          generateNfo: true,
          tmdbClient: mockTmdb,
        },
        nodes,
      );
      expect(report.ok).toBe(true);
      db.savePlan(plan, ops);

      const exec = new Executor(db, st);
      await exec.apply(plan.txId);

      const nfoPath = path.join(dir, 'Movies/流浪地球2 (2023)/流浪地球2 (2023) - 2160p.nfo');
      const nfo = await fs.readFile(nfoPath, 'utf8');
      expect(nfo).toContain('<tmdbid>842675</tmdbid>');
      expect(nfo).toContain('<rating>7.9</rating>');
      expect(await exists(dir, 'TV/三体/Season 01/三体 - S01E01 - 科学边界.mkv')).toBe(true);
    } finally {
      db.close();
      await fs.rm(dir, { recursive: true, force: true });
      await fs.rm(dbDir, { recursive: true, force: true });
    }
  });

  it('auto-organizes via watch cycle and stays fully reversible', async () => {
    const dir = await mkTempDir();
    const dbDir = await mkTempDir();
    const dbPath = path.join(dbDir, 'tidyfs.db');

    await writeFile(dir, 'contract_2026.pdf', 'pdf');
    await writeFile(dir, 'invoice_2026.xlsx', 'xlsx');

    try {
      const { result: res } = await runWatchCycle({ target: dir, dbPath, pack: 'general' });
      expect(res.txId).toBeDefined();
      expect(res.done).toBeGreaterThan(0);
      expect(await exists(dir, 'Documents/Docs/contract_2026.pdf')).toBe(true);
      expect(await exists(dir, 'Documents/Spreadsheets/invoice_2026.xlsx')).toBe(true);

      // Revert watch auto-organization cleanly
      const st = await LocalStore.create(dir);
      const db = new TidyDB(dbPath);
      try {
        await new Executor(db, st).undo(res.txId!);
      } finally {
        db.close();
      }
      expect(await exists(dir, 'contract_2026.pdf')).toBe(true);
      expect(await exists(dir, 'invoice_2026.xlsx')).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
      await fs.rm(dbDir, { recursive: true, force: true });
    }
  });

  it('validates all built-in rule templates', () => {
    const names = listTemplateNames();
    expect(names).toEqual(expect.arrayContaining(['general', 'mac-downloads', 'photo', 'invoice', 'media']));
    for (const name of names) {
      const parsed = parseRuleSet(getRuleTemplate(name));
      expect(parsed.rules.length).toBeGreaterThan(0);
    }
  });

  it('passes TSP v1 driver conformance and full Plan -> Apply -> Undo via remote alias plugin', async () => {
    const pluginRoot = await mkTempDir();
    const cfgDir = await mkTempDir();
    const dbDir = await mkTempDir();
    const refDriverPath = path.resolve('examples/driver-local-node/driver.mjs');

    try {
      // 1. Direct black-box conformance check against reference plugin subprocess
      const direct = await ExternalDriverStore.connect({
        command: `node ${refDriverPath}`,
        config: { root: pluginRoot },
      });
      try {
        const report = await runDriverConformance(direct);
        expect(report.failed).toBe(0);
        expect(report.passed).toBe(7);
      } finally {
        await direct.close();
      }

      // 2. Load via ~/.tidyfs/config.yaml named alias ("demo:") and run Plan -> Apply -> Undo
      await writeFile(pluginRoot, 'proposal.docx', 'doc-bytes');
      const cfgPath = path.join(cfgDir, 'config.yaml');
      await fs.writeFile(
        cfgPath,
        `remotes:\n  demo:\n    driver: "node ${refDriverPath}"\n    config:\n      root: "${pluginRoot}"\n`,
        'utf8',
      );

      const remoteStore = await openStore('demo:', cfgPath);
      const db = new TidyDB(path.join(dbDir, 'tidyfs.db'));
      try {
        const nodes = await remoteStore.list({ ignoreTrash: true });
        const { plan, ops, report } = await generatePlan(
          { storeId: remoteStore.id, rootPath: remoteStore.root, pack: 'general', prompt: '' },
          nodes,
        );
        expect(report.ok).toBe(true);
        db.savePlan(plan, ops);

        const exec = new Executor(db, remoteStore);
        await exec.apply(plan.txId);
        expect(await exists(pluginRoot, 'Documents/Docs/proposal.docx')).toBe(true);

        await exec.undo(plan.txId);
        expect(await exists(pluginRoot, 'proposal.docx')).toBe(true);
        expect(await exists(pluginRoot, 'Documents')).toBe(false);
      } finally {
        await remoteStore.close?.();
        db.close();
      }
    } finally {
      await fs.rm(pluginRoot, { recursive: true, force: true });
      await fs.rm(cfgDir, { recursive: true, force: true });
      await fs.rm(dbDir, { recursive: true, force: true });
    }
  });

  it('dynamically updates settings, masks secrets, and manages remote aliases', async () => {
    const cfgDir = await mkTempDir();
    const cfgPath = path.join(cfgDir, 'config.yaml');
    try {
      await setConfigValue('llm.apiKey', 'sk-secret-1234567890', cfgPath);
      await setConfigValue('llm.model', 'deepseek-chat', cfgPath);
      await setConfigValue('defaults.watchIntervalSec', '180', cfgPath);
      await upsertRemote('test115', { driver: '/usr/local/bin/tidyfs-driver-115', config: { root_cid: '123', qps: 1.5 } }, cfgPath);

      const loaded = await loadGlobalConfig(cfgPath);
      expect(loaded.llm?.apiKey).toBe('sk-secret-1234567890');
      expect(loaded.llm?.model).toBe('deepseek-chat');
      expect(loaded.defaults?.watchIntervalSec).toBe(180);
      expect(loaded.remotes?.test115?.config?.root_cid).toBe('123');

      const masked = formatSettingsYAML(loaded);
      expect(masked).not.toContain('sk-secret-1234567890');
      expect(masked).toContain('sk-s***7890');

      expect(await unsetConfigValue('llm.model', cfgPath)).toBe(true);
      expect(await removeRemote('test115', cfgPath)).toBe(true);
      const after = await loadGlobalConfig(cfgPath);
      expect(after.llm?.model).toBeUndefined();
      expect(after.remotes?.test115).toBeUndefined();
    } finally {
      await fs.rm(cfgDir, { recursive: true, force: true });
    }
  });

  it('classifies and cleans ad-heavy 115 media folders (movies, TV, anime, collections)', async () => {
    const mockNodes = [
      {
        storeId: '115:inbox',
        nodeId: 'cid_1',
        parentId: '/',
        relPath: '/【高清影视之家发布 www.BBEBBB.com】飞驰人生3[杜比视界版本][高码版].Pegasus.3.2026.2160p.WEB-DL',
        name: '【高清影视之家发布 www.BBEBBB.com】飞驰人生3[杜比视界版本][高码版].Pegasus.3.2026.2160p.WEB-DL',
        size: 0,
        sha1: '',
        isDir: true,
        modTime: new Date().toISOString(),
      },
      {
        storeId: '115:inbox',
        nodeId: 'cid_2',
        parentId: '/',
        relPath: '/【高清剧集网发布 www.DDHDTV.com】庆余年 第二季[杜比视界版本][全36集].2024.2160p',
        name: '【高清剧集网发布 www.DDHDTV.com】庆余年 第二季[杜比视界版本][全36集].2024.2160p',
        size: 0,
        sha1: '',
        isDir: true,
        modTime: new Date().toISOString(),
      },
      {
        storeId: '115:inbox',
        nodeId: 'cid_3',
        parentId: '/',
        relPath: '/100部高分推理悬疑电影978.21GB',
        name: '100部高分推理悬疑电影978.21GB',
        size: 0,
        sha1: '',
        isDir: true,
        modTime: new Date().toISOString(),
      },
      {
        storeId: '115:inbox',
        nodeId: 'cid_4',
        parentId: '/',
        relPath: '/【动漫】猫和老鼠合集标清194集 59GB',
        name: '【动漫】猫和老鼠合集标清194集 59GB',
        size: 0,
        sha1: '',
        isDir: true,
        modTime: new Date().toISOString(),
      },
    ];

    const res = await generatePlan(
      { storeId: '115:inbox', rootPath: 'my115_inbox:', pack: 'media', prompt: '' },
      mockNodes,
    );
    expect(res.report.ok).toBe(true);
    const dstPaths = res.ops
      .filter((o) => o.kind === 'move')
      .map((o) => (JSON.parse(o.payloadJson) as { dstPath: string }).dstPath);

    expect(dstPaths).toContain('/Movies/飞驰人生3 (2026) [2160p DV WEB-DL]');
    expect(dstPaths).toContain('/TV/庆余年 第二季 (2024) [2160p DV]');
    expect(dstPaths).toContain('/Collections/100部高分推理悬疑电影978 21GB');
    expect(dstPaths).toContain('/Anime/猫和老鼠合集标清194集 59GB');
  });
});
