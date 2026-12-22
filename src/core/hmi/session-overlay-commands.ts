// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { TERMS_REFUSAL } from './usage-gate';
import { CommandError, commandRegistry, type CommandArgType, type CommandDescriptor, type CommandImpl, type CommandRegistry } from './rv-command-registry';
import type { RVViewer } from '../rv-viewer';
import type { Object3D } from 'three';
import { loadGroupVisibilitySettings, saveGroupVisibilitySettings } from './group-visibility-store';
import { toCollisionRole } from '../engine/rv-collision-role';
import { ensureFeatureIfDeclared } from '../rv-feature-loader';
import { COLLISION_FEATURE } from '../../features/collision.register';
import type { TraceRange } from '../engine/rv-path-trace';
import type { PathTracePlugin } from '../../plugins/path-trace-plugin';
import { isOverlayVisible, setOverlayVisible } from '../overlay-visibility-store';
import { getTraceSettings, setTraceRange, setTraceWindowSec } from '../trace-settings-store';

import { boolArg, stringArg } from './command-arg-validation';
import { createOverlayCommandDescriptor, ensureOverlayCommandRegistered, VIEW_OVERLAY_COMMAND } from './overlay-command';

// Retain the direct implementation export for existing start-layout and command consumers.
export { viewOverlay } from './overlay-command-impl';

interface WatchEntry { path: string; role: string }

export const COLLISION_DERIVED_COMMAND = 'collision.derived';
export const COLLISION_DERIVED_UNAVAILABLE = 'Automatic collision pairs are unavailable';
const derivedImpls = new WeakMap<CommandRegistry, CommandImpl<never, unknown>[]>();

/** The feature attaches in-memory code; the open descriptor never loads Private. */
export function attachCollisionDerivedCommand(impl: CommandImpl<never, unknown>, registry: CommandRegistry = commandRegistry): () => void {
  ensureSessionOverlayCommandsRegistered(registry);
  const entries = derivedImpls.get(registry) ?? [];
  entries.push(impl);
  derivedImpls.set(registry, entries);
  registry.invalidateImpl(COLLISION_DERIVED_COMMAND, impl);
  return () => {
    const index = entries.indexOf(impl);
    if (index < 0) return;
    entries.splice(index, 1);
    registry.invalidateImpl(COLLISION_DERIVED_COMMAND, entries.at(-1));
  };
}

// Session state belongs to the viewer, shared by commands and the retained status tool.
const watches = new WeakMap<RVViewer, Map<Object3D, string>>();
function watchedFor(viewer: RVViewer): Map<Object3D, string> {
  let watched = watches.get(viewer);
  if (!watched) { watched = new Map(); watches.set(viewer, watched); }
  return watched;
}

function parseRange(v: unknown): TraceRange | null {
  const s = String(v).trim().toLowerCase();
  return s === 'window' || s === 'start' ? s : null;
}

function readTraceState(viewer: RVViewer | undefined): Record<string, unknown> {
  const p = viewer?.getPlugin<PathTracePlugin>('path-trace');
  const s = getTraceSettings();
  return {
    blocked: isOverlayVisible('trace-blocked'),
    utilization: isOverlayVisible('trace-utilization'),
    range: s.range, windowSec: s.windowSec,
    simTime: p ? Math.round(p.trace.simTime * 10000) / 10000 : 0,
    kernel: p?.attachedTo ?? null,
  };
}

export const traceState: CommandImpl = {
  enabled: () => true,
  run: ({ viewer }) => readTraceState(viewer),
};

export const groupSetVisible: CommandImpl<{ name: string; visible: boolean }> = {
  enabled: ({ viewer }) => !viewer ? { reason: 'No viewer' } : !viewer.groups ? { reason: 'No group registry (no model loaded)' } : true,
  run: async ({ viewer }, { name, visible }) => {
    const v = viewer;
    if (!v) return { error: 'No viewer' };
    const groups = v.groups;
    if (!groups) return { error: 'No group registry (no model loaded)' };
    const info = groups.get(name);
    if (!info) return { error: `Unknown group "${name}"`, known: groups.getGroupNames() };
    groups.setVisible(name, visible);
    // Exactly what the panel's eye does (GroupsListContent.handleToggle): an
    // active auto-filter isolation is dropped, both isolates are cleared in
    // the store, hidden names are persisted, so the state survives the next
    // model load (editor ↔ HMI). The store write refreshes an open panel.
    if (v.autoFilters?.isIsolateActive) v.autoFilters.showAll();
    v.markShadowsDirty();
    v.markRenderDirty();
    const settings = loadGroupVisibilitySettings();
    saveGroupVisibilitySettings({
      ...settings,
      hiddenGroups: groups.getAll().filter(g => !g.visible).map(g => g.name),
      isolatedGroup: null,
      isolatedAutoFilter: null,
    });
    return { ok: true, name, visible: groups.get(name)?.visible ?? visible, members: info.nodes.length };
  },
};

