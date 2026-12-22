// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Object3D, Scene, Vector3 } from 'three';
import { FieldRow } from '../src/core/hmi/rv-field-row';
import { withSeededDefaults } from '../src/core/hmi/rv-component-section';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { AABB } from '../src/core/engine/rv-aabb';
import type { RVViewer } from '../src/core/rv-viewer';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { makeArenaViewerStub } from './helpers/editor-arena-fixture';

afterEach(cleanup);

describe('PreciseTiming inspector', () => {
  it.each([undefined, null])('keeps the standard checkbox for a missing/null authored value (%s)', value => {
    render(<FieldRow fieldName="PreciseTiming" value={value} status="consumed"
      isOverridden={false} descriptor={RVSensor.schema.PreciseTiming}
      onEdit={() => {}} onReset={() => {}} viewer={null} signalStore={null} />);
    expect((screen.getByRole('checkbox', { name: 'PreciseTiming' }) as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('uses the schema boolean editor for an absent value; Edit/Undo/Redo reach the running sensor', async () => {
    const scene = new Scene();
    const root = new Object3D(); root.name = 'Cell'; scene.add(root);
    const node = new Object3D(); node.name = 'Barrier'; root.add(node);
    node.userData.realvirtual = { Sensor: {} };
    const registry = new NodeRegistry();
    registry.registerNode('Cell', root);
    registry.registerNode('Cell/Barrier', node);
    const sensor = new RVSensor(node, AABB.fromHalfSize(node, new Vector3(0.01, 0.1, 0.1)));
    registry.register('Sensor', 'Cell/Barrier', sensor);
    const viewer = makeArenaViewerStub({ scene, registry, currentModelRoot: root }) as unknown as RVViewer;
    const doc = scratchAssetDocument(viewer);
    const data = node.userData.realvirtual.Sensor as Record<string, unknown>;
    expect(withSeededDefaults('Sensor', data)).toMatchObject({ PreciseTiming: false });
    expect(data.PreciseTiming).toBeUndefined(); // showing the default is not an edit
    let pending: Promise<void> = Promise.resolve();
    try {
      render(<FieldRow fieldName="PreciseTiming" value={undefined} status="consumed"
        isOverridden={false} descriptor={RVSensor.schema.PreciseTiming} onReset={() => {}}
        onEdit={value => { pending = doc.setFieldAwaited('Cell/Barrier', 'Sensor', 'PreciseTiming', value, data.PreciseTiming); }}
        viewer={null} signalStore={null} />);
      const checkbox = screen.getByRole('checkbox', { name: 'PreciseTiming' }) as HTMLInputElement;
      expect(checkbox.checked).toBe(false);
      expect(screen.queryByRole('textbox')).toBeNull();
      fireEvent.click(checkbox);
      await pending;
      await waitFor(() => expect(sensor.PreciseTiming).toBe(true));
      expect((node.userData.realvirtual?.Sensor as Record<string, unknown> | undefined)?.PreciseTiming).toBe(true);
      await doc.undo();
      expect(sensor.PreciseTiming).toBe(false);
      expect((node.userData.realvirtual?.Sensor as Record<string, unknown> | undefined)?.PreciseTiming).toBeUndefined();
      await doc.redo();
      expect(sensor.PreciseTiming).toBe(true);
      expect((node.userData.realvirtual?.Sensor as Record<string, unknown> | undefined)?.PreciseTiming).toBe(true);
    } finally { doc.dispose(); }
  });
});
