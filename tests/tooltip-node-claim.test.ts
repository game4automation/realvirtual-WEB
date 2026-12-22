// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { createElement } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { Object3D } from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { registerCapabilities } from '../src/core/engine/rv-component-registry';
import { tooltipRegistry } from '../src/core/hmi/tooltip/tooltip-registry';
import { tooltipStore } from '../src/core/hmi/tooltip/tooltip-store';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import type { RVViewer } from '../src/core/rv-viewer';

let hovered: Object3D | null = null;
let selectedPaths: string[] = [];
vi.mock('../src/hooks/use-hover', () => ({ useHoveredObject: () => hovered && ({
  node: hovered, nodePath: hovered.name, pointer: { x: 2, y: 3 },
}) }));
vi.mock('../src/hooks/use-drives', () => ({ useFocusedDrive: () => ({ drive: null, node: null }) }));
vi.mock('../src/hooks/use-selection', () => ({ useSelection: () => ({ selectedPaths }) }));
const { GenericTooltipController } = await import('../src/core/hmi/tooltip/GenericTooltipController');

const releases: (() => void)[] = [];
function claim(owner: string, node: Object3D) {
  const off = tooltipRegistry.registerNodeClaim(owner, candidate => candidate === node);
  releases.push(off);
  return off;
}
afterEach(() => {
  cleanup();
  for (const release of releases.splice(0)) release();
  tooltipStore.hideAll();
  selectedPaths = [];
  hovered = null;
});

it('composes owners and releases only the matching registration, including after disposal', () => {
  const node = new Object3D();
  const a = claim('a', node), b = claim('b', node), c = claim('a', node);
  a(); a(); b();
  expect(tooltipRegistry.isNodeClaimed(node)).toBe(true);
  expect(tooltipRegistry.isNodeClaimed(node.clone())).toBe(false);
  c(); c();
  expect(tooltipRegistry.isNodeClaimed(node)).toBe(false);
});

it('gates hover and selection pins by node and preserves unrelated pins across live claim changes', () => {
  registerCapabilities('ClaimProbe', { ui: { tooltip: 'claim-probe', priority: 3 } });
  tooltipRegistry.registerDataResolver('claim-probe', () => ({ type: 'claim-probe' }));
  const [a, b] = ['a', 'b'].map(name => {
    const node = new Object3D();
    node.name = name;
    node.userData.realvirtual = { ClaimProbe: {} };
    return node;
  });
  const viewer = {
    registry: { getNode: (path: string) => path === 'a' ? a : b },
    selectionManager: { lastHitPoint: [0, 0, 0] },
  } as unknown as RVViewer;
  const ids = () => tooltipStore.getSnapshot().visible.flatMap(card => card.contentEntries.map(e => e.id));
  const view = () => createElement(RVViewerProvider, { value: viewer }, createElement(GenericTooltipController));
  hovered = a;
  const release = claim('feature', a);
  const ui = render(view());
  expect(ids()).toEqual([]);
  hovered = b;
  ui.rerender(view());
  expect(ids()).toContain('tooltip-hover:claim-probe');
  hovered = null;
  selectedPaths = ['a', 'b'];
  tooltipStore.show({ id: 'foreign', lifecycle: 'pinned', mode: 'world', data: { type: 'metadata' }, targetPath: 'c' });
  ui.rerender(view());
  expect(ids().sort()).toEqual(['foreign', 'tooltip-pin:claim-probe:b']);
  act(release);
  expect(ids()).toContain('tooltip-pin:claim-probe:a');
  act(() => { claim('second', a); });
  expect(ids().sort()).toEqual(['foreign', 'tooltip-pin:claim-probe:b']);
  ui.unmount();
  release();
  expect(ids()).toEqual(['foreign']);
});
