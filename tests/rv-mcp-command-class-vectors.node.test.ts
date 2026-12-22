// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { robotStopDescriptor, robotSelectFirstProblemDescriptor, robotQuickDescriptors } from '../src/core/hmi/robot-command-descriptors';
import { movableDescriptors } from '../src/core/hmi/movable-command-descriptors';
import { robotPathCommandDescriptors } from '../src/core/hmi/robot-path-command-descriptors';

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { callClassOf, commandClassOf, commandIdsOfCall, type McpToolClass } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { ensureTestScopeCommandsRegistered } from '../src/core/testing/test-scope-command-descriptors';
import { ensureTestFaultCommandsRegistered } from '../src/core/testing/test-fault-commands';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';
import { ensureImportOpenCommandRegistered } from '../src/core/import/rv-import-open-command';
import { ensureLibrarySelectorCommandsRegistered } from '../src/core/hmi/library-selector-command-descriptors';
import { ensureShareCommandsRegistered } from '../src/core/share/share-commands';
import { ensureConnectionCommandsRegistered } from '../src/core/hmi/connection-commands';
import { ensureConnectCommandsRegistered } from '../src/core/hmi/connect-commands';
import { ensureC4CommandsRegistered } from '../src/core/hmi/c4-command-descriptors';
import { createEditorCommandDescriptors } from '../src/core/hmi/editor-command-descriptors';
import { createMechanismCommandDescriptors } from '../src/core/hmi/mechanism-command-descriptors';
import { createQueryCommandDescriptors } from '../src/core/hmi/query-commands';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';
import { createThumbnailCommandDescriptors } from '../src/core/thumbnails/rv-thumbnail-regenerate-commands';
import { ensureMeshExportCommandsRegistered } from '../src/core/hmi/commands/mesh-export-commands';

const vectors = JSON.parse(readFileSync(resolve(__dirname, 'fixtures/command-class-vectors.json'), 'utf8')) as Array<{
  name: string; tool: string; arguments: unknown; ids: string[] | null; class?: McpToolClass;
}>;

describe('plan-2007 shared command class vectors', () => {
  it.each(vectors)('$name', (v) => {
    expect(commandIdsOfCall(v.tool, v.arguments)).toEqual(v.ids);
  });
});

