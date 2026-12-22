// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2701 review fix 7 — R-ADD (c): an add is filled (`primary`) only while its
 * collection is empty, outlined otherwise. Bridges (CONNECT) and the inspector's
 * struct list ("Add entry").
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BridgeSection, type BridgesApi } from '../src/core/hmi/connect/BridgeSection';
import '../src/core/hmi/rv-struct-list-field-descriptors';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { registerComponentSchema, loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import type { ConnectMirrorRule } from '../src/core/hmi/connect-types';

afterEach(cleanup);

function bridges(mirrors: ConnectMirrorRule[]): BridgesApi {
  return {
    mirrors, mappings: [], supported: true, error: null, setError: () => {},
    saveMirrors: vi.fn(async () => {}), saveMappings: vi.fn(async () => {}), reload: async () => {},
  };
}

const MIRROR: ConnectMirrorRule = {
  enabled: true, sourceInterfaceId: 'plc', targetInterfaceId: 'mqtt', signalPattern: '*', topicPrefix: '',
};

function openBridges() {
  fireEvent.click(screen.getByRole('button', { name: /^Bridges \(/ }));
  return screen.getByTestId('connect-add-bridge');
}

describe('R-ADD (c): filled only while the collection is empty (plan-2701 review fix 7)', () => {
  it('Add bridge… is filled with no bridges', () => {
    render(<BridgeSection interfaces={[]} bridges={bridges([])} onAddMapping={() => {}} onEditMapping={() => {}} />);
    const add = openBridges();
    expect(add.className).toContain('MuiButton-contained');
  });

  it('Add bridge… is outlined once a bridge exists', () => {
    render(<BridgeSection interfaces={[]} bridges={bridges([MIRROR])} onAddMapping={() => {}} onEditMapping={() => {}} />);
    const add = openBridges();
    expect(add.className).toContain('MuiButton-outlined');
    expect(add.className).not.toContain('MuiButton-contained');
  });

  it.each([
    ['empty', [], 'MuiButton-contained'],
    ['not empty', [{ Name: 'Weight', Type: 'float' }], 'MuiButton-outlined'],
  ] as const)('Add entry of a struct list is %s → %s', async (_label, value, cls) => {
    registerComponentSchema('MUData', loadSchemaFromSpec('MUData'));
    const Renderer = fieldRendererRegistry.getRenderer('MUData', 'Fields')!;
    render(<Renderer value={[...value]} componentType="MUData" fieldName="Fields"
      nodePath="Cell/Owner" viewer={null} signalStore={null} onEdit={() => {}} />);
    const add = await screen.findByTestId('struct-add', {}, { timeout: 10_000 });
    expect(add.className).toContain(cls);
  });
});
