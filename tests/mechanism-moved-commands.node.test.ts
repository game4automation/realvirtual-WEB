// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { createMechanismCommandDescriptors } from '../src/core/hmi/mechanism-command-descriptors';
import { ERR_EDITOR_UNAVAILABLE } from '../src/core/editor/rv-editor-guard-core';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { impls } from '../src/private-stubs/plugins/asset-editor/mechanism/mechanism-commands';

const authoring = [
  'mechanism.setAnchor', 'mechanism.targetCreate', 'mechanism.pathCreate', 'mechanism.teach',
  'mechanism.pathAddWaypoint', 'mechanism.pathRemoveWaypoint', 'mechanism.pathMoveWaypoint',
  'mechanism.trajectoryImport',
];
// plan-2592 phase 4 (K7): the planner Jog is a runtime simulation write like the path motion.
const runtime = ['mechanism.pathRun', 'mechanism.pathStop', 'mechanism.moveToTarget', 'mechanism.plannerJog'];

describe('plan-2007 Phase 3 public mechanism descriptors', () => {
  it('declares planner motion as simulation writes without history or macro recording', () => {
    const descriptors = createMechanismCommandDescriptors({ available: true, load: async () => ({ impls }) });
    for (const id of runtime) {
      const descriptor = descriptors.find(d => d.id === id)!;
      expect(descriptor, id).toMatchObject({ scope: 'none', macro: false, readOnly: false });
      expect(commandClassOf(descriptor)).toBe('sim');
      expect(descriptor.undoLabel).toBeUndefined();
    }
  });
  it('plan-2592: the New-path link picker is view state - no history, no macro line, no tool', () => {
    const descriptors = createMechanismCommandDescriptors({ available: true, load: async () => ({ impls }) });
    const picker = descriptors.find(d => d.id === 'mechanism.pathLinkPicker')!;
    expect(picker).toMatchObject({ scope: 'none', macro: false, readOnly: false });
    expect(picker.undoLabel).toBeUndefined();
    expect(picker.mcp).toBeUndefined();
    expect(commandClassOf(picker)).toBe('edit');
  });
  it('keeps authoring macro-capable and sizing cancellable, long-running and sim-classed', () => {
    const descriptors = createMechanismCommandDescriptors({ available: true, load: async () => ({ impls }) });
    for (const id of authoring) {
      const d = descriptors.find((entry) => entry.id === id)!;
      const scope = id === 'mechanism.teach' ? 'none'
        : ['mechanism.setAnchor', 'mechanism.trajectoryImport'].includes(id) ? 'editor' : 'authoring';
      expect(d, id).toMatchObject({ scope, macro: true, readOnly: false });
      expect(d.undoLabel).toBeTruthy();
      expect(commandClassOf(d)).toBe('edit');
      expect(d.timeoutMs).toBeUndefined();
      expect(d.cancellable).not.toBe(true);
    }
    const run = descriptors.find((entry) => entry.id === 'mechanism.trajectoryRun')!;
    expect(run).toMatchObject({ scope: 'editor', readOnly: false, timeoutMs: 600_000, cancellable: true });
    expect(commandClassOf(run)).toBe('sim');
    expect(run.macro).not.toBe(true);
    expect(run.undoLabel).toBeUndefined();
  });

  it('loads no private implementation in the community build and refuses with the edition reason', async () => {
    const registry = new CommandRegistry();
    const descriptors = createMechanismCommandDescriptors({ available: false, load: async () => ({ impls }) });
    for (const d of descriptors) registry.register(d);
    for (const id of [...authoring, ...runtime, 'mechanism.trajectoryRun', 'mechanism.pathLinkPicker']) {
      expect(await descriptors.find((d) => d.id === id)!.impl()).toBeNull();
      expect(await registry.execute(id, { path: 'Cell' }, { origin: 'mcp' }))
        .toMatchObject({ ok: false, kind: 'unavailable', reason: ERR_EDITOR_UNAVAILABLE });
    }
  });
});
