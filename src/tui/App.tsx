import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import React, { useEffect, useState } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import TextInput from 'ink-text-input';
import type { OpRecord, PlanRecord } from '../db/sqlite.js';
import { TidyDB } from '../db/sqlite.js';
import { buildDiffLines } from '../harness/diff.js';
import { Executor } from '../harness/executor.js';
import { isLLMEnabled, loadLLMConfigFromEnv } from '../planner/llm.js';
import { generatePlan } from '../planner/planner.js';
import { DEFAULT_RULE_FILE_NAME, defaultRuleSetTemplate, loadRuleSet } from '../planner/rules.js';
import { LocalStore } from '../store/local.js';

interface Message {
  id: number;
  role: 'user' | 'assistant' | 'error' | 'system';
  text: string;
}

interface PendingPlan {
  plan: PlanRecord;
  ops: OpRecord[];
}

export interface AppProps {
  targetDir: string;
  dbPath?: string;
  initialPack?: string;
}

export function App({ targetDir, dbPath, initialPack = 'general' }: AppProps): React.ReactElement {
  const { exit } = useApp();
  const [pack, setPack] = useState(initialPack);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [statusLine, setStatusLine] = useState('Initializing...');
  const [fileStats, setFileStats] = useState({ files: 0, dirs: 0, hasYaml: false });
  const [pending, setPending] = useState<PendingPlan | null>(null);
  const [showAllDiff, setShowAllDiff] = useState(false);
  const [messages, setMessages] = useState<Message[]>([
    {
      id: 1,
      role: 'system',
      text: 'Welcome to tidyfs! Type a natural-language instruction, or use /plan, /scan, /pack media, /init, /log, /undo, /help.',
    },
  ]);

  const llmCfg = loadLLMConfigFromEnv();
  const llmLabel = isLLMEnabled(llmCfg) ? `AI: ${llmCfg.model}` : '0-token rules';

  const appendMsg = (role: Message['role'], text: string): void => {
    setMessages((prev) => [...prev.slice(-14), { id: Date.now() + Math.random(), role, text }]);
  };

  const refreshScan = async (computeSha1 = false): Promise<{ files: number; dirs: number; hasYaml: boolean }> => {
    const st = await LocalStore.create(targetDir);
    const db = new TidyDB(dbPath);
    try {
      const nodes = await st.list({ computeSha1, ignoreTrash: true });
      db.replaceStoreNodes(st.id, nodes);
      const files = nodes.filter((n) => !n.isDir).length;
      const dirs = nodes.filter((n) => n.isDir).length;
      const yamlPath = path.join(st.root, DEFAULT_RULE_FILE_NAME);
      const hasYaml = await fs
        .stat(yamlPath)
        .then(() => true)
        .catch(() => false);
      const stats = { files, dirs, hasYaml };
      setFileStats(stats);
      return stats;
    } finally {
      db.close();
    }
  };

  useEffect(() => {
    setBusy(true);
    setStatusLine('Scanning target into Shadow FS...');
    refreshScan(false)
      .then((s) => {
        setStatusLine(`Ready (${s.files} files, ${s.dirs} dirs)`);
      })
      .catch((err: unknown) => {
        appendMsg('error', err instanceof Error ? err.message : String(err));
        setStatusLine('Error');
      })
      .finally(() => setBusy(false));
  }, [targetDir]);

  // Keyboard shortcuts when a Plan Diff approval card is active
  useInput(
    (ch, key) => {
      if (!pending || busy) return;
      if (ch === 'y' || ch === 'Y' || key.return) {
        void handleApply(pending);
      } else if (ch === 'n' || ch === 'N' || key.escape) {
        appendMsg('system', `Cancelled draft ${pending.plan.txId}. You can refine your instruction or edit tidyfs.yaml.`);
        setPending(null);
        setShowAllDiff(false);
      } else if (ch === 'e' || ch === 'E' || key.tab) {
        setShowAllDiff((v) => !v);
      }
    },
    { isActive: Boolean(pending && !busy) },
  );

  const handleApply = async (target: PendingPlan): Promise<void> => {
    setBusy(true);
    setStatusLine(`Applying ${target.plan.txId}...`);
    try {
      const st = await LocalStore.create(targetDir);
      const db = new TidyDB(dbPath);
      try {
        const exec = new Executor(db, st);
        const summary = await exec.apply(target.plan.txId);
        const nodes = await st.list({ ignoreTrash: true });
        db.replaceStoreNodes(st.id, nodes);
        setFileStats((prev) => ({
          ...prev,
          files: nodes.filter((n) => !n.isDir).length,
          dirs: nodes.filter((n) => n.isDir).length,
        }));
        appendMsg(
          'assistant',
          `Applied ${summary.txId}: done=${summary.done}, skipped=${summary.skipped}. Run /undo to revert completely.`,
        );
      } finally {
        db.close();
      }
      setPending(null);
      setShowAllDiff(false);
      setStatusLine('Applied');
    } catch (err: unknown) {
      appendMsg('error', err instanceof Error ? err.message : String(err));
      setStatusLine('Apply failed');
    } finally {
      setBusy(false);
    }
  };

  const runPlan = async (prompt: string, activePack: string): Promise<void> => {
    setBusy(true);
    setStatusLine('Generating plan against Shadow FS...');
    try {
      const st = await LocalStore.create(targetDir);
      const db = new TidyDB(dbPath);
      try {
        let nodes = db.listNodes(st.id);
        if (nodes.length === 0) {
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
            pack: activePack,
            prompt,
            generateNfo: true,
            ruleSet,
            llm: llmCfg,
          },
          nodes,
        );

        if (!result.report.ok) {
          appendMsg('error', `Validation failed:\n${result.report.errors.join('\n')}`);
          setStatusLine('Validation failed');
          return;
        }

        db.savePlan(result.plan, result.ops);
        if (result.ops.length === 0) {
          appendMsg('assistant', `Plan ${result.plan.txId}: no changes needed (folder is already clean).`);
          setStatusLine('No changes');
          return;
        }

        setPending({ plan: result.plan, ops: result.ops });
        setShowAllDiff(false);
        setStatusLine(`Awaiting approval for ${result.plan.txId} (${result.ops.length} ops)`);
      } finally {
        db.close();
      }
    } catch (err: unknown) {
      appendMsg('error', err instanceof Error ? err.message : String(err));
      setStatusLine('Plan failed');
    } finally {
      setBusy(false);
    }
  };

  const handleSubmit = async (raw: string): Promise<void> => {
    const text = raw.trim();
    setInput('');
    if (!text || busy) return;

    appendMsg('user', text);

    if (text === '/quit' || text === '/exit') {
      exit();
      return;
    }

    if (text === '/help') {
      appendMsg(
        'system',
        [
          'Slash commands:',
          '  /scan [--sha1]     Rescan directory into Shadow FS (add --sha1 for exact dedup)',
          '  /plan [prompt]     Generate a reversible change plan (0-token rules + optional AI)',
          '  /pack <name>       Switch pack: general | media',
          '  /init              Create starter tidyfs.yaml rules in target directory',
          '  /log               Show recent transactions',
          '  /undo [tx_id]      Roll back the latest (or specified) applied transaction',
          '  /exit              Quit tidyfs',
        ].join('\n'),
      );
      return;
    }

    if (text.startsWith('/scan')) {
      const sha1 = text.includes('--sha1');
      setBusy(true);
      setStatusLine(sha1 ? 'Scanning with SHA1 hashing...' : 'Scanning...');
      try {
        const s = await refreshScan(sha1);
        appendMsg('assistant', `Scanned ${targetDir}: ${s.files} files, ${s.dirs} dirs${sha1 ? ' (SHA1 computed)' : ''}.`);
        setStatusLine('Ready');
      } catch (err: unknown) {
        appendMsg('error', err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
      return;
    }

    if (text.startsWith('/pack')) {
      const next = text.split(/\s+/)[1]?.toLowerCase();
      if (next !== 'general' && next !== 'media') {
        appendMsg('error', 'Usage: /pack general | media');
        return;
      }
      setPack(next);
      appendMsg('assistant', `Switched active pack to "${next}".`);
      return;
    }

    if (text === '/init') {
      try {
        const st = await LocalStore.create(targetDir);
        const yamlPath = path.join(st.root, DEFAULT_RULE_FILE_NAME);
        await fs.writeFile(yamlPath, defaultRuleSetTemplate(), 'utf8');
        setFileStats((prev) => ({ ...prev, hasYaml: true }));
        appendMsg('assistant', `Created ${yamlPath}. Edit it anytime for custom 0-token rules.`);
      } catch (err: unknown) {
        appendMsg('error', err instanceof Error ? err.message : String(err));
      }
      return;
    }

    if (text === '/log') {
      const db = new TidyDB(dbPath);
      try {
        const plans = db.listPlans(8);
        if (plans.length === 0) {
          appendMsg('assistant', 'No transactions recorded yet.');
        } else {
          const out = plans
            .map((p) => `${p.txId}  [${p.status.padEnd(8)}]  pack=${p.pack}  ${p.createdAt.slice(0, 19).replace('T', ' ')}`)
            .join('\n');
          appendMsg('assistant', out);
        }
      } finally {
        db.close();
      }
      return;
    }

    if (text.startsWith('/undo')) {
      const argTx = text.split(/\s+/)[1];
      setBusy(true);
      setStatusLine('Reverting transaction...');
      try {
        const db = new TidyDB(dbPath);
        try {
          let txId = argTx;
          if (!txId) {
            const latest = db.listPlans(20).find((p) => p.status === 'applied');
            if (!latest) {
              appendMsg('system', 'No applied transaction found to undo.');
              return;
            }
            txId = latest.txId;
          }
          const plan = db.getPlan(txId);
          if (!plan) throw new Error(`Transaction ${txId} not found`);
          const st = await LocalStore.create(plan.rootPath);
          const exec = new Executor(db, st);
          const res = await exec.undo(txId);
          const nodes = await st.list({ ignoreTrash: true });
          db.replaceStoreNodes(st.id, nodes);
          appendMsg('assistant', `Reverted ${res.txId} (${res.reverted} ops undone). Target restored.`);
        } finally {
          db.close();
        }
        setStatusLine('Reverted');
      } catch (err: unknown) {
        appendMsg('error', err instanceof Error ? err.message : String(err));
        setStatusLine('Undo failed');
      } finally {
        setBusy(false);
      }
      return;
    }

    if (text.startsWith('/plan')) {
      const prompt = text.slice('/plan'.length).trim();
      await runPlan(prompt, pack);
      return;
    }

    // Natural-language input: infer media pack if user mentions movie/TV/NFO, else use current pack
    let inferredPack = pack;
    if (/电影|剧集|影视|nfo|movie|tv/i.test(text)) {
      inferredPack = 'media';
      setPack('media');
    }
    await runPlan(text, inferredPack);
  };

  const diffLines = pending ? buildDiffLines(pending.ops) : [];
  const visibleDiff = showAllDiff ? diffLines : diffLines.slice(0, 12);

  return (
    <Box flexDirection="column" paddingX={1}>
      {/* Header Bar */}
      <Box borderStyle="round" borderColor="cyan" paddingX={1} flexDirection="column">
        <Box justifyContent="space-between">
          <Text bold color="cyan">
            tidyfs v0.1
          </Text>
          <Text dimColor>
            pack:{pack} · {fileStats.hasYaml ? 'tidyfs.yaml' : 'built-in rules'} · {llmLabel}
          </Text>
        </Box>
        <Text>
          Target: <Text color="green">{path.resolve(targetDir)}</Text> ({fileStats.files} files, {fileStats.dirs} dirs)
        </Text>
      </Box>

      {/* Conversation Stream */}
      <Box flexDirection="column" marginY={1}>
        {messages.map((m) => (
          <Box key={m.id} marginBottom={0}>
            {m.role === 'user' && (
              <Text>
                <Text bold color="blue">
                  &gt;{' '}
                </Text>
                {m.text}
              </Text>
            )}
            {m.role === 'assistant' && (
              <Text>
                <Text bold color="green">
                  ●{' '}
                </Text>
                {m.text}
              </Text>
            )}
            {m.role === 'system' && <Text dimColor>{m.text}</Text>}
            {m.role === 'error' && <Text color="red">✖ {m.text}</Text>}
          </Box>
        ))}
      </Box>

      {/* Inline Plan Diff Approval Card */}
      {pending && (
        <Box borderStyle="round" borderColor="yellow" paddingX={1} flexDirection="column" marginBottom={1}>
          <Text bold color="yellow">
            Plan {pending.plan.txId} ({pending.ops.length} ops · pack={pending.plan.pack})
          </Text>
          {visibleDiff.map((line) => (
            <Text key={line.opId}>
              <Text
                color={
                  line.tag === 'TRASH'
                    ? 'yellow'
                    : line.tag === 'MKDIR'
                      ? 'blue'
                      : line.tag === 'CREATE'
                        ? 'cyan'
                        : 'green'
                }
              >
                [{line.tag.padEnd(6)} {String(Math.round(line.confidence * 100)).padStart(3)}%]
              </Text>{' '}
              {line.summary}
            </Text>
          ))}
          {!showAllDiff && diffLines.length > visibleDiff.length && (
            <Text dimColor>... and {diffLines.length - visibleDiff.length} more ops (press [Tab] to expand)</Text>
          )}
          <Box marginTop={1}>
            <Text bold color="white">
              [y / Enter] Apply   [Tab] {showAllDiff ? 'Collapse' : 'Expand all'}   [n / Esc] Cancel
            </Text>
          </Box>
        </Box>
      )}

      {/* Prompt Input */}
      {!pending && (
        <Box borderStyle="single" borderColor={busy ? 'gray' : 'cyan'} paddingX={1}>
          <Text bold color="cyan">
            {busy ? '⏳ ' : '> '}
          </Text>
          {busy ? (
            <Text dimColor>{statusLine}</Text>
          ) : (
            <TextInput
              value={input}
              onChange={setInput}
              onSubmit={(val) => {
                void handleSubmit(val);
              }}
              placeholder="Ask tidyfs to organize files, or type /plan, /undo, /help..."
            />
          )}
        </Box>
      )}

      {/* Footer Status */}
      <Box justifyContent="space-between" marginTop={0}>
        <Text dimColor>{statusLine}</Text>
        <Text dimColor>Ctrl+C or /exit to quit</Text>
      </Box>
    </Box>
  );
}
