// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Object3D } from 'three';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { persistCollapsed } from '../src/core/hmi/collapse';
import { makeInlineSlotFixture } from './_inline-slot-fixture';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';

const geometry = ['a1', 'a2', 'b', 'c1', 'c2', 'c3', 'c4'];
const documents: ReturnType<typeof scratchAssetDocument>[] = [];
afterEach(() => {
  cleanup(); setActiveAssetContext(null);
  documents.splice(0).forEach(doc => doc.dispose());
  persistCollapsed('rv-inspector-advanced-open', 'RobotIK', false);
});

it('renders exported RobotIK references and rounded read-only geometry in Advanced', async () => {
  await ensureUiMeta();
  persistCollapsed('rv-inspector-advanced-open', 'RobotIK', false);
  const f = makeInlineSlotFixture({ withManager: false });
  // The real reference-list picker belongs to an open asset document.
  const doc = scratchAssetDocument(f.viewer);
  documents.push(doc); setActiveAssetContext({ viewer: f.viewer, doc });
  const Axis = Array.from({ length: 6 }, (_, i) => {
    const path = `Axis/Drive${i + 1}`;
    const node = new Object3D(); node.name = `Drive${i + 1}`; f.node.add(node);
    node.userData.realvirtual = { Drive: {} };
    f.registry.registerNode(path, node); f.registry.register('Drive', path, {});
    return { type: 'ComponentReference', path, componentType: 'Drive' };
  });
  const tcp = new Object3D(); tcp.name = 'TCP'; f.node.add(tcp); f.registry.registerNode('Axis/TCP', tcp);
  const data = { Axis, TCP: { type: 'ComponentReference', path: 'Axis/TCP' },
    a1: 0.17414999999999997, a2: 0.1, b: 0.2, c1: 0.3, c2: 0.4, c3: 0.5, c4: 0.6,
    ToolOffset: { x: 0, y: 0.1, z: 0 } };
  f.node.userData.realvirtual = { RobotIK: data };
  f.registry.register('RobotIK', f.nodePath, new RVRobotIK(f.node));
  const edit = vi.fn(), reset = vi.fn();
  const { container } = render(<ComponentSection nodePath={f.nodePath} componentType="RobotIK" data={data}
    overriddenFields={new Set()} consumedOnly={false} viewer={f.viewer} signalStore={f.store}
    onFieldEdit={edit} onFieldReset={reset} onResetComponent={reset} />);
  const row = (name: string) => container.querySelector<HTMLElement>(`[data-field="${name}"]`)!;
  await waitFor(() => expect(screen.getByRole('button', { name: 'Advanced' })).toBeTruthy());
  const advanced = screen.getByRole('button', { name: 'Advanced' });
  expect(advanced.getAttribute('aria-expanded')).toBe('false');
  for (const name of geometry) { expect(row(name)).not.toBeNull(); expect(row(name).hidden).toBe(true); }
  fireEvent.click(advanced);
  for (const name of geometry) {
    expect(row(name).hidden).toBe(false);
    expect(row(name).querySelector('input,textarea,select,button,[contenteditable="true"]')).toBeNull();
  }
  expect(within(row('a1')).getByText('0.17415')).toBeTruthy();
  expect(container.innerHTML).not.toContain('0.17414999999999997');
  for (const name of ['Axis', 'TCP', ...geometry, 'ToolOffset']) {
    expect(container.textContent).not.toContain(`Unknown field '${name}'`);
  }
  const addAxis = await screen.findByRole('button', { name: 'Axis: add Drive' });
  const axisRow = addAxis.closest<HTMLElement>('.rv-inspector-row')!;
  expect(within(axisRow).getAllByRole('group', { name: / reference$/ })).toHaveLength(6);
  for (let i = 1; i <= 6; i++) {
    expect(within(axisRow).getByRole('group', { name: `Drive${i} reference` })).toBeTruthy();
    expect(within(axisRow).getByRole('button', { name: `Drive${i}` })).toBeTruthy();
  }
  expect(screen.getByRole('button', { name: 'TCP: choose node' })).toBeTruthy();
  expect(container.textContent).toContain('TCP');
  expect(container.textContent).toContain('Tool');
  expect(edit).not.toHaveBeenCalled(); expect(reset).not.toHaveBeenCalled();
  expect(data.a1).toBe(0.17414999999999997);
});
