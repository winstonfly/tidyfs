import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import React, { useEffect, useMemo, useState } from 'react';
import { Box, Static, Text, useApp, useInput } from 'ink';
import TextInput from 'ink-text-input';
import {
  formatSettingsYAML,
  loadGlobalConfig,
  removeRemote,
  setConfigValue,
  unsetConfigValue,
} from '../config/config.js';
import type { OpRecord, PlanRecord } from '../db/sqlite.js';
import { TidyDB } from '../db/sqlite.js';
import { buildDiffLines, type DiffLine } from '../harness/diff.js';
import { Executor, type OpProgressEvent } from '../harness/executor.js';
import { distillFromPlan, distillFromPrompt, type DistillResult } from '../planner/distill.js';
import { isLLMEnabled, loadLLMConfigFromEnv } from '../planner/llm.js';
import { generatePlan } from '../planner/planner.js';
import { refinePlanDeterministically } from '../planner/refine.js';
import { DEFAULT_RULE_FILE_NAME, defaultRuleSetTemplate, loadRuleSet } from '../planner/rules.js';
import { loadTMDBConfigFromEnv } from '../planner/tmdb.js';
import { openStore } from '../store/factory.js';
import { LocalStore } from '../store/local.js';
import { SyncEngine, type SyncMode } from '../sync/engine.js';
import { appendHistory, loadHistory, navigateHistory } from './history.js';

const BRAND = '#D97757'; // Claude Code signature warm terracotta accent
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const SLASH_COMMANDS = [
  { cmd: '/use', desc: 'Switch target dir or remote alias (e.g. /use my115_inbox or /use ~/Downloads)' },
  { cmd: '/ls', desc: 'List files & folders in current target (/ls --all to show all)' },
  { cmd: '/remotes', desc: 'List all configured 115 / cloud remote aliases' },
  { cmd: '/find', desc: 'Instantly locate files & folders by fuzzy keyword or --dups' },
  { cmd: '/plan', desc: 'Generate a reversible change plan (0-token rules + optional AI)' },
  { cmd: '/sync', desc: 'Sync A -> B or A <-> B (/sync <src> <dst> [--mode copy|mirror|bisync] [--dry-run])' },
  { cmd: '/distill', desc: 'Distill natural language (or latest plan) into 0-token tidyfs.yaml' },
  { cmd: '/scan', desc: 'Rescan target directory into Shadow FS (add --sha1 for dedup)' },
  { cmd: '/pack', desc: 'Switch domain pack: /pack general | /pack media' },
  { cmd: '/init', desc: 'Create starter tidyfs.yaml rules in target directory' },
  { cmd: '/log', desc: 'Show recent transaction history' },
  { cmd: '/resume', desc: 'Resume a partially applied/failed transaction (/resume [tx_id])' },
  { cmd: '/undo', desc: 'Roll back latest (or specified) applied transaction' },
  { cmd: '/settings', desc: 'View or update settings dynamically (/settings set <key> <val>)' },
  { cmd: '/help', desc: 'Show keyboard shortcuts & slash commands' },
  { cmd: '/exit', desc: 'Quit tidyfs' },
];

type TimelineItemInput =
  | { kind: 'user'; text: string }
  | { kind: 'tool'; tool: string; args: string; lines: string[]; status: 'ok' | 'err' }
  | { kind: 'assistant'; text: string }
  | { kind: 'hint'; text: string };

type TimelineItem = TimelineItemInput & { id: number };

interface LiveStep {
  opId: string;
  tag: string;
  summary: string;
  state: OpProgressEvent['state'];
  durationMs?: number;
  error?: string;
}

interface LiveExecution {
  phase: 'apply' | 'undo';
  txId: string;
  current: number;
  total: number;
  steps: LiveStep[];
}

interface PendingPlan {
  plan: PlanRecord;
  ops: OpRecord[];
  diffLines: DiffLine[];
}

export interface AppProps {
  targetDir: string;
  dbPath?: string;
  initialPack?: string;
  autoScanOnStart?: boolean;
}

function renderProgressBar(current: number, total: number, width = 22): string {
  if (total <= 0) return '░'.repeat(width);
  const ratio = Math.min(1, Math.max(0, current / total));
  const filled = Math.round(ratio * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

function describeOpShort(op: OpRecord): { tag: string; summary: string } {
  const line = buildDiffLines([op])[0];
  return { tag: line.tag, summary: line.summary };
}

function Spinner({ color = BRAND }: { color?: string }): React.ReactElement {
  const [idx, setIdx] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setIdx((i) => (i + 1) % SPINNER_FRAMES.length), 200);
    return () => clearInterval(t);
  }, []);
  return <Text color={color}>{SPINNER_FRAMES[idx]} </Text>;
}

