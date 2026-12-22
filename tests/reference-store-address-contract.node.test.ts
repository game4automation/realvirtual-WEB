// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

describe('plan-2678 9.7 command discovery and import boundary', () => {
  it('fresh production discovery exposes the edit descriptor without loading its implementation', async () => {
    vi.resetModules();
    let loaded = 0;
    const body = { enabled: () => true as const, run: () => ({ status: 'unchanged', fixed: [], skipped: [] }) };
    vi.doMock('../src/core/hmi/reference-store-address-command-impl', () => {
      loaded++;
      return { referenceStoreAddress: body };
    });
    try {
      const { commandRegistry } = await import('../src/core/hmi/rv-command-registry');
      expect(commandRegistry.get('reference.storeAsAddress')).toBeUndefined();
      const { ensureDiscoverCommandsRegistered, ensureCallCommandsRegistered } = await import('../src/plugins/mcp-bridge/rv-mcp-command-bootstrap');
      ensureDiscoverCommandsRegistered(); ensureCallCommandsRegistered();
      const descriptor = commandRegistry.get('reference.storeAsAddress')!;
      expect(descriptor).toMatchObject({ id: 'reference.storeAsAddress', scope: 'none', readOnly: false,
        macro: true, toolClass: 'edit', available: true,
        argsSchema: { node: 'string', component: 'string', field: 'string', trail: 'object', all: 'boolean' } });
      const load = vi.spyOn(descriptor, 'impl');
      commandRegistry.list(); ensureDiscoverCommandsRegistered();
      expect(load).not.toHaveBeenCalled();
      expect(loaded).toBe(0);
      expect(await descriptor.impl()).toBe(body);
      expect(loaded).toBe(1);
      const text = source('src/core/hmi/reference-store-address-commands.ts');
      expect(text).toContain("impl: () => import('./reference-store-address-command-impl')");
      expect(text).not.toContain('eagerImpl');
    } finally { vi.doUnmock('../src/core/hmi/reference-store-address-command-impl'); vi.restoreAllMocks(); }
  }, 120_000);

  it('the audit statically imports only the class A resolver; Problems carries action data without a new import', () => {
    const audit = source('src/core/engine/rv-reference-audit.ts');
    expect(audit).toMatch(/import\s*\{[^}]*exactPlacedAddress[^}]*\}\s*from '\.\/rv-placed-path-address'/);
    expect(audit).not.toContain('reference-store-address-command');
    const modelLoad = source('src/core/viewer/rv-viewer-model-load.ts');
    expect(modelLoad).toMatch(/import\s*\{\s*ensureReferenceStoreAddressCommandsRegistered\s*\}\s*from '\.\.\/hmi\/reference-store-address-commands'/);
    expect(modelLoad).not.toContain('reference-store-address-command-impl');
    expect(modelLoad).toMatch(/ensureReferenceStoreAddressCommandsRegistered\(\);\s*reportReferenceAudit\(result\.findings\)/);
    const problems = source('src/core/hmi/problems-store.ts');
    expect(problems).toContain("const REFERENCE_STORE_ADDRESS_COMMAND = 'reference.storeAsAddress'");
    expect(problems).not.toMatch(/(?:from\s+|import\s*\()['"][^'"]*(?:placed-path-address|reference-store-address)/);
    const resolver = source('src/core/engine/rv-placed-path-address.ts');
    expect(resolver).not.toMatch(/getNodeExact|findNodeForUser|resolveWithStage/);
  });

  it('9.8 Problems and descriptor action labels are English', () => {
    const descriptor = source('src/core/hmi/reference-store-address-commands.ts');
    const problems = source('src/core/hmi/problems-store.ts');
    expect(descriptor).toContain("label: 'Store as address'");
    expect(problems).toContain('Fix all ${fixable} in this document');
    expect(problems).toContain('${fixable} references into placed assets can be stored as addresses');
  });
});
