// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Tests for the LayoutPlannerPlugin live-draft drag-in model.
 *
 * The dragged object is instantiated + registered on drag-ENTER (a real,
 * selectable, gizmo-bearing placement) — only the store/undo commit is deferred
 * to drop. On cancel it is fully torn down. These tests drive that lifecycle at
 * the plugin level with virtual entries and a deferred GLB for cold drops.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { BoxGeometry, Group, Mesh, PerspectiveCamera } from 'three';
import type { Object3D } from 'three';
import { scanAndRegisterSnaps } from '../src/core/connect/snap-scanner';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { SnapPointRegistry } from '../src/core/engine/rv-snap-point-registry';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { SNAP_ATTACH_KEY } from '../src/core/hmi/snap-attach-key';
import type { GhostSnapCursor } from '../src/plugins/snap-point/ghost-snap-match';
import { LayoutPlannerPlugin } from '../src/plugins/layout-planner';
import type { LibraryCatalogEntry } from '../src/plugins/layout-planner/rv-layout-store';

function createMockViewer() {
  const scene = new Group();
  return {
    scene,
    sceneFixtures: new Set<unknown>(),
    camera: new PerspectiveCamera(),
    controls: { enabled: true },
    raycastManager: {
      addExcludeFilter: vi.fn(),
      addAncestorOverride: vi.fn(),
      removeAncestorOverride: vi.fn(),
      updateTargets: vi.fn(),
      addAuxRaycastTarget: vi.fn(),
      removeAuxRaycastTarget: vi.fn(),
    },
    leftPanelManager: { open: vi.fn(), close: vi.fn() },
    markRenderDirty: vi.fn(),
    markShadowsDirty: vi.fn(),
    fitToNodes: vi.fn(),
    highlighter: { highlight: vi.fn(), clear: vi.fn(), setAuxEmphasis: vi.fn() },
    outlineManager: {
      available: false, hasOutlines: false,
      setStyle: vi.fn(), setOutlined: vi.fn(), clear: vi.fn(), setSize: vi.fn(),
    },
    selectionManager: {
      getSnapshot: vi.fn(() => ({ selectedPaths: [], primaryPath: null })),
      clear: vi.fn(), select: vi.fn(),
    },
    renderer: { domElement: document.createElement('canvas') },
    on: vi.fn(() => vi.fn()),
    emit: vi.fn(),
    getPlugin: vi.fn(),
    currentModel: null,
    signalStore: null,
    transportManager: null,
    registry: null,
    drives: [],
  };
}

/** A virtual DES entry with an unregistered desType → wireframe placeholder. */
const VIRTUAL_ENTRY: LibraryCatalogEntry = {
  id: 'cat:test',
  name: 'TestBox',
  category: 'custom',
  glbUrl: '',
  thumbnailUrl: '',
  virtual: true,
  desType: 'UnregisteredTestType',
  gizmoSize: [500, 500, 500],
};

/**
 * Every plugin built in a test, so the suite can dispose them again.
 *
 * `onModelLoaded` kicks off an async init that ends in `loadAutoSave()`. Left
 * alive, a plugin from a previous test keeps that restore in flight and its
 * store keeps auto-saving — which is how the COMMIT test's placement used to
 * reappear in the CANCEL test and make `placed` non-empty (plan-901).
 */
const plugins: LayoutPlannerPlugin[] = [];

/** localStorage keys the planner persists a layout under. */
const LS_KEY_AUTOSAVE = 'rv-layout-autosave';

function makePlugin() {
  const viewer = createMockViewer();
  const plugin = new LayoutPlannerPlugin();
  plugins.push(plugin);
  plugin.onModelLoaded?.({ scene: new Group() } as never, viewer as never);
  return { plugin, viewer };
}

const cursor = { ndcX: 0, ndcY: 0, width: 800, height: 600 };

function addSocket(viewer: ReturnType<typeof createMockViewer>, height = 1) {
  const robot = new Group();
  const socket = new Group();
  socket.name = 'Snap-ZB-robotflange';
  socket.userData.realvirtual = { AssetSocket: { Accepts: ['robotflange'] } };
  socket.position.y = height;
  robot.add(socket);
  const registry = new SnapPointRegistry();
  const [target] = scanAndRegisterSnaps(robot, registry);
  viewer.getPlugin.mockImplementation(id => id === 'snap-point' ? { getRegistry: () => registry } : undefined);
  viewer.camera.position.set(0, height, 3);
  viewer.camera.updateMatrixWorld(true);
  return { robot, socket, target, registry };
}

