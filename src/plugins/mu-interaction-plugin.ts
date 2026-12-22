// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { isEditableEvent } from '../core/rv-editable-target';
import { handMoveCursor, setHandMoveDragCursor } from '../core/engine/rv-hand-move-cursor';

/**
 * MU interaction views (plans 567/2001). `mu.delete` keeps its Commissioning
 * policy. `mu.move`, pointer/ray gestures and runtime handles use the shared
 * hand-move readiness: HMI (release-gated) or Commissioning (ungated), running
 * or paused, never editor. DES and remote carrier ownership still refuse.
 *
 * Commissioning keeps the eager manipulation/hold kernel and conveyor-only
 * drops of a single carrier. HMI loads the shared hand-move adapter on demand;
 * its free drops park the user hold and conveyor drops release it. Continuous gestures call that engine directly; discrete
 * context-menu actions dispatch `mu.move` through the registry. No document
 * edit, history step or macro line is created.
 *
 * MuReconciler registers runtime clones in the existing pick pipeline. The
 * planner owns its reconciler only outside this plugin's modes. Pooled and
 * physics-owned MUs remain excluded. Reset restores authored MU snapshots.
 */

import {
  BoxGeometry, EdgesGeometry, LineBasicMaterial, LineSegments, Plane, Raycaster, Vector2, Vector3,
} from 'three';
import type { Intersection, Mesh, Object3D } from 'three';
import type { RVViewer } from '../core/rv-viewer';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { ModeId } from '../core/rv-mode-manager';
import type { LoadResult } from '../core/engine/rv-scene-loader';
import type { RVMovingUnit, InstancedMovingUnit } from '../core/engine/rv-mu';
import type { RVTransportManager } from '../core/engine/rv-transport-manager';
import type { RVTransportSurface } from '../core/engine/rv-transport-surface';
import type { ContextMenuTarget } from '../core/hmi/context-menu-store';
import { keyEventBelongsToViewer } from '../core/engine/rv-selection-manager';
import {
  commandRegistry,
  CommandError,
  type CommandArgType,
  type CommandContext,
  type CommandDescriptor,
  type CommandImpl,
  type CommandMcpMirror,
  type CommandRegistry,
} from '../core/hmi/rv-command-registry';
import {
  REASON_GONE,
  REASON_POOLED,
  carrierOf,
  beginUserDrag, cancelUserDrag, commitUserDrag, previewUserDrag, isLiveCarrier,
  type MuDragSession,
  deleteMU,
  resolveCarrierById,
} from '../core/engine/rv-mu-manipulation';
import { MuReconciler } from '../core/engine/rv-mu-reconciler';
import type { MuHandDrag, MuHandDrop } from '../core/engine/rv-hand-move-mu';
import type { MuMoveArgs } from '../core/engine/rv-mu-move-command';
import { muHandReadiness } from '../core/engine/rv-hand-move-readiness';
import { isReleased } from '../core/rv-release-gate';
import type { MuHandGizmo } from '../core/engine/rv-hand-move-mu-gizmo';
import { canvasPointerTools } from '../core/engine/rv-canvas-pointer-tools';

type AnyMU = RVMovingUnit | InstancedMovingUnit;

// ─── The one rule (UI + MCP) ────────────────────────────────────────────

export const REASON_MODE = 'Workpiece carriers can be removed or moved only in the Commissioning workspace';
export const REASON_DES = 'Not available while the DES kernel runs the simulation';
export const REASON_MULTIUSER = 'Not available in a multiuser client session — the server owns the carriers';
export const REASON_NO_TRANSPORT = 'No transport simulation loaded';
export const muNotFound = (id: number): string =>
  `No carrier with id ${id} — ids come from web_query("transport.status", {}) (mus[].id)`;

/**
 * The shared guard of every manipulation (SOL #10): the Commissioning
 * workspace, the continuous kernel, no multiuser client role, a loaded
 * transport simulation. Null = allowed. Checked before a gesture starts, by
 * `enabled()`, and again immediately before the mutation.
 */
export function muManipulationGuard(viewer: RVViewer | null | undefined): string | null {
  const tm = viewer?.transportManager ?? null;
  if (!viewer || !tm) return REASON_NO_TRANSPORT;
  if ((viewer.modes?.activeMode ?? null) !== 'commissioning') return REASON_MODE;
  if (viewer.simulationKernel?.mode === 'des') return REASON_DES;
  // Set by the multiuser plugin on the first server MU sync (plan-516 guard).
  if (tm.preplacedActivationBlocked) return REASON_MULTIUSER;
  return null;
}

/**
 * The carrier a picked node belongs to: walk up to the node of a registered
 * carrier (`_muRef`, both reconcilers) or of a pre-placed MU, then to the
 * carrier of a passive load (SOL #2). Null when the node is no carrier.
 */
