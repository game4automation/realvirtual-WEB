// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it, vi } from 'vitest';
import { defineWebStartLayoutFeature } from '../src/features/web-start-layout.register';
import { FeatureLoader, type FeatureDefinition } from '../src/core/rv-feature-loader';
import { layoutApply } from '../src/core/hmi/web-start-layout-command-impl';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';

it('declares component activation without eagerly importing its body', () => {
  let definition!: FeatureDefinition;
  defineWebStartLayoutFeature({ define(d: FeatureDefinition) { definition = d; } } as FeatureLoader);
  expect(definition.activation).toEqual(['component:WebStartLayout']);
  expect(definition.load).toBeTypeOf('function');
});
it('layout.apply ensures the feature and cancels on a changed document', async () => {
  const viewer = { currentModelRoot: {}, documentOpenId: 1, features: { ensure: vi.fn(async () => { viewer.documentOpenId++; }) } };
  const result = await layoutApply.run({ viewer, origin: 'ui' } as unknown as CommandContext, {});
  expect(viewer.features.ensure).toHaveBeenCalledWith('web-start-layout', 'command:layout.apply');
  expect(result).toMatchObject({ aborted: true });
});


it('does not load for a document without the component, then loads for component discovery', async () => {
  const loader = new FeatureLoader({} as import('../src/core/rv-viewer').RVViewer);
  const activate = vi.fn(); const load = vi.fn(async () => ({ activate }));
  loader.define({ id: 'web-start-layout', label: 'Start layout', origin: 'core', activation: ['component:WebStartLayout'], load });
  await loader.ensureForComponentTypes(['Drive']); expect(load).not.toHaveBeenCalled();
  await loader.ensureForComponentTypes(['WebStartLayout']); expect(load).toHaveBeenCalledTimes(1);
});