export const groupSetListed: CommandImpl<{ name: string; listed: boolean }> = {
  enabled: () => true,
  run: async (_ctx, { name, listed }) => {
    const settings = loadGroupVisibilitySettings();
    const excluded = new Set(settings.excludedFromOverlay ?? []);
    const auto = new Set(settings.autoExcludedKinematic ?? []);
    // Either direction is a MANUAL decision: the name leaves the auto-owned
    // set, so a later load neither re-adds nor releases it on its own.
    auto.delete(name);
    if (listed) excluded.delete(name); else excluded.add(name);
    settings.excludedFromOverlay = [...excluded];
    settings.autoExcludedKinematic = [...auto];
    saveGroupVisibilitySettings(settings);
    return { ok: true, name, listed, excluded: settings.excludedFromOverlay };
  },
};

export const traceSet: CommandImpl<{ blocked?: boolean; utilization?: boolean; range?: string; windowSec?: number }> = {
  enabled: () => true,
  run: async ({ viewer }, { blocked, utilization, range, windowSec }) => {
    let r: TraceRange | null = null;
    if (range !== undefined && range !== null && range !== '') {
      r = parseRange(range);
      if (!r) return { error: `Unknown range "${range}" — use window or start` };
    }
    if (windowSec !== undefined && windowSec !== null && !Number.isFinite(Number(windowSec))) {
      return { error: `windowSec must be a number (3600 or 86400), got "${windowSec}"` };
    }
    if (typeof blocked === 'boolean') setOverlayVisible('trace-blocked', blocked);
    if (typeof utilization === 'boolean') setOverlayVisible('trace-utilization', utilization);
    if (r) setTraceRange(r);
    if (windowSec !== undefined && windowSec !== null) setTraceWindowSec(Number(windowSec));
    viewer?.markRenderDirty?.();
    return readTraceState(viewer);
  },
};

export const collisionWatch: CommandImpl<{ assignmentsJson: string }> = {
  enabled: ({ viewer }) => viewer ? true : { reason: 'No viewer' },
  run: async ({ viewer }, { assignmentsJson }) => {
    const v = viewer;
    if (!v) return { error: 'No viewer' };
    let entries: WatchEntry[];
    try {
      entries = JSON.parse(assignmentsJson) as WatchEntry[];
      if (!Array.isArray(entries)) throw new Error('not an array');
    } catch (e) {
      return { error: `assignmentsJson must be a JSON array: ${String(e)}` };
    }
    const registered: { path: string; role: string }[] = [];
    const missing: string[] = [];
    const invalid: string[] = [];
    const found: { node: Object3D; path: string; role: ReturnType<typeof toCollisionRole> }[] = [];
    for (const { path, role } of entries) {
      const r = toCollisionRole(role);
      if (r === 'None') { invalid.push(`${path} (${role})`); continue; }
      const node = v.registry?.getNode(path) ?? null;
      if (!node) { missing.push(path); continue; }
      found.push({ node, path, role: r });
    }
    // plan-781 F21: collision detection is on demand — a watch is a reason to load it.
    if (found.length > 0) await ensureFeatureIfDeclared(v, COLLISION_FEATURE, 'command:collision.watch');
    const m = v.collisionManager;
    if (found.length > 0 && !m) return { error: 'Collision detection is not available in this viewer' };
    for (const { node, path, role } of found) {
      m!.register(node, role);
      watchedFor(v).set(node, role);
      registered.push({ path, role });
    }
    m?.invalidate();
    return {
      registered, missing, invalid,
      note: 'Bodies are rebuilt on the next simulation tick; check web_query("collision.status", {}) while the simulation runs.',
    };
  },
};

export const collisionReset: CommandImpl<{ clearWatch?: boolean }> = {
  enabled: ({ viewer }) => viewer ? true : { reason: 'No viewer' },
  run: async ({ viewer }, { clearWatch }) => {
    const v = viewer;
    if (!v) return { error: 'No viewer' };
    const m = v.collisionManager;
    // plan-781 F21: without the feature nothing was ever checked — nothing to reset.
    if (!m) return { ok: true, removedWatch: 0, remainingWatch: watchedFor(v).size };
    m.reset();
    let removed = 0;
    if (clearWatch) {
      for (const node of watchedFor(v).keys()) { m.unregister(node); removed++; }
      watchedFor(v).clear();
      m.invalidate();
    }
    return { ok: true, removedWatch: removed, remainingWatch: watchedFor(v).size };
  },
};