function startColdDrag() {
  const { plugin, viewer } = makePlugin();
  const entry = { ...VIRTUAL_ENTRY, virtual: false, glbUrl: 'blob:rv-test/tool' };
  const { robot, socket, registry } = addSocket(viewer);
  const tool = new Group();
  tool.add(new Mesh(new BoxGeometry()));
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  const loader = { loadAsync: async () => { await ready; return { scene: tool }; } };
  plugin.placements.setModelCache(new ModelCache(loader as never, {
    pickPort: () => createPickBuildPort({ createWorker: () => null }),
  }));
  vi.spyOn(plugin, 'findPlacedIdByRoot').mockReturnValue('robot');
  plugin.setDragEntry(entry);
  const p = internals(plugin);
  expect(p._draft!.node.userData._rvPendingPlaceholder).toBe(true);
  return { plugin, viewer, p, entry, robot, socket, registry, release };
}

beforeEach(() => {
  // A test starts from an EMPTY planner persistence — otherwise the plugin's
  // boot restore carries the previous test's committed placements in.
  try { localStorage.removeItem(LS_KEY_AUTOSAVE); } catch { /* ignore */ }
});

afterEach(() => {
  for (const plugin of plugins.splice(0)) {
    try { plugin.dispose?.(); } catch { /* teardown must not fail a test */ }
  }
  try { localStorage.removeItem(LS_KEY_AUTOSAVE); } catch { /* ignore */ }
});

/** Access the planner's private draft lifecycle for assertions. */
function internals(plugin: LayoutPlannerPlugin) {
  return plugin as unknown as {
    _active: boolean;
    _dragEntry: LibraryCatalogEntry | null;
    _draft: { id: string; node: Object3D; positioned: boolean } | null;
    _draftSnapMatch: unknown;
    _ghost: { adopt(): Object3D | null };
    _objectMap: Map<string, Object3D>;
    _dropCommitted: boolean;
    _editPauseDepth: number;
    _startDraft(entry: LibraryCatalogEntry): Promise<void>;
    _moveDraft(x: number | undefined, z: number | undefined, ndc?: GhostSnapCursor): boolean;
    _commitDraft(entry: LibraryCatalogEntry, coords: [number, number] | null, ndc?: GhostSnapCursor): Promise<string | null>;
    _cancelDraft(): void;
  };
}

