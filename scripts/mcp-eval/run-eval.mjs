#!/usr/bin/env node
// plan-2471 tool-choice eval harness. Runs `claude -p` against a MOCK MCP server that serves a tool snapshot and executes nothing.
//
//   node scripts/mcp-eval/run-eval.mjs --snapshot <file> --expect before|after --models sonnet,haiku --runs 3 --concurrency 3 --out <dir>
//   optional: --tasks <file> --only id1,id2 --max-calls 3 --timeout-s 180 --retries 2 --resume
//   --rescore  no model calls: re-score the stored calls of <out>/results.jsonl against the current tasks.json and rewrite the summaries
//
// Fixed settings (must stay identical between the before and the after run, see README.md):
//   * tool search / deferred MCP tool loading OFF (ENABLE_TOOL_SEARCH=false) so the full schema cost is paid and measured
//   * built-in tools off (--tools ""), only mcp__rv__* allowed, --strict-mcp-config, user/project settings not loaded
//   * system prompt = SYSTEM_PROMPT below (replaces the Claude Code prompt), cwd = an empty temp dir per run
//   * no --max-turns flag exists in this CLI: a run stops after MAX_CALLS tool results (own child killed by PID) or when it ends itself
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, appendFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { scoreRun, aggregate } from './scoring.mjs';
import { toolsOf } from './groups.mjs';
import { measure } from './measure.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(here, '..', '..');
export const SYSTEM_PROMPT = 'You operate realvirtual WEB via the MCP server rv. Do the task. A model is already loaded in the viewer; do not ask questions, call the tool that does the task.';
export const TOOL_SEARCH_SETTING = 'ENABLE_TOOL_SEARCH=false';
const PREFIX = 'mcp__rv__';

const a = process.argv.slice(2);
const opt = (n, d) => { const i = a.indexOf(n); return i >= 0 ? a[i + 1] : d; };
const flag = (n) => a.includes(n);


