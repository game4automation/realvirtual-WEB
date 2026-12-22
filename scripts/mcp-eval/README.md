# MCP tool-choice eval (plan-2471)

Measures what an MCP client pays for the `web_*` tool surface and whether a model still picks the right
first tool. Phase 0 recorded the **before** baseline; Phase 5 runs the **identical** eval against the new
tool list. Only the snapshot file (and `--expect`) changes.

| File | Purpose |
|---|---|
| `capture-snapshot.mjs` | Live `tools/list` against CONNECT (`http://127.0.0.1:5100/mcp`, loopback, no key) into a snapshot file with a header (`_meta`) |
| `measure.mjs` | Count, JSON bytes, ~tokens (= bytes/4), per group (browser / connect-own / gateway), top 10 |
| `old-name-scan.mjs` | Counts the old tool names (everything `web_*` not in `groups.mjs` `SURVIVING_NAMES`) in the consumer places of plan 2.1 |
| `mock-mcp-server.mjs` | stdio MCP server that serves exactly a snapshot, executes nothing, logs each `tools/call` as JSONL (`RV_EVAL_CALL_LOG`) |
| `run-eval.mjs` | The harness: one `claude -p` per task x model x run against the mock |
| `scoring.mjs` | Pure matching/validation/aggregation (tested by `tests/mcp-eval-scoring.node.test.ts`) |
| `_gen-tasks.mjs` | Generator of `tests/fixtures/mcp-eval/tasks.json` (the 30 tasks, with `expectBefore` and `expectAfter`) |

Fixtures: `tests/fixtures/mcp-eval/tools-before.json` (snapshot), `tasks.json`, `baseline-2026-11-18/` (results of the before run).

## Phase 5: run exactly the same

```bash
cd Assets/realvirtual-WebViewer~
# 1. CONNECT + a viewer tab with AI control ON (your own agent tab) must be running, built from the new code.
node scripts/mcp-eval/capture-snapshot.mjs --out tests/fixtures/mcp-eval/tools-after.json
# 2. size (F1: <= 32 tools, <= 40 KB; acceptance: >= 40 % fewer schema tokens than tools-before)
node scripts/mcp-eval/measure.mjs tests/fixtures/mcp-eval/tools-after.json
node scripts/mcp-eval/measure.mjs tests/fixtures/mcp-eval/tools-before.json
# 3. tool choice, same models / runs / concurrency as the baseline
node scripts/mcp-eval/run-eval.mjs --snapshot tests/fixtures/mcp-eval/tools-after.json --expect after \
  --models sonnet,haiku --runs 3 --concurrency 3 --out tests/fixtures/mcp-eval/after-<date>/
# 4. consumers still using old names (should fall to the alias table + release notes only)
node scripts/mcp-eval/old-name-scan.mjs
```

Compare `summary.json` / `summary.md` of the two output folders: per model `hitRate` (after >= before),
`meanFirstTurnInputTokens` (after at least 40 % lower), `schemaValidRate`, `helpFirstRate`.

## Frozen (do not change between before and after)

- **Tasks:** `tasks.json` (30). The prompts are fixed; `expectAfter` follows plan 2.3 and may only be corrected
  if a command id of the implemented plan differs (then re-score, do not re-prompt).
- **Models:** `--models sonnet,haiku` (CLI aliases; the resolved model ids are written into `summary.json`), `--runs 3`.
- **System prompt:** the constant `SYSTEM_PROMPT` in `run-eval.mjs` (replaces the Claude Code prompt).
- **Tool search / deferred loading: OFF.** The harness sets `ENABLE_TOOL_SEARCH=false` so the full schema cost is paid and
  measured (with it on, the client hides most schemas and the comparison would measure nothing). Reported in `summary.json`.
- **Isolation:** built-in tools off (`--tools ""`), only `mcp__rv__*` allowed, `--strict-mcp-config`, no user/project settings,
  no slash commands, no session persistence, an empty temp cwd per run, auto memory off.
- **No `--max-turns` flag exists in claude 2.1.302:** a run ends when the model finishes or after 3 tool results (`--max-calls`,
  the harness kills its own child by PID); timeout 180 s; failed runs are retried up to 2 times, errors stay visible in `results.jsonl`.
- **Scoring:** the first call that is not `web_help` is compared with the expectation list (tool + required argument values, an
  array value = any of); a leading `web_help` is no hit but counted as `helpFirst`. Arguments are validated against the
  snapshot's `inputSchema` (type / required / enum / items). Metrics also include `anyHit` (any call matches), mean calls,
  first-turn input tokens (input + cache) and cost.
- **Claude CLI version** is recorded; compare only runs of the same version if possible.

The mock server never touches a viewer, so the eval needs no browser tab (only the snapshot capture does).
Do not enable AI control in anybody else's tab to capture a snapshot.
