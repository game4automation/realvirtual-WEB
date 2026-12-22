// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mcp-bridge.test.ts — Tests for McpBridgePlugin message dispatch.
 *
 * Validates:
 * - _handleMessage dispatches call to correct @McpTool method
 * - Unknown tool name returns error result
 * - Malformed JSON doesn't crash
 * - Missing fields (type, id) don't crash
 * - Missing viewer/signals/transport gracefully handled
 */
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';
import { Object3D } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { afterEach } from 'vitest';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { McpBridgePlugin } from '../src/plugins/mcp-bridge-plugin';
import { buildMultiDispatcher } from '../src/core/engine/rv-mcp-tools';
import { getProjectStore } from '../src/core/project/project-store';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import type { SceneStore } from '../src/core/hmi/scene/scene-store';
import { clearCacheOutcomes, recordCacheOutcome } from '../src/core/engine/rv-asset-cache-outcomes';
import {
  DELTA_PROBES,
  _resetInFlightForTest,
} from '../src/plugins/mcp-bridge/rv-mcp-delta-probes';

// ── Minimal mock viewer ──

function createMockViewer() {
  const drives = [
    {
      name: 'TestDrive1',
      node: Object.assign(new Object3D(), { name: 'TestDrive1' }),
      currentPosition: 42.5,
      targetPosition: 100,
      targetSpeed: 200,
      isRunning: false,
      jogForward: false,
      jogBackward: false,
      Direction: 0,
      UpperLimit: 180,
      LowerLimit: -180,
      Acceleration: 100,
      stop: vi.fn(),
    },
  ];

  const sensorList = [
    {
      name: 'TestSensor1',
      node: { name: 'TestSensor1' },
      occupied: true,
      mode: 'Collision',
      SensorOccupied: 'SensorOccupiedSignal',
      SensorNotOccupied: null,
    },
  ];

  const signalMap = new Map<string, boolean | number>([
    ['StartSignal', true],
    ['SpeedSignal', 3.14],
  ]);

  const signalStore = {
    size: signalMap.size,
    getAll: () => signalMap,
    get: (name: string) => signalMap.get(name),
    set: vi.fn((name: string, value: boolean | number) => {
      signalMap.set(name, value);
    }),
    getBool: (name: string) => {
      const v = signalMap.get(name);
      return typeof v === 'boolean' ? v : false;
    },
    getFloat: (name: string) => {
      const v = signalMap.get(name);
      return typeof v === 'number' ? v : 0;
    },
    subscribe: vi.fn(() => () => {}),
  };

  const transportManager = {
    sensors: sensorList,
    mus: [],
    sources: [],
    sinks: [],
    // Iterated by web_transport_status since TransportStopper landed; the real
    // manager always has the collection, so a double without it is not a
    // smaller manager, just an impossible one.
    stoppers: [],
    zones: [],
    totalSpawned: 5,
    totalConsumed: 3,
  };

  const logicEngine = {
    roots: [],
    stats: { totalSteps: 0, activeSteps: 0 },
  };

  const errorStore = {
    getActive: vi.fn((): Array<{ path: string; text: string; active: boolean; since: number }> => []),
  };

  const registry = new NodeRegistry();
  registry.registerNode('Cell/TestDrive1', drives[0].node);
  registry.register('Drive', 'Cell/TestDrive1', drives[0]);
  return {
    drives, registry,
    runtime: { isAttached: true },
    signalStore,
    transportManager,
    logicEngine,
    errorStore,
    currentFps: 60,
    loop: { renderingMode: 'full' },
    connectionState: 'Connected',
    currentModelUrl: '/models/test.glb',
    lastLoadInfo: { glbSize: '1.2 MB', loadTime: '0.5s' },
    // web_status walks the scene for its mesh/arena inventory. This viewer holds
    // no geometry, so traversal visits nothing and every count stays 0 — the
    // fields these tests assert on (fps, drive/signal counts) are unaffected.
    scene: { traverse: () => {} },
    // plan-707: web_describe reads the workspace and the selection. Both are
    // viewer-lifetime objects on the real thing, so a mock without them would
    // only be testing the tool's null handling.
    modes: {
      activeMode: 'hmi',
      list: () => [{ id: 'hmi' }, { id: 'planner' }, { id: 'des' }],
      has: (id: string) => ['hmi', 'planner', 'des'].includes(id),
    },
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] as string[] }) },
    currentModelRoot: null,
    isSimulationPaused: false,
    emit: vi.fn(),
    on: vi.fn(() => () => {}),
  };
}

