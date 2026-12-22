// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * "Task for agent…" was removed from the context menu on 2026-11-20 (Thomas's
 * decision). The menu entry and its Ctrl/Cmd+Alt+A shortcut are both owned by
 * `PromptTaskPlugin.init()`, so the whole function is gone when that plugin is
 * not registered at boot. The plugin code stays in the tree for a possible later
 * return and is tested directly by `prompt-task-plugin.test.tsx`.
 *
 * This guard pins the one thing that makes the removal real: nothing in `src/`
 * registers the plugin (a registration would bring menu entry, shortcut, queue
 * panel and the `web_prompt_*` producer back at once).
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const SRC = path.resolve(__dirname, '../src');

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Source with line and block comments blanked, so a comment cannot satisfy or break the guard. */
function code(file: string): string {
  return fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

describe('Task for agent… is not offered (removed 2026-11-20)', () => {
  const files = walk(SRC);
  const pluginFile = path.join(SRC, 'plugins', 'prompt-task-plugin.tsx');

  it('the kept plugin code is still in the tree', () => {
    expect(fs.existsSync(pluginFile)).toBe(true);
  });

  it('no source file registers or imports PromptTaskPlugin', () => {
    const offenders = files
      .filter((f) => f !== pluginFile)
      .filter((f) => /new\s+PromptTaskPlugin\s*\(|import[^;]*prompt-task-plugin/.test(code(f)))
      .map((f) => path.relative(SRC, f));
    expect(offenders).toEqual([]);
  });

  it('the boot sequence does not mention the prompt-task plugin', () => {
    expect(code(path.join(SRC, 'boot', 'boot-core-plugins.ts'))).not.toMatch(/PromptTask|prompt-task/);
  });

  it('no other context-menu source carries a "Task for agent" label', () => {
    const offenders = files
      .filter((f) => f !== pluginFile)
      .filter((f) => /Task for agent/i.test(code(f)))
      .map((f) => path.relative(SRC, f));
    expect(offenders).toEqual([]);
  });
});

describe('LOP #472: the prompt queue has no MCP surface any more', () => {
  const files = walk(SRC);

  it('no web_prompt_* tool: no source defines a webPrompt* method (tool names derive from them)', () => {
    const offenders = files.filter((f) => /\bwebPrompt[A-Z]\w*\s*\(/.test(code(f))).map((f) => path.relative(SRC, f));
    expect(offenders).toEqual([]);
  });

  it('the MCP delegates carry no prompt tool class', async () => {
    const { createMcpDelegates } = await import('../src/plugins/mcp-bridge/rv-mcp-instances');
    const names = Object.keys(createMcpDelegates(() => undefined));
    expect(names.length).toBeGreaterThan(10);
    expect(names.filter((n) => /prompt/i.test(n))).toEqual([]);
  }, 60_000); // imports the whole MCP instance graph

  it('prompt.list is not a registered command', async () => {
    const { CommandRegistry } = await import('../src/core/hmi/rv-command-registry');
    const { ensureQueryCommandsRegistered } = await import('../src/core/hmi/query-commands');
    const registry = new CommandRegistry();
    ensureQueryCommandsRegistered(registry);
    expect(registry.get('part.lookup'), 'the query set itself is registered').toBeDefined();
    expect(registry.get('prompt.list')).toBeUndefined();
  });
});
