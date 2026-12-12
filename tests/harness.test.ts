import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TidyDB } from '../src/db/sqlite.js';
import { Executor } from '../src/harness/executor.js';
import { createTidyMcpServer } from '../src/mcp/server.js';
import { distillFromPlan } from '../src/planner/distill.js';
import { generatePlan } from '../src/planner/planner.js';
import { refinePlanDeterministically } from '../src/planner/refine.js';
import { defaultRuleSetTemplate, parseRuleSet } from '../src/planner/rules.js';
import { LocalStore } from '../src/store/local.js';

async function mkTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(tmpdir(), 'tidyfs-test-'));
}

async function writeFile(root: string, rel: string, content: string): Promise<void> {
  const full = path.join(root, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, 'utf8');
}

async function exists(root: string, rel: string): Promise<boolean> {
  try {
    await fs.stat(path.join(root, rel));
    return true;
  } catch {
    return false;
  }
}

describe('tidyfs Harness end-to-end', () => {
  it('organizes media with paired subtitles, NFO, dedup quarantine, and full undo', async () => {
    const workDir = await mkTempDir();
    const dbDir = await mkTempDir();
    const dbPath = path.join(dbDir, 'tidyfs.db');

    await writeFile(workDir, 'The.Wandering.Earth.II.2023.2160p.WEB-DL.mkv', '4k-video');
    await writeFile(workDir, 'The.Wandering.Earth.II.2023.2160p.WEB-DL.zh.ass', 'zh-sub');
    await writeFile(workDir, 'The.Wandering.Earth.II.2023.1080p.mp4', '1080p-dup');
    await writeFile(workDir, 'Three.Body.S01E05.1080p.mkv', 'tv-ep5');

    const st = await LocalStore.create(workDir);
    const db = new TidyDB(dbPath);
    try {
      const nodes = await st.list({ ignoreTrash: true });
      db.replaceStoreNodes(st.id, nodes);

      const { plan, ops, report } = await generatePlan(
        {
          storeId: st.id,
          rootPath: st.root,
          pack: 'media',
          prompt: 'Organize movies and TV',
          generateNfo: true,
        },
        nodes,
      );
      expect(report.ok).toBe(true);
      db.savePlan(plan, ops);

      const exec = new Executor(db, st);
      const applyRes = await exec.apply(plan.txId);
      expect(applyRes.failed).toBe(0);
      expect(applyRes.done).toBeGreaterThan(0);

      expect(await exists(workDir, 'Movies/The Wandering Earth II (2023)/The Wandering Earth II (2023) - 2160p.mkv')).toBe(true);
      expect(await exists(workDir, 'Movies/The Wandering Earth II (2023)/The Wandering Earth II (2023) - 2160p.zh.ass')).toBe(true);
      expect(await exists(workDir, 'Movies/The Wandering Earth II (2023)/The Wandering Earth II (2023) - 2160p.nfo')).toBe(true);
      expect(await exists(workDir, 'TV/Three Body/Season 01/Three Body - S01E05.mkv')).toBe(true);
      expect(await exists(workDir, `.tidyfs_trash/${plan.txId}/The.Wandering.Earth.II.2023.1080p.mp4`)).toBe(true);

      const undoRes = await exec.undo(plan.txId);
      expect(undoRes.reverted).toBe(applyRes.done);

      expect(await exists(workDir, 'The.Wandering.Earth.II.2023.2160p.WEB-DL.mkv')).toBe(true);
      expect(await exists(workDir, 'The.Wandering.Earth.II.2023.2160p.WEB-DL.zh.ass')).toBe(true);
      expect(await exists(workDir, 'The.Wandering.Earth.II.2023.1080p.mp4')).toBe(true);
      expect(await exists(workDir, 'Three.Body.S01E05.1080p.mkv')).toBe(true);
      expect(await exists(workDir, 'Movies')).toBe(false);
      expect(await exists(workDir, 'TV')).toBe(false);
      expect(await exists(workDir, '.tidyfs_trash')).toBe(false);
    } finally {
      db.close();
      await fs.rm(workDir, { recursive: true, force: true });
      await fs.rm(dbDir, { recursive: true, force: true });
    }
  });

  it('applies YAML office doc rules, SHA1 dedup, top-level subdir protection, and undo', async () => {
    const workDir = await mkTempDir();
    const dbDir = await mkTempDir();
    const dbPath = path.join(dbDir, 'tidyfs.db');

    await writeFile(workDir, 'report.docx', 'word-doc');
    await writeFile(workDir, 'budget.xlsx', 'excel-sheet');
    await writeFile(workDir, 'deck.pptx', 'ppt-deck');
    await writeFile(workDir, 'spec.pdf', 'same-pdf-bytes');
    await writeFile(workDir, 'spec_copy.pdf', 'same-pdf-bytes');
    await writeFile(workDir, 'Screenshot-1211.png', 'png-shot');
    await writeFile(workDir, 'DobiVersionTests/sample.mkv', 'dv-sample');

    const ruleSet = parseRuleSet(defaultRuleSetTemplate());
    const st = await LocalStore.create(workDir);
    const db = new TidyDB(dbPath);
    try {
      const nodes = await st.list({ computeSha1: true, ignoreTrash: true });
      const { plan, ops, report } = await generatePlan(
        {
          storeId: st.id,
          rootPath: st.root,
          prompt: '',
          ruleSet,
        },
        nodes,
      );
      expect(report.ok).toBe(true);
      db.savePlan(plan, ops);

      const exec = new Executor(db, st);
      await exec.apply(plan.txId);

      expect(await exists(workDir, 'Documents/Docs/report.docx')).toBe(true);
      expect(await exists(workDir, 'Documents/Docs/spec.pdf')).toBe(true);
      expect(await exists(workDir, 'Documents/Spreadsheets/budget.xlsx')).toBe(true);
      expect(await exists(workDir, 'Documents/Slides/deck.pptx')).toBe(true);
      expect(await exists(workDir, 'Images/Screenshots/Screenshot-1211.png')).toBe(true);
      expect(await exists(workDir, `.tidyfs_trash/${plan.txId}/spec_copy.pdf`)).toBe(true);
      // Subdirectory must remain untouched
      expect(await exists(workDir, 'DobiVersionTests/sample.mkv')).toBe(true);

      await exec.undo(plan.txId);

      expect(await exists(workDir, 'report.docx')).toBe(true);
      expect(await exists(workDir, 'budget.xlsx')).toBe(true);
      expect(await exists(workDir, 'deck.pptx')).toBe(true);
      expect(await exists(workDir, 'spec.pdf')).toBe(true);
      expect(await exists(workDir, 'spec_copy.pdf')).toBe(true);
      expect(await exists(workDir, 'Screenshot-1211.png')).toBe(true);
      expect(await exists(workDir, 'DobiVersionTests/sample.mkv')).toBe(true);
      expect(await exists(workDir, 'Documents')).toBe(false);
      expect(await exists(workDir, 'Images')).toBe(false);
    } finally {
      db.close();
      await fs.rm(workDir, { recursive: true, force: true });
      await fs.rm(dbDir, { recursive: true, force: true });
    }
  });

  it('supports live progress events and per-op exclusion (Space toggle)', async () => {
    const workDir = await mkTempDir();
    const dbDir = await mkTempDir();
    const dbPath = path.join(dbDir, 'tidyfs.db');

    await writeFile(workDir, 'keep_here.jpg', 'img-1');
    await writeFile(workDir, 'move_me.pdf', 'pdf-1');

    const st = await LocalStore.create(workDir);
    const db = new TidyDB(dbPath);
    try {
      const nodes = await st.list({ ignoreTrash: true });
      const { plan, ops, report } = await generatePlan(
        { storeId: st.id, rootPath: st.root, pack: 'general', prompt: '' },
        nodes,
      );
      expect(report.ok).toBe(true);
      db.savePlan(plan, ops);

      const keepOp = ops.find((o) => o.kind === 'move' && o.payloadJson.includes('keep_here.jpg'));
      expect(keepOp).toBeDefined();

      const applyEvents: string[] = [];
      const exec = new Executor(db, st);
      const summary = await exec.apply(plan.txId, {
        excludedOpIds: new Set([keepOp!.opId]),
        onProgress: (ev) => applyEvents.push(`${ev.phase}:${ev.state}:${ev.op.kind}`),
      });

      expect(summary.skipped).toBe(1);
      expect(applyEvents.some((e) => e.includes('apply:skipped:move'))).toBe(true);
      expect(applyEvents.some((e) => e.includes('apply:done:move'))).toBe(true);
      expect(await exists(workDir, 'keep_here.jpg')).toBe(true);
      expect(await exists(workDir, 'Documents/Docs/move_me.pdf')).toBe(true);

      const undoEvents: string[] = [];
      await exec.undo(plan.txId, {
        onProgress: (ev) => undoEvents.push(`${ev.phase}:${ev.state}:${ev.op.kind}`),
      });
      expect(undoEvents.some((e) => e.includes('undo:reverted:move'))).toBe(true);
      expect(await exists(workDir, 'move_me.pdf')).toBe(true);
      expect(await exists(workDir, 'keep_here.jpg')).toBe(true);
    } finally {
      db.close();
      await fs.rm(workDir, { recursive: true, force: true });
      await fs.rm(dbDir, { recursive: true, force: true });
    }
  });

  it('distills a reviewed plan with excluded ops into reusable 0-token tidyfs.yaml', async () => {
    const workDir = await mkTempDir();
    await writeFile(workDir, 'notes.docx', 'doc');
    await writeFile(workDir, 'keep_passport.jpg', 'img');
    await writeFile(workDir, 'other.jpg', 'img2');

    const st = await LocalStore.create(workDir);
    try {
      const nodes = await st.list({ ignoreTrash: true });
      const { ops } = await generatePlan(
        { storeId: st.id, rootPath: st.root, pack: 'general', prompt: '' },
        nodes,
      );

      const excludedOp = ops.find((o) => o.kind === 'move' && o.payloadJson.includes('keep_passport.jpg'));
      expect(excludedOp).toBeDefined();

      const distilled = await distillFromPlan({
        ops,
        excludedOpIds: new Set([excludedOp!.opId]),
      });

      expect(distilled.ruleCount).toBeGreaterThanOrEqual(2);
      expect(distilled.yaml).toContain('keep_passport.jpg');

      // Re-run plan using the distilled YAML and confirm 0-token reproduction
      const parsed = parseRuleSet(distilled.yaml);
      const replay = await generatePlan(
        { storeId: st.id, rootPath: st.root, prompt: '', ruleSet: parsed },
        nodes,
      );
      expect(replay.report.ok).toBe(true);
      expect(replay.ops.some((o) => o.payloadJson.includes('keep_passport.jpg'))).toBe(false);
      expect(replay.ops.some((o) => o.payloadJson.includes('other.jpg'))).toBe(true);
      expect(replay.ops.some((o) => o.payloadJson.includes('notes.docx'))).toBe(true);
    } finally {
      await fs.rm(workDir, { recursive: true, force: true });
    }
  });

  it('finds organized files and exact SHA1 duplicates instantly from SQLite index', async () => {
    const workDir = await mkTempDir();
    const dbDir = await mkTempDir();
    const dbPath = path.join(dbDir, 'tidyfs.db');

    await writeFile(workDir, 'Q1_planning_2026.docx', 'same-content');
    await writeFile(workDir, 'Q1_planning_copy.docx', 'same-content');
    await writeFile(workDir, 'Vacation_Tokyo.jpg', 'photo');

    const st = await LocalStore.create(workDir);
    const db = new TidyDB(dbPath);
    try {
      const nodes = await st.list({ computeSha1: true, ignoreTrash: true });
      db.replaceStoreNodes(st.id, nodes);

      const hits = db.searchNodes({ query: 'planning 2026', storeId: st.id });
      expect(hits).toHaveLength(1);
      expect(hits[0].name).toBe('Q1_planning_2026.docx');

      // Fuzzy typo tolerance ("planing" -> "planning") & subsequence ("vctk" -> "Vacation_Tokyo")
      const typoHits = db.searchNodes({ query: 'planing', storeId: st.id });
      expect(typoHits.length).toBeGreaterThanOrEqual(2);
      const subHits = db.searchNodes({ query: 'vctk', storeId: st.id });
      expect(subHits).toHaveLength(1);
      expect(subHits[0].name).toBe('Vacation_Tokyo.jpg');

      const extHits = db.searchNodes({ ext: 'jpg', storeId: st.id });
      expect(extHits).toHaveLength(1);
      expect(extHits[0].name).toBe('Vacation_Tokyo.jpg');

      const dups = db.findDuplicates(st.id);
      expect(dups).toHaveLength(1);
      expect(dups[0].files).toHaveLength(2);
    } finally {
      db.close();
      await fs.rm(workDir, { recursive: true, force: true });
      await fs.rm(dbDir, { recursive: true, force: true });
    }
  });

  it('refines draft plans inline (exclude + move override) and instantiates MCP server', async () => {
    const workDir = await mkTempDir();
    await writeFile(workDir, '房产证.jpg', 'id-photo');
    await writeFile(workDir, 'movie.torrent', 'torrent-data');
    await writeFile(workDir, 'notes.docx', 'doc-data');

    const st = await LocalStore.create(workDir);
    try {
      const nodes = await st.list({ ignoreTrash: true });
      const initial = await generatePlan(
        { storeId: st.id, rootPath: st.root, pack: 'general', prompt: '' },
        nodes,
      );

      // 1. Exclude 房产证.jpg
      const r1 = refinePlanDeterministically(initial.plan, initial.ops, new Set(), nodes, '别动 房产证.jpg');
      expect(r1.handledDeterministically).toBe(true);
      expect(r1.excludedOpIds.size).toBe(1);

      // 2. Route untouched .torrent files to /Torrents
      const r2 = refinePlanDeterministically(r1.plan, r1.ops, r1.excludedOpIds, nodes, '把 .torrent 放到 /Torrents');
      expect(r2.handledDeterministically).toBe(true);
      expect(r2.report.ok).toBe(true);
      expect(r2.ops.some((o) => o.payloadJson.includes('movie.torrent') && o.payloadJson.includes('/Torrents'))).toBe(true);
      expect(r2.ops.some((o) => o.payloadJson.includes('房产证.jpg'))).toBe(false);

      // 3. Verify MCP server initializes cleanly
      const mcp = createTidyMcpServer();
      expect(mcp).toBeDefined();
    } finally {
      await fs.rm(workDir, { recursive: true, force: true });
    }
  });
});