type MockViewer = ReturnType<typeof createMockViewer>;

// ── Helper: wire up plugin with mock viewer ──

afterEach(() => vi.restoreAllMocks());

function setupPlugin() {
  ensureSimCommandsRegistered();
  const plugin = new McpBridgePlugin();
  // plan-668: the test transport stands for a tab with AI control on.
  (plugin as unknown as { _aiEnabled: boolean })._aiEnabled = true;
  const viewer = createMockViewer();

  // Inject viewer by simulating model loaded (skip WebSocket connection)
  // We need to set the viewer ref and call onStart without triggering WS connect.
  // Access private viewer field via prototype chain.
  (plugin as unknown as { viewer: MockViewer }).viewer = viewer as unknown as MockViewer;

  // Build the dispatcher manually — normally done in _sendDiscover(). Decorator
  // metadata lives per-prototype, so the tools are spread over a dozen decorated
  // instances; dispatching over the plugin alone would silently lose every
  // delegated tool, and most of the tools this file exercises left the plugin
  // with plan-713 Phase 1.
  //
  // This used to be a hand-copied SUBSET of `_sendDiscover`'s list, and it had
  // drifted: `_signalBindTools` was missing, so four announced tools were
  // undispatchable here. Reading `mcpToolInstances` makes that class of drift
  // impossible rather than fixing this one instance of it.
  (plugin as unknown as { _dispatcher: ReturnType<typeof buildMultiDispatcher> })._dispatcher =
    buildMultiDispatcher(plugin.mcpToolInstances);

  return { plugin, viewer };
}

// ── Helper: call _handleMessage and capture WebSocket sends ──

function createMessageHandler(plugin: McpBridgePlugin) {
  const sent: string[] = [];
  const fakeWs = {
    readyState: 1, // WebSocket.OPEN
    send: (data: string) => { sent.push(data); },
    close: vi.fn(),
    onclose: null,
    onerror: null,
    onmessage: null,
  };
  (plugin as unknown as { _ws: typeof fakeWs })._ws = fakeWs;

  // Access private _handleMessage method
  const handleMessage = (plugin as unknown as { _handleMessage: (raw: string) => Promise<void> })._handleMessage.bind(plugin);

  return { handleMessage, sent };
}

// ── Tests ──

