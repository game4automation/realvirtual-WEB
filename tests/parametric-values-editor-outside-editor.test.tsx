// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Group } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import ParametricValuesField from '../src/core/hmi/rv-parametric-values-editor';

const disposals: (() => void)[] = [];
afterEach(() => {
  cleanup(); setActiveAssetContext(null);
  for (const dispose of disposals.splice(0)) dispose();
});
function fixture(inEditor = false, advanced = false) {
  setActiveAssetContext(null);
  const node = new Group(); node.name = 'Family';
  if (!inEditor) node.userData._layoutId = 'placement';
  const values = { L: 20 };
  node.userData.realvirtual = { ParametricComponent: {
    ApiVersion: 1, Code: 'function generate(){}', CodeHash: '0123456789abcdef', Values: values,
    Params: [{ Name: 'L', Label: 'Length', Type: 'number', Default: 20, Advanced: advanced }],
  } };
  setNodeId(node, 'outside-editor-family');
  const registry = new NodeRegistry(); registry.registerNode('Family', node); registry.registerNodeId(node);
  const viewer = { currentModelRoot: node, registry, signalStore: null, runtime: null, simTime: 0,
    on: () => () => {}, onBeforeFrame: () => () => {}, getPlugin: () => undefined,
    modes: { activeMode: inEditor ? 'editor' : 'layout' },
  } as unknown as RVViewer;
  if (inEditor) {
    const doc = scratchAssetDocument(viewer);
    setActiveAssetContext({ viewer, doc }); disposals.push(() => doc.dispose());
  }
  render(<ParametricValuesField viewer={viewer} nodePath="Family" fieldName="Values"
    componentType="ParametricComponent" signalStore={null} value={values} />);
}

describe('parameter details belong to the asset editor', () => {
  it('hides rule code and empty Advanced in the Layout Planner', async () => {
    fixture();
    await screen.findByRole('textbox', { name: /Length/ });
    expect(screen.queryByRole('button', { name: /Rule code/ })).toBeNull();
    expect(screen.queryByText('Advanced')).toBeNull();
  });
  it('keeps rule code in the asset editor and shows no hash', async () => {
    fixture(true);
    const ruleCode = await screen.findByRole('button', { name: /Rule code/ });
    // Hashes alone open no Advanced section, and the mask carries no hash text.
    expect(screen.queryByText('Advanced')).toBeNull();
    fireEvent.click(ruleCode);
    const text = screen.getByTestId('rv-parametric-mask').textContent ?? '';
    expect(text).not.toMatch(/Code:|Cached variant|[a-f\d]{8,}/i);
  });
  it('keeps real Advanced parameters accessible outside the editor', async () => {
    fixture(false, true);
    fireEvent.click(await screen.findByText('Advanced'));
    const input = screen.getByRole('textbox', { name: /Length/ });
    expect(input.hasAttribute('disabled')).toBe(false);
    expect(screen.queryByRole('button', { name: /Rule code/ })).toBeNull();
  });
});