export function resolveMuFromNode(tm: RVTransportManager | null | undefined, node: Object3D | null | undefined): RVMovingUnit | null {
  if (!tm || !node) return null;
  for (let cur: Object3D | null = node; cur; cur = cur.parent) {
    const ref = cur.userData?._muRef as RVMovingUnit | undefined;
    if (ref && !ref.isInstanced) return carrierOf(ref);
    for (const mu of tm.preplacedMUs) if (mu.node === cur) return carrierOf(mu);
  }
  return null;
}

// ─── Commands ───────────────────────────────────────────────────────────

export interface MuDeleteArgs { readonly id: number }

export const MU_DELETE_COMMAND = 'mu.delete';
export const MU_MOVE_COMMAND = 'mu.move';

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function liveCarrier(ctx: CommandContext, id: unknown): AnyMU | string {
  const guard = muManipulationGuard(ctx.viewer);
  if (guard) return guard;
  if (!finite(id)) return 'id is required (a number from web_query("transport.status", {}) mus[].id)';
  const mu = resolveCarrierById(ctx.viewer.transportManager as RVTransportManager, id);
  if (!mu) return muNotFound(id);
  if (mu.isInstanced) return REASON_POOLED;
  return mu;
}

/** Selection paths that point into `node`'s subtree (cleanup after a delete). */
function dropSelectionUnder(viewer: RVViewer, node: Object3D): void {
  const sm = viewer.selectionManager;
  const reg = viewer.registry;
  if (!sm || !reg) return;
  const sel = sm.getSnapshot().selectedPaths;
  const keep = sel.filter((p) => {
    for (let n: Object3D | null = reg.getNode(p) ?? null; n; n = n.parent) if (n === node) return false;
    return true;
  });
  if (keep.length !== sel.length) sm.selectPaths(keep);
}

const muDelete: CommandImpl<MuDeleteArgs, Record<string, unknown>> = {
  enabled: (ctx, a) => {
    const mu = liveCarrier(ctx, a?.id);
    return typeof mu === 'string' ? { reason: mu } : true;
  },
  run: (ctx, a) => {
    // Re-check immediately before the mutation (SOL #10).
    const mu = liveCarrier(ctx, a.id);
    if (typeof mu === 'string') throw new CommandError(mu);
    const node = mu.node;
    const r = deleteMU(ctx.viewer.transportManager as RVTransportManager, mu);
    if (!r.ok) throw new CommandError(r.reason);
    dropSelectionUnder(ctx.viewer, node);
    ctx.viewer.markRenderDirty?.();
    return {
      id: r.id,
      name: r.name,
      removed: r.removed,
      preplaced: r.preplaced,
      releasedHold: r.releasedHold,
      ...(r.preplaced ? { note: 'Authored carrier — a simulation reset brings it back' } : {}),
    };
  },
};

/** Move policy is shared with Movables; delete retains its Commissioning policy. */
export function muMoveGuard(viewer: RVViewer): string | null { return muHandReadiness(viewer)?.reason ?? null; }

type P = CommandMcpMirror['params'][number];
const req = (name: string, type = 'string'): P => ({ name, type, required: true });
const opt = (name: string, type = 'string'): P => ({ name, type, required: false });

/** Build the two carrier commands (testable seam: no registry side effect). */
export function createMuCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  const del: CommandDescriptor<MuDeleteArgs, Record<string, unknown>> = {
    id: MU_DELETE_COMMAND,
    label: 'Remove workpiece carrier',
    shortcut: 'Delete',
    readOnly: false,
    // Not `destructive`: the hint is kept for tools that can destroy what the
    // caller did not name (rv-mcp-tool-conventions) — this removes the named
    // carrier, simulation state that a reset restores for authored carriers.
    scope: 'none',
    available: true,
    unavailableReason: 'Not available',
    buttonKey: (a) => `mu.delete:${a?.id ?? ''}`,
    mcp: { tool: 'web_mu_delete', params: [req('id', 'number')] },
    argsSchema: { id: 'number' } as Readonly<Record<string, CommandArgType>>,
    eagerImpl: muDelete,
    impl: () => Promise.resolve(muDelete),
  };
  const move: CommandDescriptor<MuMoveArgs, Record<string, unknown>> = {
    id: MU_MOVE_COMMAND,
    label: 'Move workpiece carrier',
    readOnly: false,
    macro: false,
    scope: 'none',
    available: true,
    unavailableReason: 'Not available',
    buttonKey: (a) => `mu.move:${a?.id ?? ''}`,
    mcp: {
      tool: 'web_mu_move',
      params: [opt('id', 'number'), opt('ids', 'number[]'), opt('x', 'number'), opt('y', 'number'), opt('z', 'number'), opt('surface'), opt('free', 'boolean'), opt('yawDeltaDeg', 'number'), opt('gizmo', 'boolean')],
    },
    argsSchema: { id: 'number', ids: 'number[]', x: 'number', y: 'number', z: 'number', surface: 'string', free: 'boolean', yawDeltaDeg: 'number', gizmo: 'boolean' },
    impl: () => import('../core/engine/rv-mu-move-command').then(m => m.muMove),
  };
  return [del as unknown as CommandDescriptor<never, unknown>, move as unknown as CommandDescriptor<never, unknown>];
}

const registered = new WeakSet<CommandRegistry>();