describe('McpBridgePlugin - Message Dispatch', () => {
  it('returns text unchanged in signal tools and exposes rejected value kinds in status', async () => {
    const { plugin, viewer } = setupPlugin();
    const store = new SignalStore();
    const levels = { Code: '0042', Empty: '', Barcode: 'P-0042 "quoted"\\path\n\u{1f600}' };
    for (const [name, value] of Object.entries(levels)) store.register(name, `Signals/${name}`, value, 'PLCOutputText');
    store.set('Code', 42);
    viewer.signalStore = store as unknown as typeof viewer.signalStore;
    const { handleMessage, sent } = createMessageHandler(plugin);
    for (const tool of ['web_signal_list', 'web_signal_status']) {
      await handleMessage(JSON.stringify({ type: 'call', id: sent.length + 1, tool, arguments: {} }));
      const result = JSON.parse(JSON.parse(sent.at(-1)!).result);
      expect(Object.fromEntries(result.signals.map((s: { name: string; value: unknown }) => [s.name, s.value]))).toEqual(levels);
    }
    for (const detail of ['basic', 'render', 'full']) {
      await handleMessage(JSON.stringify({ type: 'call', id: sent.length + 1, tool: 'web_status', arguments: { detail } }));
      expect(JSON.parse(JSON.parse(sent.at(-1)!).result).signals.rejectedKind).toBe(1);
    }
  });
  it('dispatches call to correct @McpTool method (web_status)', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await handleMessage(JSON.stringify({
      type: 'call',
      id: 1,
      tool: 'web_status',
      arguments: {},
    }));

    expect(sent.length).toBe(1);
    const result = JSON.parse(sent[0]);
    expect(result.type).toBe('result');
    expect(result.id).toBe(1);
    expect(result.error).toBeUndefined();

    const payload = JSON.parse(result.result);
    expect(payload.connected).toBe(true);
    expect(payload.fps).toBe(60);
    expect(payload.driveCount).toBe(1);
    expect(payload.signalCount).toBe(2);
  });

  it('9.15 web_status.project tells a CONNECT folder from a browser handle (plan-2677 F9)', async () => {
    const store = getProjectStore();
    const project = { schemaVersion: 2, id: 'prj_development_lszgkvg', name: 'Development', documents: [] };
    const spies = [
      vi.spyOn(store, 'getProject').mockReturnValue(project as unknown as ReturnType<typeof store.getProject>),
      vi.spyOn(store, 'getBackend').mockReturnValue({ kind: 'folder' } as unknown as ReturnType<typeof store.getBackend>),
    ];
    const sourceKey = vi.spyOn(store, 'getSourceKey');
    const previousScene = getSceneStore();
    setSceneStore({ openDocumentId: 'doc_models-demorobotik-glb_v1ucgvd' } as unknown as SceneStore);
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);
    const status = async () => {
      await handleMessage(JSON.stringify({ type: 'call', id: sent.length + 1, tool: 'web_status', arguments: {} }));
      return JSON.parse(JSON.parse(sent.at(-1)!).result).project;
    };
    try {
      sourceKey.mockReturnValue('connect:lpf_dev');
      expect(await status()).toEqual({ id: project.id, backendKind: 'folder', sourceKey: 'connect:lpf_dev',
        documentId: 'doc_models-demorobotik-glb_v1ucgvd' });
      sourceKey.mockReturnValue(`handle:${project.id}`);
      expect((await status()).sourceKey).toBe(`handle:${project.id}`);
    } finally {
      setSceneStore(previousScene as SceneStore);
      for (const spy of [...spies, sourceKey]) spy.mockRestore();
    }
  });

  it('web_status carries the asset-cache block: outcomes, counts, storage (plan-508 F6)', async () => {
    clearCacheOutcomes();
    for (let i = 0; i < 30; i++) {
      recordCacheOutcome({ bucket: 'rv-assets-glb-v2', url: `/library/a${i}.glb`, outcome: i === 29 ? 'hash-mismatch' : 'hit', bytes: 12, ms: 1 });
    }
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    // plan-2005 F9: the cache block is part of detail:"render" — the lean default omits it.
    await handleMessage(JSON.stringify({ type: 'call', id: 70, tool: 'web_status', arguments: {} }));
    expect('cache' in JSON.parse(JSON.parse(sent.shift()!).result)).toBe(false);
    await handleMessage(JSON.stringify({ type: 'call', id: 71, tool: 'web_status', arguments: { detail: 'render' } }));
    const cache = JSON.parse(JSON.parse(sent[0]).result).cache;
    expect(cache.outcomes).toHaveLength(20); // default
    expect(cache.outcomes.at(-1)).toMatchObject({ url: '/library/a29.glb', outcome: 'hash-mismatch' });
    expect(cache.counts).toMatchObject({ hit: 29, 'hash-mismatch': 1, miss: 0 });
    expect(cache.total).toBe(30);
    expect('storage' in cache).toBe(true);
    expect('persisted' in cache).toBe(true);

    await handleMessage(JSON.stringify({ type: 'call', id: 72, tool: 'web_status', arguments: { cacheLast: 5, detail: 'render' } }));
    expect(JSON.parse(JSON.parse(sent[1]).result).cache.outcomes).toHaveLength(5);
    clearCacheOutcomes();
  });

  it('dispatches web_drive_list and returns drive data', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await handleMessage(JSON.stringify({
      type: 'call',
      id: 2,
      tool: 'web_query',
      arguments: { command: 'drive.list', args: '{}' },
    }));

    const result = JSON.parse(sent[0]);
    expect(result.id).toBe(2);
    expect(result.error).toBeUndefined();

    const drives = JSON.parse(result.result).value;
    expect(drives).toHaveLength(1);
    expect(drives[0].name).toBe('TestDrive1');
    expect(drives[0].currentPosition).toBeCloseTo(42.5, 2);
  });

  it('dispatches web_signal_list and returns signals', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await handleMessage(JSON.stringify({
      type: 'call',
      id: 3,
      tool: 'web_signal_list',
      arguments: {},
    }));

    const result = JSON.parse(sent[0]);
    // plan-2005 F8: {signals, total, truncated} instead of a bare array.
    const payload = JSON.parse(result.result);
    expect(payload.total).toBe(2);
    expect(payload.truncated).toBe(false);
    const signals = payload.signals;
    expect(signals).toHaveLength(2);
    const start = signals.find((s: { name: string }) => s.name === 'StartSignal');
    expect(start.value).toBe(true);
    expect(start.type).toBe('boolean');
  });

  it('dispatches web_signal_set_bool and writes signal', async () => {
    const { plugin, viewer } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await handleMessage(JSON.stringify({
      type: 'call',
      id: 4,
      tool: 'web_execute',
      arguments: { command: 'signal.setBool', args: JSON.stringify({ name: 'StartSignal', value: false }) },
    }));

    const result = JSON.parse(sent[0]);
    expect(result.error).toBeUndefined();
    const payload = JSON.parse(result.result).value;
    expect(payload.name).toBe('StartSignal');
    expect(payload.value).toBe(false);
    expect(payload.previous).toBe(true);
    expect(viewer.signalStore.set).toHaveBeenCalledWith('StartSignal', false);
  });

  it('dispatches web_sensor_list and returns sensor data', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await handleMessage(JSON.stringify({
      type: 'call',
      id: 5,
      tool: 'web_query',
      arguments: { command: 'sensor.list', args: '{}' },
    }));

    const result = JSON.parse(sent[0]);
    const sensors = JSON.parse(result.result).value;
    expect(sensors).toHaveLength(1);
    expect(sensors[0].name).toBe('TestSensor1');
    expect(sensors[0].occupied).toBe(true);
  });

  it('dispatches web_errors and returns active errors with rounded age', async () => {
    const { plugin, viewer } = setupPlugin();
    vi.spyOn(performance, 'now').mockReturnValue(10_000);
    viewer.errorStore.getActive.mockReturnValue([
      { path: 'Line/Module7', text: 'Motor overload', active: true, since: 6_400 },
      { path: 'Line/Sensor2', text: 'Part missing', active: true, since: 8_700 },
    ]);
    const { handleMessage, sent } = createMessageHandler(plugin);

    await handleMessage(JSON.stringify({
      type: 'call',
      id: 51,
      tool: 'web_errors',
      arguments: {},
    }));

    const result = JSON.parse(sent[0]);
    expect(result.error).toBeUndefined();
    expect(JSON.parse(result.result)).toEqual({
      errors: [
        { path: 'Line/Module7', text: 'Motor overload', sinceSeconds: 4 },
        { path: 'Line/Sensor2', text: 'Part missing', sinceSeconds: 1 },
      ],
      count: 2,
    });
  });

  it('web_errors returns an empty schema when no alarm is active', async () => {
    const { plugin } = setupPlugin();

    expect(JSON.parse(await plugin.webErrors())).toEqual({ errors: [], count: 0 });
  });

  it('dispatches web_drive_jog and confirms real drive movement', async () => {
    const { plugin, viewer } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);
    const node = viewer.drives[0].node, drive = new RVDrive(node);
    drive.Direction = DriveDirection.RotationZ; drive.initDrive();
    viewer.drives[0] = drive as unknown as typeof viewer.drives[number];
    viewer.registry.register('Drive', 'Cell/TestDrive1', drive);
    const timer = setInterval(() => drive.update(.02), 10);
    try {
      await handleMessage(JSON.stringify({
        type: 'call',
        id: 6,
        tool: 'web_execute',
        arguments: { command: 'drive.jog', args: JSON.stringify({ name: 'TestDrive1', forward: true }) },
      }));
    } finally { clearInterval(timer); }

    const result = JSON.parse(sent[0]);
    expect(result.error).toBeUndefined();
    const payload = JSON.parse(result.result).value;
    expect(payload.jogForward).toBe(true);
    expect(payload.jogBackward).toBe(false);
    expect(payload.moving).toBe(true);
    expect(drive.currentPosition).toBeGreaterThan(0);
    expect(viewer.drives[0].jogForward).toBe(true);
  });

  it('dispatches web_drive_stop and calls drive.stop()', async () => {
    const { plugin, viewer } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await handleMessage(JSON.stringify({
      type: 'call',
      id: 7,
      tool: 'web_execute',
      arguments: { command: 'drive.stop', args: JSON.stringify({ name: 'TestDrive1' }) },
    }));

    const result = JSON.parse(sent[0]);
    expect(result.error).toBeUndefined();
    expect(viewer.drives[0].stop).toHaveBeenCalled();
    expect(viewer.drives[0].jogForward).toBe(false);
    expect(viewer.drives[0].jogBackward).toBe(false);
  });
});

