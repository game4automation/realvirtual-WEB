// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureTestCommandsRegistered } from '../src/core/testing/test-commands-bootstrap';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';
import { callClassOf, commandClassOf, type McpToolClass } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';

const path = resolve(__dirname, 'fixtures/test-run-class-vectors.json');
const vectors = JSON.parse(readFileSync(path, 'utf8')) as Array<{
  name: string; tool: string; arguments: unknown; class: McpToolClass;
}>;
const registry = new CommandRegistry();
ensureTestCommandsRegistered(registry);
ensureSimCommandsRegistered(registry);
const classify = (id: string): McpToolClass | undefined => {
  const descriptor = registry.get(id);
  return descriptor && commandClassOf(descriptor);
};

it('has more than twelve shared vectors and preserves descriptor defaults', () => {
  expect(vectors.length).toBeGreaterThan(12);
  expect(classify('test.run')).toBe('sim');
  expect(classify('test.list')).toBe('read');
  expect(classify('signal.force')).toBe('signal');
});
it.each(vectors)('$name', v => {
  expect(callClassOf(v.tool, v.arguments, classify, () => undefined, 'destructive')).toBe(v.class);
});
it('keeps the CONNECT fixture byte-identical when the sibling exists', () => {
  const sibling = resolve(__dirname, '../../realvirtual-Connect~/tests/Connect.Tests/Fixtures/test-run-class-vectors.json');
  if (existsSync(sibling)) expect(readFileSync(sibling)).toEqual(readFileSync(path));
});
it('keeps the query door classification read', () => {
  expect(callClassOf('web_query', { command: 'test.run' }, classify, () => undefined, 'destructive')).toBe('read');
});