describe('plan-2007 call classes', () => {
  it('classifies editor test runs and dialog openers directly, wrapped and in batches', () => {
    const registry = new CommandRegistry();
    ensureImportOpenCommandRegistered(registry);
    ensureLibrarySelectorCommandsRegistered(registry);
    for (const d of createEditorCommandDescriptors({ available: false, load: async () => ({ impls: {} }) })) registry.register(d);
    const classify = (id: string) => { const d = registry.get(id); return d && commandClassOf(d); };
    for (const id of ['editor.testRun.start', 'editor.testRun.stop', 'import.open', 'librarySelector.open']) {
      const expected = id.endsWith('.open') ? 'edit' : 'sim';
      expect(classify(id)).toBe(expected);
      const cases = vectors.filter(v => v.ids?.includes(id));
      expect(cases).toHaveLength(3);
      for (const v of cases) expect(callClassOf(v.tool, v.arguments, classify, () => undefined, 'file'), v.name).toBe(expected);
    }
  });
  it('classifies the point solution query as read through both generic doors', () => {
    const descriptor = robotQuickDescriptors().find(d => d.id === 'ik.target.solutions')!;
    const classify = (id: string) => id === descriptor.id ? commandClassOf(descriptor) : undefined;
    expect(descriptor).toMatchObject({ readOnly: true, macro: false, toolClass: 'read' });
    expect(callClassOf('web_query', { command: descriptor.id }, classify, () => undefined, 'file')).toBe('read');
    expect(callClassOf('web_execute', { command: descriptor.id }, classify, () => undefined, 'file')).toBe('read');
  });
  it.each(['ik.robot.toggleRotation', 'ik.target.toggleParameters', 'ik.target.toggleSolutions'])('classifies the UI toggle %s through the generic execute door without recording a macro', id => {
    const descriptor = robotQuickDescriptors().find(d => d.id === id)!;
    const classify = (id: string) => id === descriptor.id ? commandClassOf(descriptor) : undefined;
    const step = { command: descriptor.id, args: { on: true } };
    expect(descriptor.macro).toBe(false); expect(descriptor.undoLabel).toBeUndefined();
    expect(callClassOf('web_execute', step, classify, () => undefined, 'file')).toBe('edit');
    expect(callClassOf('web_batch', { steps: [step] }, classify, () => undefined, 'file')).toBe('edit');
  });

  it('classifies mesh export as file directly, wrapped and in a batch like CONNECT', () => {
    const registry = new CommandRegistry(); ensureMeshExportCommandsRegistered(registry);
    const classify = (id: string) => { const descriptor = registry.get(id); return descriptor && commandClassOf(descriptor); };
    const cases = vectors.filter(v => v.ids?.includes('export.mesh'));
    expect(cases).toHaveLength(3);
    for (const vector of cases) expect(callClassOf(vector.tool, vector.arguments, classify, () => undefined, 'edit'), vector.name).toBe('file');
  });
  it('classifies Jog configuration query, preview and switch through the generated CONNECT vectors', () => {
    const registry = new CommandRegistry(); for (const d of robotQuickDescriptors()) registry.register(d);
    const ids = ['ik.robot.configurations', 'ik.robot.previewConfiguration', 'ik.robot.switchConfiguration'];
    const classify = (id: string) => { const d = registry.get(id); return d && commandClassOf(d); };
    const cases = vectors.filter(v => v.ids?.some(id => ids.includes(id)));
    expect(cases).toHaveLength(7);
    for (const v of cases) expect(callClassOf(v.tool, v.arguments, classify, () => undefined, 'edit'), v.name).toBe(v.class);
  });
  it('classifies movable moves, resets, wrapped input and batches as sim', () => {
    const registry = new CommandRegistry(); for (const descriptor of movableDescriptors()) registry.register(descriptor);
    const classify = (id: string) => { const descriptor = registry.get(id); return descriptor && commandClassOf(descriptor); };
    const movable = vectors.filter(v => v.ids?.some(id => id.startsWith('movable.')));
    expect(movable).toHaveLength(6);
    for (const vector of movable) expect(callClassOf(vector.tool, vector.arguments, classify, () => undefined, 'edit'), vector.name).toBe('sim');
  });
  it.each([['ik.target.setPlcName', 'edit'], ['ik.target.openStBinding', 'read']] as const)('classifies %s as %s from the public descriptor and CONNECT vector', (id, expected) => {
    const descriptor = robotPathCommandDescriptors().find(d => d.id === id)!;
    expect(descriptor).toMatchObject({ readOnly: expected === 'read', macro: expected === 'edit' });
    expect(commandClassOf(descriptor)).toBe(expected);
    const vector = vectors.find(v => v.ids?.includes(descriptor.id))!;
    expect(vector.class).toBe(expected);
    expect(callClassOf(vector.tool, vector.arguments, id => id === descriptor.id ? commandClassOf(descriptor) : undefined, () => undefined, 'file')).toBe(expected);
  });
  it('classifies Jog on/off, wrapped requests and batches as sim like CONNECT', () => {
    const registry = new CommandRegistry(); for (const d of robotQuickDescriptors()) registry.register(d);
    const classify = (id: string) => { const d = registry.get(id); return d && commandClassOf(d); };
    const jog = vectors.filter(v => v.ids?.includes('ik.robot.jog'));
    expect(jog).toHaveLength(4);
    for (const v of jog) expect(callClassOf(v.tool, v.arguments, classify, () => undefined, 'edit'), v.name).toBe('sim');
  });
  it('classifies the same robot vectors as CONNECT, including wrapped calls and mixed batches', () => {
    const registry = new CommandRegistry();
    registry.register(robotStopDescriptor()); registry.register(robotSelectFirstProblemDescriptor());
    const classify = (id: string) => { const descriptor = registry.get(id); return descriptor && commandClassOf(descriptor); };
    const robotVectors = vectors.filter(vector => vector.ids?.some(id => id === 'ik.robot.stop' || id === 'ik.path.selectFirstProblem'));
    expect(robotVectors).toHaveLength(7);
    for (const vector of robotVectors) {
      expect(callClassOf(vector.tool, vector.arguments, classify, () => undefined, 'edit'), vector.name).toBe(vector.class);
    }
  });
  it('classifies teach and goTo using the same shared CONNECT vectors', () => {
    const registry = new CommandRegistry(); for (const d of robotQuickDescriptors()) registry.register(d);
    const classify = (id: string) => { const d = registry.get(id); return d && commandClassOf(d); };
    const quick = vectors.filter(v => v.ids?.some(id => id === 'ik.robot.teach' || id === 'ik.robot.goTo'));
    expect(quick).toHaveLength(4);
    for (const v of quick) expect(callClassOf(v.tool, v.arguments, classify, () => undefined, 'edit'), v.name).toBe(v.class);
  });
  it('classifies named TCP selection as simulation through both MCP doors', async () => {
    const { createIkCommandDescriptors } = await import('../src/plugins/mcp-bridge/rv-mcp-robot-tools');
    const registry = new CommandRegistry();
    for (const descriptor of createIkCommandDescriptors()) registry.register(descriptor);
    const classify = (id: string) => { const d = registry.get(id); return d && commandClassOf(d); };
    const step = { command: 'ik.robot.selectTcp', args: { path: 'Robot', tcp: 'Schrauber' } };
    expect(classify(step.command)).toBe('sim');
    expect(callClassOf('web_execute', step, classify, () => undefined, 'edit')).toBe('sim');
    expect(callClassOf('web_batch', { steps: [step] }, classify, () => undefined, 'edit')).toBe('sim');
  });
  it('classifies robot Stop as sim directly and through execute/batch', () => {
    const descriptor = robotStopDescriptor();
    const classify = (id: string) => id === descriptor.id ? commandClassOf(descriptor) : undefined;
    const step = { command: 'ik.robot.stop', args: { robotPath: 'Robot' } };
    const read = robotSelectFirstProblemDescriptor();
    expect(commandClassOf(read)).toBe('read');
    expect(classify(step.command)).toBe('sim');
    expect(callClassOf('web_execute', step, classify, () => undefined, 'edit')).toBe('sim');
    expect(callClassOf('web_batch', { steps: [step] }, classify, () => undefined, 'edit')).toBe('sim');
  });
  it('classifies NVL export read directly and wrapped, and export plus import as destructive', () => {
    const registry = new CommandRegistry(); ensureConnectCommandsRegistered(registry);
    const classify = (id: string) => { const d = registry.get(id); return d && commandClassOf(d); };
    expect(classify('connect.nvlExport')).toBe('read');
    expect(classify('connect.nvlImport')).toBe('destructive');
    for (const v of vectors.filter(v => v.ids?.includes('connect.nvlExport'))) {
      expect(callClassOf(v.tool, v.arguments, classify, () => undefined, 'edit'), v.name).toBe(v.ids!.includes('connect.nvlImport') ? 'destructive' : 'read');
    }
  });
  it('classifies test scopes and faults as sim directly and in a batch, keeping test reads read', () => {
    const registry = new CommandRegistry(); ensureTestScopeCommandsRegistered(registry);
    ensureTestFaultCommandsRegistered(registry);
    const classify = (id: string) => { const d = registry.get(id); return d && commandClassOf(d); };
    for (const id of ['test.scope.begin', 'test.scope.end', 'test.fault.set', 'test.fault.clear']) {
      expect(classify(id), id).toBe('sim');
      expect(callClassOf('web_execute', { command: id, args: {} }, classify, () => undefined, 'edit'), id).toBe('sim');
    }
    const begin = { command: 'test.scope.begin', args: {} };
    const end = { command: 'test.scope.end', args: { token: 'scope-token' } };
    const set = { command: 'test.fault.set', args: { target: 'S', type: 'StuckTrue' } };
    const clear = { command: 'test.fault.clear', args: { target: 'S' } };
    expect(callClassOf('web_execute', begin, classify, () => undefined, 'edit')).toBe('sim');
    expect(callClassOf('web_batch', { steps: [begin, end] }, classify, () => undefined, 'edit')).toBe('sim');
    expect(callClassOf('web_batch', { steps: [begin, set, clear, end] }, classify, () => undefined, 'edit')).toBe('sim');
    expect(commandClassOf({ id: 'test.list', readOnly: true })).toBe('read');
  });
  it('classifies blueprint draft/accept as edits and the report query as read', () => {
    const options = { available: true, load: async () => ({ impls: {} }) };
    const descriptors = [...createEditorCommandDescriptors(options), ...createMechanismCommandDescriptors(options)];
    const classes = new Map(descriptors.map(d => [d.id, commandClassOf(d)]));
    const classify = (id: string) => classes.get(id);
    for (const id of ['editor.parametricDraft', 'editor.parametricAccept']) {
      expect(classify(id)).toBe('edit');
      expect(callClassOf('web_execute', { command: id }, classify, () => undefined, 'file')).toBe('edit');
    }
    expect(classify('parametric.draftReport')).toBe('read');
    expect(callClassOf('web_query', { command: 'parametric.draftReport' }, classify, () => undefined, 'file')).toBe('read');
  });
  it('classifies the shared CODESYS vectors from the open descriptors', () => {
    const registry = new CommandRegistry(); ensureC4CommandsRegistered(registry);
    const classify = (id: string) => { const d = registry.get(id); return d && commandClassOf(d); };
    for (const vector of vectors.filter(v => v.ids?.some(id => id.startsWith('c4.')))) {
      const expected = vector.ids!.includes('c4.load') ? 'destructive' : classify(vector.ids![0]);
      expect(callClassOf(vector.tool, vector.arguments, classify, () => undefined, 'edit'), vector.name).toBe(expected);
    }
  });
  it.each(createThumbnailCommandDescriptors())('classifies $id as file directly, wrapped and batched', (descriptor) => {
    expect(descriptor.toolClass).toBe('file');
    expect(commandClassOf(descriptor)).toBe('file');
    const classify = (id: string) => id === descriptor.id ? commandClassOf(descriptor) : undefined;
    const step = { command: descriptor.id, args: { projectId: 'p', documentIds: ['d'] } };
    expect(callClassOf('web_execute', step, classify, () => undefined, 'edit')).toBe('file');
    expect(callClassOf('web_execute', { kwargs: JSON.stringify(step) }, classify, () => undefined, 'edit')).toBe('file');
    expect(callClassOf('web_batch', { steps: [step] }, classify, () => undefined, 'edit')).toBe('file');
  });
  it('classifies text writes like float writes directly, wrapped and batched', () => {
    const registry = new CommandRegistry(); ensureSimCommandsRegistered(registry);
    const classify = (id: string) => { const d = registry.get(id); return d && commandClassOf(d); };
    expect(classify('signal.setText')).toBe('signal');
    expect(classify('signal.setText')).toBe(classify('signal.setFloat'));
    const textVectors = vectors.filter(v => v.ids?.includes('signal.setText'));
    expect(textVectors).toHaveLength(3);
    for (const vector of textVectors) {
      expect(callClassOf(vector.tool, vector.arguments, classify, () => undefined, 'edit')).toBe('signal');
    }
  });
  it('classifies write-seat takeover as destructive directly, wrapped and batched', () => {
    const registry = new CommandRegistry(); ensureConnectCommandsRegistered(registry);
    const classify = (id: string) => { const d = registry.get(id); return d && commandClassOf(d); };
    const takeover = { command: 'connect.writeSeatTakeover', args: { projectId: 'p', documentId: 'd' } };
    expect(commandClassOf(registry.get(takeover.command)!)).toBe('destructive');
    for (const args of [takeover, { kwargs: JSON.stringify(takeover) }]) {
      expect(callClassOf('web_execute', args, classify, () => undefined, 'edit')).toBe('destructive');
    }
    expect(callClassOf('web_batch', { steps: [takeover] }, classify, () => undefined, 'edit')).toBe('destructive');
  });
  it('exposes setTag as an editor edit through the generic command door', () => {
    const descriptor = createEditorCommandDescriptors({ available: true, load: async () => ({ impls: {} }) })
      .find((d) => d.id === 'editor.setTag')!;
    expect(descriptor).toMatchObject({ scope: 'editor', macro: true, toolClass: 'edit', argsSchema: { paths: 'string', tag: 'string' } });
    expect(descriptor.mcp).toBeUndefined();
    expect(commandClassOf(descriptor)).toBe('edit');
    const classify = (id: string) => id === descriptor.id ? commandClassOf(descriptor) : undefined;
    const step = { command: descriptor.id, args: { paths: 'Asset/Carrier', tag: 'Carrier' } };
    expect(callClassOf('web_execute', step, classify, () => undefined, 'file')).toBe('edit');
    expect(callClassOf('web_batch', { steps: [step] }, classify, () => undefined, 'file')).toBe('edit');
  });
  it('classifies editor.placeSign as edit and editor.signCatalog as read (plan-2480 R1-10)', () => {
    const editor = createEditorCommandDescriptors({ available: true, load: async () => ({ impls: {} }) });
    const place = editor.find((d) => d.id === 'editor.placeSign')!;
    expect(place).toMatchObject({ scope: 'editor', macro: true, toolClass: 'edit' });
    expect(place.mcp).toBeUndefined();
    const catalog = createQueryCommandDescriptors({ privateAvailable: true }).find((d) => d.id === 'editor.signCatalog')!;
    expect(catalog).toMatchObject({ readOnly: true, scope: 'none' });
    const classes = new Map([[place.id, commandClassOf(place)], [catalog.id, commandClassOf(catalog)]]);
    expect(Object.fromEntries(classes)).toEqual({ 'editor.placeSign': 'edit', 'editor.signCatalog': 'read' });
    const classify = (id: string) => classes.get(id);
    const step = { command: 'editor.placeSign', args: { sign: 'first-aid', parent: 'Asset/Wall' } };
    for (const tool of ['file', 'edit'] as const) {
      expect(callClassOf('web_execute', step, classify, () => undefined, tool)).toBe('edit');
      expect(callClassOf('web_execute', { kwargs: JSON.stringify(step) }, classify, () => undefined, tool)).toBe('edit');
      expect(callClassOf('web_batch', { steps: [step] }, classify, () => undefined, tool)).toBe('edit');
    }
    expect(callClassOf('web_query', { command: 'editor.signCatalog', args: {} }, classify, () => undefined, 'file')).toBe('read');
  });
  it('classifies input reconciliation as signal directly, wrapped and batched', () => {
    const registry = new CommandRegistry(); ensureConnectCommandsRegistered(registry);
    const classify = (id: string) => { const d = registry.get(id); return d && commandClassOf(d); };
    const args = { command: 'connect.interfaceResyncWrites', args: { interfaceId: 'plc' } };
    expect(commandClassOf(registry.get(args.command)!)).toBe('signal');
    expect(callClassOf('web_execute', args, classify, () => undefined, 'edit')).toBe('signal');
    expect(callClassOf('web_execute', { kwargs: JSON.stringify(args) }, classify, () => undefined, 'edit')).toBe('signal');
    expect(callClassOf('web_batch', { steps: [args] }, classify, () => undefined, 'edit')).toBe('signal');
  });
  it('classifies share.open as an edit through direct, wrapped and batch calls', () => {
    const registry = new CommandRegistry(); ensureShareCommandsRegistered(registry);
    const classify = (id: string) => { const descriptor = registry.get(id); return descriptor && commandClassOf(descriptor); };
    const open = { command: 'share.open', args: {} };
    expect(commandClassOf(registry.get('share.open')!)).toBe('edit');
    expect(callClassOf('web_execute', open, classify, () => undefined, 'edit')).toBe('edit');
    expect(callClassOf('web_execute', { kwargs: JSON.stringify(open) }, classify, () => undefined, 'edit')).toBe('edit');
    expect(callClassOf('web_batch', { steps: [open] }, classify, () => undefined, 'edit')).toBe('edit');
  });
  it('classifies connection.add as edit directly, wrapped and in batches', () => {
    const registry = new CommandRegistry(); ensureConnectionCommandsRegistered(registry);
    const descriptor = registry.get('connection.add')!;
    expect(commandClassOf(descriptor)).toBe('edit');
    expect(descriptor.macro).toBe(true);
    expect(descriptor.undoLabel).toBe('Add connection');
    const classify = (id: string) => { const d = registry.get(id); return d && commandClassOf(d); };
    for (const vector of vectors.filter(v => v.ids?.includes('connection.add'))) {
      expect(callClassOf(vector.tool, vector.arguments, classify, () => undefined, 'edit')).toBe('edit');
    }
  });
  it('classifies addressed parametric window opens as UI edits through the generated command class door', () => {
    const registry = new CommandRegistry(); ensureUiPanelCommandsRegistered(registry);
    const descriptor = registry.get('ui.panel.open')!;
    const classOf = (id: string) => { const command = registry.get(id); return command && commandClassOf(command); };
    expect(commandClassOf(descriptor)).toBe('edit');
    expect(descriptor.undoLabel).toBeUndefined(); expect(descriptor.macro).not.toBe(true);
    expect(descriptor.argsSchema).toEqual({ panelId: 'string', target: 'string' });
    const open = { command: 'ui.panel.open', args: { panelId: 'parametric-quick-edit', target: 'placement-a#family' } };
    expect(callClassOf('web_execute', open, classOf, () => undefined, 'edit')).toBe('edit');
    expect(callClassOf('web_execute', { kwargs: JSON.stringify(open) }, classOf, () => undefined, 'edit')).toBe('edit');
    expect(callClassOf('web_batch', { steps: [open] }, classOf, () => undefined, 'edit')).toBe('edit');
  });
  const commands = new Map<string, McpToolClass>([
    ['editor.setField', 'edit'], ['plc.deploy', 'signal'], ['document.delete', 'destructive'],
    ['editor.signalSetBinding', 'signal'], ['inspect', 'read'],
  ]);
  const tools = new Map<string, McpToolClass>([['web_status', 'read']]);
  const classify = (tool: string, args: unknown) => callClassOf(tool, args, (id) => commands.get(id), (name) => tools.get(name), 'file');

  it('uses the strictest command class for mixed batches', () => {
    expect(classify('web_batch', { steps: [{ command: 'editor.setField' }, { command: 'plc.deploy' }] })).toBe('signal');
    expect(classify('web_batch', { steps: JSON.stringify([{ command: 'plc.deploy' }, { command: 'document.delete' }]) })).toBe('destructive');
    expect(classify('web_batch', { steps: [{ command: 'inspect' }] })).toBe('read');
  });

  it('fails closed for malformed arguments and defaults unknown ids to edit', () => {
    expect(classify('web_execute', { kwargs: '{broken' })).toBe('destructive');
    expect(classify('web_batch', { steps: [] })).toBe('destructive');
    expect(classify('web_execute', { command: 'unknown' })).toBe('edit');
    expect(classify('web_batch', { steps: [{ command: 'unknown' }, { command: 'plc.deploy' }] })).toBe('signal');
  });

  it('keeps the signal binding class directly, wrapped and in a batch', () => {
    expect(classify('web_execute', { command: ' editor.signalSetBinding ' })).toBe('signal');
    expect(classify('web_execute', { kwargs: '{"command":"editor.signalSetBinding"}' })).toBe('signal');
    expect(classify('web_batch', { steps: [{ command: 'editor.signalSetBinding' }] })).toBe('signal');
  });

  it('pins query, replay and ordinary tool fallback', () => {
    expect(classify('web_query', null)).toBe('read');
    expect(classify('web_macro_replay', {})).toBe('file');
    expect(classify('web_status', {})).toBe('read');
    expect(classify('web_unknown', {})).toBe('unclassified');
  });
});