describe('McpBridgePlugin - Error Handling', () => {
  it('returns error for unknown tool name', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await handleMessage(JSON.stringify({
      type: 'call',
      id: 10,
      tool: 'web_nonexistent_tool',
      arguments: {},
    }));

    const result = JSON.parse(sent[0]);
    expect(result.type).toBe('result');
    expect(result.id).toBe(10);
    expect(result.error).toContain('Unknown tool');
    expect(result.error).toContain('web_nonexistent_tool');
  });

  it('returns error when drive not found (web_drive_jog)', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await handleMessage(JSON.stringify({
      type: 'call',
      id: 11,
      tool: 'web_execute',
      arguments: { command: 'drive.jog', args: JSON.stringify({ name: 'NonexistentDrive', forward: true }) },
    }));

    const result = JSON.parse(sent[0]);
    expect(result.error).toBeUndefined();
    const payload = JSON.parse(result.result);
    expect(payload.error).toContain('not found');
  });

  it('returns error when signal not found (web_signal_set_bool)', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await handleMessage(JSON.stringify({
      type: 'call',
      id: 12,
      tool: 'web_execute',
      arguments: { command: 'signal.setBool', args: JSON.stringify({ name: 'NonexistentSignal', value: true }) },
    }));

    const result = JSON.parse(sent[0]);
    const payload = JSON.parse(result.result);
    expect(payload.error).toContain('not found');
  });

  it('does not crash on malformed JSON', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    // Should not throw
    await expect(handleMessage('not valid json {{')).resolves.toBeUndefined();
    // No result sent (no id to respond to)
    expect(sent).toHaveLength(0);
  });

  it('does not crash on missing type field', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await expect(handleMessage(JSON.stringify({ id: 20 }))).resolves.toBeUndefined();
    // Message without type='call' is ignored
    expect(sent).toHaveLength(0);
  });

  it('does not crash on missing id field', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await expect(handleMessage(JSON.stringify({
      type: 'call',
      tool: 'web_status',
      arguments: {},
    }))).resolves.toBeUndefined();

    // Should still produce a result (id will be undefined)
    expect(sent).toHaveLength(1);
    const result = JSON.parse(sent[0]);
    expect(result.type).toBe('result');
  });

  it('does not crash on missing arguments field', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await expect(handleMessage(JSON.stringify({
      type: 'call',
      id: 25,
      tool: 'web_status',
    }))).resolves.toBeUndefined();

    expect(sent).toHaveLength(1);
    const result = JSON.parse(sent[0]);
    expect(result.type).toBe('result');
    expect(result.id).toBe(25);
  });

  it('returns error when dispatcher is null', async () => {
    const plugin = new McpBridgePlugin();
    // plan-668: the test transport stands for a tab with AI control on.
    (plugin as unknown as { _aiEnabled: boolean })._aiEnabled = true;
    // Do NOT set up dispatcher — leave it null
    const sent: string[] = [];
    const fakeWs = {
      readyState: 1,
      send: (data: string) => { sent.push(data); },
      close: vi.fn(),
      onclose: null,
      onerror: null,
      onmessage: null,
    };
    (plugin as unknown as { _ws: typeof fakeWs })._ws = fakeWs;

    const handleMessage = (plugin as unknown as { _handleMessage: (raw: string) => Promise<void> })._handleMessage.bind(plugin);

    await handleMessage(JSON.stringify({
      type: 'call',
      id: 30,
      tool: 'web_status',
      arguments: {},
    }));

    const result = JSON.parse(sent[0]);
    expect(result.error).toContain('Dispatcher not ready');
  });
});