export function App({ targetDir, dbPath, initialPack = 'general', autoScanOnStart = false }: AppProps): React.ReactElement {
  const { exit } = useApp();
  const [currentTarget, setCurrentTarget] = useState(targetDir);
  const [hasSwitchedTarget, setHasSwitchedTarget] = useState(false);
  const isRemoteTarget = useMemo(
    () => /^([A-Za-z0-9_-]+:|115:\/\/|webdav:\/\/|s3:\/\/|https?:\/\/)/.test(currentTarget.trim()),
    [currentTarget],
  );
  const resolvedRoot = useMemo(() => {
    const t = currentTarget.trim();
    if (isRemoteTarget) return t;
    if (t.startsWith('~/')) return path.join(process.env.HOME || '', t.slice(2));
    return path.resolve(t);
  }, [currentTarget, isRemoteTarget]);
  const [activeStoreId, setActiveStoreId] = useState<string>('');
  const [pack, setPack] = useState(initialPack);
  const [input, setInput] = useState('');
  const [inputKey, setInputKey] = useState(0);
  const [cmdHistory, setCmdHistory] = useState<string[]>(() => loadHistory());
  const [historyIdx, setHistoryIdx] = useState<number>(-1);
  const [historyDraft, setHistoryDraft] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState('Scanning target...');
  const [fileStats, setFileStats] = useState({ files: 0, dirs: 0, hasYaml: false });

  const [timeline, setTimeline] = useState<TimelineItem[]>([]);
  const [liveExec, setLiveExec] = useState<LiveExecution | null>(null);

  // Interactive approval / op-toggle / inline-refine / confirm-apply / yaml-distill state
  const [pending, setPending] = useState<PendingPlan | null>(null);
  const [pendingYaml, setPendingYaml] = useState<DistillResult | null>(null);
  const [uiMode, setUiMode] = useState<'input' | 'approve' | 'confirm-apply' | 'review' | 'refine' | 'approve-yaml'>('input');
  const [refineInput, setRefineInput] = useState('');
  const [confirmInput, setConfirmInput] = useState('');
  const [menuIdx, setMenuIdx] = useState(0); // 0=Apply, 1=Review, 2=Refine, 3=Distill YAML, 4=Cancel
  const [reviewCursor, setReviewCursor] = useState(0);
  const [excludedIds, setExcludedIds] = useState<Set<string>>(new Set());
  const [expandDiff, setExpandDiff] = useState(false);

  const llmCfg = useMemo(() => loadLLMConfigFromEnv(), []);
  const llmLabel = isLLMEnabled(llmCfg) ? `AI: ${llmCfg.model}` : '0-token rules';

  const pushItem = (item: TimelineItemInput): void => {
    setTimeline((prev) => [...prev, { ...item, id: Date.now() + Math.random() }]);
  };

  const refreshScan = async (
    computeSha1 = false,
    preferCache = false,
  ): Promise<{ files: number; dirs: number; hasYaml: boolean; ms: number; fromCache: boolean; preview: string[] }> => {
    const t0 = Date.now();
    const st = await openStore(resolvedRoot);
    const db = new TidyDB(dbPath);
    try {
      setActiveStoreId(st.id);
      const hasYaml =
        st instanceof LocalStore
          ? await fs
              .stat(path.join(st.root, DEFAULT_RULE_FILE_NAME))
              .then(() => true)
              .catch(() => false)
          : false;

      const formatPreview = (nodes: Awaited<ReturnType<typeof st.list>>): string[] => {
        const top = nodes.filter((n) => n.parentId === '/' || n.parentId === '');
        const list = top.length > 0 ? top : nodes;
        const sorted = [...list].sort((a, b) => Number(b.isDir) - Number(a.isDir) || (a.name < b.name ? -1 : 1));
        const lines = sorted.slice(0, 12).map((n) => (n.isDir ? `📁 ${n.name}/` : `📄 ${n.name}`));
        if (sorted.length > 12) {
          lines.push(`… +${sorted.length - 12} more items (type ls --all or /find <keyword>)`);
        }
        return lines;
      };

      if (preferCache && !computeSha1) {
        const cached = db.listNodes(st.id);
        if (cached.length > 0) {
          const files = cached.filter((n) => !n.isDir).length;
          const dirs = cached.filter((n) => n.isDir).length;
          setFileStats({ files, dirs, hasYaml });
          return { files, dirs, hasYaml, ms: Date.now() - t0, fromCache: true, preview: formatPreview(cached) };
        }
      }

      const nodes = await st.list({ computeSha1, ignoreTrash: true });
      db.replaceStoreNodes(st.id, nodes);
      const files = nodes.filter((n) => !n.isDir).length;
      const dirs = nodes.filter((n) => n.isDir).length;
      const stats = { files, dirs, hasYaml };
      setFileStats(stats);
      return { ...stats, ms: Date.now() - t0, fromCache: false, preview: formatPreview(nodes) };
    } finally {
      await st.close?.();
      db.close();
    }
  };

  useEffect(() => {
    // 0ms instant startup when invoked as bare `tidyfs`: don't blindly scan huge cwd like ~/workspc!
    if (!autoScanOnStart && !hasSwitchedTarget) {
      void loadGlobalConfig().then((cfg) => {
        const remotes = Object.keys(cfg.remotes ?? {});
        const hint =
          remotes.length > 0
            ? `Configured remotes: ${remotes.join(', ')}  (try: cd ${remotes[0]})`
            : 'Try: cd ~/Downloads  or  /scan  to index the current directory.';
        pushItem({ kind: 'hint', text: hint });
      });
      return;
    }

    setBusy(true);
    setBusyLabel(isRemoteTarget ? `Connecting to ${resolvedRoot} (loading Shadow FS)...` : 'Indexing directory into Shadow FS...');
    refreshScan(false, isRemoteTarget)
      .then((s) => {
        pushItem({
          kind: 'tool',
          tool: 'Scan',
          args: resolvedRoot,
          lines: [
            s.fromCache
              ? `${s.files} files, ${s.dirs} dirs loaded from local Shadow FS cache (${s.ms}ms · /scan to refresh)`
              : `${s.files} files, ${s.dirs} dirs indexed into Shadow FS (${s.ms}ms)`,
            ...s.preview,
          ],
          status: 'ok',
        });
      })
      .catch((err: unknown) => {
        pushItem({
          kind: 'tool',
          tool: 'Scan',
          args: resolvedRoot,
          lines: [err instanceof Error ? err.message : String(err)],
          status: 'err',
        });
      })
      .finally(() => setBusy(false));
  }, [resolvedRoot, hasSwitchedTarget]);

  const executePending = async (target: PendingPlan, excluded: Set<string>, resume = false): Promise<void> => {
    setUiMode('input');
    setPending(null);
    setBusy(true);
    setBusyLabel(`${resume ? 'Resuming' : 'Applying'} ${target.plan.txId}...`);
    const t0 = Date.now();
    const recordedSteps: LiveStep[] = [];

    setLiveExec({
      phase: 'apply',
      txId: target.plan.txId,
      current: 0,
      total: target.ops.length,
      steps: [],
    });

    try {
      const st = await openStore(target.plan.rootPath || resolvedRoot);
      const db = new TidyDB(dbPath);
      try {
        const exec = new Executor(db, st);
        const summary = await exec.apply(target.plan.txId, {
          excludedOpIds: excluded,
          resume,
          onProgress: (ev) => {
            const { tag, summary: desc } = describeOpShort(ev.op);
            const entry: LiveStep = {
              opId: ev.op.opId,
              tag,
              summary: desc,
              state: ev.state,
              durationMs: ev.durationMs,
              error: ev.error,
            };
            const existingIdx = recordedSteps.findIndex((s) => s.opId === ev.op.opId);
            if (existingIdx >= 0) {
              recordedSteps[existingIdx] = entry;
            } else {
              recordedSteps.push(entry);
            }
            setLiveExec({
              phase: 'apply',
              txId: target.plan.txId,
              current: ev.state === 'running' ? ev.index - 1 : ev.index,
              total: ev.total,
              steps: [...recordedSteps],
            });
          },
        });

        const nodes = await st.list({ ignoreTrash: true });
        db.replaceStoreNodes(st.id, nodes);
        setFileStats((prev) => ({
          ...prev,
          files: nodes.filter((n) => !n.isDir).length,
          dirs: nodes.filter((n) => n.isDir).length,
        }));

        const elapsed = Date.now() - t0;
        const previewLines = recordedSteps
          .filter((s) => s.tag !== 'MKDIR')
          .slice(0, 6)
          .map((s) => `${s.state === 'skipped' ? '⊘' : '✓'} ${s.tag.padEnd(6)} ${s.summary}${s.durationMs !== undefined ? ` (${s.durationMs}ms)` : ''}`);
        const nonMkdirCount = recordedSteps.filter((s) => s.tag !== 'MKDIR').length;
        if (nonMkdirCount > 6) {
          previewLines.push(`… +${nonMkdirCount - 6} more file ops completed`);
        }
        previewLines.push(`Summary: done=${summary.done}, skipped=${summary.skipped}, elapsed=${elapsed}ms · Run /undo to revert`);

        pushItem({
          kind: 'tool',
          tool: 'Apply',
          args: summary.txId,
          lines: previewLines,
          status: 'ok',
        });
      } finally {
        await st.close?.();
        db.close();
      }
    } catch (err: unknown) {
      pushItem({
        kind: 'tool',
        tool: 'Apply',
        args: target.plan.txId,
        lines: [err instanceof Error ? err.message : String(err)],
        status: 'err',
      });
    } finally {
      setLiveExec(null);
      setExcludedIds(new Set());
      setBusy(false);
    }
  };

  const triggerDistillFromPending = async (target: PendingPlan, excluded: Set<string>): Promise<void> => {
    setBusy(true);
    setBusyLabel('Distilling plan into tidyfs.yaml...');
    try {
      const yamlPath = path.join(resolvedRoot, DEFAULT_RULE_FILE_NAME);
      const existingYaml = await fs.readFile(yamlPath, 'utf8').catch(() => undefined);
      const res = await distillFromPlan({
        ops: target.ops,
        excludedOpIds: excluded,
        existingYaml,
      });
      setPendingYaml(res);
      setUiMode('approve-yaml');
    } catch (err: unknown) {
      pushItem({
        kind: 'tool',
        tool: 'Distill',
        args: target.plan.txId,
        lines: [err instanceof Error ? err.message : String(err)],
        status: 'err',
      });
    } finally {
      setBusy(false);
    }
  };

  const triggerDistillFromPrompt = async (instruction: string): Promise<void> => {
    setBusy(true);
    setBusyLabel('Distilling instruction into 0-token tidyfs.yaml...');
    try {
      const st = await LocalStore.create(resolvedRoot);
      const db = new TidyDB(dbPath);
      let nodes = db.listNodes(st.id);
      if (nodes.length === 0) {
        nodes = await st.list({ ignoreTrash: true });
        db.replaceStoreNodes(st.id, nodes);
      }
      db.close();

      const yamlPath = path.join(resolvedRoot, DEFAULT_RULE_FILE_NAME);
      const existingYaml = await fs.readFile(yamlPath, 'utf8').catch(() => undefined);
      const res = await distillFromPrompt({
        instruction,
        nodes,
        existingYaml,
        llm: llmCfg,
      });
      setPendingYaml(res);
      setUiMode('approve-yaml');
    } catch (err: unknown) {
      pushItem({
        kind: 'tool',
        tool: 'Distill',
        args: 'prompt',
        lines: [err instanceof Error ? err.message : String(err)],
        status: 'err',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleRefineSubmit = async (raw: string): Promise<void> => {
    const text = raw.trim();
    setRefineInput('');
    if (!pending) {
      setUiMode('input');
      return;
    }
    if (!text) {
      setUiMode('approve');
      return;
    }

    setBusy(true);
    setBusyLabel(`Refining plan: ${text}`);
    try {
      const db = new TidyDB(dbPath);
      try {
        const nodes = db.listNodes(pending.plan.storeId);
        const res = refinePlanDeterministically(pending.plan, pending.ops, excludedIds, nodes, text);

        if (res.handledDeterministically) {
          if (res.plan.txId !== pending.plan.txId) {
            db.savePlan(res.plan, res.ops);
          }
          setPending({
            plan: res.plan,
            ops: res.ops,
            diffLines: buildDiffLines(res.ops),
          });
          setExcludedIds(res.excludedOpIds);
          pushItem({
            kind: 'tool',
            tool: 'Refine',
            args: text,
            lines: [res.summary],
            status: 'ok',
          });
          setUiMode('approve');
          return;
        }
      } finally {
        db.close();
      }

      // Fallback to LLM replanning if configured
      if (isLLMEnabled(llmCfg)) {
        const combinedPrompt = [pending.plan.prompt, text].filter(Boolean).join('; ');
        await runPlan(combinedPrompt, pending.plan.pack);
      } else {
        pushItem({
          kind: 'hint',
          text: 'Tip: Use "别动 <name>", "把 <.ext> 放到 </Dir>", "exclude <pat>", or "move <.ext> -> </Dir>" (or set OPENAI_API_KEY for free-form AI refinement).',
        });
        setUiMode('approve');
      }
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmSubmit = async (raw: string): Promise<void> => {
    const text = raw.trim();
    setConfirmInput('');
    if (!pending) {
      setUiMode('input');
      return;
    }
    if (!text) {
      // Bare Enter never executes by accident
      return;
    }
    const lower = text.toLowerCase();
    if (lower === 'y' || lower === 'yes' || lower === '确认' || lower === '执行' || lower === '同意') {
      await executePending(pending, excludedIds);
      return;
    }
    if (lower === 'n' || lower === 'no' || lower === '取消' || lower === '返回') {
      setUiMode('approve');
      return;
    }
    // Any other free-form text is treated as an inline refinement instruction!
    await handleRefineSubmit(text);
  };

  // Up/Down arrow command history navigation in input mode (Claude Code / zsh style)
  useInput(
    (_ch, key) => {
      if (key.upArrow) {
        const next = navigateHistory(cmdHistory, historyIdx, input, historyDraft, 'up');
        if (next.changed) {
          setHistoryIdx(next.index);
          setHistoryDraft(next.draft);
          setInput(next.input);
          setInputKey((k) => k + 1);
        }
      } else if (key.downArrow) {
        const next = navigateHistory(cmdHistory, historyIdx, input, historyDraft, 'down');
        if (next.changed) {
          setHistoryIdx(next.index);
          setHistoryDraft(next.draft);
          setInput(next.input);
          setInputKey((k) => k + 1);
        }
      }
    },
    { isActive: uiMode === 'input' && !busy && !liveExec },
  );

  // Keyboard handling for Claude-style Approval Menu, Op Toggle Review, and YAML Distill Approval
  useInput(
    (ch, key) => {
      if (busy) return;

      if (uiMode === 'refine') {
        if (key.escape) {
          setRefineInput('');
          setUiMode('approve');
        }
        return;
      }

      if (uiMode === 'confirm-apply') {
        if (key.escape) {
          setConfirmInput('');
          setUiMode('approve');
        }
        return;
      }

      if (uiMode === 'approve-yaml' && pendingYaml) {
        if (ch === 'y' || ch === 'Y' || key.return) {
          const yamlPath = path.join(resolvedRoot, DEFAULT_RULE_FILE_NAME);
          void fs
            .writeFile(yamlPath, pendingYaml.yaml, 'utf8')
            .then(() => {
              setFileStats((prev) => ({ ...prev, hasYaml: true }));
              pushItem({
                kind: 'tool',
                tool: 'Distill',
                args: yamlPath,
                lines: [
                  `Saved ${pendingYaml.ruleCount} deterministic rules (${pendingYaml.source}). Future /plan runs use 0 tokens!`,
                ],
                status: 'ok',
              });
              setPendingYaml(null);
              setUiMode(pending ? 'approve' : 'input');
            })
            .catch((err: unknown) => {
              pushItem({
                kind: 'tool',
                tool: 'Distill',
                args: yamlPath,
                lines: [err instanceof Error ? err.message : String(err)],
                status: 'err',
              });
              setPendingYaml(null);
              setUiMode('input');
            });
        } else if (ch === 'n' || ch === 'N' || key.escape) {
          setPendingYaml(null);
          setUiMode(pending ? 'approve' : 'input');
          pushItem({ kind: 'hint', text: 'Discarded distilled YAML draft.' });
        }
        return;
      }

      if (!pending) return;

      if (uiMode === 'approve') {
        if (key.upArrow) {
          setMenuIdx((i) => (i + 4) % 5);
        } else if (key.downArrow) {
          setMenuIdx((i) => (i + 1) % 5);
        } else if (key.tab) {
          setExpandDiff((v) => !v);
        } else if (ch === '1') {
          setUiMode('confirm-apply');
        } else if (ch === '2') {
          setReviewCursor(0);
          setUiMode('review');
        } else if (ch === '3' || ch === 'r' || ch === 'R') {
          setRefineInput('');
          setUiMode('refine');
        } else if (ch === '4' || ch === 's' || ch === 'S') {
          void triggerDistillFromPending(pending, excludedIds);
        } else if (ch === '5' || ch === 'n' || ch === 'N' || key.escape) {
          pushItem({ kind: 'hint', text: `Cancelled draft ${pending.plan.txId}. Refine your prompt or edit tidyfs.yaml.` });
          setPending(null);
          setExcludedIds(new Set());
          setUiMode('input');
        } else if (key.return) {
          if (menuIdx === 0) setUiMode('confirm-apply');
          else if (menuIdx === 1) {
            setReviewCursor(0);
            setUiMode('review');
          } else if (menuIdx === 2) {
            setRefineInput('');
            setUiMode('refine');
          } else if (menuIdx === 3) {
            void triggerDistillFromPending(pending, excludedIds);
          } else {
            pushItem({ kind: 'hint', text: `Cancelled draft ${pending.plan.txId}.` });
            setPending(null);
            setExcludedIds(new Set());
            setUiMode('input');
          }
        }
        return;
      }

      if (uiMode === 'review') {
        const selectable = pending.diffLines.filter((d) => d.tag !== 'MKDIR');
        if (selectable.length === 0) {
          setUiMode('approve');
          return;
        }
        if (key.upArrow) {
          setReviewCursor((c) => Math.max(0, c - 1));
        } else if (key.downArrow) {
          setReviewCursor((c) => Math.min(selectable.length - 1, c + 1));
        } else if (ch === ' ') {
          const item = selectable[reviewCursor];
          if (item) {
            setExcludedIds((prev) => {
              const next = new Set(prev);
              if (next.has(item.opId)) next.delete(item.opId);
              else next.add(item.opId);
              return next;
            });
          }
        } else if (key.return) {
          setUiMode('confirm-apply');
        } else if (key.escape || ch === 'q') {
          setUiMode('approve');
        }
      }
    },
    { isActive: uiMode !== 'input' && !busy },
  );

  const runPlan = async (prompt: string, activePack: string): Promise<void> => {
    setBusy(true);
    setBusyLabel(`Planning (${activePack}) against Shadow FS...`);
    const t0 = Date.now();
    try {
      const st = await openStore(resolvedRoot);
      const db = new TidyDB(dbPath);
      try {
        setActiveStoreId(st.id);
        let nodes = db.listNodes(st.id);
        if (nodes.length === 0) {
          nodes = await st.list({ ignoreTrash: true });
          db.replaceStoreNodes(st.id, nodes);
        }

        const ruleSet =
          st instanceof LocalStore
            ? await fs
                .stat(path.join(st.root, DEFAULT_RULE_FILE_NAME))
                .then(() => loadRuleSet(path.join(st.root, DEFAULT_RULE_FILE_NAME)))
                .catch(() => undefined)
            : undefined;

        const result = await generatePlan(
          {
            storeId: st.id,
            rootPath: resolvedRoot,
            pack: activePack,
            prompt,
            generateNfo: true,
            ruleSet,
            llm: llmCfg,
            tmdb: loadTMDBConfigFromEnv(),
          },
          nodes,
        );

        const elapsed = Date.now() - t0;
        if (!result.report.ok) {
          pushItem({
            kind: 'tool',
            tool: 'Plan',
            args: `pack=${activePack}`,
            lines: result.report.errors,
            status: 'err',
          });
          return;
        }

        db.savePlan(result.plan, result.ops);
        pushItem({
          kind: 'tool',
          tool: 'Plan',
          args: `${result.plan.txId} · pack=${activePack} · ${ruleSet ? 'tidyfs.yaml' : 'built-in'}`,
          lines: [
            `${result.ops.length} ops proposed · ${result.report.warnings.length} warnings · ${elapsed}ms · ${isLLMEnabled(llmCfg) ? llmLabel : '0 tokens'}`,
          ],
          status: 'ok',
        });

        if (result.ops.length === 0) {
          pushItem({ kind: 'assistant', text: 'Directory is already organized — no changes proposed.' });
          return;
        }

        setPending({
          plan: result.plan,
          ops: result.ops,
          diffLines: buildDiffLines(result.ops),
        });
        setExcludedIds(new Set());
        setExpandDiff(false);
        setMenuIdx(0);
        setUiMode('approve');
      } finally {
        await st.close?.();
        db.close();
      }
    } catch (err: unknown) {
      pushItem({
        kind: 'tool',
        tool: 'Plan',
        args: `pack=${activePack}`,
        lines: [err instanceof Error ? err.message : String(err)],
        status: 'err',
      });
    } finally {
      setBusy(false);
    }
  };

  const runUndo = async (argTx?: string): Promise<void> => {
    setBusy(true);
    setBusyLabel('Reverting transaction...');
    const t0 = Date.now();
    const recordedSteps: LiveStep[] = [];
    try {
      const db = new TidyDB(dbPath);
      try {
        let txId = argTx;
        if (!txId) {
          const latest = db.listPlans(20).find((p) => p.status === 'applied');
          if (!latest) {
            pushItem({ kind: 'hint', text: 'No applied transaction found to undo.' });
            return;
          }
          txId = latest.txId;
        }
        const plan = db.getPlan(txId);
        if (!plan) throw new Error(`Transaction ${txId} not found`);

        const st = await openStore(plan.rootPath);
        try {
          const exec = new Executor(db, st);
          const res = await exec.undo(txId, {
            onProgress: (ev) => {
              const { tag, summary: desc } = describeOpShort(ev.op);
              const entry: LiveStep = {
                opId: ev.op.opId,
                tag,
                summary: desc,
                state: ev.state,
                durationMs: ev.durationMs,
              };
              const idx = recordedSteps.findIndex((s) => s.opId === ev.op.opId);
              if (idx >= 0) recordedSteps[idx] = entry;
              else recordedSteps.push(entry);

              setLiveExec({
                phase: 'undo',
                txId: txId!,
                current: ev.state === 'running' ? ev.index - 1 : ev.index,
                total: ev.total,
                steps: [...recordedSteps],
              });
            },
          });

          const nodes = await st.list({ ignoreTrash: true });
          db.replaceStoreNodes(st.id, nodes);
          setFileStats((prev) => ({
            ...prev,
            files: nodes.filter((n) => !n.isDir).length,
            dirs: nodes.filter((n) => n.isDir).length,
          }));

          const elapsed = Date.now() - t0;
          const lines = recordedSteps
            .filter((s) => s.tag !== 'MKDIR')
            .slice(0, 5)
            .map((s) => `↺ ${s.tag.padEnd(6)} ${s.summary} (${s.durationMs ?? 0}ms)`);
          lines.push(`Reverted ${res.reverted} ops in ${elapsed}ms. Target fully restored.`);

          pushItem({
            kind: 'tool',
            tool: 'Undo',
            args: res.txId,
            lines,
            status: 'ok',
          });
        } finally {
          await st.close?.();
        }
      } finally {
        db.close();
      }
    } catch (err: unknown) {
      pushItem({
        kind: 'tool',
        tool: 'Undo',
        args: argTx ?? 'latest',
        lines: [err instanceof Error ? err.message : String(err)],
        status: 'err',
      });
    } finally {
      setLiveExec(null);
      setBusy(false);
    }
  };

  const handleSubmit = async (raw: string): Promise<void> => {
    const text = raw.trim();
    setInput('');
    setHistoryIdx(-1);
    setHistoryDraft('');
    if (!text || busy) return;

    setCmdHistory((prev) => appendHistory(prev, text));
    pushItem({ kind: 'user', text });

    const lower = text.toLowerCase();
    if (lower === '/quit' || lower === '/exit' || lower === 'exit' || lower === 'quit') {
      exit();
      return;
    }

    if (lower === 'pwd' || lower === '/pwd') {
      pushItem({
        kind: 'tool',
        tool: 'Pwd',
        args: 'current target',
        lines: [`${resolvedRoot} (${fileStats.files} files, ${fileStats.dirs} dirs · pack=${pack})`],
        status: 'ok',
      });
      return;
    }

    if (lower === '/help' || lower === 'help') {
      pushItem({
        kind: 'tool',
        tool: 'Help',
        args: 'commands',
        lines: SLASH_COMMANDS.map((c) => `${c.cmd.padEnd(10)} ${c.desc}`),
        status: 'ok',
      });
      return;
    }

    if (text.startsWith('/scan')) {
      const sha1 = text.includes('--sha1');
      setBusy(true);
      setBusyLabel(sha1 ? 'Scanning + computing SHA1...' : 'Scanning directory...');
      try {
        const s = await refreshScan(sha1);
        pushItem({
          kind: 'tool',
          tool: 'Scan',
          args: sha1 ? `${resolvedRoot} --sha1` : resolvedRoot,
          lines: [`${s.files} files, ${s.dirs} dirs indexed (${s.ms}ms)${sha1 ? ' · SHA1 ready' : ''}`],
          status: 'ok',
        });
      } catch (err: unknown) {
        pushItem({
          kind: 'tool',
          tool: 'Scan',
          args: resolvedRoot,
          lines: [err instanceof Error ? err.message : String(err)],
          status: 'err',
        });
      } finally {
        setBusy(false);
      }
      return;
    }

    if (text.startsWith('/pack')) {
      const next = text.split(/\s+/)[1]?.toLowerCase();
      if (next !== 'general' && next !== 'media') {
        pushItem({ kind: 'hint', text: 'Usage: /pack general | /pack media' });
        return;
      }
      setPack(next);
      pushItem({ kind: 'assistant', text: `Switched active pack to "${next}".` });
      return;
    }

    if (text === '/init') {
      const yamlPath = path.join(resolvedRoot, DEFAULT_RULE_FILE_NAME);
      await fs.writeFile(yamlPath, defaultRuleSetTemplate(), 'utf8');
      setFileStats((prev) => ({ ...prev, hasYaml: true }));
      pushItem({
        kind: 'tool',
        tool: 'Init',
        args: yamlPath,
        lines: ['Created starter tidyfs.yaml (office docs, screenshots, media, archives, installers).'],
        status: 'ok',
      });
      return;
    }

    if (text === '/log') {
      const db = new TidyDB(dbPath);
      try {
        const plans = db.listPlans(8);
        pushItem({
          kind: 'tool',
          tool: 'Log',
          args: 'recent transactions',
          lines:
            plans.length === 0
              ? ['No transactions recorded yet.']
              : plans.map(
                  (p) => `${p.txId}  [${p.status.padEnd(8)}]  pack=${p.pack.padEnd(7)}  ${p.createdAt.slice(0, 19).replace('T', ' ')}`,
                ),
          status: 'ok',
        });
      } finally {
        db.close();
      }
      return;
    }

    if (text.startsWith('/resume')) {
      const argTx = text.split(/\s+/)[1];
      const db = new TidyDB(dbPath);
      try {
        const targetPlan = argTx
          ? db.getPlan(argTx)
          : db.listPlans(20).find((p) => p.status === 'failed' || p.status === 'applying');
        if (!targetPlan) {
          pushItem({ kind: 'hint', text: 'No failed/interrupted transaction found to resume.' });
          return;
        }
        const ops = db.getOps(targetPlan.txId);
        db.close();
        await executePending({ plan: targetPlan, ops, diffLines: buildDiffLines(ops) }, new Set(), true);
        return;
      } finally {
        try {
          db.close();
        } catch {}
      }
    }

    if (text.startsWith('/sync')) {
      const tokens = text.split(/\s+/).slice(1);
      let mode: SyncMode = 'copy';
      let organizePack: string | undefined;
      let dryRun = false;
      let force = false;
      const positional: string[] = [];
      for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if (tok === '--mode' || tok === '-m') {
          const val = (tokens[++i] || '').toLowerCase();
          if (val === 'copy' || val === 'mirror' || val === 'bisync') mode = val;
        } else if (tok === '--organize') {
          organizePack = tokens[++i];
        } else if (tok === '--dry-run') {
          dryRun = true;
        } else if (tok === '--force') {
          force = true;
        } else {
          positional.push(tok);
        }
      }
      if (positional.length < 2) {
        pushItem({
          kind: 'tool',
          tool: 'Sync',
          args: 'usage',
          lines: [
            'Usage: /sync <src> <dst> [--mode copy|mirror|bisync] [--organize media|general] [--dry-run] [--force]',
            'Examples:',
            '  /sync ~/Downloads ~/Backup --mode mirror --dry-run',
            '  /sync ~/WorkA ~/WorkB --mode bisync',
          ],
          status: 'err',
        });
        return;
      }
      const expand = (t: string): string =>
        t.startsWith('~/') ? path.join(process.env.HOME || '', t.slice(2)) : t;
      const srcArg = expand(positional[0]);
      const dstArg = expand(positional[1]);
      setBusy(true);
      setBusyLabel(`Syncing (${mode}) ${positional[0]} ↔ ${positional[1]}...`);
      try {
        const srcStore = await openStore(srcArg);
        const dstStore = await openStore(dstArg);
        const db = new TidyDB(dbPath);
        try {
          const engine = new SyncEngine(db, srcStore, dstStore);
          const syncOpts = { mode, organizePack, dryRun, force, tmdb: loadTMDBConfigFromEnv() };
          const syncPlan = await engine.plan(syncOpts);
          const active = syncPlan.actions.filter((a) => a.kind !== 'skip');
          if (dryRun || syncPlan.abortedByCircuitBreaker) {
            const lines: string[] = [
              ...syncPlan.warnings.map((w) => `⚠ ${w}`),
              `Planned (${mode}): ${active.length} changes, ${syncPlan.actions.length - active.length} unchanged`,
              ...active.slice(0, 15).map((a) => `  ${a.kind.toUpperCase().padEnd(13)} ${a.srcRel} -> ${a.dstRel} (${a.reason})`),
            ];
            if (active.length > 15) lines.push(`  … +${active.length - 15} more`);
            pushItem({
              kind: 'tool',
              tool: 'Sync',
              args: `${positional[0]} -> ${positional[1]} (${mode}${dryRun ? ' · dry-run' : ''})`,
              lines,
              status: syncPlan.abortedByCircuitBreaker ? 'err' : 'ok',
            });
            return;
          }
          const summary = await engine.execute(syncPlan, syncOpts);
          const lines: string[] = [
            ...syncPlan.warnings.map((w) => `⚠ ${w}`),
            `transferred=${summary.uploaded} · instant=${summary.instant} · trashed=${summary.trashed} · conflicts=${summary.conflicts} · skipped=${summary.skipped} · failed=${summary.failed}`,
          ];
          pushItem({
            kind: 'tool',
            tool: 'Sync',
            args: `${positional[0]} -> ${positional[1]} (${mode})`,
            lines,
            status: summary.failed > 0 ? 'err' : 'ok',
          });
        } finally {
          await srcStore.close?.();
          await dstStore.close?.();
          db.close();
        }
      } catch (err) {
        pushItem({
          kind: 'tool',
          tool: 'Sync',
          args: `${positional[0]} -> ${positional[1]}`,
          lines: [err instanceof Error ? err.message : String(err)],
          status: 'err',
        });
      } finally {
        setBusy(false);
      }
      return;
    }

    if (text.startsWith('/undo')) {
      const argTx = text.split(/\s+/)[1];
      await runUndo(argTx);
      return;
    }

    if (lower === 'ls' || lower.startsWith('ls ') || lower === '/ls' || lower.startsWith('/ls ')) {
      const showAll = text.includes('--all') || text.includes('-a');
      const db = new TidyDB(dbPath);
      try {
        const storeId = activeStoreId || `local:${resolvedRoot}`;
        const nodes = db.listNodes(storeId);
        const top = nodes.filter((n) => n.parentId === '/' || n.parentId === '');
        const list = showAll ? nodes : top.length > 0 ? top : nodes;
        const sorted = [...list].sort((a, b) => Number(b.isDir) - Number(a.isDir) || (a.relPath < b.relPath ? -1 : 1));
        const limit = showAll ? sorted.length : 30;
        const lines =
          sorted.length === 0
            ? ['(empty — run /scan first)']
            : sorted.slice(0, limit).map((n) => (n.isDir ? `📁 ${n.relPath}/` : `📄 ${n.relPath}`));
        if (!showAll && sorted.length > limit) {
          lines.push(`… +${sorted.length - limit} more items (run ls --all to show all)`);
        }
        pushItem({ kind: 'tool', tool: 'List', args: `${resolvedRoot} (${sorted.length} items)`, lines, status: 'ok' });
      } finally {
        db.close();
      }
      return;
    }

    if (lower === '/remotes' || lower === 'remotes') {
      const cfg = await loadGlobalConfig();
      const entries = Object.entries(cfg.remotes ?? {});
      const lines =
        entries.length === 0
          ? ['No remote aliases configured yet. Use `tidyfs settings remote add ...`']
          : entries.map(([alias, r]) => {
              const cid = r.config?.root_cid !== undefined ? ` (root_cid=${String(r.config.root_cid)})` : '';
              return `${(alias + ':').padEnd(16)} ${r.uri || r.driver || ''}${cid}`;
            });
      pushItem({ kind: 'tool', tool: 'Remotes', args: '~/.tidyfs/config.yaml', lines, status: 'ok' });
      return;
    }

    if (lower.startsWith('/use') || lower.startsWith('/cd') || lower === 'cd' || lower.startsWith('cd ')) {
      let nextTarget = text.replace(/^\/?(?:use|cd)\s*/i, '').trim();
      const cfg = await loadGlobalConfig();
      const remoteNames = Object.keys(cfg.remotes ?? {});
      if (!nextTarget) {
        pushItem({
          kind: 'hint',
          text: `Usage: /use <path-or-alias>  (available remotes: ${remoteNames.length > 0 ? remoteNames.join(', ') : 'none'})`,
        });
        return;
      }
      // Auto-resolve bare remote alias without trailing ":" (e.g. "/use my115_inbox" -> "my115_inbox:")
      if (!nextTarget.includes('/') && !nextTarget.includes(':') && remoteNames.includes(nextTarget)) {
        const localExists = await fs
          .stat(path.resolve(nextTarget))
          .then((s) => s.isDirectory())
          .catch(() => false);
        if (!localExists) {
          nextTarget = `${nextTarget}:`;
        }
      }
      setPending(null);
      setExcludedIds(new Set());
      setHasSwitchedTarget(true);
      setCurrentTarget(nextTarget);
      return;
    }

    if (text.startsWith('/settings')) {
      const rest = text.slice('/settings'.length).trim();
      const parts = rest.split(/\s+/).filter(Boolean);
      try {
        if (parts.length === 0 || parts[0] === 'show') {
          const cfg = await loadGlobalConfig();
          const lines = formatSettingsYAML(cfg).trim().split('\n').slice(0, 16);
          pushItem({ kind: 'tool', tool: 'Settings', args: 'show', lines, status: 'ok' });
          return;
        }
        if (parts[0] === 'set' && parts.length >= 3) {
          const key = parts[1];
          const val = rest.slice(rest.indexOf(key) + key.length).trim();
          const saved = await setConfigValue(key, val);
          const display = /key|token|secret|cookie|pass/i.test(key) ? '**** (masked)' : JSON.stringify(saved);
          pushItem({
            kind: 'tool',
            tool: 'Settings',
            args: `set ${key}`,
            lines: [`Saved ${key} = ${display} (persisted to ~/.tidyfs/config.yaml)`],
            status: 'ok',
          });
          return;
        }
        if (parts[0] === 'unset' && parts.length >= 2) {
          const ok = await unsetConfigValue(parts[1]);
          pushItem({
            kind: 'tool',
            tool: 'Settings',
            args: `unset ${parts[1]}`,
            lines: [ok ? `Removed ${parts[1]}` : `Key "${parts[1]}" not found`],
            status: 'ok',
          });
          return;
        }
        if (parts[0] === 'remote' && parts[1] === 'rm' && parts[2]) {
          const ok = await removeRemote(parts[2]);
          pushItem({
            kind: 'tool',
            tool: 'Settings',
            args: `remote rm ${parts[2]}`,
            lines: [ok ? `Removed remote "${parts[2]}"` : `Remote "${parts[2]}" not found`],
            status: 'ok',
          });
          return;
        }
        pushItem({
          kind: 'hint',
          text: 'Usage: /settings | /settings set <key> <value> | /settings unset <key> | /settings remote rm <alias>',
        });
      } catch (err: unknown) {
        pushItem({
          kind: 'tool',
          tool: 'Settings',
          args: rest,
          lines: [err instanceof Error ? err.message : String(err)],
          status: 'err',
        });
      }
      return;
    }

    if (text.startsWith('/find')) {
      const q = text.slice('/find'.length).trim();
      const t0 = Date.now();
      const db = new TidyDB(dbPath);
      try {
        const storeId = activeStoreId || `local:${resolvedRoot}`;
        if (q === '--dups') {
          const groups = db.findDuplicates(storeId);
          const ms = Date.now() - t0;
          const lines =
            groups.length === 0
              ? [`No SHA1 duplicates found (${ms}ms). Run /scan --sha1 first.`]
              : groups.flatMap((g) => [
                  `SHA1 ${g.sha1.slice(0, 10)} (${g.files.length} copies):`,
                  ...g.files.map((f) => `  • ${path.join(f.rootPath, f.relPath.replace(/^\/+/, ''))}`),
                ]);
          pushItem({ kind: 'tool', tool: 'Find', args: '--dups', lines: lines.slice(0, 12), status: 'ok' });
          return;
        }

        const hits = db.searchNodes({ query: q, storeId, limit: 15 });
        const ms = Date.now() - t0;
        const lines =
          hits.length === 0
            ? [`No matching items for "${q}" (${ms}ms)`]
            : [
                `${hits.length} match(es) in ${ms}ms:`,
                ...hits.map((h) => `${h.isDir ? '📁' : '📄'} ${h.relPath}${h.isDir ? '/' : ''}`),
              ];
        pushItem({ kind: 'tool', tool: 'Find', args: q || '*', lines, status: 'ok' });
      } finally {
        db.close();
      }
      return;
    }

    if (text.startsWith('/distill')) {
      const instruction = text.slice('/distill'.length).trim();
      if (!instruction) {
        // Distill from the latest saved plan if no natural-language prompt was provided
        const db = new TidyDB(dbPath);
        const latest = db.listPlans(5).find((p) => p.rootPath === resolvedRoot);
        if (!latest) {
          db.close();
          pushItem({ kind: 'hint', text: 'Usage: /distill <natural language rules> (or run /plan first)' });
          return;
        }
        const ops = db.getOps(latest.txId);
        db.close();
        await triggerDistillFromPending({ plan: latest, ops, diffLines: buildDiffLines(ops) }, new Set());
        return;
      }
      await triggerDistillFromPrompt(instruction);
      return;
    }

    if (text.startsWith('/plan')) {
      await runPlan(text.slice('/plan'.length).trim(), pack);
      return;
    }

    // Natural-language prompt
    let inferredPack = pack;
    if (/电影|剧集|影视|nfo|movie|tv/i.test(text)) {
      inferredPack = 'media';
      setPack('media');
    }
    await runPlan(text, inferredPack);
  };

  // Filtered slash command autocomplete suggestions
  const slashSuggestions = useMemo(() => {
    if (!input.startsWith('/')) return [];
    const q = input.toLowerCase();
    return SLASH_COMMANDS.filter((c) => c.cmd.startsWith(q));
  }, [input]);

  const selectableDiff = pending ? pending.diffLines.filter((d) => d.tag !== 'MKDIR') : [];
  const selectedCount = selectableDiff.length - excludedIds.size;
  const visibleDiff = pending ? (expandDiff ? pending.diffLines : pending.diffLines.slice(0, 10)) : [];

  return (
    <Box flexDirection="column" paddingX={1}>
      {/* Static scrollback: rendered ONCE, never redrawn -> zero flicker (Claude Code pattern) */}
      <Static
        items={[
          { id: 0, kind: 'banner' as const },
          ...timeline,
        ]}
      >
        {(item) => {
          if (item.kind === 'banner') {
            return (
              <Box key={item.id} borderStyle="round" borderColor={BRAND} paddingX={1} flexDirection="column" marginBottom={1}>
                <Box justifyContent="space-between">
                  <Text>
                    <Text bold color={BRAND}>
                      ✻ tidyfs
                    </Text>{' '}
                    <Text dimColor>v0.1.0</Text>
                  </Text>
                  <Text dimColor>{llmLabel}</Text>
                </Box>
                <Text dimColor>
                  Type / for commands (/use my115_inbox, /remotes, /plan, /find, /settings, /undo, exit)
                </Text>
              </Box>
            );
          }
          if (item.kind === 'user') {
            return (
              <Box key={item.id} marginTop={1}>
                <Text>
                  <Text bold color={BRAND}>
                    ❯{' '}
                  </Text>
                  <Text bold>{item.text}</Text>
                </Text>
              </Box>
            );
          }
          if (item.kind === 'assistant') {
            return (
              <Box key={item.id}>
                <Text>
                  <Text color="green">● </Text>
                  {item.text}
                </Text>
              </Box>
            );
          }
          if (item.kind === 'hint') {
            return (
              <Box key={item.id}>
                <Text dimColor>  {item.text}</Text>
              </Box>
            );
          }
          return (
            <Box key={item.id} flexDirection="column">
              <Text>
                <Text color={item.status === 'ok' ? 'green' : 'red'}>● </Text>
                <Text bold>{item.tool}</Text>
                <Text dimColor>({item.args})</Text>
              </Text>
              {item.lines.map((line, idx) => (
                <Text key={idx} color={item.status === 'err' ? 'red' : undefined} dimColor={item.status === 'ok'}>
                  {'  '}
                  {idx === 0 ? '⎿ ' : '  '}
                  {line}
                </Text>
              ))}
            </Box>
          );
        }}
      </Static>

      {/* Live Execution Stream (event-driven updates only, single-line truncated -> zero flicker) */}
      {liveExec && (
        <Box borderStyle="round" borderColor="cyan" paddingX={1} flexDirection="column" marginTop={1} marginBottom={0}>
          <Text wrap="truncate-end">
            <Text color="cyan">● </Text>
            <Text bold>{liveExec.phase === 'apply' ? 'Applying' : 'Undoing'} </Text>
            <Text color="cyan">{liveExec.txId}</Text>
            <Text dimColor>
              {'  '}[{renderProgressBar(liveExec.current, liveExec.total)}] {liveExec.current}/{liveExec.total}
            </Text>
          </Text>
          {liveExec.steps.slice(-8).map((s) => (
            <Text key={s.opId} wrap="truncate-end">
              {'  '}
              {s.state === 'running' && <Text color="cyan">▸ </Text>}
              {s.state === 'done' && <Text color="green">✓ </Text>}
              {s.state === 'reverted' && <Text color="magenta">↺ </Text>}
              {s.state === 'skipped' && <Text dimColor>⊘ </Text>}
              {s.state === 'failed' && <Text color="red">✖ </Text>}
              <Text dimColor={s.state === 'skipped'}>
                {s.tag.padEnd(6)} {s.summary}
                {s.durationMs !== undefined ? ` (${s.durationMs}ms)` : ''}
              </Text>
            </Text>
          ))}
        </Box>
      )}

      {/* Claude-style Interactive Diff & Approval Menu */}
      {pending && (uiMode === 'approve' || uiMode === 'confirm-apply' || uiMode === 'refine') && (
        <Box borderStyle="round" borderColor={BRAND} paddingX={1} flexDirection="column" marginBottom={1}>
          <Box justifyContent="space-between">
            <Text bold color={BRAND}>
              Plan {pending.plan.txId} · {selectedCount}/{selectableDiff.length} file ops selected
            </Text>
            <Text dimColor>Tab: {expandDiff ? 'collapse' : 'expand all'}</Text>
          </Box>
          <Box flexDirection="column" marginY={1}>
            {visibleDiff.map((line) => {
              const isExcluded = excludedIds.has(line.opId);
              return (
                <Text key={line.opId} dimColor={isExcluded} strikethrough={isExcluded}>
                  <Text
                    color={
                      isExcluded
                        ? 'gray'
                        : line.tag === 'TRASH'
                          ? 'yellow'
                          : line.tag === 'MKDIR'
                            ? 'blue'
                            : line.tag === 'CREATE'
                              ? 'cyan'
                              : 'green'
                    }
                  >
                    {line.tag === 'TRASH' ? '~' : line.tag === 'MKDIR' ? '+' : '→'} {line.tag.padEnd(6)}
                  </Text>{' '}
                  {line.summary}
                </Text>
              );
            })}
            {!expandDiff && pending.diffLines.length > visibleDiff.length && (
              <Text dimColor>… +{pending.diffLines.length - visibleDiff.length} more ops (press Tab to expand)</Text>
            )}
          </Box>

          {uiMode === 'confirm-apply' ? (
            <Box borderStyle="single" borderColor="yellow" paddingX={1} flexDirection="column">
              <Text bold color="yellow">
                Confirm: apply {selectedCount} file ops to {resolvedRoot}?
              </Text>
              <Box>
                <Text bold color="yellow">
                  Approve ❯{' '}
                </Text>
                <TextInput
                  value={confirmInput}
                  onChange={setConfirmInput}
                  onSubmit={(val) => {
                    void handleConfirmSubmit(val);
                  }}
                  placeholder='Type "y"/"执行" to apply, "n" to go back, or any refinement (e.g. 别动 xxx)...'
                />
              </Box>
            </Box>
          ) : uiMode === 'approve' ? (
            <>
              <Text bold>Do you want to apply this plan?</Text>
              {[
                `1. Yes, apply ${selectedCount} file ops (reversible via /undo)`,
                `2. Review & toggle individual ops (Space to include/exclude)`,
                `3. Refine this plan inline (e.g. "别动 房产证.jpg" / "把 .torrent 放到 /Torrents")`,
                `4. Distill this plan into tidyfs.yaml (0-token reuse)`,
                `5. No, cancel`,
              ].map((label, idx) => (
                <Text key={idx} color={menuIdx === idx ? BRAND : undefined} bold={menuIdx === idx}>
                  {menuIdx === idx ? '❯ ' : '  '}
                  {label}
                </Text>
              ))}
            </>
          ) : (
            <Box borderStyle="single" borderColor="yellow" paddingX={1}>
              <Text bold color="yellow">
                Refine ❯{' '}
              </Text>
              <TextInput
                value={refineInput}
                onChange={setRefineInput}
                onSubmit={(val) => {
                  void handleRefineSubmit(val);
                }}
                placeholder='e.g. 别动 房产证.jpg | 把 .torrent 放到 /Torrents | exclude *.dmg (Esc back)'
              />
            </Box>
          )}
        </Box>
      )}

      {/* Distilled YAML Preview & Approval Card */}
      {pendingYaml && uiMode === 'approve-yaml' && (
        <Box borderStyle="round" borderColor="green" paddingX={1} flexDirection="column" marginBottom={1}>
          <Text bold color="green">
            Distilled tidyfs.yaml ({pendingYaml.ruleCount} rules · source={pendingYaml.source})
          </Text>
          <Box flexDirection="column" marginY={1}>
            {pendingYaml.yaml
              .split('\n')
              .slice(0, 24)
              .map((line, idx) => (
                <Text key={idx} dimColor={line.startsWith('#')}>
                  {line}
                </Text>
              ))}
            {pendingYaml.yaml.split('\n').length > 24 && (
              <Text dimColor>… ({pendingYaml.yaml.split('\n').length - 24} more lines)</Text>
            )}
          </Box>
          <Text bold color="white">
            Save to {path.join(resolvedRoot, DEFAULT_RULE_FILE_NAME)}?   [y / Enter] Save   [n / Esc] Discard
          </Text>
        </Box>
      )}

      {/* Interactive Per-Op Toggle Mode */}
      {pending && uiMode === 'review' && (
        <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column" marginBottom={1}>
          <Text bold color="yellow">
            Toggle ops ({selectedCount}/{selectableDiff.length} selected) · ↑↓ Move · Space Toggle · Enter Apply · Esc Back
          </Text>
          <Box flexDirection="column" marginTop={1}>
            {selectableDiff
              .slice(Math.max(0, reviewCursor - 6), Math.max(0, reviewCursor - 6) + 12)
              .map((line, i) => {
                const actualIdx = Math.max(0, reviewCursor - 6) + i;
                const focused = actualIdx === reviewCursor;
                const checked = !excludedIds.has(line.opId);
                return (
                  <Text key={line.opId} color={focused ? BRAND : undefined} bold={focused} dimColor={!checked && !focused}>
                    {focused ? '❯ ' : '  '}
                    [{checked ? 'x' : ' '}] {line.tag.padEnd(6)} {line.summary}
                  </Text>
                );
              })}
          </Box>
        </Box>
      )}

      {/* Claude-style Prompt Input (hidden while liveExec panel is active) */}
      {uiMode === 'input' && !liveExec && (
        <Box flexDirection="column" marginTop={1}>
          <Box borderStyle="round" borderColor={busy ? 'gray' : BRAND} paddingX={1}>
            {busy ? (
              <Spinner color="gray" />
            ) : (
              <Text bold color={BRAND}>
                ❯{' '}
              </Text>
            )}
            {busy ? (
              <Text dimColor>{busyLabel}</Text>
            ) : (
              <TextInput
                key={inputKey}
                value={input}
                onChange={(val) => {
                  setInput(val);
                  if (historyIdx !== -1) {
                    setHistoryIdx(-1);
                    setHistoryDraft('');
                  }
                }}
                onSubmit={(val) => {
                  void handleSubmit(val);
                }}
                placeholder="Type an instruction or /use my115_inbox, /plan, /find, /undo, exit..."
              />
            )}
          </Box>

          {/* Slash Command Autocomplete Hint */}
          {!busy && slashSuggestions.length > 0 && (
            <Box flexDirection="column" paddingX={2} marginTop={0}>
              {slashSuggestions.slice(0, 6).map((s) => (
                <Text key={s.cmd}>
                  <Text color={BRAND} bold>
                    {s.cmd.padEnd(9)}
                  </Text>
                  <Text dimColor>{s.desc}</Text>
                </Text>
              ))}
            </Box>
          )}
        </Box>
      )}

      {/* Compact Bottom Status & Target Bar */}
      <Box justifyContent="space-between" paddingX={1}>
        <Text dimColor>
          {resolvedRoot} ({fileStats.files} files) · pack:{pack} · {fileStats.hasYaml ? 'tidyfs.yaml' : 'built-in'}
        </Text>
        <Text dimColor>
          {uiMode === 'confirm-apply'
            ? 'y confirm execute · n / Esc back'
            : uiMode === 'approve'
              ? '↑↓ · Enter · r refine · s distill · Esc'
            : uiMode === 'review'
              ? '↑↓ · Space toggle · Enter · Esc'
              : uiMode === 'refine'
                ? 'Enter apply · Esc back'
                : uiMode === 'approve-yaml'
                  ? 'y save · n discard'
                  : 'zero hard-deletes · exit to quit'}
        </Text>
      </Box>
    </Box>
  );
}