export const workspaceSetMode: CommandImpl<{ mode: string }> = {
  enabled: ({ viewer }, { mode }) => {
    if (!viewer?.modes) return { reason: 'No viewer' };
    const reason = viewer.modes.refusalReason(mode);
    return reason === null ? true : { reason };
  },
  refusalResult: ({ viewer }, { mode }, reason) => viewer?.modes?.has(mode)
    ? { ok: true, value: { error: reason, mode: viewer.modes.activeMode,
      available: viewer.modes.available().map(m => m.id) } } : undefined,
  run: async ({ viewer }, { mode }) => {
    const modes = viewer?.modes;
    if (!modes) return { error: 'No viewer' };
    if (!modes.has(mode)) {
      return { error: `Unknown mode "${mode}"`, available: modes.available().map(m => m.id) };
    }
    // The open document may restrict its modes (`documents[].modes`): a refusal
    // is an answer with its reason, never a silent no-op.
    const refusal = modes.refusalReason(mode);
    if (refusal !== null) {
      return { error: refusal, mode: modes.activeMode, available: modes.available().map(m => m.id) };
    }
    // LOP #450: leaving the editor with unsaved work must not lose it, and nobody can be
    // asked here. The editor saves its document and the target mode opens THAT document;
    // when it cannot save, the switch is refused with the reason (never a silent discard).
    let savedDocument: Record<string, unknown> | undefined;
    if (modes.activeMode === 'editor' && mode !== 'editor') {
      const { leaveEditorForCommand } = await import('./projects/workspace-leave-editor');
      const left = await leaveEditorForCommand(viewer!, mode);
      if (left.kind === 'answer') return left.answer;
      if (left.kind === 'opened') {
        return { mode: modes.activeMode, available: modes.available().map(m => m.id), savedDocument: left.saved, opened: true };
      }
      if (left.saved) savedDocument = { ...left.saved };
    }
    // Awaited (plan-652): a mode with an on-demand feature switches after its code loaded,
    // and this answer reports the mode the workspace is actually in.
    const switched = await modes.setModeAsync(mode);
    if (!switched && modes.lastRefusal === TERMS_REFUSAL) throw new CommandError(TERMS_REFUSAL, undefined, 'disabled');
    if (!switched && modes.lastRefusal) return { error: modes.lastRefusal };
    return {
      mode: modes.activeMode, available: modes.available().map(m => m.id),
      ...(savedDocument ? { savedDocument, note: 'The editor document was saved; the previous scene is shown in this mode.' } : {}),
    };
  },
};

export const collisionStatus: CommandImpl<{ includeBodies?: boolean }> = {
  enabled: ({ viewer }) => viewer ? true : { reason: 'No viewer' },
  run: async ({ viewer }, { includeBodies }) => {
    const v = viewer;
    if (!v) return { error: 'No viewer' };
    const m = v.collisionManager;
    // plan-781 F21: the feature is not loaded (no role in this model, no watch) —
    // the empty-scene answer, without loading anything to give it.
    if (!m) {
      return {
        bodies: 0, bodiesByRole: {}, checkedPairs: 0,
        sessionWatched: watchedFor(v).size, collisions: 0, pairs: [],
        ...(includeBodies ? { bodyList: [] } : {}),
      };
    }
    const byRole: Record<string, number> = {};
    for (const b of m.bodies) byRole[b.role] = (byRole[b.role] ?? 0) + 1;
    const pairs = m.activePairs.map((p) => ({
      a: p.aPath, aRole: p.aRole, b: p.bPath, bRole: p.bRole, since: p.since,
    }));
    const pairsByReason: Record<string, number> = {};
    const groupsByKind = { moving: 0, static: 0, mu: 0 };
    if (m.candidateProvider != null) for (const group of m.getDerivedGroups()) groupsByKind[group.kind]++;
    if (m.candidateProvider != null) for (const pair of m.getDerivedPairs()) {
      pairsByReason[pair.reason] = (pairsByReason[pair.reason] ?? 0) + 1;
    }
    return {
      bodies: m.bodies.length,
      bodiesByRole: byRole,
      checkedPairs: m.pairs.length,
      sessionWatched: watchedFor(v).size,
      collisions: pairs.length,
      pairs,
      ...(m.candidateProvider != null ? { derived: { groups: m.derivedGroupCount, groupsByKind, pairsByReason } } : {}),
      ...(includeBodies ? {
        // plan-781 F13: a body is segment ranges of chunks plus keep meshes.
        // `meshes` is the deprecated alias of `parts` for one release; `aabbOnly`
        // is gone (only a live machining stock box is still box-only).
        bodyList: m.bodies.map((b) => {
          let segments = 0;
          let keepParts = 0;
          for (const p of b.parts) {
            segments += p.segments;
            if (p.kind !== 'chunk') keepParts++;
          }
          return {
            path: b.key, role: b.role,
            parts: b.parts.length, segments, keepParts,
            meshes: b.parts.length,
          };
        }),
      } : {}),
    };
  },
};

