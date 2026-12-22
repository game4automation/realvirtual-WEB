// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { resolveSignalAnchor } from '../src/features/selection-signals.collect';
import { nodeSignalsFixture } from './helpers/node-signals-fixture';

const reference = { AssetReference: { assetId: 'fixture' } };

describe('selection signal anchor (T1)', () => {
  it.each(['hmi', 'editor', 'planner', 'des', 'viewer'])('uses the same placement in %s', mode => {
    const f = nodeSignalsFixture();
    Object.assign(f.viewer.modes, { activeMode: mode });
    const placement = f.add('Station', f.root, { LayoutObject: {} });
    const part = f.add('Part', placement);
    expect(resolveSignalAnchor(f.viewer, part)).toEqual({ node: part, path: 'Scene/Station/Part', reason: 'node' });
    expect(resolveSignalAnchor(f.viewer, part, true)).toEqual({ node: placement, path: 'Scene/Station', reason: 'placement' });
    expect(resolveSignalAnchor(f.viewer, placement).node).toBe(placement);
    f.signalUsage.dispose();
  });

  it('prefers the outermost reference over an inner LayoutObject', () => {
    const f = nodeSignalsFixture();
    const outer = f.add('Outer', f.root, reference);
    const inner = f.add('Inner', outer, reference);
    const placement = f.add('Placement', inner, { LayoutObject: {} });
    const part = f.add('Part', placement);
    expect(resolveSignalAnchor(f.viewer, part, true)).toEqual({ node: outer, path: 'Scene/Outer', reason: 'reference' });
    expect(resolveSignalAnchor(f.viewer, outer).node).toBe(outer);
    f.signalUsage.dispose();
  });

  it('uses the nearest LayoutObject and otherwise the node itself', () => {
    const f = nodeSignalsFixture();
    const outer = f.add('Outer', f.root, { LayoutObject: {} });
    const inner = f.add('Inner', outer, { LayoutObject: {} });
    expect(resolveSignalAnchor(f.viewer, f.add('Part', inner), true).node).toBe(inner);
    const own = f.add('Own');
    expect(resolveSignalAnchor(f.viewer, own)).toEqual({ node: own, path: 'Scene/Own', reason: 'node' });
    f.signalUsage.dispose();
  });

  it('skips embedded references and respects the current document boundary', () => {
    const f = nodeSignalsFixture();
    f.root.userData.realvirtual = reference;
    const document = f.add('Document');
    Object.assign(f.viewer, { currentModelRoot: document });
    const own = f.add('Embedded', document, { AssetReference: { assetId: 'fixture', embedded: true } });
    expect(resolveSignalAnchor(f.viewer, own)).toEqual({ node: own, path: 'Scene/Document/Embedded', reason: 'node' });
    f.signalUsage.dispose();
  });
});
