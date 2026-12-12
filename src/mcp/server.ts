import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { TidyDB } from '../db/sqlite.js';
import { formatDiff } from '../harness/diff.js';
import { Executor } from '../harness/executor.js';
import { distillFromPlan, distillFromPrompt } from '../planner/distill.js';
import { loadLLMConfigFromEnv } from '../planner/llm.js';
import { generatePlan } from '../planner/planner.js';
import { DEFAULT_RULE_FILE_NAME, loadRuleSet } from '../planner/rules.js';
import { LocalStore } from '../store/local.js';

export function createTidyMcpServer(dbPath?: string): McpServer {
  const server = new McpServer({
    name: 'tidyfs',
    version: '0.1.0',
  });

  server.tool(
    'tidyfs_scan',
    'Scan a local directory into the SQLite Shadow FS index (read-only, safe).',
    {
      dir: z.string().describe('Absolute or relative directory path to scan'),
      computeSha1: z.boolean().optional().describe('Compute SHA1 hashes for exact duplicate detection'),
    },
    async ({ dir, computeSha1 }) => {
      const st = await LocalStore.create(dir);
      const db = new TidyDB(dbPath);
      try {
        const nodes = await st.list({ computeSha1: Boolean(computeSha1), ignoreTrash: true });
        db.replaceStoreNodes(st.id, nodes);
        const files = nodes.filter((n) => !n.isDir).length;
        const dirs = nodes.filter((n) => n.isDir).length;
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ storeId: st.id, root: st.root, files, dirs, sha1: Boolean(computeSha1) }, null, 2),
            },
          ],
        };
      } finally {
        db.close();
      }
    },
  );

  server.tool(
    'tidyfs_find',
    'Instantly fuzzy-search indexed files by keyword, extension, or SHA1 duplicates (0 tokens, <2ms).',
    {
      query: z.string().optional().describe('Fuzzy search query (supports typos, abbreviations, multi-word)'),
      dir: z.string().optional().describe('Optional directory to restrict search to'),
      ext: z.string().optional().describe('Optional extension filter, e.g. ".pdf" or "docx"'),
      dups: z.boolean().optional().describe('If true, list exact SHA1 duplicate file groups'),
      limit: z.number().int().min(1).max(100).optional().describe('Max results (default 30)'),
    },
    async ({ query, dir, ext, dups, limit }) => {
      const db = new TidyDB(dbPath);
      try {
        const storeId = dir ? `local:${path.resolve(dir)}` : undefined;
        if (dups) {
          const groups = db.findDuplicates(storeId);
          return {
            content: [{ type: 'text', text: JSON.stringify({ duplicateGroups: groups }, null, 2) }],
          };
        }
        const hits = db.searchNodes({ query, storeId, ext, limit: limit ?? 30 });
        const formatted = hits.map((h) => ({
          path: h.storeId.startsWith('local:')
            ? path.join(h.rootPath, h.relPath.replace(/^\/+/, ''))
            : `${h.rootPath}${h.relPath}`,
          size: h.size,
          score: h.score,
          modTime: h.modTime,
        }));
        return {
          content: [{ type: 'text', text: JSON.stringify({ count: formatted.length, files: formatted }, null, 2) }],
        };
      } finally {
        db.close();
      }
    },
  );

  server.tool(
    'tidyfs_plan',
    'Generate a validated, reversible change plan against Shadow FS without modifying any real files.',
    {
      dir: z.string().describe('Target directory to organize'),
      pack: z.enum(['general', 'media']).optional().describe('Domain pack: general (default) or media'),
      instruction: z.string().optional().describe('Optional natural-language organization preference'),
      generateNfo: z.boolean().optional().describe('Generate Emby/Jellyfin .nfo files for media pack'),
      rescan: z.boolean().optional().describe('Rescan directory before planning'),
    },
    async ({ dir, pack, instruction, generateNfo, rescan }) => {
      const st = await LocalStore.create(dir);
      const db = new TidyDB(dbPath);
      try {
        let nodes = db.listNodes(st.id);
        if (nodes.length === 0 || rescan) {
          nodes = await st.list({ ignoreTrash: true });
          db.replaceStoreNodes(st.id, nodes);
        }

        const yamlPath = path.join(st.root, DEFAULT_RULE_FILE_NAME);
        const ruleSet = await fs
          .stat(yamlPath)
          .then(() => loadRuleSet(yamlPath))
          .catch(() => undefined);

        const result = await generatePlan(
          {
            storeId: st.id,
            rootPath: st.root,
            pack: pack ?? 'general',
            prompt: instruction ?? '',
            generateNfo: generateNfo ?? true,
            ruleSet,
            llm: loadLLMConfigFromEnv(),
          },
          nodes,
        );

        if (!result.report.ok) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Validation failed:\n${result.report.errors.join('\n')}` }],
          };
        }

        db.savePlan(result.plan, result.ops);
        return {
          content: [
            {
              type: 'text',
              text: `${formatDiff(result.plan, result.ops)}\nTransaction ID: ${result.plan.txId}\nReview the diff above and call tidyfs_apply(txId) to execute, or tidyfs_undo(txId) anytime to revert.`,
            },
          ],
        };
      } finally {
        db.close();
      }
    },
  );

  server.tool(
    'tidyfs_apply',
    'Execute a previously generated plan with zero hard-deletes and full rollback journaling.',
    {
      txId: z.string().describe('Transaction ID returned by tidyfs_plan'),
      minConfidence: z.number().min(0).max(1).optional().describe('Skip ops below this confidence threshold'),
      resume: z.boolean().optional().describe('Resume a partially applied transaction'),
    },
    async ({ txId, minConfidence, resume }) => {
      const db = new TidyDB(dbPath);
      try {
        const plan = db.getPlan(txId);
        if (!plan) {
          return { isError: true, content: [{ type: 'text', text: `Plan not found: ${txId}` }] };
        }
        const st = await LocalStore.create(plan.rootPath);
        const exec = new Executor(db, st);
        const summary = await exec.apply(txId, { minConfidence, resume });
        const refreshed = await st.list({ ignoreTrash: true });
        db.replaceStoreNodes(st.id, refreshed);
        return {
          content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
        };
      } finally {
        db.close();
      }
    },
  );

  server.tool(
    'tidyfs_undo',
    'Completely roll back an applied transaction, restoring all files and removing created empty dirs/NFOs.',
    {
      txId: z.string().describe('Transaction ID to revert'),
    },
    async ({ txId }) => {
      const db = new TidyDB(dbPath);
      try {
        const plan = db.getPlan(txId);
        if (!plan) {
          return { isError: true, content: [{ type: 'text', text: `Plan not found: ${txId}` }] };
        }
        const st = await LocalStore.create(plan.rootPath);
        const exec = new Executor(db, st);
        const summary = await exec.undo(txId);
        const refreshed = await st.list({ ignoreTrash: true });
        db.replaceStoreNodes(st.id, refreshed);
        return {
          content: [{ type: 'text', text: JSON.stringify(summary, null, 2) }],
        };
      } finally {
        db.close();
      }
    },
  );

  server.tool(
    'tidyfs_distill',
    'Distill a natural-language preference or saved transaction into a reusable 0-token tidyfs.yaml file.',
    {
      dir: z.string().describe('Target directory'),
      instruction: z.string().optional().describe('Natural-language preference (requires LLM key)'),
      fromTxId: z.string().optional().describe('Distill deterministically from an existing txId (0 tokens)'),
      write: z.boolean().optional().describe('If true, write directly to <dir>/tidyfs.yaml'),
    },
    async ({ dir, instruction, fromTxId, write }) => {
      const st = await LocalStore.create(dir);
      const yamlPath = path.join(st.root, DEFAULT_RULE_FILE_NAME);
      const existingYaml = await fs.readFile(yamlPath, 'utf8').catch(() => undefined);

      let result;
      if (fromTxId) {
        const db = new TidyDB(dbPath);
        try {
          const ops = db.getOps(fromTxId);
          result = await distillFromPlan({ ops, existingYaml });
        } finally {
          db.close();
        }
      } else if (instruction?.trim()) {
        const nodes = await st.list({ ignoreTrash: true });
        result = await distillFromPrompt({
          instruction,
          nodes,
          existingYaml,
          llm: loadLLMConfigFromEnv(),
        });
      } else {
        return { isError: true, content: [{ type: 'text', text: 'Provide either instruction or fromTxId' }] };
      }

      if (write) {
        await fs.writeFile(yamlPath, result.yaml, 'utf8');
      }
      return {
        content: [
          {
            type: 'text',
            text: `${result.yaml}\n# rules=${result.ruleCount} source=${result.source} saved=${Boolean(write)}`,
          },
        ],
      };
    },
  );

  return server;
}

export async function runMcpServer(dbPath?: string): Promise<void> {
  const server = createTidyMcpServer(dbPath);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