describe('McpBridgePlugin - Transport and Logic tools', () => {
  it('web_transport_status returns transport data', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await handleMessage(JSON.stringify({
      type: 'call',
      id: 40,
      tool: 'web_query',
      arguments: { command: 'transport.status', args: '{}' },
    }));

    const result = JSON.parse(sent[0]);
    const payload = JSON.parse(result.result).value;
    expect(payload.totalSpawned).toBe(5);
    expect(payload.totalConsumed).toBe(3);
    expect(payload.activeMUs).toBe(0);
    // Physics diagnostics (plan-276 Phase 6): zero while physics is off.
    expect(payload.physicsOwnedCount).toBe(0);
    expect(payload.physicsBodies).toBe(0);
  });

  it('web_logic_flow returns logic data (empty roots)', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await handleMessage(JSON.stringify({
      type: 'call',
      id: 41,
      tool: 'web_query',
      arguments: { command: 'logic.flow', args: '{}' },
    }));

    const result = JSON.parse(sent[0]);
    const payload = JSON.parse(result.result).value;
    expect(payload.roots).toEqual([]);
    expect(payload.stats).toBeDefined();
  });
});

/**
 * plan-707 T1 (end-to-end half) — the effect delta through the REAL dispatch path.
 *
 * `tests/rv-mcp-delta-probes.test.ts` proves the probes and `mergeDelta` in
 * isolation. That is not enough on its own: the delta wrapper was classified as
 * a critical risk BECAUSE it sits inside `_handleCall`, and a test that only
 * exercises pure functions cannot support that classification. These cases go
 * in through `_handleMessage` and read the frame that was actually sent.
 */
