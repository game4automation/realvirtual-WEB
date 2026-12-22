// SPDX-License-Identifier: AGPL-3.0-only
import type { ComponentType } from 'react';
import { Object3D } from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ComponentSection, type ComponentSectionProps } from '../src/core/hmi/rv-component-section';
import { sectionContentRegistry, type SectionContentProps } from '../src/core/hmi/rv-section-content-registry';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { persistCollapsed } from '../src/core/hmi/collapse';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';

const unregister: (() => void)[] = [];
afterEach(() => { cleanup(); setActiveEditTarget(null); unregister.splice(0).forEach(remove => remove()); vi.restoreAllMocks(); });

function deferredModule() {
  let resolve!: (module: { default: ComponentType<SectionContentProps> }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<{ default: ComponentType<SectionContentProps> }>((done, fail) => {
    resolve = done; reject = fail;
  });
  return { promise, resolve, reject, load: vi.fn(() => promise) };
}
function section(type: string, props: Partial<ComponentSectionProps> = {}) {
  return <ComponentSection nodePath={`Content/${type}`} componentType={type} data={{ Field: 1 }}
    consumedOnly={false} overriddenFields={new Set()} viewer={null} signalStore={null}
    onFieldEdit={() => {}} onFieldReset={() => {}} onResetComponent={() => {}} {...props} />;
}

it('caches lazy identities, replaces registrations and ignores stale unregister callbacks', () => {
  const module = deferredModule();
  const old = sectionContentRegistry.register('ContentIdentity', module.load);
  unregister.push(old);
  const first = sectionContentRegistry.get('ContentIdentity');
  expect(first).toBeDefined();
  expect(sectionContentRegistry.get('ContentIdentity')).toBe(first);
  unregister.push(sectionContentRegistry.register('ContentIdentity', module.load));
  const next = sectionContentRegistry.get('ContentIdentity');
  expect(next).not.toBe(first);
  old();
  expect(sectionContentRegistry.get('ContentIdentity')).toBe(next);
  expect(module.load).not.toHaveBeenCalled();
  unregister.at(-1)!();
  expect(sectionContentRegistry.get('ContentIdentity')).toBeUndefined();
});

it('loads only on expansion and passes the original numbered instance and editable props', async () => {
  const module = deferredModule();
  const type = 'LogicStep_WaitForSensor_2';
  const data = { Field: 1 };
  const onFieldEdit = vi.fn();
  let received: SectionContentProps | undefined;
  unregister.push(sectionContentRegistry.register('LogicStep_WaitForSensor', module.load));
  persistCollapsed('rv-inspector-section-collapsed', `Content/${type}:${type}`, true);
  // An available edit target makes the section editable; without one it is read-only (inspector-editors 8).
  setActiveEditTarget({ available: true } as EditTarget);
  render(section(type, { data, onFieldEdit }));
  expect(module.load).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole('button', { expanded: false }), { key: 'Enter' });
  await waitFor(() => expect(module.load).toHaveBeenCalledTimes(1));
  await act(async () => {
    module.resolve({ default: props => { received = props; return <div>Registered content</div>; } });
    await module.promise;
  });
  expect(screen.getByText('Registered content')).toBeTruthy();
  // Since plan-2523 Phase 0 the section hands its own guarded onFieldEdit (read-only fields,
  // field writers) to registered content; it forwards a plain edit to the caller's callback.
  expect(received).toEqual({ nodePath: `Content/${type}`, componentType: type, data,
    viewer: null, readOnly: false, onFieldEdit: expect.any(Function) });
  received!.onFieldEdit!('Field', 2);
  expect(onFieldEdit).toHaveBeenCalledWith('Field', 2);
  fireEvent.click(screen.getAllByRole('button', { expanded: true })[0]);
  fireEvent.click(screen.getByRole('button', { expanded: false }));
  expect(module.load).toHaveBeenCalledTimes(1);
});

it.each(['visibility', 'predicate', 'empty', 'live'] as const)('renders independently of rows in %s mode and gates editing', async mode => {
  const type = `ContentRows_${mode}`;
  const module = deferredModule();
  let received: SectionContentProps | undefined;
  unregister.push(sectionContentRegistry.register(type, module.load));
  if (mode === 'visibility') fieldRendererRegistry.registerVisibility(type, () => false);
  render(section(type, { data: mode === 'empty' ? {} : { Field: 1 },
    isFieldVisible: mode === 'predicate' ? () => false : undefined,
    readOnlyLive: mode === 'live' }));
  // Live mode is read-only even with an available target; the other modes have no available target.
  if (mode === 'live') act(() => { setActiveEditTarget({ available: true } as EditTarget); });
  await act(async () => {
    module.resolve({ default: props => { received = props; return <div>Whole section</div>; } });
    await module.promise;
  });
  expect(screen.getByText('Whole section')).toBeTruthy();
  expect(received?.readOnly).toBe(true);
  expect(received?.onFieldEdit).toBeUndefined();
  if (mode !== 'live') expect(screen.queryByText('Field')).toBeNull();
});

it('contains a rejected loader and logs the failure once while keeping the section', async () => {
  const module = deferredModule();
  unregister.push(sectionContentRegistry.register('ContentFailure', module.load));
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  render(section('ContentFailure', { extraContent: <div>Existing content</div> }));
  await act(async () => {
    module.reject(new Error('Section unavailable'));
    await module.promise.catch(() => undefined);
  });
  expect(screen.getByText('Existing content')).toBeTruthy();
  expect(screen.getAllByRole('button', { expanded: true })[0]).toBeTruthy();
  expect(screen.queryByTestId('lazy-panel-error')).toBeNull();
  expect(errors.mock.calls.filter(call => String(call[0]).startsWith('[LazyPanelBoundary]'))).toHaveLength(1);
});

it('places registered content after fields and carries a runtime node without a write path', async () => {
  const module = deferredModule();
  const type = 'ContentPosition';
  const node = new Object3D();
  let received: SectionContentProps | undefined;
  unregister.push(sectionContentRegistry.register(type, module.load));
  render(section(type, { nodePath: '', node, readOnlyLive: true }));
  await act(async () => {
    module.resolve({ default: props => { received = props; return <div>Positioned content</div>; } });
    await module.promise;
  });
  const content = screen.getByText('Positioned content');
  const field = screen.getByText('Field');
  expect(content.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  expect(received?.node).toBe(node);
  expect(received?.nodePath).toBe('');
  expect(received?.readOnly).toBe(true);
  expect(received?.onFieldEdit).toBeUndefined();
  expect(module.load).toHaveBeenCalledOnce();
});

it('refreshes an already mounted section on late activation and removes its content on unregister', async () => {
  const module = deferredModule();
  render(section('ContentLate'));
  let off!: () => void;
  act(() => { off = sectionContentRegistry.register('ContentLate', module.load); });
  unregister.push(off);
  await act(async () => {
    module.resolve({ default: () => <div>Late content</div> });
    await module.promise;
  });
  expect(screen.getByText('Late content')).toBeTruthy();
  act(off);
  expect(screen.queryByText('Late content')).toBeNull();
});