describe('CONNECT lifecycle classes', () => {
  it('uses descriptor flags and fails closed for broken arguments', async () => {
    const { ensureConnectCommandsRegistered } = await import('../src/core/hmi/connect-commands');
    const registry = new CommandRegistry(); ensureConnectCommandsRegistered(registry);
    const classify = (id: string) => { const d = registry.get(id); return d && commandClassOf(d); };
    const remove = { command: 'connect.interfaceRemove', args: { document: 'd', interfaceId: 'i' } };
    const reconnect = { command: 'connect.interfaceReconnect', args: { interfaceId: 'i' } };
    expect(callClassOf('web_execute', remove, classify, () => undefined, 'edit')).toBe('destructive');
    expect(callClassOf('web_execute', reconnect, classify, () => undefined, 'edit')).toBe('edit');
    expect(callClassOf('web_batch', { steps: [reconnect, remove] }, classify, () => undefined, 'edit')).toBe('destructive');
    expect(callClassOf('web_execute', { kwargs: '{broken' }, classify, () => undefined, 'edit')).toBe('destructive');
    expect(callClassOf('web_batch', { steps: '{broken' }, classify, () => undefined, 'edit')).toBe('destructive');
    for (const id of [remove.command, reconnect.command]) {
      expect(registry.get(id)!.undoLabel).toBeUndefined(); expect(registry.get(id)!.macro).not.toBe(true);
    }
  });
});

