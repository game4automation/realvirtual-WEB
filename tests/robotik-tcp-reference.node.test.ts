// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2520 N7: RobotIK.TCP is a node reference like every refTarget field.
// The schema declares ComponentReference; every stored form a file may carry
// (Unity path string, web address, legacy ComponentReference) stays readable.
import { describe, expect, it } from 'vitest';
import rvOdt from '../schema/v1/rv-odt.json';
import rvOdtStructure from '../schema/v1/rv-odt.structure.json';
import { storedReferenceValue } from '../src/core/engine/rv-node-path-rewrite.mjs';

type Props = Record<string, { $ref?: string; refTarget?: string; refType?: string }>;
const defs = (rvOdt as unknown as { $defs: Record<string, { properties?: Props }> }).$defs;

describe('RobotIK.TCP node reference (plan-2520 N7)', () => {
  it('is declared as a ComponentReference with refTarget node in the schema and its split file', () => {
    const tcp = defs.RobotIK.properties!.TCP;
    expect(tcp.$ref).toBe('#/$defs/ComponentReference');
    expect(tcp.refTarget).toBe('node');
    expect(tcp.refType).toBeUndefined();
    expect(JSON.stringify(rvOdtStructure)).toContain('ComponentReference');
  });

  it('keeps every stored TCP form readable', () => {
    expect(storedReferenceValue('Robot/A6/TCP')).toBe('Robot/A6/TCP');
    expect(storedReferenceValue({ address: '#nid-tcp' })).toEqual({ address: '#nid-tcp' });
    expect(storedReferenceValue({ type: 'ComponentReference', componentType: '', path: 'Robot/A6/TCP' })).toBe('Robot/A6/TCP');
    expect(storedReferenceValue(null)).toBeNull();
    expect(storedReferenceValue('')).toBeNull();
  });
});