export const viewAutoFilter: CommandImpl<{ componentType: string; hidden: boolean }> = {
  enabled: ({ viewer }) => viewer?.autoFilters ? true : { reason: 'No auto-filter registry' },
  run: ({ viewer }, args) => {
    stringArg('componentType', args?.componentType);
    boolArg('hidden', args.hidden);
    const filters = viewer.autoFilters!;
    if (!filters.get(args.componentType)) {
      throw new CommandError(`Unknown componentType. Valid values: ${filters.getAll().map(f => f.type).join(', ')}`);
    }
    // Apply composes filter visibility with the captured group state.
    if (filters.isIsolateActive) filters.showAll();
    filters.setVisible(args.componentType, !args.hidden);
    saveGroupVisibilitySettings({
      ...loadGroupVisibilitySettings(),
      hiddenAutoFilters: filters.getAll().filter(f => !f.visible).map(f => f.type),
      isolatedGroup: viewer.groups?.isolatedGroupName ?? null, isolatedAutoFilter: null,
    });
    viewer.markShadowsDirty();
    viewer.markRenderDirty();
    return { componentType: args.componentType, hidden: args.hidden };
  },
};

export const groupIsolate: CommandImpl<{ group: string }> = {
  enabled: ({ viewer }) => viewer?.groups ? true : { reason: 'No group registry' },
  run: ({ viewer }, args) => {
    const group = stringArg('group', args?.group);
    const groups = viewer.groups!;
    if (group !== '' && !groups.get(group)) {
      throw new CommandError(`Unknown group. Valid values: empty string (clear), ${groups.getGroupNames().join(', ')}`);
    }
    if (viewer.autoFilters?.isIsolateActive) viewer.autoFilters.showAll();
    if (group) groups.isolate(group);
    else if (groups.isIsolateActive) groups.showAll();
    saveGroupVisibilitySettings({
      ...loadGroupVisibilitySettings(),
      hiddenGroups: groups.getAll().filter(g => !g.visible).map(g => g.name),
      isolatedGroup: group || null, isolatedAutoFilter: null,
    });
    viewer.markShadowsDirty();
    viewer.markRenderDirty();
    return { group };
  },
};

const SPECS = [
  { id: 'view.autoFilter', label: 'Component filter visibility', readOnly: false, argsSchema: { componentType: 'string', hidden: 'boolean' } as Readonly<Record<string, CommandArgType>>, impl: viewAutoFilter as CommandImpl<never, unknown> },
  { id: 'group.isolate', label: 'Isolate group', readOnly: false, argsSchema: { group: 'string' } as Readonly<Record<string, CommandArgType>>, impl: groupIsolate as CommandImpl<never, unknown> },
  { id: 'group.setVisible', label: 'Group visibility', readOnly: false, argsSchema: { name: 'string', visible: 'boolean' } as Readonly<Record<string, CommandArgType>>, impl: groupSetVisible as CommandImpl<never, unknown> },
  { id: 'group.setListed', label: 'List group', readOnly: false, argsSchema: { name: 'string', listed: 'boolean' } as Readonly<Record<string, CommandArgType>>, impl: groupSetListed as CommandImpl<never, unknown> },
  { id: 'trace.set', label: 'Trace settings', readOnly: false, toolClass: 'sim' as const, argsSchema: { blocked: 'boolean', utilization: 'boolean', range: 'string', windowSec: 'number' } as Readonly<Record<string, CommandArgType>>, impl: traceSet as CommandImpl<never, unknown> },
  { id: 'collision.watch', label: 'Watch collisions', readOnly: false, argsSchema: { assignmentsJson: 'string' } as Readonly<Record<string, CommandArgType>>, impl: collisionWatch as CommandImpl<never, unknown> },
  { id: 'collision.reset', label: 'Reset collisions', readOnly: false, argsSchema: { clearWatch: 'boolean' } as Readonly<Record<string, CommandArgType>>, impl: collisionReset as CommandImpl<never, unknown> },
  { id: 'workspace.setMode', label: 'Workspace mode', readOnly: false, argsSchema: { mode: 'string' } as Readonly<Record<string, CommandArgType>>, impl: workspaceSetMode as CommandImpl<never, unknown> },
  { id: 'collision.status', label: 'Collision status', readOnly: true, argsSchema: { includeBodies: 'boolean' } as Readonly<Record<string, CommandArgType>>, impl: collisionStatus as CommandImpl<never, unknown> },
  { id: 'trace.state', label: 'Trace state', readOnly: true, argsSchema: {} as Readonly<Record<string, CommandArgType>>, impl: traceState as CommandImpl<never, unknown> },
];

