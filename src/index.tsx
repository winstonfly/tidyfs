#!/usr/bin/env node
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as readline from 'node:readline/promises';
import { Command } from 'commander';
import { render } from 'ink';
import React from 'react';
import {
  defaultConfigPath,
  formatSettingsYAML,
  loadGlobalConfig,
  removeRemote,
  setConfigValue,
  unsetConfigValue,
  upsertRemote,
  type RemoteConfig,
} from './config/config.js';
import { TidyDB } from './db/sqlite.js';
import { formatDiff } from './harness/diff.js';
import { Executor, gcTrash } from './harness/executor.js';
import { runMcpServer } from './mcp/server.js';
import { distillFromPlan, distillFromPrompt } from './planner/distill.js';
import { loadLLMConfigFromEnv } from './planner/llm.js';
import { generatePlan } from './planner/planner.js';
import { DEFAULT_RULE_FILE_NAME, loadRuleSet } from './planner/rules.js';
import { getRuleTemplate, listTemplateNames } from './planner/templates.js';
import { loadTMDBConfigFromEnv } from './planner/tmdb.js';
import { runDriverConformance } from './store/conformance.js';
import { ExternalDriverStore } from './store/external_driver.js';
import { openStore } from './store/factory.js';
import { LocalStore, TRASH_DIR_NAME } from './store/local.js';
import { SyncEngine } from './sync/engine.js';
import { App } from './tui/App.js';
import { startWatcher } from './watch/watcher.js';

