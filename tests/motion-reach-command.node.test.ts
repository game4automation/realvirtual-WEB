// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { CommandRegistry, commandRegistry } from '../src/core/hmi/rv-command-registry';
import { createMotionCommandDescriptors } from '../src/core/hmi/motion-command-descriptors';
import { registerMotionCheckTargetsImpl } from '../src/core/hmi/motion-target-command-impl';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { webOnlyFieldsOf } from '../src/core/engine/web-only-fields';
import { readFileSync } from 'node:fs';

const cleanups: (() => void)[] = [];
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['plc.motion.reachCheck']));
afterEach(() => {
  cleanups.splice(0).reverse().forEach(off => off());
  commandRegistry.attachViewer(undefined); vi.unstubAllGlobals();
});
function host(declared = false, ensure = vi.fn(async () => {})): RVViewer {
  return { features: { isDeclared: () => declared, ensure }, modes: { activeMode: 'hmi' },
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) } } as unknown as RVViewer;
}
async function query(viewer: RVViewer) {
  const descriptor = createMotionCommandDescriptors().find(d => d.id === 'motion.group.checkTargets')!;
  cleanups.push(commandRegistry.register(descriptor));
  return JSON.parse(await new McpCommandTools(() => viewer).webQuery(descriptor.id, JSON.stringify({ groupPath: 'Cell/Motion' })));
}
describe('motion.group.checkTargets public read command', () => {
  it('declares the read class, readOnly and groupPath schema', () => {
    const registry = new CommandRegistry();
    for (const descriptor of createMotionCommandDescriptors()) registry.register(descriptor);
    expect(registry.get('motion.group.checkTargets')).toMatchObject({ scope: 'none', readOnly: true,
      toolClass: 'read', argsSchema: { groupPath: 'string' } });
  });
  it('answers unavailable through web_query without the private feature', async () => {
    const ensure = vi.fn(async () => {});
    expect(await query(host(false, ensure))).toMatchObject({ ok: true, value: { revision: 0, state: 'unavailable', targets: [] } });
    expect(ensure).not.toHaveBeenCalled();
  });
  it('answers unavailable when activation supplies no implementation', async () => {
    expect(await query(host(true))).toMatchObject({ ok: true, value: { state: 'unavailable', targets: [] } });
  });
  it('does not load or call private code with the gate off', async () => {
    const ensure = vi.fn(async () => {}), viewer = host(true, ensure), run = vi.fn();
    cleanups.push(registerMotionCheckTargetsImpl(viewer, { enabled: () => true, run }));
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    expect(await query(viewer)).toMatchObject({ ok: true, value: { state: 'unavailable' } });
    expect(ensure).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
  });
  it('awaits activation once per query and uses only that viewer implementation', async () => {
    const run = vi.fn(() => ({ revision: 7, state: 'checking', targets: [] }));
    const ensure = vi.fn(async () => { cleanups.push(registerMotionCheckTargetsImpl(viewer, { enabled: () => true, run })); });
    const viewer = host(true, ensure);
    expect(await query(viewer)).toMatchObject({ ok: true, value: { revision: 7, state: 'checking' } });
    expect(ensure).toHaveBeenCalledWith('plc', 'command:motion.group.checkTargets');
    expect(run).toHaveBeenCalledTimes(1);
    expect(await query(host(true))).toMatchObject({ ok: true, value: { state: 'unavailable' } });
  });
  it('declares the opt-in Robot boolean without a Unity web-only exception', () => {
    const schema = JSON.parse(readFileSync(new URL('../schema/v1/rv-odt.json', import.meta.url), 'utf8'));
    expect(schema.$defs.MotionGroup.properties.RequireReachableTargets).toMatchObject({ type: 'boolean', default: false,
      visibleWhen: { field: 'Kind', eq: 'Robot' } });
    expect(webOnlyFieldsOf('MotionGroup')).toEqual([]);
  });
});