/** Idempotent eager registration of the carrier commands. */
export function ensureMuCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const d of createMuCommandDescriptors()) registry.register(d);
  registry.register({
    id: 'mu.spawn', label: 'Spawn moving unit', scope: 'none', readOnly: false,
    sensitiveArgs: ['scope'],
    available: true, unavailableReason: 'MU spawning unavailable',
    argsSchema: { source: 'string', at: 'object', data: 'object', scope: 'string' },
    impl: () => import('../core/testing/mu-spawn-command').then(m => m.muSpawn),
  });
  registry.register({
    id: 'mu.list', scope: 'none', readOnly: true,
    label: 'List moving units including passive loads. Each entry gives carrier ({id, path} or null) and loads (direct load IDs).',
    available: true, unavailableReason: 'MU state unavailable',
    argsSchema: { sensor: 'string', path: 'string', near: 'number[]', radiusMm: 'number' },
    impl: () => import('../core/engine/rv-mu-list-command').then(m => m.muList),
  });
}

// ─── Plugin ─────────────────────────────────────────────────────────────

/** Screen pixels the pointer may travel before a press on a carrier becomes a drag. */
const DRAG_THRESHOLD_PX = 4;
const HINT_MS = 2200;
const COLOR_OK = 0x2ecc71;
const COLOR_BAD = 0xe74c3c;

interface PendingPress {
  readonly mu: RVMovingUnit;
  readonly selectPath: string;
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  readonly additive: boolean;
}

/** `pointerId` of a ray drag — never compared with a pointer event (`source` is checked first). */
const RAY_POINTER_ID = -1;

interface ActiveDrag {
  readonly session: MuHandDrag | MuDragSession;
  readonly mu: RVMovingUnit;
  /** Who drives the gesture: a pointer (mouse/touch) or a ray (flystick, plan-2215 Phase 7). */
  readonly source: 'pointer' | 'ray';
  readonly pointerId: number;
  readonly model: Object3D | null;
  readonly planes: Mesh[];
  readonly grabPlane: Plane;
  /** Last preview: drop point + surface (null = off every surface). */
  readonly point: Vector3;
  surface: RVTransportSurface | null;
  valid: boolean;
  drop: MuHandDrop | null;
  prevControls: boolean;
}

interface LoadingDrag {
  readonly mu: RVMovingUnit;
  readonly source: 'pointer' | 'ray';
  readonly pointerId: number;
  readonly model: Object3D | null;
  pointer: { clientX: number; clientY: number } | null;
  ray: { origin: Vector3; direction: Vector3 } | null;
  released: boolean;
}

export class MuInteractionPlugin implements RVViewerPlugin {
  readonly id = 'mu-interaction';
  readonly modes: ModeId[] = ['commissioning', 'hmi'];

  private viewer: RVViewer | null = null;
  private reconciler: MuReconciler | null = null;
  private active = false;
  private handModule: typeof import('../core/engine/rv-hand-move-mu') | null = null;
  private loadingDrag: LoadingDrag | null = null;
  private press: PendingPress | null = null;
  private drag: ActiveDrag | null = null;
  private muGizmo: MuHandGizmo | null = null;
  private gizmoGeneration = 0;
  private outline: LineSegments | null = null;
  private hintEl: HTMLDivElement | null = null;
  private hintTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly unsubs: Array<() => void> = [];

  // Pre-allocated pointer scratch (no GC per move).
  private readonly raycaster = new Raycaster();
  private readonly ndc = new Vector2();
  private readonly hits: Intersection[] = [];
  private readonly planeHit = new Vector3();

  init(viewer: RVViewer): void {
    this.viewer = viewer;
    ensureMuCommandsRegistered();
    this.unsubs.push(
      viewer.on('simulation-reset', () => { this.abortDrag(); this.hideGizmo(); }),
      viewer.on('mode-changing', () => { this.abortDrag(); this.hideGizmo(); }),
      // Shared modes receive no leave/enter hooks from ModeManager. Reconcile
      // participation after its activeMode changes, including gate-off HMI.
      viewer.on('mode-changed', () => {
        const mode = viewer.modes?.activeMode;
        if ((mode === 'hmi' || mode === 'commissioning') && !viewer.isPluginDisabled?.(this.id))
          this.onModeActivate(mode, viewer);
      }),
    );
  }

  onModelLoaded(_result: LoadResult, _viewer: RVViewer): void {
    this.abortDrag();
  }

  onModelCleared(): void {
    this.hideGizmo();
    this.abortDrag();
    this.reconciler?.disposeAll();
  }

