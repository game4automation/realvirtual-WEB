// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useState } from 'react';
import { Group } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { loadSchemaFromSpec, registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { BudgetResolver, type BlockageBudget } from '../src/core/diagnostics/rv-blockage-budget';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import { ruleRefusalFor } from '../src/core/hmi/rv-inspector-rules';
import { makeEffectiveReader } from '../src/core/hmi/rv-field-visibility';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import '../src/core/hmi/rv-blockage-budget-field-renderer';
// Load the production resolver registration, as the lazy editor does when mounted.
import '../src/core/hmi/rv-blockage-budget-field-editor';

beforeEach(async () => {
  localStorage.clear();
  registerComponentSchema('BlockageBudget', loadSchemaFromSpec('BlockageBudget'));
  await ensureUiMeta();
});
afterEach(cleanup);

function fixture(own: Record<string, unknown>, parent: Record<string, unknown> = {}, defaults: Partial<BlockageBudget> = {}) {
  const root = new Group(); root.name = 'Cell';
  const node = new Group(); node.name = 'Part'; root.add(node);
  root.userData.realvirtual = { BlockageBudget: parent };
  node.userData.realvirtual = { BlockageBudget: own };
  const registry = new NodeRegistry(); registry.registerNode('Cell', root); registry.registerNode('Cell/Part', node);
  const resolver = new BudgetResolver({ defaults });
  const viewer = { registry, blockageBudgets: resolver, currentModelRoot: root, signalStore: null,
    runtime: { state: 'detached' }, simTime: 0, getPlugin: () => undefined, on: () => () => {} } as unknown as RVViewer;
  const commit = vi.fn();
  function Inspector() {
    const [data, setData] = useState(own);
    return <ComponentSection nodePath="Cell/Part" componentType="BlockageBudget" data={data}
      consumedOnly overriddenFields={new Set()} viewer={viewer} signalStore={null}
      onFieldEdit={(field, value) => {
        commit(field, value);
        const next = { ...data, [field]: value };
        node.userData.realvirtual.BlockageBudget = next; setData(next);
      }} onFieldReset={vi.fn()} onResetComponent={vi.fn()} />;
  }
  return { ...render(<Inspector />), commit, resolver, node, at: { nodePath: 'Cell/Part', viewer } };
}

async function enter(label: string, draft: string) {
  await waitFor(() => expect(document.querySelector('[data-rules-ready]')).not.toBeNull());
  const input = await screen.findByRole('textbox', { name: label });
  fireEvent.change(input, { target: { value: draft } });
  fireEvent.keyDown(input, { key: 'Enter' });
  return input;
}

describe('BlockageBudget inherited candidate rules (9.2d)', () => {
  it.each(['parent', 'document'] as const)('rejects Max Wait 200 against the inherited %s value 120', async source => {
    const f = fixture({ MaxWaitSec: null, MaxIdleSec: null }, source === 'parent' ? { MaxIdleSec: 120 } : {},
      source === 'document' ? { MaxIdleSec: 120 } : {});
    await enter('Max Wait', '200');
    expect(screen.getByRole('alert').textContent).toBe('Max Wait must not exceed Max Idle.');
    expect(f.commit).not.toHaveBeenCalled();
    await enter('Max Wait', '100');
    expect(f.commit).toHaveBeenLastCalledWith('MaxWaitSec', 100);
  });

  it('replaces own 300 with null before resolving the parent 120 and leaves the node untouched on refusal', async () => {
    const own = { MaxWaitSec: 200, MaxIdleSec: 300 };
    const f = fixture(own, { MaxIdleSec: 120 });
    const read = makeEffectiveReader('BlockageBudget', { ...own, MaxIdleSec: null }, f.at);
    expect(read('MaxIdleSec')).toBe(120);
    expect(ruleRefusalFor('BlockageBudget_2', 'MaxIdleSec', null, own, f.at))
      .toBe('Max Idle must be at least Max Wait.');
    await enter('Max Idle', '');
    expect(screen.getByRole('alert').textContent).toBe('Max Idle must be at least Max Wait.');
    expect(f.node.userData.realvirtual.BlockageBudget).toEqual(own);
    expect(f.commit).not.toHaveBeenCalled();
  });

  it('uses document defaults after an explicit null instead of the replaced own value', async () => {
    const f = fixture({ MaxWaitSec: 200, MaxIdleSec: 300 }, {}, { MaxIdleSec: 120 });
    await enter('Max Idle', '');
    expect(screen.getByRole('alert').textContent).toBe('Max Idle must be at least Max Wait.');
    expect(f.commit).not.toHaveBeenCalled();
  });

  it('honors a document-specific default instead of the built-in 120 seconds', async () => {
    const f = fixture({ MaxWaitSec: 60, MaxIdleSec: null }, {}, { MaxIdleSec: 240 });
    await enter('Max Wait', '200');
    expect(f.commit).toHaveBeenLastCalledWith('MaxWaitSec', 200);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(ruleRefusalFor('BlockageBudget', 'MaxWaitSec', 200, { MaxIdleSec: null }, f.at)).toBeNull();
  });

  it('accepts clearing to inheritance when the effective rule is satisfied', async () => {
    const f = fixture({ MaxWaitSec: 100, MaxIdleSec: 300 }, { MaxIdleSec: 120 });
    await enter('Max Idle', '');
    expect(f.commit).toHaveBeenLastCalledWith('MaxIdleSec', null);
    await waitFor(() => expect(f.resolver.resolve(f.node).MaxIdleSec).toBe(120));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  // Frozen legacy expectation table: these are the two cross-field messages and the
  // independent numeric limits from the renderer, before declarative rules were added.
  it.each([
    ['Max Wait', 'MaxWaitSec', '200', 'Max Wait must not exceed Max Idle.'],
    ['Max Wait', 'MaxWaitSec', '120', null],
    ['Max Idle', 'MaxIdleSec', '50', 'Max Idle must be at least Max Wait.'],
    ['Max Idle', 'MaxIdleSec', '60', null],
    ['Max Wait', 'MaxWaitSec', '0', 'The budget must be greater than 0 s.'],
    ['Max Wait', 'MaxWaitSec', '-1', 'The budget must be greater than 0 s.'],
    ['Warmup', 'WarmupSec', '-1', 'Warmup must be at least 0 s.'],
    ['Warmup', 'WarmupSec', '0', null],
    ['Max Wait', 'MaxWaitSec', 'Infinity', 'Enter a finite number.'],
  ])('retains legacy validation for %s = %s', async (label, field, draft, expected) => {
    const own = { MaxWaitSec: 60, MaxIdleSec: 120, WarmupSec: 30 };
    const f = fixture(own);
    await enter(label!, draft!);
    if (expected) {
      expect(screen.getByRole('alert').textContent).toBe(expected);
      expect(f.commit).not.toHaveBeenCalled();
    } else {
      expect(screen.queryByRole('alert')).toBeNull();
      // An unchanged authored value may still be committed by the legacy editor.
      expect(f.commit).toHaveBeenLastCalledWith(field, Number(draft));
    }
    if (Number.isFinite(Number(draft)) && Number(draft) > 0 && field !== 'WarmupSec') {
      expect(ruleRefusalFor('BlockageBudget', field!, Number(draft), own, f.at)).toBe(expected);
    }
  });
});