async function main() {
  const snapshotPath = resolve(opt('--snapshot') ?? '');
  const expectKey = opt('--expect');
  const models = (opt('--models', 'sonnet,haiku')).split(',').filter(Boolean);
  const runs = Number(opt('--runs', '3'));
  const concurrency = Number(opt('--concurrency', '3'));
  const out = resolve(opt('--out') ?? '');
  const tasksPath = resolve(opt('--tasks', join(WEB, 'tests/fixtures/mcp-eval/tasks.json')));
  const only = opt('--only') ? new Set(opt('--only').split(',')) : null;
  const maxCalls = Number(opt('--max-calls', '3'));
  const timeoutS = Number(opt('--timeout-s', '180'));
  const retries = Number(opt('--retries', '2'));
  if (!opt('--snapshot') || !['before', 'after'].includes(expectKey) || !opt('--out')) { console.error('usage: --snapshot <file> --expect before|after --out <dir> [--models --runs --concurrency --only --tasks --max-calls --timeout-s --retries --resume]'); process.exit(2); }

  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'));
  const tools = toolsOf(snapshot);
  const taskDoc = JSON.parse(readFileSync(tasksPath, 'utf8'));
  const tasks = taskDoc.tasks.filter((t) => !only || only.has(t.id));
  mkdirSync(out, { recursive: true });
  const resultsPath = join(out, 'results.jsonl');
  const cliVersion = execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim();
  const snapshotSha = createHash('sha256').update(JSON.stringify(tools)).digest('hex');

  const done = new Set();
  if (flag('--resume') && existsSync(resultsPath)) {
    for (const l of readFileSync(resultsPath, 'utf8').split('\n').filter(Boolean)) { const r = JSON.parse(l); if (!r.error) done.add(`${r.taskId}|${r.model}|${r.run}`); }
  } else if (!flag('--rescore')) writeFileSync(resultsPath, '');

  const jobs = [];
  for (let run = 1; run <= runs; run++) for (const model of models) for (const task of tasks) if (!done.has(`${task.id}|${model}|${run}`)) jobs.push({ task, model, run });
  console.log(`eval: ${jobs.length} jobs (${tasks.length} tasks x ${models.join('/')} x ${runs} runs), concurrency ${concurrency}, expect=${expectKey}, ${cliVersion}, ${TOOL_SEARCH_SETTING}`);

  let next = 0; let finished = 0; const t0 = Date.now();
  async function worker() {
    while (next < jobs.length) {
      const job = jobs[next++];
      let row;
      for (let attempt = 0; attempt <= retries; attempt++) {
        row = await runOne({ ...job, snapshotPath, tools, expectKey, maxCalls, timeoutS, attempt });
        if (!row.error) break;
      }
      appendFileSync(resultsPath, JSON.stringify(row) + '\n');
      finished++;
      console.log(`[${finished}/${jobs.length}] ${row.taskId} ${row.model} #${row.run} ${row.error ? 'ERROR ' + row.error : (row.hit ? 'HIT ' : 'miss') + ' first=' + row.firstTool} (${Math.round((Date.now() - t0) / 1000)}s)`);
    }
  }
  if (!flag('--rescore')) await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, jobs.length)) }, worker));

  // report over ALL rows of the results file (resume-safe); last row per key wins
  const rowsMap = new Map();
  for (const l of readFileSync(resultsPath, 'utf8').split('\n').filter(Boolean)) { const r = JSON.parse(l); rowsMap.set(`${r.taskId}|${r.model}|${r.run}`, r); }
  let rows = [...rowsMap.values()];
  if (flag('--rescore')) { // recompute hit/schema fields from the stored calls (tasks.json expectations corrected, no new model calls)
    const byId = new Map(taskDoc.tasks.map((t) => [t.id, t]));
    rows = rows.filter((r) => byId.has(r.taskId)).map((r) => ({ ...r, ...scoreRun({ calls: r.calls, expect: byId.get(r.taskId)[expectKey === 'before' ? 'expectBefore' : 'expectAfter'], tools }) }));
    writeFileSync(resultsPath, rows.map((r) => `${JSON.stringify(r)}\n`).join(''));
  }
  const agg = aggregate(rows);
  const m = measure(snapshot);
  const resolvedModels = [...new Set(rows.map((r) => `${r.model}=${r.resolvedModel ?? '?'}`))];
  const summary = {
    expect: expectKey, snapshot: snapshotPath, snapshotToolsSha256: snapshotSha, snapshotTools: m.tools, snapshotBytes: m.bytes, snapshotTokensEst: m.tokens,
    claudeCli: cliVersion, toolSearch: TOOL_SEARCH_SETTING, systemPrompt: SYSTEM_PROMPT, maxCalls, timeoutS, models, runs, resolvedModels,
    tasks: tasks.length, rescored: flag('--rescore'), finishedAt: new Date().toISOString(), wallSeconds: Math.round((Date.now() - t0) / 1000), ...agg,
  };
  writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2));
  writeFileSync(join(out, 'summary.md'), renderMd(summary, rows));
  console.log(renderMd(summary, rows));
}