describe('LayoutPlannerPlugin — live-draft drag-in', () => {
  test('ENTER: a virtual entry never becomes a pending placeholder', async () => {
    const { plugin } = makePlugin();
    const p = internals(plugin);

    await p._startDraft(VIRTUAL_ENTRY);

    // Virtual entries are routed by the `virtual` FLAG, not by glbUrl
    // truthiness — theirs is the empty string, not undefined (plan-371 §2.9).
    expect(VIRTUAL_ENTRY.glbUrl).toBe('');
    expect(p._draft!.node.userData._rvPendingPlaceholder).toBeUndefined();
  });

  test('ENTER: _startDraft registers a hidden, real (non-ghost) draft', async () => {
    const { plugin } = makePlugin();
    const p = internals(plugin);

    await p._startDraft(VIRTUAL_ENTRY);

    expect(p._draft).not.toBeNull();
    const node = p._draft!.node;
    // Registered — in the object map, a real layout instance (NOT a ghost).
    expect(p._objectMap.size).toBe(1);
    expect(p._objectMap.get(p._draft!.id)).toBe(node);
    expect(node.userData._layoutId).toBe(p._draft!.id);
    expect(node.userData._isGhost).toBeUndefined();
    // Hidden until first positioned; not yet committed to the store.
    expect(node.visible).toBe(false);
    expect(plugin.store.getSnapshot().placed).toHaveLength(0);
  });

  test('MOVE: positions + reveals the draft (selects on first move)', async () => {
    const { plugin } = makePlugin();
    const p = internals(plugin);
    await p._startDraft(VIRTUAL_ENTRY);

    const node = p._draft!.node;
    expect(p._draft!.positioned).toBe(false);
    p._moveDraft(1.5, 2.5);

    expect(node.visible).toBe(true);
    expect(node.position.x).toBeCloseTo(1.5, 5);
    expect(node.position.z).toBeCloseTo(2.5, 5);
    expect(p._draft!.positioned).toBe(true);
  });

  test('COMMIT: keeps the SAME registered node, records the store', async () => {
    const { plugin } = makePlugin();
    const p = internals(plugin);
    await p._startDraft(VIRTUAL_ENTRY);
    const node = p._draft!.node;
    const id = p._draft!.id;

    const committed = await p._commitDraft(VIRTUAL_ENTRY, [1, 2]);
    expect(committed).toBe(id);

    // Same node (no re-clone), still registered, now visible, draft cleared.
    expect(p._objectMap.get(id)).toBe(node);
    expect(node.visible).toBe(true);
    expect(p._draft).toBeNull();
    // Persisted exactly one placement with that id.
    const placed = plugin.store.getSnapshot().placed;
    expect(placed).toHaveLength(1);
    expect(placed[0].id).toBe(id);
  });

  test.each(['screen', 'magnet'])('AssetSocket via %s previews then hands off to snapAttach once', async route => {
    const { plugin, viewer } = makePlugin();
    const p = internals(plugin);
    await p._startDraft(VIRTUAL_ENTRY);
    plugin.setDragEntry(VIRTUAL_ENTRY);
    const node = p._draft!.node;
    const plug = new Group();
    plug.name = 'Snap-ZN-robotflange';
    node.add(plug);

    const { robot, socket, target, registry } = addSocket(viewer, route === 'screen' ? 1 : 0.1);
    const ndc = route === 'screen' ? cursor : undefined;
    if (ndc) {
      // An ordinary port directly under the cursor must not hide a nearby socket.
      const ordinary = new Group();
      ordinary.name = 'Snap-ZP-robotflange';
      ordinary.position.y = 1;
      robot.add(ordinary);
      scanAndRegisterSnaps(ordinary, registry, robot);
      socket.position.x = 0.05;
    }
    const owner = vi.spyOn(plugin, 'findPlacedIdByRoot').mockReturnValue('robot');
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: { id: 'tool' } });
    try {
      p._moveDraft(0, 0, ndc);
      expect(node.position.y).toBeCloseTo(socket.position.y);
      expect(execute).not.toHaveBeenCalled();
      p._dropCommitted = true;
      const drop = p._commitDraft(VIRTUAL_ENTRY, [0, 0], ndc);
      plugin.setDragEntry(null);
      expect(await drop).toBe('tool');
      expect(owner).toHaveBeenCalledWith(robot);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledWith('layout.snapAttach', {
        targetId: 'robot', targetSnapName: socket.name, ownSnapName: plug.name, catalogId: VIRTUAL_ENTRY.id,
      }, { origin: 'ui', buttonKey: SNAP_ATTACH_KEY, viewer });
      expect(p._draft).toBeNull();
      expect(node.parent).toBeNull();
      expect(plugin.store.getSnapshot().placed).toHaveLength(0);
      expect(target.occupied).toBe(false);
      expect(p._dropCommitted).toBe(false);
      expect(p._editPauseDepth).toBe(0);
    } finally {
      execute.mockRestore();
      owner.mockRestore();
    }
  });

  test('a fast virtual drop joins the build and registers exactly one placement', async () => {
    const { plugin } = makePlugin();
    const p = internals(plugin);
    const fallback = vi.spyOn(plugin, 'placeComponent');
    plugin.setDragEntry(VIRTUAL_ENTRY);
    p._dropCommitted = true;
    const drop = p._commitDraft(VIRTUAL_ENTRY, [1, 2]);
    plugin.setDragEntry(null);
    const id = await drop;
    expect(fallback).not.toHaveBeenCalled();
    expect([...p._objectMap.keys()]).toEqual([id]);
    expect(plugin.store.getSnapshot().placed.map(item => item.id)).toEqual([id]);
    expect(p._draft).toBeNull();
    expect(p._editPauseDepth).toBe(0);
  });

  test('cancel during a virtual build prevents late registration', async () => {
    const { plugin } = makePlugin();
    const p = internals(plugin);
    const build = p._startDraft(VIRTUAL_ENTRY);
    p._cancelDraft();
    await build;
    expect(p._draft).toBeNull();
    expect(p._objectMap.size).toBe(0);
  });

  test('cancel while a virtual drop awaits registration skips the build-failure fallback', async () => {
    const { plugin } = makePlugin();
    const p = internals(plugin);
    const fallback = vi.spyOn(plugin, 'placeComponent');
    plugin.setDragEntry(VIRTUAL_ENTRY);
    p._dropCommitted = true;
    const drop = p._commitDraft(VIRTUAL_ENTRY, [1, 2]);
    plugin.setDragEntry(null);
    p._cancelDraft();

    expect(await drop).toBeNull();
    expect(fallback).not.toHaveBeenCalled();
    expect(p._draft).toBeNull();
    expect(p._objectMap.size).toBe(0);
    expect(plugin.store.getSnapshot().placed).toHaveLength(0);
  });

  test.each(['same', 'different'])('a cold drop captures the nearest socket before a new drag of the %s entry', async next => {
    const { plugin, viewer, p, entry, robot, socket, registry, release } = startColdDrag();
    // Both sockets are in range. The second registered socket is closer.
    const nearest = socket.clone();
    nearest.name = 'Snap-ZB-second';
    robot.add(nearest);
    scanAndRegisterSnaps(nearest, registry, robot);
    socket.position.x = 0.05;
    const placeholder = p._draft!.node;
    const fallback = vi.spyOn(plugin, 'placeComponent');
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: { id: 'tool' } });
    try {
      p._dropCommitted = true;
      const drop = p._commitDraft(entry, [0, 0], cursor);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(execute).toHaveBeenCalledWith('layout.snapAttach', {
        targetId: 'robot', targetSnapName: nearest.name, catalogId: entry.id,
      }, { origin: 'ui', buttonKey: SNAP_ATTACH_KEY, viewer });
      expect(execute.mock.calls[0][1]).not.toHaveProperty('ownSnapName');
      expect(placeholder.parent).toBeNull();
      expect(p._objectMap.size).toBe(0);
      expect(p._draft).toBeNull();
      expect(plugin.store.getSnapshot().pendingPlacements).toHaveLength(0);
      plugin.setDragEntry(null);
      expect(p._dropCommitted).toBe(false);
      expect(p._editPauseDepth).toBe(0);

      nearest.position.x = 5;
      p._active = true;
      const cancel = vi.spyOn(p, '_cancelDraft');
      viewer.renderer.domElement.dispatchEvent(new MouseEvent('pointermove'));
      expect(cancel).toHaveBeenCalled();
      const nextEntry = next === 'same' ? entry : { ...entry, id: 'cat:other' };
      plugin.setDragEntry(nextEntry);
      const nextDraft = p._draft;
      expect(nextDraft).not.toBeNull();
      expect(await drop).toBe('tool');
      expect(execute).toHaveBeenCalledTimes(1);
      expect(fallback).not.toHaveBeenCalled();
      expect(plugin.store.getSnapshot().placed).toHaveLength(0);
      expect(p._draft).toBe(nextDraft);
      expect(p._dragEntry).toBe(nextEntry);
      plugin.setDragEntry(null);
    } finally {
      release();
      execute.mockRestore();
    }
  });

  test.each([
    { hit: true, newDrag: false },
    { hit: true, newDrag: true },
    { hit: false, newDrag: false },
  ])('refused cold socket drop places nothing (floor hit $hit, next drag $newDrag)', async ({ hit, newDrag }) => {
    const { plugin, p, entry, release } = startColdDrag();
    const reason = 'No counter-snap matching the socket';
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: false, kind: 'disabled', reason });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fallback = vi.spyOn(plugin, 'placeComponent');
    try {
      p._dropCommitted = true;
      const drop = p._commitDraft(entry, hit ? [3, 4] : null, cursor);
      plugin.setDragEntry(null);
      expect(p._draft).toBeNull();
      if (newDrag) plugin.setDragEntry(entry);
      const nextDraft = p._draft;
      release();
      expect(await drop).toBeNull();
      expect(execute).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.any(String), reason);
      expect(fallback).not.toHaveBeenCalled();
      expect(plugin.store.getSnapshot().placed).toHaveLength(0);
      if (newDrag) {
        // The refusal leaves the next drag untouched.
        expect(p._dragEntry).toBe(entry);
        expect(p._draft).toBe(nextDraft);
        plugin.setDragEntry(null);
      }
      expect(p._draft).toBeNull();
      expect(plugin.store.getSnapshot().pendingPlacements).toHaveLength(0);
    } finally {
      release();
      warn.mockRestore();
      execute.mockRestore();
    }
  });

  test('a final miss without a floor hit clears the previous socket', async () => {
    const { plugin, viewer } = makePlugin();
    const p = internals(plugin);
    await p._startDraft(VIRTUAL_ENTRY);
    const plug = new Group();
    plug.name = 'Snap-ZN-robotflange';
    p._draft!.node.add(plug);
    addSocket(viewer);
    const miss = { ...cursor, ndcX: 0.8 };
    p._moveDraft(0, 0, cursor);
    expect(p._draftSnapMatch).not.toBeNull();
    expect(p._moveDraft(undefined, undefined, miss)).toBe(false);
    expect(p._draftSnapMatch).toBeNull();
    p._moveDraft(0, 0, cursor);
    expect(await p._commitDraft(VIRTUAL_ENTRY, null, miss)).toBeNull();
    expect(p._objectMap.size).toBe(0);
    expect(plugin.store.getSnapshot().placed).toHaveLength(0);
  });

  test('a floor drop restores the original non-unit scale after a socket preview', async () => {
    const { plugin, viewer } = makePlugin();
    const p = internals(plugin);
    const adopt = p._ghost.adopt.bind(p._ghost);
    vi.spyOn(p._ghost, 'adopt').mockImplementationOnce(() => {
      const node = adopt()!;
      node.scale.setScalar(0.5);
      return node;
    });
    await p._startDraft(VIRTUAL_ENTRY);
    const node = p._draft!.node;
    const plug = new Group();
    plug.name = 'Snap-ZN-robotflange';
    node.add(plug);
    const { socket } = addSocket(viewer);
    socket.scale.setScalar(2);
    p._moveDraft(0, 0, cursor);
    expect(node.scale.x).toBeCloseTo(2);
    await p._commitDraft(VIRTUAL_ENTRY, [3, 4], { ...cursor, ndcX: 0.8 });
    expect(node.scale.toArray()).toEqual([0.5, 0.5, 0.5]);
    expect(plugin.store.getSnapshot().placed[0].scale).toEqual([0.5, 0.5, 0.5]);
  });

  test('CANCEL: _cancelDraft tears the draft down, no placement recorded', async () => {
    const { plugin } = makePlugin();
    const p = internals(plugin);
    await p._startDraft(VIRTUAL_ENTRY);
    const node = p._draft!.node;

    p._cancelDraft();

    expect(node.parent).toBeNull();          // removed from the scene
    expect(p._draft).toBeNull();
    expect(p._objectMap.size).toBe(0);        // unregistered (removePlacedFromScene)
    expect(plugin.store.getSnapshot().placed).toHaveLength(0);
  });

  test('DRAGEND true-cancel: setDragEntry(null) tears down the uncommitted draft', async () => {
    const { plugin } = makePlugin();
    const p = internals(plugin);
    await p._startDraft(VIRTUAL_ENTRY);
    const node = p._draft!.node;

    // No drop happened → not committed → setDragEntry(null) cancels.
    plugin.setDragEntry(null);

    expect(node.parent).toBeNull();
    expect(p._draft).toBeNull();
    expect(p._objectMap.size).toBe(0);
  });

  test('DROP-then-DRAGEND: _dropCommitted makes setDragEntry(null) keep the node', async () => {
    const { plugin } = makePlugin();
    const p = internals(plugin);
    await p._startDraft(VIRTUAL_ENTRY);
    const node = p._draft!.node;

    // Simulate onDrop having marked the commit synchronously: the dragend-fired
    // setDragEntry(null) must NOT tear the draft down.
    p._dropCommitted = true;
    plugin.setDragEntry(null);

    expect(node.parent).not.toBeNull(); // draft survives
    expect(p._draft).not.toBeNull();
    expect(p._dropCommitted).toBe(false); // flag consumed
  });
});
