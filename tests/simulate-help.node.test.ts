// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Guard for the `web_help("simulate")` guide: the topic is served, every command id the text names exists,
 * and the rules and mandatory sections are present.
 *
 * Command ids are checked against the quoted id literals in the Core source tree (`src/**`). The
 * `experiment.*` commands are Private: when the sibling Private repository is present they are checked
 * against its experiment guide and command source; without it they are NOT checked (reported by the
 * `privateChecked` assertion below, which only fails if the repository exists but lists no commands).
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import markdown from '../src/plugins/mcp-bridge/help/simulate.md?raw';
import { McpHelpTool } from '../src/plugins/mcp-bridge/rv-mcp-help-tool';

const WEB = resolve(__dirname, '..');
const PRIVATE_EXPERIMENTS = resolve(WEB, '../realvirtual-WebViewer-Private~/src/plugins/des-experiments');

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/** Every command id the guide names in backticks: lowercase start, at least one dot (Component.Field is not one). */
function namedCommandIds(text: string): string[] {
  const ids = new Set<string>();
  for (const m of text.matchAll(/`([a-z][A-Za-z]*(?:\.[A-Za-z]+)+)(?=[`\s{(])/g)) ids.add(m[1]);
  return [...ids].sort();
}

const ids = namedCommandIds(markdown);
const coreText = sourceFiles(resolve(WEB, 'src')).map(f => readFileSync(f, 'utf8')).join('\n');
const privatePresent = existsSync(PRIVATE_EXPERIMENTS);
const privateText = privatePresent
  ? sourceFiles(PRIVATE_EXPERIMENTS).map(f => readFileSync(f, 'utf8')).join('\n')
    + '\n' + readFileSync(join(PRIVATE_EXPERIMENTS, 'backend/experiments.md'), 'utf8')
  : '';

function existsInCore(id: string): boolean {
  return coreText.includes(`'${id}'`) || coreText.includes(`"${id}"`);
}

describe('web_help("simulate")', () => {
  it('is registered and served verbatim', async () => {
    const help = new McpHelpTool();
    const { topics } = JSON.parse(await help.webHelp(''));
    expect(Object.keys(topics)).toContain('simulate');
    const result = JSON.parse(await help.webHelp('simulate'));
    expect(result.error).toBeUndefined();
    expect(result.topic).toBe('simulate');
    expect(result.guide).toBe(markdown);
  });

  it('names at least the core chain commands (the id extraction is not empty)', () => {
    for (const id of ['layout.place', 'layout.snapAttach', 'des.stats', 'experiment.run', 'knowledge.set']) {
      expect(ids, id).toContain(id);
    }
  });

  it('only names commands that exist', () => {
    const missing: string[] = [];
    for (const id of ids) {
      if (id.startsWith('experiment.')) {
        if (privatePresent && !privateText.includes(id)) missing.push(id);
      } else if (!existsInCore(id)) missing.push(id);
    }
    expect(missing, `unknown command ids in help/simulate.md: ${missing.join(', ')}`).toEqual([]);
  });

  it('checks the Private experiment commands whenever the Private repository is present', () => {
    if (!privatePresent) return;
    expect(ids.filter(id => id.startsWith('experiment.')).length).toBeGreaterThan(5);
    expect(privateText).toContain('experiment.run');
  });

  it('carries rules S1-S5 and the mandatory sections', () => {
    for (const rule of ['S1', 'S2', 'S3', 'S4', 'S5']) expect(markdown, rule).toContain(`**${rule} `);
    for (const word of ['Preconditions', 'The chain', 'The requirements sheet', 'Known limits today',
      'Completion checklist', 'consent', 'Never upload customer CAD', 'AI control', 'targetSnapName',
      'AutomaticGeneration', 'knowledge.set', '4000', 'stale', 'Approximations and gaps', 'tab']) {
      expect(markdown, word).toContain(word);
    }
  });

  it('contains no plan or ticket numbers', () => {
    expect(markdown).not.toMatch(/plan-\d+/i);
  });
});
