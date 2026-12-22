// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from './rv-viewer';
import type { RenderingMode } from './sim-rendering-settings-store';
import { viewerService, isUsageLocked } from './hmi/usage-gate';
import { commandRegistry } from './hmi/rv-command-registry';
import { getConnectLease, sameConnectDocument } from './hmi/connect-document-lease';
import { getConnectWriteSeat, requestWriteSeatTakeover } from './hmi/connect-write-seat';
import { getPluginBindingState } from './rv-plugin-binding-state';
import { getProjectStore } from './project/project-store';
import { isServiceDocumentOpen } from './hmi/connect-state';

export interface ServiceStateFrame {
  type: 'service-state';
  ready: boolean;
  modelLoaded: boolean;
  simTime: number;
  executedStepsPerSecond: number;
  renderingMode: RenderingMode;
  ownsDocument: boolean;
  reason: string | null;
  loopPace: number | null;
}

interface ServiceChannel {
  registerInternalTool(name: string, handler: (args: Record<string, unknown>) => unknown): () => void;
  sendServiceState(frame: ServiceStateFrame): boolean;
}

/** The project named in the service URL must be the one actually open (an unknown id falls back to the default model). */
function requestedProjectOpen(): boolean {
  const wanted = viewerService.project.trim().toLowerCase();
  if (!wanted) return true;
  const project = getProjectStore().getSnapshot().project;
  return !!project && [project.id, project.canonicalName, project.name].some(v => typeof v === 'string' && v.toLowerCase() === wanted);
}

/** Same load-meter availability as diagnose, without a new runtime import in the service path. */
function serviceLoopPace(viewer: RVViewer): number | null {
  const load = viewer.simLoad;
  if (viewer.simulationKernel?.mode === 'des' || load?.active !== true) return null;
  // Match isSimLoadFresh: only active samples less than one second old are current.
  const age = performance.now() - load.sampleAtMs;
  if (!(age >= 0 && age < 1000) || !Number.isFinite(load.loopPace)) return null;
  const rounded = Math.round(load.loopPace * 1000) / 1000;
  return Number.isFinite(rounded) ? rounded : null;
}

export function viewerServiceState(viewer: RVViewer): ServiceStateFrame {
  const clock = viewer.loop.clockStatus;
  const lease = getConnectLease();
  const modelLoaded = !!viewer.currentModelRoot && !viewer.sceneLoadGate.loading && viewer.placements.state === 'idle';
  // A project-scoped gateway (`--project-root`) reads the project's configuration itself and has no
  // document lease at all: the tab owns the document by holding the gateway's single write seat.
  const seat = getConnectWriteSeat();
  // plan-2687 F5: no longer true merely because seats are unsupported: the requested document must be
  // the open one (it is what the tab reported to /project/active-document) and the seat must be ours.
  const ownsDocument = lease.supported && lease.projectScoped
    ? !lease.error && isServiceDocumentOpen() && (!seat.supported || seat.mine)
    : !!lease.leaseId && !!lease.document && !lease.switching && !lease.error
      && (!lease.webDocument || sameConnectDocument(lease.document, lease.webDocument));
  const binding = getPluginBindingState();
  const hasCode = binding.kind !== 'none';
  const reason = !viewerService.sessionId || isUsageLocked() ? 'terms not confirmed'
    : hasCode && !viewerService.trustProjectCode ? 'project code not trusted'
    : !modelLoaded ? 'loading'
    : !requestedProjectOpen() ? 'project not loadable'
    : hasCode && binding.kind !== 'loaded' ? 'project code not loaded'
    : !ownsDocument ? lease.refusal ? 'document in use' : 'document not owned'
    : viewer.isSimulationPaused ? 'paused'
    : !viewer.loop.isRunning || !viewer.loop.integrationEnabled ? 'simulation not running' : null;
  return {
    type: 'service-state', ready: reason === null, modelLoaded,
    simTime: viewer.simTime, executedStepsPerSecond: clock.executedStepsPerSecond,
    renderingMode: clock.renderingMode, ownsDocument, reason, loopPace: serviceLoopPace(viewer),
  };
}

let claiming = false;
/**
 * A project-scoped gateway has no lease to activate, so the service tab claims the write seat itself,
 * but only while it is free: a seat another session holds is never taken (one-writer rule), the state
 * then reports `document not owned`.
 */
export async function claimServiceWriteSeat(): Promise<void> {
  const lease = getConnectLease();
  const seat = getConnectWriteSeat();
  if (claiming || !viewerService.sessionId || !lease.supported || !lease.projectScoped
    || !seat.supported || seat.mine || seat.failClosed || seat.holder || seat.used > 0) return;
  claiming = true;
  // plan-2687 fix 2/3: the notify after a won seat follows the seat itself (connect-service-target), for this
  // takeover and for an implicit win at the first write alike.
  try { await requestWriteSeatTakeover({}); }
  catch { /* the next tick retries */ }
  finally { claiming = false; }
}

/** Only internal service operations enter here; mutations keep the registry's rules. */
export function installViewerService(channel: ServiceChannel, viewer: RVViewer): () => void {
  if (!viewerService.sessionId) return () => {};
  // E2a: the headless service tab counts as AI control on; internal service tools ignore Settings > AI and exist only in the attested tab.
  let tests: Promise<ReturnType<typeof import('./testing/service-tests').createServiceTests>> | undefined;
  const state = () => viewerServiceState(viewer);
  const execute = async (id: string, args: unknown) => {
    const result = await commandRegistry.execute(id, args, { viewer, origin: 'ui' });
    if (!result.ok) throw new Error(result.reason);
    return result.value;
  };
  const unregister = [
    channel.registerInternalTool('service.state', state),
    channel.registerInternalTool('service.tests', async args => {
      tests ??= import('./testing/service-tests').then(m => m.createServiceTests(viewer));
      return (await tests).handle(args);
    }),
    channel.registerInternalTool('service.sim', args => {
      switch (args.action) {
        case 'reset': return execute('sim.reset', {});
        case 'pause': return execute('sim.playPause', { paused: true });
        case 'resume': return execute('sim.playPause', { paused: false });
        default: throw new Error('action must be reset, pause or resume');
      }
    }),
    channel.registerInternalTool('service.rendering', args => execute('sim.rendering.set', { mode: args.mode })),
  ];
  const timer = setInterval(() => {
    if (!viewerService.sessionId) return;
    void claimServiceWriteSeat();
    channel.sendServiceState(state());
  }, 2000);
  return () => { clearInterval(timer); unregister.forEach(remove => remove()); void tests?.then(t => t.dispose()); };
}