  onModeActivate(mode: ModeId, viewer: RVViewer): void {
    this.viewer = viewer;
    if (mode === 'hmi' && !isReleased('movable.handMove')) {
      if (this.active) this.onModeDeactivate(null, viewer);
      return;
    }
    if (mode === 'hmi') this.prefetchHandMove();
    if (this.active) return;
    this.active = true;
    this.reconciler = new MuReconciler({
      viewer,
      getMUs: () => viewer.transportManager?.mus ?? [],
      onSelectionDropped: () => viewer.selectionManager?.refreshHighlight?.(),
    });
    this.registerContextMenu(viewer);
    window.addEventListener('pointerdown', this.onPointerDown, true);
    window.addEventListener('pointermove', this.onPointerMove, true);
    window.addEventListener('pointerup', this.onPointerUp, true);
    window.addEventListener('pointercancel', this.onPointerCancel, true);
    window.addEventListener('keydown', this.onKeyDown, true);
    viewer.renderer?.domElement?.addEventListener('lostpointercapture', this.onLostCapture);
  }

  onModeDeactivate(_mode: ModeId | null, viewer: RVViewer): void {
    if (!this.active) return;
    this.active = false;
    this.hideGizmo();
    this.abortDrag();
    this.press = null;
    window.removeEventListener('pointerdown', this.onPointerDown, true);
    window.removeEventListener('pointermove', this.onPointerMove, true);
    window.removeEventListener('pointerup', this.onPointerUp, true);
    window.removeEventListener('pointercancel', this.onPointerCancel, true);
    window.removeEventListener('keydown', this.onKeyDown, true);
    viewer.renderer?.domElement?.removeEventListener('lostpointercapture', this.onLostCapture);
    viewer.contextMenu?.unregister(this.id);
    this.reconciler?.disposeAll();
    this.reconciler = null;
    this.hideHint();
    this.disposeOutline();
  }

  onRender(): void {
    if (!this.active) return;
    if (this.viewer?.modes?.activeMode === 'hmi' && !isReleased('movable.handMove')) {
      this.onModeDeactivate(null, this.viewer); return;
    }
    this.reconciler?.reconcile();
    if (this.drag && ('validate' in this.drag.session ? !this.drag.session.validate()
      : !this.viewer?.transportManager || !isLiveCarrier(this.viewer.transportManager, this.drag.mu) || this.drag.mu.heldBy !== 'user')) this.abortDrag();
    if (this.muGizmo && !this.muGizmo.update()) this.muGizmo = null;
  }

  dispose(): void {
    if (this.viewer && this.active) this.onModeDeactivate(null, this.viewer);
    for (const u of this.unsubs) u();
    this.unsubs.length = 0;
    this.hintEl?.remove();
    this.hintEl = null;
  }

  /** True while a drag is pending or holds a carrier (tests, diagnostics). */
  get dragging(): boolean { return this.drag !== null || this.loadingDrag !== null; }

  private prefetchHandMove(): void {
    void import('../core/engine/rv-hand-move-mu').then(module => { this.handModule = module; }).catch(() => { /* A press retries and reports load errors. */ });
  }

  private hideGizmo(): void { ++this.gizmoGeneration; this.muGizmo?.dispose(); this.muGizmo = null; }
  async setGizmo(mus: readonly RVMovingUnit[], on: boolean): Promise<void> {
    this.hideGizmo();
    if (!on) return;
    this.abortDrag();
    const viewer = this.viewer;
    if (!viewer || !this.active) throw new CommandError('MU interaction is inactive');
    const generation = this.gizmoGeneration;
    const root = viewer.currentModelRoot;
    const [module, facade] = await Promise.all([
      import('../core/engine/rv-hand-move-mu-gizmo'), import('../core/facades/hand-move-facade'),
    ]);
    if (generation !== this.gizmoGeneration || root !== viewer.currentModelRoot || !this.active) throw new CommandError(REASON_GONE);
    const guard = muMoveGuard(viewer);
    if (guard) throw new CommandError(guard);
    this.muGizmo = new module.MuHandGizmo(viewer, facade.handMoveFacade(viewer), mus.map(mu => mu.node), reason => this.showHintAtCanvas(reason));
    viewer.markRenderDirty();
  }

  // ── Context menu ──────────────────────────────────────────────────────

  private registerContextMenu(viewer: RVViewer): void {
    const muOf = (t: ContextMenuTarget): RVMovingUnit | null => resolveMuFromNode(viewer.transportManager, t.node);
    viewer.contextMenu.register({
      pluginId: this.id,
      items: [
        {
          id: 'mu.move-gizmo', label: 'Move workpiece carrier', order: 10,
          condition: t => viewer.modes?.activeMode === 'hmi' && muMoveGuard(viewer) === null && muOf(t) !== null,
          command: { id: MU_MOVE_COMMAND, args: t => {
            const mu = muOf(t)!;
            const selected = this.selectedCarriers();
            return { ids: (selected.includes(mu) ? selected : [mu]).map(mu => mu.id), gizmo: true };
          } },
        },
        {
          id: 'mu.remove',
          label: 'Remove workpiece carrier',
          order: 20,
          danger: true,
          shortcut: 'Del',
          condition: (t) => muManipulationGuard(viewer) === null && muOf(t) !== null,
          command: { id: MU_DELETE_COMMAND, args: (t) => ({ id: muOf(t)?.id ?? -1 }) },
        },
        {
          // F9: in DES / a multiuser client the entry stays visible with the reason.
          id: 'mu.remove-unavailable',
          label: () => `Remove workpiece carrier — ${muManipulationGuard(viewer) ?? ''}`,
          order: 20,
          condition: (t) => {
            const g = muManipulationGuard(viewer);
            return g !== null && g !== REASON_MODE && muOf(t) !== null;
          },
          action: () => { /* informational: the reason is the label */ },
        },
      ],
    });
  }