const SUBCOMMANDS = new Set([
  'init',
  'scan',
  'plan',
  'diff',
  'apply',
  'log',
  'undo',
  'gc',
  'distill',
  'find',
  'mcp',
  'sync',
  'watch',
  'driver',
  'settings',
  'help',
]);

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(1)} ${units[idx]}`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const firstArg = args[0];

  // Mode A: Claude-style interactive TUI when invoked as `tidyfs` or `tidyfs <dir>`
  const isHelpOrVersion = args.includes('-h') || args.includes('--help') || args.includes('-V') || args.includes('--version');
  if (!isHelpOrVersion && (!firstArg || (!firstArg.startsWith('-') && !SUBCOMMANDS.has(firstArg)))) {
    const targetDir = firstArg || process.cwd();
    const autoScanOnStart = Boolean(firstArg);
    const { waitUntilExit } = render(React.createElement(App, { targetDir, autoScanOnStart }));
    await waitUntilExit();
    return;
  }

  // Mode B: Scriptable subcommands
  const program = new Command();
  program
    .name('tidyfs')
    .description('AI-powered, Git-like reversible file organizer & sync harness')
    .version('0.1.0')
    .option('--db <path>', 'Path to SQLite state database (default ~/.tidyfs/tidyfs.db)');

  const getDb = (): TidyDB => {
    const opts = program.opts<{ db?: string }>();
    return new TidyDB(opts.db);
  };

  program
    .command('init [dir]')
    .description(`Create a starter tidyfs.yaml declarative rule file (templates: ${listTemplateNames().join(', ')})`)
    .option('-t, --template <name>', 'Rule template name', 'general')
    .option('-f, --force', 'Overwrite existing tidyfs.yaml')
    .action(async (dir = '.', opts: { template: string; force?: boolean }) => {
      const target = path.join(path.resolve(dir), DEFAULT_RULE_FILE_NAME);
      if (!opts.force) {
        const exists = await fs
          .stat(target)
          .then(() => true)
          .catch(() => false);
        if (exists) throw new Error(`${target} already exists (use --force to overwrite)`);
      }
      await fs.writeFile(target, getRuleTemplate(opts.template), 'utf8');
      console.log(`Created ${target} (template=${opts.template})`);
    });

  program
    .command('scan <target>')
    .description('Scan a local dir, remote URI, or alias (e.g. my115:) into Shadow FS')
    .option('--sha1', 'Compute SHA1 hashes for exact duplicate detection')
    .action(async (target: string, opts: { sha1?: boolean }) => {
      const st = await openStore(target);
      const db = getDb();
      try {
        const nodes = await st.list({ computeSha1: Boolean(opts.sha1), ignoreTrash: true });
        db.replaceStoreNodes(st.id, nodes);
        const files = nodes.filter((n) => !n.isDir).length;
        const dirs = nodes.filter((n) => n.isDir).length;
        console.log(`Scanned ${target} (${st.id}) -> ${files} files, ${dirs} dirs stored in Shadow FS`);
      } finally {
        await st.close?.();
        db.close();
      }
    });

  program
    .command('plan <target> [instruction]')
    .description('Generate a validated change plan from Shadow FS without touching real files')
    .option('--pack <name>', 'Domain pack: general | media', 'general')
    .option('-r, --rules <path>', 'Path to declarative tidyfs.yaml rules file')
    .option('--no-nfo', 'Disable Emby/Jellyfin .nfo generation (media pack)')
    .option('--no-llm', 'Run deterministic rules only')
    .option('--rescan', 'Force a fresh scan before planning')
    .action(
      async (
        target: string,
        instruction = '',
        opts: { pack: string; rules?: string; nfo: boolean; llm: boolean; rescan?: boolean },
      ) => {
        const st = await openStore(target);
        const db = getDb();
        try {
          let nodes = db.listNodes(st.id);
          if (nodes.length === 0 || opts.rescan) {
            nodes = await st.list({ ignoreTrash: true });
            db.replaceStoreNodes(st.id, nodes);
          }

          let rulePath = opts.rules;
          if (!rulePath && st instanceof LocalStore) {
            const candidate = path.join(st.root, DEFAULT_RULE_FILE_NAME);
            const exists = await fs
              .stat(candidate)
              .then(() => true)
              .catch(() => false);
            if (exists) rulePath = candidate;
          }
          const ruleSet = rulePath ? await loadRuleSet(rulePath) : undefined;
          if (rulePath) console.log(`Loaded rules from ${rulePath}`);

          const result = await generatePlan(
            {
              storeId: st.id,
              rootPath: st instanceof LocalStore ? st.root : target,
              pack: opts.pack,
              prompt: instruction,
              generateNfo: opts.nfo,
              ruleSet,
              llm: opts.llm ? loadLLMConfigFromEnv() : undefined,
              tmdb: loadTMDBConfigFromEnv(),
            },
            nodes,
          );

          if (!result.report.ok) {
            for (const e of result.report.errors) console.error(`VALIDATION ERROR: ${e}`);
            process.exitCode = 1;
            return;
          }

          db.savePlan(result.plan, result.ops);
          process.stdout.write(formatDiff(result.plan, result.ops));
          if (result.ops.length > 0) {
            console.log(`\nNext step: tidyfs apply ${result.plan.txId}`);
          }
        } finally {
          await st.close?.();
          db.close();
        }
      },
    );

  program
    .command('diff <tx_id>')
    .description('Preview a saved plan as a Git-like diff')
    .action((txId: string) => {
      const db = getDb();
      try {
        const plan = db.getPlan(txId);
        if (!plan) throw new Error(`Plan not found: ${txId}`);
        const ops = db.getOps(txId);
        process.stdout.write(formatDiff(plan, ops));
      } finally {
        db.close();
      }
    });

  program
    .command('apply <tx_id>')
    .description('Execute a validated plan and journal every op for rollback')
    .option('--min-confidence <n>', 'Skip ops below this confidence threshold', '0')
    .option('--resume', 'Resume a partially applied or failed transaction')
    .option('-y, --yes', 'Apply without interactive confirmation')
    .action(async (txId: string, opts: { minConfidence: string; resume?: boolean; yes?: boolean }) => {
      const db = getDb();
      try {
        const plan = db.getPlan(txId);
        if (!plan) throw new Error(`Plan not found: ${txId}`);
        const ops = db.getOps(txId);

        if (!opts.yes) {
          process.stdout.write(formatDiff(plan, ops));
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          const ans = (await rl.question(`\nApply ${ops.length} ops to ${plan.rootPath}? [y/N]: `)).trim().toLowerCase();
          rl.close();
          if (ans !== 'y' && ans !== 'yes') {
            console.log('Aborted.');
            return;
          }
        }

        const st = await openStore(plan.rootPath);
        try {
          const exec = new Executor(db, st);
          const summary = await exec.apply(txId, {
            minConfidence: Number(opts.minConfidence) || 0,
            resume: Boolean(opts.resume),
          });

          const refreshed = await st.list({ ignoreTrash: true });
          db.replaceStoreNodes(st.id, refreshed);

          console.log(`Applied ${summary.txId}: done=${summary.done} skipped=${summary.skipped} failed=${summary.failed}`);
          console.log(`To revert everything: tidyfs undo ${summary.txId}`);
        } finally {
          await st.close?.();
        }
      } finally {
        db.close();
      }
    });

  program
    .command('log')
    .description('List past plans and transactions (like git log)')
    .option('-n, --limit <n>', 'Maximum number of transactions to show', '20')
    .action((opts: { limit: string }) => {
      const db = getDb();
      try {
        const plans = db.listPlans(Number(opts.limit) || 20);
        if (plans.length === 0) {
          console.log('No transactions found.');
          return;
        }
        for (const p of plans) {
          console.log(
            `${p.txId.padEnd(12)}  ${(`[${p.status}]`).padEnd(10)}  pack=${p.pack.padEnd(8)}  ${p.createdAt.slice(0, 19).replace('T', ' ')}  ${p.rootPath}`,
          );
        }
      } finally {
        db.close();
      }
    });

  program
    .command('undo <tx_id>')
    .description('Roll back an applied transaction completely')
    .action(async (txId: string) => {
      const db = getDb();
      try {
        const plan = db.getPlan(txId);
        if (!plan) throw new Error(`Plan not found: ${txId}`);
        const st = await openStore(plan.rootPath);
        try {
          const exec = new Executor(db, st);
          const summary = await exec.undo(txId);
          const refreshed = await st.list({ ignoreTrash: true });
          db.replaceStoreNodes(st.id, refreshed);
          console.log(`Reverted ${summary.txId} (${summary.reverted} ops undone). Target restored.`);
        } finally {
          await st.close?.();
        }
      } finally {
        db.close();
      }
    });

  program
    .command('find [query...]')
    .description('Instantly search indexed files by keyword, extension, or SHA1 duplicates (0 tokens)')
    .option('-d, --dir <dir>', 'Restrict search to a specific directory (omit to search all indexed directories)')
    .option('-e, --ext <ext>', 'Filter by file extension (e.g. .pdf, docx)')
    .option('--dups', 'List exact SHA1 duplicate file groups')
    .option('-n, --limit <n>', 'Maximum number of results', '30')
    .action(async (queryParts: string[], opts: { dir?: string; ext?: string; dups?: boolean; limit: string }) => {
      const db = getDb();
      const t0 = Date.now();
      try {
        let storeId: string | undefined;
        if (opts.dir) {
          const abs = path.resolve(opts.dir);
          storeId = `local:${abs}`;
        }

        if (opts.dups) {
          const groups = db.findDuplicates(storeId);
          const ms = Date.now() - t0;
          if (groups.length === 0) {
            console.log(`No exact SHA1 duplicates found (${ms}ms). Tip: run "tidyfs scan <dir> --sha1" first.`);
            return;
          }
          console.log(`Found ${groups.length} duplicate group(s) (${ms}ms):\n`);
          for (const g of groups) {
            console.log(`SHA1 ${g.sha1.slice(0, 12)} (${formatBytes(g.size)} each, ${g.files.length} copies):`);
            for (const f of g.files) {
              const full = path.join(f.rootPath, f.relPath.replace(/^\/+/, ''));
              console.log(`  - ${full}`);
            }
          }
          return;
        }

        const query = queryParts.join(' ').trim();
        const hits = db.searchNodes({
          query,
          storeId,
          ext: opts.ext,
          limit: Number(opts.limit) || 30,
        });
        const ms = Date.now() - t0;
        if (hits.length === 0) {
          console.log(`No matching files found (${ms}ms).`);
          return;
        }
        console.log(`Found ${hits.length} file(s) in ${ms}ms:\n`);
        for (const h of hits) {
          const full = h.storeId.startsWith('local:')
            ? path.join(h.rootPath, h.relPath.replace(/^\/+/, ''))
            : `${h.rootPath}${h.relPath}`;
          console.log(`${formatBytes(h.size).padStart(9)}  ${full}`);
        }
      } finally {
        db.close();
      }
    });

  program
    .command('distill <dir> [instruction]')
    .description('Distill natural language (via AI) or a past plan into 0-token tidyfs.yaml rules')
    .option('--from-tx <tx_id>', 'Distill deterministically from a saved transaction ID (0 tokens)')
    .option('-w, --write', 'Write generated YAML directly to <dir>/tidyfs.yaml')
    .action(async (dir: string, instruction = '', opts: { fromTx?: string; write?: boolean }) => {
      const st = await LocalStore.create(dir);
      const yamlPath = path.join(st.root, DEFAULT_RULE_FILE_NAME);
      const existingYaml = await fs.readFile(yamlPath, 'utf8').catch(() => undefined);

      let result;
      if (opts.fromTx) {
        const db = getDb();
        try {
          const ops = db.getOps(opts.fromTx);
          if (ops.length === 0) throw new Error(`No ops found for transaction ${opts.fromTx}`);
          result = await distillFromPlan({ ops, existingYaml });
        } finally {
          db.close();
        }
      } else if (instruction.trim()) {
        const nodes = await st.list({ ignoreTrash: true });
        result = await distillFromPrompt({
          instruction,
          nodes,
          existingYaml,
          llm: loadLLMConfigFromEnv(),
        });
      } else {
        throw new Error('Provide either a natural-language [instruction] or --from-tx <tx_id>');
      }

      if (opts.write) {
        await fs.writeFile(yamlPath, result.yaml, 'utf8');
        console.log(`Saved ${result.ruleCount} rules (${result.source}) to ${yamlPath}`);
      } else {
        process.stdout.write(result.yaml);
        console.log(`\n# Preview only (${result.ruleCount} rules, source=${result.source}). Add --write to save to ${yamlPath}`);
      }
    });

  program
    .command('sync <src_uri> <dst_uri>')
    .description('Universal reversible sync: A -> B (copy/mirror) or A <-> B (bisync) across local, 115, WebDAV, and S3')
    .option('-m, --mode <mode>', 'Sync mode: copy | mirror | bisync', 'copy')
    .option('--organize <pack>', 'Organize on the fly during one-way sync: media | general')
    .option('-r, --rules <path>', 'Optional tidyfs.yaml rules to apply during one-way sync')
    .option('-c, --concurrency <n>', 'Concurrent transfer workers', '4')
    .option('--dry-run', 'Preview sync plan without modifying either side')
    .option('--force', 'Bypass >50% mass-deletion safety circuit breaker')
    .action(
      async (
        srcUri: string,
        dstUri: string,
        opts: { mode: string; organize?: string; rules?: string; concurrency: string; dryRun?: boolean; force?: boolean },
      ) => {
        const mode = (opts.mode || 'copy').toLowerCase();
        if (mode !== 'copy' && mode !== 'mirror' && mode !== 'bisync') {
          console.error(`Invalid --mode "${opts.mode}". Expected: copy | mirror | bisync`);
          process.exit(1);
        }
        const src = await openStore(srcUri);
        const dst = await openStore(dstUri);
        const db = getDb();
        try {
          const ruleSet = opts.rules ? await loadRuleSet(opts.rules) : undefined;
          const engine = new SyncEngine(db, src, dst);
          const syncOpts = {
            mode: mode as 'copy' | 'mirror' | 'bisync',
            force: Boolean(opts.force),
            concurrency: Number(opts.concurrency) || 4,
            organizePack: opts.organize,
            ruleSet,
            tmdb: loadTMDBConfigFromEnv(),
            dryRun: Boolean(opts.dryRun),
          };
          const syncPlan = await engine.plan(syncOpts);
          for (const w of syncPlan.warnings) {
            console.warn(`⚠ ${w}`);
          }
          if (opts.dryRun) {
            const active = syncPlan.actions.filter((a) => a.kind !== 'skip');
            console.log(`\nDry-run (${syncPlan.mode}): ${active.length} planned changes (${syncPlan.actions.length - active.length} unchanged)`);
            for (const a of active.slice(0, 50)) {
              console.log(`  ${a.kind.toUpperCase().padEnd(14)} ${a.srcRel} -> ${a.dstRel} (${formatBytes(a.size)})  // ${a.reason}`);
            }
            if (active.length > 50) {
              console.log(`  ... +${active.length - 50} more actions`);
            }
            return;
          }
          const summary = await engine.execute(syncPlan, {
            ...syncOpts,
            onProgress: (ev) => {
              if (ev.status === 'skipped') return;
              const tag = ev.status.toUpperCase().padEnd(8);
              console.log(`[${ev.index}/${ev.total}] ${tag} ${ev.srcRel} -> ${ev.dstRel} (${formatBytes(ev.size)})`);
            },
          });
          console.log(
            `\nSync (${summary.mode}) complete: transferred=${summary.uploaded} (${formatBytes(summary.bytesTransferred)}) instant=${summary.instant} (${formatBytes(summary.bytesInstantSaved)} saved) trashed=${summary.trashed} conflicts=${summary.conflicts} skipped=${summary.skipped} failed=${summary.failed}`,
          );
        } finally {
          await src.close?.();
          await dst.close?.();
          db.close();
        }
      },
    );

  program
    .command('watch <target>')
    .description('Background daemon: local fs.watch (Hazel) or remote low-frequency polling (e.g. my115:)')
    .option('--pack <name>', 'Domain pack: general | media', 'general')
    .option('-r, --rules <path>', 'Path to tidyfs.yaml rules file')
    .option('--debounce <ms>', 'Local debounce delay in milliseconds', '2500')
    .option('--interval <sec>', 'Remote polling interval in seconds (default 60s)', '60')
    .option('--sha1', 'Compute SHA1 for exact duplicate detection')
    .action(async (target: string, opts: { pack: string; rules?: string; debounce: string; interval: string; sha1?: boolean }) => {
      const dbPath = program.opts<{ db?: string }>().db;
      const handle = await startWatcher({
        target,
        dbPath,
        pack: opts.pack,
        rulesPath: opts.rules,
        debounceMs: Number(opts.debounce) || 2500,
        intervalSec: Number(opts.interval) || 60,
        computeSha1: Boolean(opts.sha1),
      });
      process.on('SIGINT', () => {
        void handle.stop().finally(() => process.exit(0));
      });
    });

  const driverCmd = program.command('driver').description('Manage & verify TSP v1 external storage driver plugins');
  driverCmd
    .command('test <command>')
    .description('Run the official TSP v1 black-box conformance test suite against a driver plugin')
    .option('-c, --config <json>', 'JSON config passed to driver.handshake', '{}')
    .action(async (command: string, opts: { config: string }) => {
      const config = JSON.parse(opts.config) as Record<string, unknown>;
      const driver = await ExternalDriverStore.connect({ command, config });
      try {
        console.log(
          `Connected to ${driver.handshake.name} v${driver.handshake.version} (TSP ${driver.handshake.protocolVersion})\n`,
        );
        const report = await runDriverConformance(driver);
        for (const c of report.checks) {
          const icon = c.ok ? '✓' : '✖';
          const extra = c.ok ? (c.detail ? ` — ${c.detail}` : '') : ` — ${c.error}`;
          console.log(`  ${icon} ${c.name} (${c.ms}ms)${extra}`);
        }
        console.log(`\nConformance result: ${report.passed} passed, ${report.failed} failed`);
        if (report.failed > 0) process.exitCode = 1;
      } finally {
        await driver.close();
      }
    });

  const settingsCmd = program
    .command('settings')
    .description('View and update tidyfs settings & remote aliases dynamically (auto-saved to ~/.tidyfs/config.yaml)')
    .action(async () => {
      const cfg = await loadGlobalConfig();
      console.log(`Config file: ${defaultConfigPath()}\n`);
      process.stdout.write(formatSettingsYAML(cfg));
    });

  settingsCmd
    .command('show')
    .description('Show current settings with secrets masked')
    .action(async () => {
      const cfg = await loadGlobalConfig();
      console.log(`Config file: ${defaultConfigPath()}\n`);
      process.stdout.write(formatSettingsYAML(cfg));
    });

  settingsCmd
    .command('set <key> <value>')
    .description('Set a config key (e.g. llm.apiKey, llm.model, tmdb.apiKey, defaults.pack, remotes.my115.config.qps)')
    .action(async (key: string, value: string) => {
      const val = await setConfigValue(key, value);
      const display = /key|token|secret|cookie|pass/i.test(key) ? '**** (masked)' : JSON.stringify(val);
      console.log(`Saved ${key} = ${display} -> ${defaultConfigPath()}`);
    });

  settingsCmd
    .command('unset <key>')
    .description('Remove a config key')
    .action(async (key: string) => {
      const removed = await unsetConfigValue(key);
      console.log(removed ? `Removed ${key} from ${defaultConfigPath()}` : `Key "${key}" not found.`);
    });

  const remoteSub = settingsCmd.command('remote').description('Add or remove named remote storage aliases');

  remoteSub
    .command('add <alias>')
    .description('Add or update a remote alias (e.g. my115_movies)')
    .option('--driver <cmd>', 'External TSP v1 driver command/binary path')
    .option('--root-cid <cid>', '115 folder CID (sets config.root_cid)')
    .option('--qps <n>', 'Rate limit QPS (sets config.qps)', '1.5')
    .option('--uri <uri>', 'Built-in URI target (e.g. webdav://..., s3://..., /local/path)')
    .option('--config <json>', 'Extra JSON config merged into driver config')
    .action(
      async (
        alias: string,
        opts: { driver?: string; rootCid?: string; qps: string; uri?: string; config?: string },
      ) => {
        if (!opts.driver && !opts.uri) {
          throw new Error('Specify either --driver <path> or --uri <uri>');
        }
        const remote: RemoteConfig = {};
        if (opts.uri) remote.uri = opts.uri;
        if (opts.driver) {
          remote.driver = opts.driver;
          const extra = opts.config ? (JSON.parse(opts.config) as Record<string, unknown>) : {};
          remote.config = {
            ...(opts.rootCid !== undefined ? { root_cid: opts.rootCid } : {}),
            qps: Number(opts.qps) || 1.5,
            ...extra,
          };
        }
        await upsertRemote(alias, remote);
        console.log(`Saved remote "${alias.replace(/:$/, '')}:" -> ${defaultConfigPath()}`);
      },
    );

  remoteSub
    .command('rm <alias>')
    .description('Remove a remote alias')
    .action(async (alias: string) => {
      const removed = await removeRemote(alias);
      console.log(removed ? `Removed remote "${alias.replace(/:$/, '')}:"` : `Remote "${alias}" not found.`);
    });

  program
    .command('mcp')
    .description('Start a stdio MCP server exposing safe tidyfs tools (scan/find/plan/apply/undo/distill)')
    .action(async () => {
      const opts = program.opts<{ db?: string }>();
      await runMcpServer(opts.db);
    });

  program
    .command('gc <dir>')
    .description('Permanently purge quarantined files inside /.tidyfs_trash')
    .option('--older-than-hours <n>', 'Only purge trash older than N hours (0 purges all)', '0')
    .action(async (dir: string, opts: { olderThanHours: string }) => {
      const st = await LocalStore.create(dir);
      const hours = Number(opts.olderThanHours) || 0;
      const removed = await gcTrash(st.root, hours * 3600 * 1000);
      console.log(`Purged ${removed} quarantined transaction folder(s) under ${st.root}/${TRASH_DIR_NAME}`);
    });

  await program.parseAsync(process.argv);
}

main().catch((err: unknown) => {
  console.error('Error:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
