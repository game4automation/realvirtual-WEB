// SPDX-License-Identifier: AGPL-3.0-only
import { expect, it, vi } from 'vitest';

it('notifies subscribed metadata consumers once, honors unsubscribe and numbered types', async () => {
  const meta = await import('../src/core/engine/rv-ui-meta');
  const info = await import('../src/core/engine/rv-component-schema-info');
  const { registerComponentSchema } = await import('../src/core/engine/rv-component-registry');
  const ui = vi.fn(), removedUi = vi.fn(), descriptions = vi.fn(), removedDescriptions = vi.fn();
  const offUi = meta.subscribeUiMeta(ui);
  const offDescriptions = info.subscribeDescriptions(descriptions);
  meta.subscribeUiMeta(removedUi)();
  info.subscribeDescriptions(removedDescriptions)();
  await Promise.all([meta.ensureUiMeta(), info.ensureDescriptions()]);
  await Promise.all([meta.ensureUiMeta(), info.ensureDescriptions()]);
  expect(ui).toHaveBeenCalledTimes(1);
  expect(descriptions).toHaveBeenCalledTimes(1);
  expect(removedUi).not.toHaveBeenCalled();
  expect(removedDescriptions).not.toHaveBeenCalled();
  expect(meta.uiMetaOf('BarcodeReader', 'Field')?.group).toBeTruthy();
  expect(meta.uiMetaOf('BarcodeReader_2', 'Field')).toEqual(meta.uiMetaOf('BarcodeReader', 'Field'));
  expect(info.getFieldDescription('BarcodeReader', 'Field')).not.toBe('');
  expect(info.getFieldDescription('BarcodeReader_2', 'Field')).toBe(info.getFieldDescription('BarcodeReader', 'Field'));
  registerComponentSchema('BarcodeReader_99', {});
  expect(meta.uiMetaOf('BarcodeReader_99', 'Field')).toBeUndefined();
  expect(info.getFieldDescription('BarcodeReader_99', 'Field')).toBe('');
  offUi(); offDescriptions();
});
