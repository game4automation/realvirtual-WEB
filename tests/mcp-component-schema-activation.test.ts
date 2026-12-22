// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import specText from '../schema/v1/specification.md?raw';
import type { RVViewer } from '../src/core/rv-viewer';
import { getRegisteredSchema } from '../src/core/engine/rv-component-registry';
import { McpComponentSchemaTool } from '../src/plugins/mcp-bridge/rv-mcp-component-schema-tool';
import { createTestViewer } from './helpers/create-test-viewer';

afterEach(() => vi.restoreAllMocks());

describe('component schema feature activation', () => {
  // The tool is read-only (commands-mcp 5): neither a list nor a detail query activates a lazy
  // feature. plan-2361 L1 guards the same contract for MUData and Station in
  // editor-add-component-lazy-feature.test.ts.
  it('answers IntegratedReference from deferred metadata without activating its feature', async () => {
    const { FeatureLoader } = await import('../src/core/rv-feature-loader');
    const { defineDataFeatures } = await import('../src/features/data-features.register');
    const { getRawOdtDef } = await import('../src/core/engine/rv-component-registry');
    const { isKnownComponentType } = await import('../src/core/engine/rv-extras-validator');
    const features = new FeatureLoader({} as RVViewer); defineDataFeatures(features);
    const ensure = vi.spyOn(features, 'ensureForComponentTypes');
    const tool = new McpComponentSchemaTool(async () => specText, () => ({ features }) as RVViewer);
    const info = JSON.parse(await tool.webComponentSchema('IntegratedReference'));
    expect(info.fields.map((f: { name: string }) => f.name)).toContain('Baseline');
    expect(getRawOdtDef('IntegratedReference')).toBeDefined(); expect(isKnownComponentType('IntegratedReference')).toBe(true);
    expect(features.isActive('integrated-reference')).toBe(false); expect(ensure).not.toHaveBeenCalled();
    expect(getRegisteredSchema('IntegratedReference')).toBeUndefined();
  });

  it('never activates the Primitive feature; the detail answer carries the fields once it is active', async () => {
    const handle = await createTestViewer('webgl', { desRunner: false });
    try {
      expect(getRegisteredSchema('Primitive')).toBeUndefined();
      const ensure = vi.spyOn(handle.viewer.features, 'ensureForComponentTypes');
      const loader = vi.fn(async () => specText);
      const tool = new McpComponentSchemaTool(loader, () => handle.viewer);
      await tool.webComponentSchema('');
      expect(ensure).not.toHaveBeenCalled();
      expect(loader).not.toHaveBeenCalled();
      expect(getRegisteredSchema('Primitive')).toBeUndefined();

      const pending = JSON.parse(await tool.webComponentSchema('Primitive'));
      expect(ensure).not.toHaveBeenCalled();
      expect(getRegisteredSchema('Primitive')).toBeUndefined();
      expect(pending).toMatchObject({ type: 'Primitive', authorable: false, fields: [] });
      expect(pending.warning).toContain('fields unavailable: component type "Primitive" is not loaded yet');
      ensure.mockRestore();

      // Activation is the caller's explicit step (the editor does it for editor.createPrimitive).
      await handle.viewer.features.ensureForComponentTypes(['Primitive']);
      const info = JSON.parse(await tool.webComponentSchema('Primitive'));
      expect(info.warning).toBeUndefined();
      expect(info.fields).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'Length', min: 1, max: 100000, step: 1 }),
        expect.objectContaining({ name: 'Segments', min: 8, max: 128, integer: true }),
        expect.objectContaining({ name: 'WallThickness', min: 0.1, max: 100000 }),
      ]));
      expect(info.fields).toHaveLength(Object.keys(getRegisteredSchema('Primitive')!).length);
    } finally {
      handle.dispose();
    }
  });

  it('reports an absent feature without throwing', async () => {
    const tool = new McpComponentSchemaTool(async () => specText);
    const info = JSON.parse(await tool.webComponentSchema('AbsentTierFixture'));
    expect(info.error).toContain('AbsentTierFixture');
    expect(info.warning).toContain('activation unavailable:');
  });

  it('lists and describes without activation and reports missing fields and rules together', async () => {
    const ensure = vi.fn().mockRejectedValue(new Error('feature chunk failed'));
    const features = {
      ensureForComponentTypes: ensure,
      pendingAuthorableComponentTypes: () => new Set(['UnavailableInlineFixture']),
      pendingFeatureForComponentType: () => 'unavailable-fixture',
    };
    const viewer = { features } as unknown as RVViewer;
    const loader = vi.fn().mockRejectedValue(new Error('spec chunk failed'));
    const tool = new McpComponentSchemaTool(loader, () => viewer);
    await tool.webComponentSchema('');
    expect(ensure).not.toHaveBeenCalled();
    expect(loader).not.toHaveBeenCalled();
    const info = JSON.parse(await tool.webComponentSchema('UnavailableInlineFixture'));
    expect(ensure).not.toHaveBeenCalled();
    expect(info.fields).toEqual([]);
    expect(info.warning).toContain('fields unavailable: component type "UnavailableInlineFixture" is not loaded yet');
    expect(info.warning).toContain('rules unavailable: specification could not be loaded');
  });
});
