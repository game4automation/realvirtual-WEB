// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Group, Object3D } from 'three';
import { sanitizeUserDataForExport } from '../src/core/editor/rv-asset-glb-export';

describe('Unity node extras.tag on web save', () => {
  it('keeps the existing tag verbatim when the export clone is sanitized', () => {
    const root = new Group();
    const node = new Object3D();
    // GLTFLoader exposes Unity node.extras as userData. These values are not
    // component fields and must survive the real export sanitizer unchanged.
    node.userData = { tag: 'Carrier/Shared', _rvOrigName: 'Carrier', realvirtual: { MU: {} } };
    root.add(node);
    const clone = root.clone(true);
    sanitizeUserDataForExport(clone);
    expect(clone.children[0].userData).toEqual({ tag: 'Carrier/Shared', realvirtual: { MU: {} } });
    expect(node.userData).toHaveProperty('_rvOrigName', 'Carrier');
  });

  it('does not create a tag on an untagged node', () => {
    const root = new Group();
    root.add(new Object3D());
    sanitizeUserDataForExport(root);
    expect(root.children[0].userData).not.toHaveProperty('tag');
  });
});
