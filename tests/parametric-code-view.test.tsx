// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { userEvent } from 'vitest/browser';
import { Group } from 'three';
import { ParametricCodeView } from '../src/core/hmi/rv-parametric-code-view';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import '../src/core/hmi/rv-parametric-values-field';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import type { RVViewer } from '../src/core/rv-viewer';

const CODE = 'function generate() {\r\n  return { blueprint: { version: 1, parts: [], ops: [] } };\r\n}\r\n// <script> & Unicode: \u00e9';
const HASH = '0123456789abcdef'.repeat(4);
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const disclosure = () => screen.getByRole('button', { name: /Rule code/ });
const region = () => screen.getByRole('region', { name: 'Family rule code (read-only)' });

afterEach(() => {
  cleanup(); setActiveAssetContext(null); vi.restoreAllMocks();
  if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
  else delete (navigator as unknown as { clipboard?: unknown }).clipboard;
});

describe('parametric rule code view (plan-2362 9.7)', () => {
  it('starts collapsed, shows line count/read-only but no hash, and uses native keyboard activation exactly once', async () => {
    render(<ParametricCodeView code={CODE} />);
    const button = disclosure();
    // The shared Inspector disclosure is a focusable role="button" (startup-reachable, left untouched).
    expect(button.getAttribute('role') ?? button.tagName.toLowerCase()).toBe('button');
    expect(button.tabIndex).toBe(0);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(button.textContent).not.toMatch(/[a-f\d]{8}/i);
    expect(button.textContent).toContain('4 lines');
    expect(button.textContent).toContain('read-only');
    expect(screen.queryByRole('region')).toBeNull();
    button.focus();
    await userEvent.keyboard('{Enter}');
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(region().querySelector('code')?.textContent).toBe(CODE.replace(/\r\n/g, '\n'));
    expect(region().querySelector('[aria-hidden="true"]')?.textContent).toBe('1\n2\n3\n4');
    await userEvent.keyboard('{Escape}'); // Like the existing Inspector disclosure: no action.
    expect(button.getAttribute('aria-expanded')).toBe('true');
    await userEvent.keyboard(' ');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('region')).toBeNull();
    expect(document.activeElement).toBe(button);
    await userEvent.keyboard(' ');
    expect(button.getAttribute('aria-expanded')).toBe('true');
  });

  it('has a sane Tab order, copies the exact original source, and announces success', async () => {
    let finish!: () => void;
    const clipboard = new Promise<void>(resolve => { finish = resolve; });
    const writeText = vi.fn((_text: string) => clipboard);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    render(<><ParametricCodeView code={CODE} /><button>Next control</button></>);
    disclosure().focus();
    await userEvent.keyboard('{Enter}{Tab}');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Copy' }));
    await userEvent.keyboard('{Enter}');
    expect(writeText).toHaveBeenCalledExactlyOnceWith(CODE);
    // The controlled clipboard settlement commits the success announcement inside act.
    await act(async () => { finish(); await clipboard; });
    expect(screen.getByRole('status').textContent).toBe('Code copied.');
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(region());
    expect(region().tabIndex).toBe(0);
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Next control' }));
    delete (navigator as unknown as { clipboard?: unknown }).clipboard;
  });

  it.each(['missing', 'denied'] as const)('announces clipboard failure when %s', async failure => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    let deny!: () => void;
    const clipboard = new Promise<void>((_resolve, reject) => { deny = () => reject(new Error('denied')); });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: failure === 'missing' ? undefined : {
      writeText: vi.fn(() => clipboard),
    } });
    try {
      render(<ParametricCodeView code={CODE} />);
      fireEvent.click(disclosure());
      // The missing API or controlled clipboard rejection commits the failure inside act.
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
        if (failure === 'denied') { deny(); await clipboard.catch(() => undefined); }
      });
      expect(screen.getByRole('status').textContent).toContain('Could not copy code');
    } finally {
      if (original) Object.defineProperty(navigator, 'clipboard', original);
      else delete (navigator as unknown as { clipboard?: unknown }).clipboard;
    }
  });

  it.each(['// long line\n' + 'x'.repeat(205 * 1024), ('// \u20ac\n').repeat(30000)])(
    'bounds large source without losing the full clipboard payload', async code => {
      const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      let finish!: () => void;
      const clipboard = new Promise<void>(resolve => { finish = resolve; });
      const writeText = vi.fn((_text: string) => clipboard);
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
      try {
        render(<div style={{ width: 320 }}><ParametricCodeView code={code} /></div>);
        fireEvent.click(disclosure());
        expect(screen.getByText('truncated in view (full code stored)')).toBeTruthy();
        const shown = region().querySelector('code')!.textContent!;
        expect(shown.length).toBeLessThanOrEqual(8192);
        expect(shown.split('\n').length).toBeLessThanOrEqual(200);
        expect(code.startsWith(shown)).toBe(true);
        expect(region().getBoundingClientRect().height).toBeLessThanOrEqual(337);
        expect(region().getBoundingClientRect().width).toBeLessThanOrEqual(320);
        expect(getComputedStyle(region()).overflow).toBe('auto');
        fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
        // The controlled clipboard settlement joins the copy handler and its React commit.
        await act(async () => { finish(); await clipboard; });
        expect(writeText).toHaveBeenCalledExactlyOnceWith(code);
      } finally {
        if (original) Object.defineProperty(navigator, 'clipboard', original);
        else delete (navigator as unknown as { clipboard?: unknown }).clipboard;
      }
    });

  it('bounds line-heavy source below the byte limit as well', () => {
    render(<ParametricCodeView code={'x\n'.repeat(2000)} />);
    fireEvent.click(disclosure());
    expect(region().querySelector('code')!.textContent!.split('\n')).toHaveLength(1000);
    expect(screen.getByText('truncated in view (full code stored)')).toBeTruthy();
  });

  it.each([undefined, ''])('adds nothing for legacy families without code (%s)', code => {
    const { container } = render(<ParametricCodeView code={code} />);
    expect(container.childElementCount).toBe(0);
  });

  it('shows the view once in the Inspector; keyboard typing cannot change the model, ops or history', async () => {
    const node = new Group(); node.name = 'Family';
    const component = { ApiVersion: 1, Code: CODE, CodeHash: HASH, Params: [], Values: {} };
    node.userData.realvirtual = { ParametricComponent: component };
    setNodeId(node, 'code-view-family');
    const registry = new NodeRegistry(); registry.registerNode('Family', node); registry.registerNodeId(node);
    const viewer = { currentModelRoot: node, registry, signalStore: null, runtime: null, simTime: 0,
      on: () => () => {}, getPlugin: () => undefined, modes: { activeMode: 'editor' },
    } as unknown as RVViewer;
    const doc = scratchAssetDocument(viewer); setActiveAssetContext({ viewer, doc });
    const execute = vi.spyOn(commandRegistry, 'execute');
    const onFieldEdit = vi.fn();
    try {
      render(<div style={{ width: 320 }}><ComponentSection nodePath="Family" componentType="ParametricComponent" data={component}
        viewer={viewer} signalStore={null} overriddenFields={new Set()} consumedOnly={false}
        onFieldEdit={onFieldEdit} onFieldReset={vi.fn()} onResetComponent={vi.fn()} /></div>);
      // The lazy field/editor imports settle inside act, committing the rule-code disclosure.
      await act(async () => {
        await import('../src/core/hmi/rv-parametric-values-editor');
        await import('../src/core/hmi/rv-parametric-params-editor');
      });
      expect(screen.getByRole('button', { name: /Rule code/ })).toBeTruthy();
      expect(screen.getAllByRole('button', { name: /Rule code/ })).toHaveLength(1);
      expect(screen.queryByText(CODE)).toBeNull();
      const before = { model: JSON.stringify(node.userData), ops: doc.toDraft().ops, snapshot: doc.getSnapshot(), dirty: doc.dirty };
      fireEvent.click(disclosure());
      const source = region(); source.focus();
      expect(source.querySelector('input, textarea, [contenteditable]')).toBeNull();
      expect(source.isContentEditable).toBe(false);
      const text = source.textContent;
      await userEvent.keyboard('overwrite{Enter}{Space}{Backspace}{Delete}');
      expect(source.textContent).toBe(text);
      expect(node.userData.realvirtual.ParametricComponent.Code).toBe(CODE);
      expect(JSON.stringify(node.userData)).toBe(before.model);
      expect(doc.toDraft().ops).toEqual(before.ops);
      expect(doc.getSnapshot()).toEqual(before.snapshot);
      expect(doc.dirty).toBe(before.dirty);
      expect(execute).not.toHaveBeenCalled();
      expect(onFieldEdit).not.toHaveBeenCalled();
    } finally { cleanup(); setActiveAssetContext(null); doc.dispose(); }
  });
});
