// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { createdNodeAddress } from '@rv-private/plugins/asset-editor/created-node-address';
import { activate } from '@rv-private/features/parametric-blueprint.body';
import { parametricDraftImpl, parametricAcceptImpl } from '@rv-private/geometry/rv-blueprint-commands';
import { getBlueprintExecutor, registerBlueprintExecutor } from '../src/core/engine/rv-parametric-blueprint';
import { getNativeRuleRunner, registerNativeRuleRunner } from '../src/core/engine/rv-parametric-native';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';
import { nativeByteDefinition, nativeByteGlb } from './helpers/native-byte-glb';
import { nativeEditFixture } from './helpers/native-edit-fixture';

// Preserve the activation's async boundary while moving the runner download out
// of the test. Importing it does not register a runner; activate() still does.
await import('@rv-private/geometry/rv-native-rule-runner');

let world: Awaited<ReturnType<typeof nativeEditFixture>> | undefined;
afterEach(() => { vi.restoreAllMocks(); world?.dispose(); world = undefined; registerNativeRuleRunner(null); registerBlueprintExecutor(null); vi.clearAllMocks(); });

describe('native ordering: private paths keep the Sandbox join order', () => {
  it('feature activation registers the Sandbox executor in the call tick and the native runner after its import', async () => {
    registerBlueprintExecutor(null);
    registerNativeRuleRunner(null);
    const pending = activate();
    expect(getBlueprintExecutor()).not.toBeNull();
    expect(getNativeRuleRunner()).toBeNull();
    await pending;
    expect(getNativeRuleRunner()).not.toBeNull();
  });

  it('created-node address lookup is synchronous after the caller already awaited the creation op', () => {
    const node = {}, getNode = vi.fn(() => node), getAddressForNode = vi.fn(() => '#created'), whenIdle = vi.fn();
    const result = createdNodeAddress({ viewer: { registry: { getNode, getAddressForNode } } } as never,
      { whenIdle } as never, 'Asset/Created');
    expect(result).toBe('#created'); expect(whenIdle).not.toHaveBeenCalled();
  });

  it.each(['draft', 'accept'])('Sandbox %s reaches its original feature wait in the call tick, without native intake or base hashing', async entry => {
    const w = world = await nativeEditFixture(nativeByteGlb('function generate() { return {}; }', { runtime: 'Sandbox' }));
    let finish!: () => void, current = true;
    const gate = new Promise<void>(r => { finish = r; });
    const ensure = vi.spyOn(w.viewer.features, 'ensure').mockReturnValueOnce(gate);
    const parts = new Group(); parts.name = '_Parts'; w.family!.add(parts);
    // Base hashing reads the authored parts' transforms before its first await.
    // Observe that read on the object itself, without replacing a module export.
    const baseReads = vi.spyOn(parts.position, 'toArray');
    const address = w.viewer.registry!.getAddressForNode(w.family!)!;
    const ctx = { viewer: w.viewer, doc: w.doc, selection: [], mode: 'editor', handle: null,
      isCurrent: () => current } as CommandContext;
    const definition = { ...nativeByteDefinition('function generate() { return {}; }', 'Sandbox'), Runtime: 'Sandbox' as const };
    const pending = entry === 'draft'
      ? parametricDraftImpl.run(ctx, { address, definition })
      : parametricAcceptImpl.run(ctx, { address, definition, expectedResultIds: {} });
    const rejected = expect(pending).rejects.toThrow(/cancelled|changed|superseded/i);
    expect(ensure).toHaveBeenCalledTimes(1); expect(baseReads).not.toHaveBeenCalled();
    current = false; finish(); await rejected;
  });
});
