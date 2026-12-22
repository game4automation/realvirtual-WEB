// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it } from 'vitest';
import { Object3D, Scene } from 'three';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { bindControlSlotPathEvents, driveControlSlotAuthority, invalidateControlSlotPaths, slotPathOf } from '../src/core/engine/rv-control-slot-authority';
import { claimBound, makeSlotId, resetSlotAuthority, slotAuthorityRevision } from '../src/core/engine/rv-slot-authority';

afterEach(() => { resetSlotAuthority(); invalidateControlSlotPaths(); });
it.each(['rename', 'reparent', 'ancestor rename'] as const)('invalidates a claimed Drive path on %s without robot activation or a claim revision', action => {
  const scene = new Scene(), a = new Object3D(), b = new Object3D(), drive = new Object3D();
  a.name = 'A'; b.name = 'B'; drive.name = 'Axis'; scene.add(a, b); a.add(drive);
  const events = new EventEmitter<ViewerEvents>(), off = bindControlSlotPathEvents(events);
  const before = NodeRegistry.computeNodePath(drive);
  claimBound(makeSlotId('owner', before, 'Drive', 'CurrentPosition'));
  expect(driveControlSlotAuthority(drive)).toBe('live'); expect(slotPathOf(drive)).toBe(before);
  const revision = slotAuthorityRevision();
  if (action === 'rename') drive.name = 'Renamed';
  else if (action === 'reparent') b.add(drive);
  else a.name = 'RenamedParent';
  events.emit('editor-structure-changed', { source: 'asset-editor' });
  expect(slotAuthorityRevision()).toBe(revision);
  expect(slotPathOf(drive)).toBe(NodeRegistry.computeNodePath(drive));
  expect(slotPathOf(drive)).not.toBe(before);
  expect(driveControlSlotAuthority(drive)).toBe('local');
  off();
});