describe('McpBridgePlugin - verified effect delta (plan-707)', () => {
  /** The parsed tool payload of the n-th sent frame. */
  function payloadOf(sent: string[], n = 0): Record<string, unknown> {
    const frame = JSON.parse(sent[n]);
    expect(frame.error, `frame ${n} carried a transport error`).toBeUndefined();
    const answer = JSON.parse(frame.result);
    return answer.ok ? { ...answer.value, delta: answer.delta } : answer;
  }

  it('a real write call carries `verified` in the sent frame, alongside its own fields', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await handleMessage(JSON.stringify({
      type: 'call', id: 700, tool: 'web_execute',
      arguments: { command: 'signal.setBool', args: JSON.stringify({ name: 'StartSignal', value: false }) },
    }));

    const payload = payloadOf(sent);
    // The tool's own contract is untouched…
    expect(payload.name).toBe('StartSignal');
    expect(payload.value).toBe(false);
    expect(payload.previous).toBe(true);
    // …and the wrapper added what actually happened.
    const verified = payload.delta as { changed: string[]; noop?: true };
    expect(verified).toBeTruthy();
    expect(verified.changed).toEqual(['StartSignal.value: true→false']);
    expect(verified.noop).toBeUndefined();
  });

  it('a write that changed nothing reports noop through the same path', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    // StartSignal is already true — setting it to true is a successful no-change.
    await handleMessage(JSON.stringify({
      type: 'call', id: 701, tool: 'web_execute',
      arguments: { command: 'signal.setBool', args: JSON.stringify({ name: 'StartSignal', value: true }) },
    }));

    const verified = payloadOf(sent).delta as { noop?: true; why?: string };
    expect(verified.noop).toBe(true);
    expect(verified.why).toBeTruthy();
  });

  it('a failing tool result gets NO verified field (R9)', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await handleMessage(JSON.stringify({
      type: 'call', id: 702, tool: 'web_execute',
      arguments: { command: 'signal.setBool', args: JSON.stringify({ name: 'NoSuchSignal', value: true }) },
    }));

    const payload = payloadOf(sent);
    expect(payload.error).toContain('not found');
    expect(payload.delta).toBeUndefined();
  });

  it('a read-only tool gets no verified field', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await handleMessage(JSON.stringify({
      type: 'call', id: 703, tool: 'web_status', arguments: {},
    }));

    expect(payloadOf(sent).delta).toBeUndefined();
  });

  it('a probe that throws does not damage the call', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);
    const probe = DELTA_PROBES['signal.setBool'];
    const originalBefore = probe.before;
    const originalAfter = probe.after;
    probe.before = () => { throw new Error('before exploded'); };
    probe.after = () => { throw new Error('after exploded'); };
    try {
      await handleMessage(JSON.stringify({
        type: 'call', id: 704, tool: 'web_execute',
        arguments: { command: 'signal.setBool', args: JSON.stringify({ name: 'StartSignal', value: false }) },
      }));
      const payload = payloadOf(sent);
      // The call succeeded and its own answer is intact; only the delta is gone.
      expect(payload.name).toBe('StartSignal');
      expect(payload.previous).toBe(true);
      expect(payload.delta).toBeUndefined();
    } finally {
      probe.before = originalBefore;
      probe.after = originalAfter;
    }
  });

  /**
   * Force a genuine nesting of two calls.
   *
   * `Promise.all` over two `handleMessage` calls alone does not guarantee it —
   * whether the probe windows overlap then depends on how many microtask
   * boundaries each tool body happens to cross, which is not something a test
   * about overlap should be at the mercy of. Instead the FIRST call parks
   * inside its own probe window until the second has finished, which is
   * exactly the shape the unawaited `onmessage` handler makes possible.
   */
  function nestCalls(_plugin: McpBridgePlugin, outerKey: string, innerKey = outerKey) {
    const original = commandRegistry.execute.bind(commandRegistry);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let seen = 0;
    vi.spyOn(commandRegistry, 'execute').mockImplementation(async (id, args, ctx) => {
      if (id === outerKey && (outerKey !== innerKey || ++seen === 1)) {
        await gate;
        return original(id, args, ctx);
      }
      const out = await original(id, args, ctx);
      if (id === innerKey) release();
      return out;
    });
  }

  it('two nested writes on the SAME scope: neither claims the other\'s effect (R13)', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);
    _resetInFlightForTest();
    nestCalls(plugin, 'signal.setBool');

    // Both drive StartSignal (true) to false, so a change genuinely happens
    // inside the shared window and the two calls cannot be told apart.
    await Promise.all([
      handleMessage(JSON.stringify({
        type: 'call', id: 710, tool: 'web_execute',
        arguments: { command: 'signal.setBool', args: JSON.stringify({ name: 'StartSignal', value: false }) },
      })),
      handleMessage(JSON.stringify({
        type: 'call', id: 711, tool: 'web_execute',
        arguments: { command: 'signal.setBool', args: JSON.stringify({ name: 'StartSignal', value: false }) },
      })),
    ]);

    expect(sent).toHaveLength(2);
    const deltas = sent.map((_, i) => payloadOf(sent, i).delta as
      { changed?: string[]; ambiguous?: true; noop?: true; why?: string });

    for (const d of deltas) {
      expect(d).toBeTruthy();
      // The one that observed a change must ADMIT it cannot attribute it; the
      // one that observed none may still say `noop` — "nothing happened" needs
      // no attribution. What is forbidden is an attributed `changed` list.
      if (d.ambiguous) {
        expect(d.changed).toEqual([]);
        expect(d.why).toContain('overlapping call');
      } else {
        expect(d.noop, 'an unattributed change was reported as this call\'s effect').toBe(true);
      }
    }
    expect(deltas.some((d) => d.ambiguous === true)).toBe(true);
  });

  it('a nested write on a DIFFERENT scope stays unambiguous', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);
    _resetInFlightForTest();
    nestCalls(plugin, 'signal.setBool', 'signal.setFloat');

    // Same nesting, different signals — the scopes do not touch, so both
    // deltas stay attributable. Overlap must cost precision only where it
    // genuinely exists.
    await Promise.all([
      handleMessage(JSON.stringify({
        type: 'call', id: 720, tool: 'web_execute',
        arguments: { command: 'signal.setBool', args: JSON.stringify({ name: 'StartSignal', value: false }) },
      })),
      handleMessage(JSON.stringify({
        type: 'call', id: 721, tool: 'web_execute',
        arguments: { command: 'signal.setFloat', args: JSON.stringify({ name: 'SpeedSignal', value: 9.5 }) },
      })),
    ]);

    for (let i = 0; i < 2; i++) {
      const v = payloadOf(sent, i).delta as { ambiguous?: true; changed: string[] };
      expect(v.ambiguous, `frame ${i} should be attributable`).toBeUndefined();
      expect(v.changed).toHaveLength(1);
    }
  });

  it('web_describe is dispatchable and reports the mock viewer\'s state', async () => {
    const { plugin } = setupPlugin();
    const { handleMessage, sent } = createMessageHandler(plugin);

    await handleMessage(JSON.stringify({
      type: 'call', id: 730, tool: 'web_describe', arguments: {},
    }));

    const payload = payloadOf(sent);
    expect((payload.runtime as { driveCount: number }).driveCount).toBe(1);
    expect((payload.runtime as { signalCount: number }).signalCount).toBe(2);
    expect(payload.next).toBeTruthy();
    // read-only: no delta of its own
    expect(payload.delta).toBeUndefined();
  });
});