function runOne({ task, model, run, snapshotPath, tools, expectKey, maxCalls, timeoutS, attempt }) {
  return new Promise((resolveRun) => {
    const dir = mkdtempSync(join(tmpdir(), 'rv-eval-'));
    const logPath = join(dir, 'calls.jsonl');
    writeFileSync(logPath, '');
    const cfgPath = join(dir, 'mcp.json');
    writeFileSync(cfgPath, JSON.stringify({ mcpServers: { rv: { command: process.execPath, args: [join(here, 'mock-mcp-server.mjs'), snapshotPath], env: { RV_EVAL_CALL_LOG: logPath } } } }));
    const args = ['-p', task.prompt, '--model', model, '--mcp-config', cfgPath, '--strict-mcp-config', '--tools', '', '--allowedTools', `${PREFIX}*`,
      '--system-prompt', SYSTEM_PROMPT, '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence', '--output-format', 'stream-json', '--verbose'];
    const env = { ...process.env, ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
    const t0 = Date.now();
    const child = spawn('claude', args, { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let buf = ''; let stderr = ''; let toolResults = 0; let killedBy = null;
    let firstUsage = null; let result = null; let resolvedModel = null;
    const killOwn = (why) => {
      if (killedBy || child.exitCode !== null) return; killedBy = why;
      try { if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); else child.kill('SIGKILL'); } catch { /* own pid only */ }
    };
    const timer = setTimeout(() => killOwn('timeout'), timeoutS * 1000);
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (!line) continue;
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.type === 'assistant') {
          resolvedModel ??= ev.message?.model ?? null;
          if (!firstUsage && ev.message?.usage) firstUsage = ev.message.usage;
        } else if (ev.type === 'user' && Array.isArray(ev.message?.content) && ev.message.content.some((c) => c.type === 'tool_result')) {
          toolResults++; if (toolResults >= maxCalls) killOwn('max-calls');
        } else if (ev.type === 'result') result = ev;
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      let calls = [];
      try { calls = readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).map((c) => ({ tool: c.tool, arguments: c.arguments })); } catch { /* none */ }
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      const expect = task[expectKey === 'before' ? 'expectBefore' : 'expectAfter'];
      const sc = scoreRun({ calls, expect, tools });
      const inTok = firstUsage ? (firstUsage.input_tokens ?? 0) + (firstUsage.cache_creation_input_tokens ?? 0) + (firstUsage.cache_read_input_tokens ?? 0) : null;
      let error = null;
      if (killedBy === 'timeout') error = 'timeout';
      else if (!killedBy && code !== 0 && !result) error = `exit ${code}: ${stderr.slice(0, 200).replace(/\s+/g, ' ')}`;
      else if (result?.is_error && calls.length === 0) error = `cli error: ${String(result.result ?? '').slice(0, 200)}`;
      resolveRun({
        taskId: task.id, model, run, attempt, expect: expectKey, resolvedModel, error, ...sc, calls,
        firstTurnInputTokens: inTok, costUsd: result?.total_cost_usd ?? null, numTurns: result?.num_turns ?? null,
        stopped: killedBy, ms: Date.now() - t0,
      });
    });
  });
}

const pct = (x) => `${(x * 100).toFixed(1)}%`;
function renderMd(s, rows) {
  const L = [];
  L.push(`# MCP tool-choice eval (${s.expect})`, '');
  L.push(`- Snapshot: \`${s.snapshot}\` - ${s.snapshotTools} tools, ${s.snapshotBytes} bytes (~${s.snapshotTokensEst} tokens), sha256 \`${s.snapshotToolsSha256}\``);
  L.push(`- Claude CLI: ${s.claudeCli}; tool search: ${s.toolSearch}; models: ${s.resolvedModels.join(', ')}`);
  L.push(`- Tasks: ${s.tasks}; runs per task/model: ${s.runs}; max tool results per run: ${s.maxCalls}; wall: ${s.wallSeconds}s; finished ${s.finishedAt}`, '');
  L.push('## Per model', '', '| model | n | errors | first-tool hit (mean +- sd over runs) | any-call hit | schema-valid | help first | no call | mean calls | mean first-turn input tokens | mean cost USD |', '|---|---|---|---|---|---|---|---|---|---|---|');
  for (const [m, v] of Object.entries(s.perModel)) L.push(`| ${m} | ${v.n} | ${v.errors} | ${pct(v.hitRate)} +- ${pct(v.hitRateSd)} | ${pct(v.anyHitRate)} | ${pct(v.schemaValidRate)} | ${pct(v.helpFirstRate)} | ${pct(v.noCallRate)} | ${v.meanCalls.toFixed(2)} | ${Math.round(v.meanFirstTurnInputTokens)} | ${v.meanCostUsd.toFixed(4)} |`);
  L.push('', '## Per task (first-tool hit rate)', '', `| task | ${s.models.join(' | ')} | first tools seen |`, `|---|${s.models.map(() => '---').join('|')}|---|`);
  for (const t of s.perTask) {
    const seen = [...new Set(rows.filter((r) => r.taskId === t.taskId).map((r) => r.firstTool ?? '(none)'))].join(', ');
    L.push(`| ${t.taskId} | ${s.models.map((m) => (t[m] == null ? 'n/a' : pct(t[m]))).join(' | ')} | ${seen} |`);
  }
  const zero = s.perTask.filter((t) => s.models.every((m) => t[m] === 0)).map((t) => t.taskId);
  L.push('', `Tasks with 0% hit on every model: ${zero.length ? zero.join(', ') : 'none'}`);
  return L.join('\n') + '\n';
}

if (process.argv[1]?.endsWith('run-eval.mjs')) main().catch((e) => { console.error(e); process.exit(1); });