  // ── Delete key ────────────────────────────────────────────────────────

  private readonly onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape' && this.dragging) {
      e.stopImmediatePropagation();
      e.preventDefault();
      this.abortDrag();
      return;
    }
    if (e.key !== 'Delete') return;
    const viewer = this.viewer;
    if (!viewer || !this.active || this.drag) return;
    if (viewer.modes?.activeMode !== 'commissioning') return;
    if (!keyEventBelongsToViewer(e, viewer.keyboardScope, viewer.keyboardScopeIsPrimary)) return;
    if (isEditableEvent(e)) return;
    const mus = this.selectedCarriers();
    if (mus.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    void this.deleteCarriers(mus, 'shortcut');
  };

  /** The distinct carriers of the current selection. */
  selectedCarriers(): RVMovingUnit[] {
    const viewer = this.viewer;
    const tm = viewer?.transportManager;
    if (!viewer || !tm) return [];
    const out: RVMovingUnit[] = [];
    for (const p of viewer.selectionManager?.getSnapshot().selectedPaths ?? []) {
      const mu = resolveMuFromNode(tm, viewer.registry?.getNode(p) ?? null);
      if (mu && !out.includes(mu)) out.push(mu);
    }
    return out;
  }

  /**
   * Delete `mus` through the registry command (one dispatch each). Several
   * carriers ask for a confirmation first — the action has no undo (it is
   * simulation state, not a document edit).
   */
  async deleteCarriers(mus: readonly RVMovingUnit[], origin: 'ui' | 'shortcut' = 'ui'): Promise<number> {
    const viewer = this.viewer;
    if (!viewer || mus.length === 0) return 0;
    const guard = muManipulationGuard(viewer);
    if (guard) { this.showHintAtCanvas(guard); return 0; }
    if (mus.length > 1 && typeof window !== 'undefined' && typeof window.confirm === 'function'
      && !window.confirm(`Remove ${mus.length} workpiece carriers? This cannot be undone (a simulation reset restores authored carriers).`)) {
      return 0;
    }
    let n = 0;
    for (const mu of mus) {
      const r = await commandRegistry.execute(MU_DELETE_COMMAND, { id: mu.id }, { origin, viewer });
      if (r.ok) n++;
      else this.showHintAtCanvas(r.reason);
    }
    return n;
  }

  // ── Drag gesture ──────────────────────────────────────────────────────

  private readonly onPointerDown = (e: PointerEvent): void => {
    const viewer = this.viewer;
    if (!viewer || !this.active || e.button !== 0 || this.dragging || this.muGizmo) return;
    if (viewer.modes?.activeMode === 'hmi' && !isReleased('movable.handMove')) return;
    const canvas = viewer.renderer?.domElement;
    if (!canvas || e.target !== canvas) return;
    const tools = canvasPointerTools.get(canvas);
    if (tools) for (const owns of tools) if (owns(e)) return;
    const hit = viewer.raycastManager?.raycastForRVNodeDetailed(e) ?? null;
    if (!hit) return;
    if (hit.instancedMU) { this.showHint(e, REASON_POOLED); return; }
    const mu = resolveMuFromNode(viewer.transportManager, viewer.registry?.getNode(hit.path) ?? null);
    if (!mu) return;
    // Claim the press: no orbit, no marquee, no click-select by the viewer —
    // a click without travel selects what was hit (the innermost pick owner,
    // rule 15a: a load is selectable on its own); a drag moves the carrier.
    e.stopImmediatePropagation();
    e.preventDefault();
    if (viewer.modes?.activeMode === 'hmi') this.prefetchHandMove();
    this.press = {
      mu, selectPath: hit.path, pointerId: e.pointerId,
      x: e.clientX, y: e.clientY, additive: e.shiftKey || e.ctrlKey || e.metaKey,
    };
  };

  private readonly onPointerMove = (e: PointerEvent): void => {
    // plan-2215 2.6: a render strategy took over — the press and a running drag are dropped
    // (the press itself is refused there already: `raycastForRVNodeDetailed` finds nothing).
    if (this.viewer?.pointerPickBlocked) {
      this.press = null;
      // A ray drag (flystick) is not a pointer gesture and keeps running.
      if (this.drag?.source === 'pointer' || this.loadingDrag?.source === 'pointer') this.abortDrag();
      return;
    }
    const press = this.press;
    if (press && !this.drag && e.pointerId === press.pointerId) {
      const dx = e.clientX - press.x;
      const dy = e.clientY - press.y;
      if (dx * dx + dy * dy < DRAG_THRESHOLD_PX * DRAG_THRESHOLD_PX) return;
      this.press = null;
      e.stopImmediatePropagation();
      this.startDrag(press.mu, e);
      return;
    }
    if (this.loadingDrag?.source === 'pointer' && this.loadingDrag.pointerId === e.pointerId) {
      e.stopImmediatePropagation(); e.preventDefault(); this.updateDrag(e); return;
    }
    const drag = this.drag;
    if (!drag || drag.source !== 'pointer' || e.pointerId !== drag.pointerId) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    this.updateDrag(e);
  };

  private readonly onPointerUp = (e: PointerEvent): void => {
    const press = this.press;
    if (press && e.pointerId === press.pointerId) {
      this.press = null;
      e.stopImmediatePropagation();
      const sm = this.viewer?.selectionManager;
      if (sm) {
        if (press.additive) sm.toggle(press.selectPath);
        else sm.select(press.selectPath);
      }
      return;
    }
    if (this.loadingDrag?.source === 'pointer' && this.loadingDrag.pointerId === e.pointerId && e.button === 0) {
      e.stopImmediatePropagation(); e.preventDefault(); this.updateDrag(e); this.finishDrag(e); return;
    }
    const drag = this.drag;
    if (!drag || drag.source !== 'pointer' || e.pointerId !== drag.pointerId || e.button !== 0) return;
    e.stopImmediatePropagation();
    e.preventDefault();
    this.finishDrag(e);
  };

  private readonly onPointerCancel = (e: PointerEvent): void => {
    if (this.press?.pointerId === e.pointerId) this.press = null;
    if (this.drag?.source === 'pointer' && this.drag.pointerId === e.pointerId
      || this.loadingDrag?.source === 'pointer' && this.loadingDrag.pointerId === e.pointerId) this.abortDrag();
  };

  private readonly onLostCapture = (e: PointerEvent): void => {
    if (this.drag?.source === 'pointer' && this.drag.pointerId === e.pointerId
      || this.loadingDrag?.source === 'pointer' && this.loadingDrag.pointerId === e.pointerId) this.abortDrag();
  };

  /**
   * Take `mu` with the pointer (public for tests). Refused — with a hint and
   * nothing changed — by the guard and by the engine (held, physics, gone).
   */
  startDrag(mu: RVMovingUnit, e: { clientX: number; clientY: number; pointerId: number }): boolean {
    if (!this.beginDrag(mu, 'pointer', e.pointerId, e)) return false;
    this.updateDrag(e);
    return true;
  }

  /**
   * Take `mu` with a world-space ray (plan-2215 Phase 7, flystick): the same
   * gesture as {@link startDrag} — guard, engine session, drop planes, preview —
   * with the ray instead of a screen position. Hints appear at the canvas corner.
   */
  startDragFromRay(mu: RVMovingUnit, origin: Vector3, direction: Vector3): boolean {
    if (!this.beginDrag(mu, 'ray', RAY_POINTER_ID, null)) return false;
    this.updateDragFromRay(origin, direction);
    return true;
  }

  private beginDrag(
    mu: RVMovingUnit, source: 'pointer' | 'ray', pointerId: number,
    hintAt: { clientX: number; clientY: number } | null,
  ): boolean {
    const viewer = this.viewer;
    const tm = viewer?.transportManager;
    // One gesture at a time: a second would leak the first session.
    if (!viewer || !tm || !this.active || this.dragging) return false;
    if (viewer.modes?.activeMode === 'hmi' && !isReleased('movable.handMove')) return false;
    const guard = muMoveGuard(viewer);
    if (guard) { this.hint(hintAt, guard); return false; }
    this.hideGizmo();
    let session: MuHandDrag | MuDragSession;
    if (viewer.modes?.activeMode === 'hmi') {
      if (!this.handModule) {
        const pending: LoadingDrag = { mu, source, pointerId, model: viewer.currentModelRoot ?? null,
          pointer: hintAt, ray: null, released: false };
        this.loadingDrag = pending;
        void import('../core/engine/rv-hand-move-mu').then(module => {
          this.handModule = module;
          if (this.loadingDrag !== pending) return;
          this.loadingDrag = null;
          if ((viewer.currentModelRoot ?? null) !== pending.model || viewer.transportManager !== tm || !this.active) return;
          if (!this.beginDrag(mu, source, pointerId, pending.pointer)) return;
          if (pending.ray) this.updateDragFromRay(pending.ray.origin, pending.ray.direction);
          else if (pending.pointer) this.updateDrag(pending.pointer);
          if (pending.released) this.finishDrag(pending.pointer ?? undefined);
        }).catch(error => {
          if (this.loadingDrag !== pending) return;
          this.loadingDrag = null; this.hint(pending.pointer, error instanceof Error ? error.message : String(error));
        });
        return true;
      }
      const selected = this.selectedCarriers();
      try { session = new this.handModule.MuHandDrag(viewer).attachCarriers(selected.includes(mu) ? [mu, ...selected.filter(m => m !== mu)] : [mu]); }
      catch (error) { this.hint(hintAt, error instanceof Error ? error.message : String(error)); return false; }
    } else {
      const legacy = beginUserDrag(tm, mu, viewer.collisionManager);
      if ('ok' in legacy) { this.hint(hintAt, legacy.reason); return false; }
      session = legacy;
    }

    // One drop plane per surface, built once per gesture (raycast candidates only).
    const planes: Mesh[] = [];
    for (const s of tm.surfaces) {
      const p = s.createDropPlane();
      if (p) planes.push(p);
    }
    mu.updateAABB();
    const drag: ActiveDrag = {
      session,
      mu,
      source,
      pointerId,
      model: viewer.currentModelRoot ?? null,
      planes,
      grabPlane: new Plane(new Vector3(0, 1, 0), -mu.aabb.min.y),
      point: new Vector3(),
      surface: null,
      valid: false,
      drop: null,
      prevControls: viewer.controls?.enabled ?? true,
    };
    this.drag = drag;
    if (viewer.controls) viewer.controls.enabled = false;
    const canvas = viewer.renderer?.domElement;
    if (canvas) {
      setHandMoveDragCursor(canvas, 'mu', true);
      canvas.style.cursor = handMoveCursor(canvas, 'grabbing')!;
      if (source === 'pointer') {
        try { canvas.setPointerCapture(pointerId); } catch { /* synthetic pointer */ }
      }
    }
    this.ensureOutline(viewer);
    return true;
  }

  /** Pointer moved during a drag: screen position → ray → {@link dragAlongRay}. */
  updateDrag(e: { clientX: number; clientY: number }): void {
    const viewer = this.viewer;
    if (this.loadingDrag?.source === 'pointer') {
      this.loadingDrag.pointer = { clientX: e.clientX, clientY: e.clientY }; return;
    }
    if (!viewer || !this.drag) return;
    const canvas = viewer.renderer?.domElement;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const w = rect.width || 1;
    const h = rect.height || 1;
    this.ndc.set(((e.clientX - rect.left) / w) * 2 - 1, -((e.clientY - rect.top) / h) * 2 + 1);
    this.raycaster.setFromCamera(this.ndc, viewer.camera);
    this.dragAlongRay(this.raycaster.ray.origin, this.raycaster.ray.direction, e);
  }

  /** A world-space ray moved during a drag (plan-2215 Phase 7) — same step as {@link updateDrag}. */
  updateDragFromRay(origin: Vector3, direction: Vector3): void {
    if (this.loadingDrag?.source === 'ray') {
      this.loadingDrag.ray = { origin: origin.clone(), direction: direction.clone() }; return;
    }
    this.dragAlongRay(origin, direction, null);
  }

  /** The ONE drag step of both inputs: ray → drop plane (or the grab height) → preview. */
  private dragAlongRay(
    origin: Vector3, direction: Vector3, hintAt: { clientX: number; clientY: number } | null,
  ): void {
    const viewer = this.viewer;
    const drag = this.drag;
    const tm = viewer?.transportManager;
    if (!viewer || !drag || !tm) return;
    this.raycaster.set(origin, direction);
    this.hits.length = 0;
    this.raycaster.intersectObjects(drag.planes, false, this.hits);
    let surface: RVTransportSurface | null = null;
    if (this.hits.length > 0) {
      drag.point.copy(this.hits[0].point);
      surface = (this.hits[0].object.userData?._rvDropSurfaceInstance as RVTransportSurface | undefined) ?? null;
    } else if (this.raycaster.ray.intersectPlane(drag.grabPlane, this.planeHit)) {
      drag.point.copy(this.planeHit);
    } else {
      return;
    }
    let check: { ok: boolean; reason: string | null; surface: RVTransportSurface | null };
    try {
      if ('preview' in drag.session) {
        drag.drop = this.handModule!.muPointerDrop(drag.mu, drag.point, surface);
        check = drag.session.preview(drag.drop);
      } else check = previewUserDrag(tm, drag.session, drag.point, surface);
    } catch (error) { this.hint(hintAt, error instanceof Error ? error.message : String(error)); this.abortDrag(); return; }
    drag.surface = check.surface;
    drag.valid = check.ok;
    this.updateOutline(drag.mu, check.ok);
    if (check.ok) this.hideHint();
    else if (check.reason) this.hint(hintAt, check.reason);
    viewer.markRenderDirty?.();
  }

  /**
   * Release: commit through the engine (re-checked), or put the carrier back.
   * Without a screen position (ray drag, plan-2215 Phase 7) hints appear at the canvas corner.
   */
  finishDrag(e?: { clientX: number; clientY: number }): void {
    if (this.loadingDrag) { this.loadingDrag.released = true; return; }
    const viewer = this.viewer;
    const drag = this.drag;
    const tm = viewer?.transportManager;
    if (!viewer || !drag || !tm) return;
    // Re-check the guard and the model right before the mutation (SOL #10).
    const guard = muMoveGuard(viewer)
      ?? ((viewer.currentModelRoot ?? null) !== drag.model ? REASON_GONE : null);
    if (guard || !drag.valid) {
      if ('cancel' in drag.session) drag.session.cancel();
      else cancelUserDrag(tm, drag.session, viewer.collisionManager);
      if (guard) this.hint(e ?? null, guard);
    } else {
      try {
        if ('commit' in drag.session) {
          if (drag.drop) drag.session.commit(drag.drop); else drag.session.cancel();
          this.hideHint();
        } else {
          const result = commitUserDrag(tm, drag.session, drag.point, drag.surface, viewer.collisionManager);
          if (!result.ok) this.hint(e ?? null, result.reason); else this.hideHint();
        }
      }
      catch (error) { this.hint(e ?? null, error instanceof Error ? error.message : String(error)); }
    }
    this.endDrag();
  }

  /** Cancel a running gesture (Esc, pointercancel, capture loss, reset, mode or model change). */
  abortDrag(): void {
    this.loadingDrag = null;
    this.press = null;
    const drag = this.drag;
    if (!drag) return;
    const tm = this.viewer?.transportManager;
    if (tm) {
      if ('cancel' in drag.session) drag.session.cancel();
      else cancelUserDrag(tm, drag.session, this.viewer?.collisionManager);
    }
    this.endDrag();
  }

  private endDrag(): void {
    const drag = this.drag;
    const viewer = this.viewer;
    this.drag = null;
    if (!drag || !viewer) return;
    if (viewer.controls) viewer.controls.enabled = drag.prevControls;
    const canvas = viewer.renderer?.domElement;
    if (canvas) {
      setHandMoveDragCursor(canvas, 'mu', false);
      canvas.style.cursor = handMoveCursor(canvas, '')!;
      if (drag.source === 'pointer') {
        try { canvas.releasePointerCapture(drag.pointerId); } catch { /* not captured */ }
      }
    }
    if (this.outline) this.outline.removeFromParent();
    viewer.markRenderDirty?.();
  }

  // ── Preview outline + hint ────────────────────────────────────────────

  private ensureOutline(viewer: RVViewer): void {
    if (!this.outline) {
      const box = new BoxGeometry(1, 1, 1);
      const edges = new EdgesGeometry(box);
      box.dispose();
      this.outline = new LineSegments(edges, new LineBasicMaterial({ color: COLOR_OK, depthTest: false }));
      this.outline.renderOrder = 999;
      this.outline.userData._isGhostOverlay = true;
      this.outline.raycast = () => { /* never pickable */ };
    }
    if (this.outline.parent !== viewer.scene) viewer.scene.add(this.outline);
  }

  private updateOutline(mu: RVMovingUnit, ok: boolean): void {
    const o = this.outline;
    if (!o) return;
    const a = mu.aabb;
    o.position.copy(a.center);
    o.scale.set(Math.max(a.halfSize.x * 2, 1e-3), Math.max(a.halfSize.y * 2, 1e-3), Math.max(a.halfSize.z * 2, 1e-3));
    (o.material as LineBasicMaterial).color.setHex(ok ? COLOR_OK : COLOR_BAD);
    o.updateMatrixWorld(true);
  }

  private disposeOutline(): void {
    const o = this.outline;
    if (!o) return;
    o.removeFromParent();
    o.geometry.dispose();
    (o.material as LineBasicMaterial).dispose();
    this.outline = null;
  }

  /** The text of the hint currently shown (tests, diagnostics); null when hidden. */
  get hintText(): string | null {
    return this.hintEl && this.hintEl.style.display !== 'none' ? this.hintEl.textContent : null;
  }

  /** A hint at the pointer, or at the canvas corner for a ray (no screen position). */
  private hint(at: { clientX: number; clientY: number } | null, text: string): void {
    if (at) this.showHint(at, text);
    else this.showHintAtCanvas(text);
  }

  private showHintAtCanvas(text: string): void {
    const rect = this.viewer?.renderer?.domElement?.getBoundingClientRect();
    this.showHint({ clientX: (rect?.left ?? 0) + 24, clientY: (rect?.top ?? 0) + 24 }, text);
  }

  private showHint(e: { clientX: number; clientY: number }, text: string): void {
    if (typeof document === 'undefined') return;
    let el = this.hintEl;
    if (!el) {
      el = document.createElement('div');
      el.setAttribute('data-testid', 'mu-interaction-hint');
      Object.assign(el.style, {
        position: 'fixed', zIndex: '2000', pointerEvents: 'none', padding: '4px 8px',
        borderRadius: '4px', background: 'rgba(20,20,20,0.85)', color: '#fff',
        font: '12px/1.4 system-ui, sans-serif', maxWidth: '320px',
      } as Partial<CSSStyleDeclaration>);
      document.body.appendChild(el);
      this.hintEl = el;
    }
    el.textContent = text;
    el.style.left = `${e.clientX + 14}px`;
    el.style.top = `${e.clientY + 14}px`;
    el.style.display = 'block';
    if (this.hintTimer) clearTimeout(this.hintTimer);
    this.hintTimer = setTimeout(() => this.hideHint(), HINT_MS);
  }

  private hideHint(): void {
    if (this.hintTimer) { clearTimeout(this.hintTimer); this.hintTimer = null; }
    if (this.hintEl) this.hintEl.style.display = 'none';
  }
}
