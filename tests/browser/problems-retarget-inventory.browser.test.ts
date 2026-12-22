// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { RVViewer } from '../../src/core/rv-viewer';
import { RVViewerProvider } from '../../src/hooks/use-viewer';
import { ProblemsPanel, setProblemsPanelOpen } from '../../src/core/hmi/ProblemsPanel';
import { getProblems, reportProblem, resetProblemsForTests, setProblemsDocument, clearOverrideOrphanedProblems } from '../../src/core/hmi/problems-store';
import { replaceRetargetProblems } from '../../src/core/hmi/reference-retarget-problems';
import { inventoryRetargetReferences } from '../../src/core/engine/rv-retarget-inventory';
import { retargetFixture } from '../helpers/retarget-fixture';
import { commandRegistry } from '../../src/core/hmi/rv-command-registry';
import { McpCommandTools, setCommandStepHooks } from '../../src/plugins/mcp-bridge/rv-mcp-command-tools';

afterEach(() => { cleanup(); resetProblemsForTests(); setProblemsDocument(null); setProblemsPanelOpen(false, false); });

describe('Problems retarget inventory on demand', () => {
  it('opening and refreshing the panel replaces grouped findings, and a document switch retires them', async () => {
    const f = retargetFixture({ placements: 1 });
    const viewer = { registry: f.registry, whenSceneReady: async () => {} } as unknown as RVViewer;
    setProblemsDocument('retarget-scene');
    reportProblem({ id: 'existing', code: 'reference-unresolved', severity: 'warning', title: 'Unresolved reference', detail: 'RobotIK' });
    setProblemsPanelOpen(false, false);
    render(createElement(RVViewerProvider, { value: viewer }, createElement(ProblemsPanel)));
    expect(getProblems().filter(p => p.code === 'reference-retarget')).toHaveLength(0);
    await act(async () => { setProblemsPanelOpen(true, false); });
    await screen.findByText('2 values point to a node that no longer exists in Scene/Placement1');
    expect(screen.queryByTestId('problem-action')).toBeNull();
    delete f.path.userData.realvirtual.IKPath.RobotIK;
    await act(async () => { fireEvent.click(screen.getByText('Refresh')); });
    await screen.findByText('1 values point to a node that no longer exists in Scene/Placement1');
    await act(async () => { setProblemsDocument('next-scene'); viewer.registry = null; });
    await vi.waitFor(() => expect(getProblems().filter(p => p.code === 'reference-retarget')).toEqual([]));
    expect(getProblems().some(p => p.code === 'reference-unresolved')).toBe(true);
  });

  it('replaces metadata and removes every stale group even when the replacement is empty', () => {
    const f = retargetFixture({ placements: 1 });
    const groups = inventoryRetargetReferences(f.registry);
    replaceRetargetProblems('scene', groups);
    const first = getProblems()[0];
    const next = structuredClone(groups);
    next[0].sites[0].trail.push('changed');
    replaceRetargetProblems('scene', next);
    expect(getProblems()[0]).not.toBe(first);
    expect(getProblems()[0].retarget?.sites[0].trail).toContain('changed');
    replaceRetargetProblems('scene', groups);
    const snapshot = getProblems()[0];
    f.path.userData.realvirtual.IKPath.RobotIK.componentType = 'Changed';
    replaceRetargetProblems('scene', inventoryRetargetReferences(f.registry));
    expect(getProblems()[0]).not.toBe(snapshot);
    replaceRetargetProblems('scene', []);
    expect(getProblems()).toEqual([]);
    replaceRetargetProblems('scene', groups);
    clearOverrideOrphanedProblems();
    expect(getProblems()).toEqual([]);
  });

  it('cold MCP discovery exposes the read query without opening Problems', async () => {
    const { McpBridgePlugin } = await import('../../src/plugins/mcp-bridge-plugin');
    const bridge = new McpBridgePlugin() as unknown as {
      _aiEnabled: boolean; _emitChanged(): void; _sendDiscover(): void;
      _ws: { readyState: number; send(raw: string): void };
    };
    const frames: { type: string }[] = [];
    bridge._aiEnabled = true;
    bridge._emitChanged = () => {};
    bridge._ws = { readyState: WebSocket.OPEN, send: raw => frames.push(JSON.parse(raw)) };
    setProblemsPanelOpen(false, false);
    try {
      bridge._sendDiscover();
      expect(frames.some(frame => frame.type === 'discover')).toBe(true);
      const tools = new McpCommandTools(() => undefined);
      const catalogue = JSON.parse(await tools.webCommands('reference.retargetCandidates'));
      expect(catalogue.commands).toMatchObject([{ id: 'reference.retargetCandidates', door: 'web_query', readOnly: true }]);
      expect(commandRegistry.get('reference.retargetCandidates')?.eagerImpl).toBeUndefined();
    } finally {
      setCommandStepHooks(null);
    }
  });
});
