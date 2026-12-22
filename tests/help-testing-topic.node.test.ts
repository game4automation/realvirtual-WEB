// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { McpHelpTool } from '../src/plugins/mcp-bridge/rv-mcp-help-tool';
import { TEST_BOUNDED_COMMANDS } from '../src/core/testing/test-bounded-commands';

const root = resolve(import.meta.dirname, '..');
const file = resolve(root, 'src/plugins/mcp-bridge/help/testing.md');

it('registers and serves the testing guide and advertises it in the topic lists', async () => {
  expect(existsSync(file)).toBe(true);
  const help = new McpHelpTool();
  expect(JSON.parse(await help.webHelp('')).topics).toHaveProperty('testing');
  const served = JSON.parse(await help.webHelp('testing'));
  expect(served.topic).toBe('testing');
  expect(served.guide).toBe(readFileSync(file, 'utf8'));
  const source = readFileSync(resolve(root, 'src/plugins/mcp-bridge/rv-mcp-help-tool.ts'), 'utf8');
  expect(source).toContain('testing (automated commissioning tests)');
  expect(source).toContain('simulation | testing | plc');
  expect(readFileSync(resolve(root, 'webviewer.mcp.md'), 'utf8')).toContain('`testing` (automated commissioning tests)');
});

it('documents every bounded command and the commissioning test essentials', () => {
  const guide = readFileSync(file, 'utf8');
  for (const id of [...TEST_BOUNDED_COMMANDS, 'test.run', 'test.list', 'test.scope.begin',
    'test.scope.end', 'signal.force', 'test.fault.set', 'mu.spawn', 'sim.waitTime',
    'FailMessages', 'timeout (simulation paused)']) {
    expect(guide, id).toContain(id);
  }
});

// The store publishes a faulted PLC input as its effective level through the normal adapter
// output and never through the force sink (tests/signal-scenario-fault-direction.test.ts).
// The guide once said the faulty value is not sent to the controller at all.
it('states who sees a fault by signal direction', () => {
  const guide = readFileSync(file, 'utf8').replace(/\s+/g, ' ');
  expect(guide).toContain('on a PLC input it reaches the controller through the normal interface output');
  expect(guide).toContain('on a PLC output only the model sees it and nothing is sent to the controller');
  expect(guide).not.toContain('do not send the faulty value to the controller');
});