export const signalDisplayModes = ['hover', 'click', 'auto', 'full', 'compact', 'critical'] as const;

const signalDisplayViews = [
  { id: 'signalDisplay.setScale', label: 'Signal display scale (0.5–2)', argsSchema: { scale: 'number' } },
  { id: 'signalDisplay.setMode', label: `Signal display mode (${signalDisplayModes.join(', ')})`, argsSchema: { mode: 'string' } },
  { id: 'signalDisplay.getView', label: 'Signal display view', argsSchema: {} },
] as const;

export function createSessionOverlayCommandDescriptors(registry: CommandRegistry = commandRegistry): CommandDescriptor<never, unknown>[] {
  return [
    ...signalDisplayViews.map(({ id, label, argsSchema }) => ({
      id, label, argsSchema, readOnly: id === 'signalDisplay.getView', scope: 'none', macro: false,
      available: __RV_HAS_PRIVATE__, unavailableReason: 'Signal display is unavailable',
      impl: async () => {
        const { impls } = await import('@rv-private/features/signal-display/signal-display-view');
        return impls[id] ?? null;
      },
    })),
    {
      id: COLLISION_DERIVED_COMMAND, label: 'Derived collision pairs', readOnly: true, macro: false, scope: 'none',
      available: true, unavailableReason: COLLISION_DERIVED_UNAVAILABLE,
      argsSchema: { reason: 'string', offset: 'number', limit: 'number' },
      availableNow: () => (derivedImpls.get(registry)?.length ?? 0) > 0,
      impl: () => Promise.resolve(derivedImpls.get(registry)?.at(-1) ?? null),
    },
    {
      id: 'collision.checkPose', label: 'collision.checkPose', readOnly: true, macro: false, scope: 'none',
      available: true, unavailableReason: 'Not available',
      argsSchema: { robotPath: 'string', axes: 'number[]', targetPath: 'string' },
      impl: async () => (await import('../../plugins/mcp-bridge/rv-mcp-robot-tools')).collisionCheckPose,
    },
    {
      id: 'trace.top', label: 'trace.top', readOnly: true, scope: 'none',
      available: true, unavailableReason: 'Not available',
      argsSchema: { view: 'string', range: 'string', n: 'number' },
      impl: async () => {
        const { TraceQueries } = await import('../../plugins/mcp-bridge/rv-mcp-trace-tools');
        const impl: CommandImpl<{ view?: string; range?: string; n?: number }, unknown> = {
          enabled: () => true,
          run: async (ctx, a) => JSON.parse(await new TraceQueries(() => ctx.viewer).queryTraceTop(a?.view, a?.range, a?.n)),
        };
        return impl;
      },
    },
    {
      id: 'group.list', label: 'group.list', readOnly: true, scope: 'none',
      available: true, unavailableReason: 'Not available',
      argsSchema: {},
      impl: async () => {
        const { GroupQueries } = await import('../../plugins/mcp-bridge/rv-mcp-groups-tools');
        const impl: CommandImpl<{}, unknown> = {
          enabled: () => true,
          run: async (ctx) => JSON.parse(await new GroupQueries(() => ctx.viewer).queryGroupList()),
        };
        return impl;
      },
    },
    createOverlayCommandDescriptor(),
    ...SPECS.map((s) => ({
    id: s.id, label: s.label, readOnly: s.readOnly,
    ...('toolClass' in s ? { toolClass: s.toolClass } : {}),
    scope: 'none', available: true, unavailableReason: 'Not available',
    argsSchema: s.argsSchema, eagerImpl: s.impl, impl: () => Promise.resolve(s.impl),
  }))] as CommandDescriptor<never, unknown>[];
}

const registered = new WeakSet<CommandRegistry>();
export function ensureSessionOverlayCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  ensureOverlayCommandRegistered(registry);
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const d of createSessionOverlayCommandDescriptors(registry)) {
    if (d.id !== VIEW_OVERLAY_COMMAND) registry.register(d);
  }
}