it('trusted source discovery is read through CONNECT classification', () => {
  const d = createQueryCommandDescriptors({ privateAvailable: false }).find(d => d.id === 'codeConsent.trustedSources')!;
  expect(commandClassOf(d)).toBe('read');
  const vector = vectors.find(v => v.ids?.includes(d.id))!;
  expect(vector.class).toBe('read');
  expect(callClassOf(vector.tool, vector.arguments, () => commandClassOf(d), () => undefined, 'file')).toBe('read');
});

it.each(['ik.target.teach', 'ik.target.setInterpolation'])('%s is edit for execute, wrapped arguments and batches', command => {
  const registry = new CommandRegistry(); for (const d of robotPathCommandDescriptors()) registry.register(d);
  const classify = (id: string) => { const descriptor = registry.get(id); return descriptor && commandClassOf(descriptor); };
  const step = { command, args: { targetPath: 'Path/Point' } };
  expect(classify(command)).toBe('edit');
  expect(callClassOf('web_execute', step, classify, () => undefined, 'destructive')).toBe('edit');
  expect(callClassOf('web_execute', { kwargs: JSON.stringify(step) }, classify, () => undefined, 'destructive')).toBe('edit');
  expect(callClassOf('web_batch', { steps: [step] }, classify, () => undefined, 'destructive')).toBe('edit');
});
