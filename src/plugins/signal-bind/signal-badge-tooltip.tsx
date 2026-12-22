// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Box, Typography } from '@mui/material';
import { Raycaster, Vector2, type Intersection, type Object3D } from 'three';
import type { ElementBindingState } from '../../core/engine/rv-signal-binding-manager';
import type { RVViewer } from '../../core/rv-viewer';
import { ACCENT, ERROR, FS, INK_HIGH, INK_LOW, NEUTRAL, SUCCESS, WARN } from '../../core/hmi/shared-sx';
import { BINDING_STATE_LABEL, NOT_LINKED_CELL } from '../../core/hmi/signal-vocabulary';
import { slotRowKey, type SlotRow } from '../../core/hmi/rv-signal-slot-row';
import { tooltipRegistry, type TooltipContentProps } from '../../core/hmi/tooltip/tooltip-registry';
import { tooltipStore, type TooltipData } from '../../core/hmi/tooltip/tooltip-store';
import type { BadgeViewerLike } from './SignalBadgeController';
import type { BindableTarget } from './bindable-targets';
import { buildSlotRowModels } from './slot-row-models';
import { createSignalBindingPersistence } from './signal-binding-persistence';

const HOVER_ID = 'tooltip-hover:signal-badge';
const MAX_SLOTS = 8;
// The panel palette matches the popover; the 3D marker has its own palette.
const STATE_COLOR: Record<ElementBindingState, string> = {
  unbound: NEUTRAL, live: SUCCESS, pending: ACCENT, disconnected: WARN, conflict: ERROR,
};

export interface SignalBadgeTooltipData extends TooltipData {
  type: 'signal-link-badge';
  label: string;
  componentType: string;
  state: ElementBindingState;
  slots: readonly SlotRow[];
}

/** Standard tooltip content, using the popover's rows and vocabulary verbatim. */
export function SignalBadgeTooltipContent({ data }: TooltipContentProps<SignalBadgeTooltipData>) {
  return (
    <Box role="tooltip" sx={{ pointerEvents: 'none', display: 'flex', flexDirection: 'column', gap: 0.5 }}>
      <Typography sx={{ fontSize: FS.body, fontWeight: 600, color: INK_HIGH }}>
        {data.label}{data.componentType ? ` · ${data.componentType}` : ''}
      </Typography>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
        <Box component="span" aria-hidden sx={{ width: 6, height: 6, borderRadius: '50%', bgcolor: STATE_COLOR[data.state] }} />
        <Typography sx={{ fontSize: FS.label, color: INK_LOW }}>{BINDING_STATE_LABEL[data.state]}</Typography>
      </Box>
      {data.slots.slice(0, MAX_SLOTS).map((slot) => {
        const signal = slot.mapping?.signal ?? slot.targetName;
        return (
          <Typography key={slotRowKey(slot)} data-testid="signal-link-badge-slot" sx={{ fontSize: FS.label, color: INK_HIGH, overflowWrap: 'anywhere' }}>
            {slot.label ?? slot.slot}{' '}
            {slot.kind === 'unavailable'
              ? `— ${slot.reason ?? 'unavailable'}`
              : signal
                ? `${(slot.direction ?? slot.mapping?.direction) === 'plcOutput' ? '←' : '→'} ${signal}`
                : NOT_LINKED_CELL}
          </Typography>
        );
      })}
      {data.slots.length > MAX_SLOTS && (
        <Typography sx={{ fontSize: FS.label, color: INK_LOW }}>… +{data.slots.length - MAX_SLOTS} more</Typography>
      )}
      <Typography sx={{ fontSize: FS.label, color: INK_LOW }}>Click to link</Typography>
    </Box>
  );
}

tooltipRegistry.register({
  contentType: 'signal-link-badge',
  component: SignalBadgeTooltipContent as never,
  priority: 1,
});

interface BadgeEntry {
  handle: { root: Object3D };
  state: ElementBindingState;
  target: BindableTarget;
}

/** Owned by SignalBadgeController, loaded only when linking is first used. */
export class SignalBadgeTooltip {
  private readonly raycaster = new Raycaster();
  private readonly ndc = new Vector2();
  private readonly hits: Intersection[] = [];
  private readonly cursor = { x: 0, y: 0 };
  private pointerInside = false;
  private pointerDirty = false;
  private dataDirty = false;
  private hovered: BadgeEntry | null = null;
  private mappingsUnsub: (() => void) | null = null;
  private readonly bindingsUnsub: (() => void) | undefined;
  private readonly canvas: HTMLCanvasElement | undefined;

  constructor(private readonly viewer: BadgeViewerLike, private readonly badges: ReadonlyMap<string, BadgeEntry>) {
    this.raycaster.layers.enableAll();
    this.canvas = viewer.renderer?.domElement;
    this.canvas?.addEventListener('pointermove', this.onPointerMove);
    this.canvas?.addEventListener('pointerleave', this.onPointerLeave);
    this.canvas?.addEventListener('pointerdown', this.onPointerLeave);
    this.bindingsUnsub = viewer.signalBindingManager?.addBindingsChangedListener((id) => {
      this.refresh(id);
    });
  }

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (event.buttons !== 0) { this.hide(); return; }
    this.cursor.x = event.clientX;
    this.cursor.y = event.clientY;
    this.pointerInside = true;
    this.pointerDirty = true;
    this.viewer.markRenderDirty();
  };

  private readonly onPointerLeave = (): void => { this.hide(); };

  onRender(): void {
    if (this.viewer.pointerPickBlocked) { this.hide(); return; }
    if (!this.pointerInside || (!this.pointerDirty && !this.dataDirty)) return;
    const camera = this.viewer.camera;
    const canvas = this.canvas;
    if (!camera || !canvas) return;
    if (this.pointerDirty) {
      this.pointerDirty = false;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) { this.hide(); return; }
      this.ndc.set((this.cursor.x - rect.left) / rect.width * 2 - 1, -(this.cursor.y - rect.top) / rect.height * 2 + 1);
      this.raycaster.setFromCamera(this.ndc, camera);
      let nearest: BadgeEntry | null = null;
      let distance = Infinity;
      // Synthetic badge overlays only: no render meshes or second model pick
      // structure (bake-picking 15). The sprites already live on the overlay.
      for (const entry of this.badges.values()) {
        if (!this.isVisible(entry.handle.root) || !this.isVisible(entry.target.node)) continue;
        entry.handle.root.updateWorldMatrix(true, true);
        this.hits.length = 0;
        this.raycaster.intersectObject(entry.handle.root, true, this.hits);
        if (this.hits[0] && this.hits[0].distance < distance) {
          nearest = entry;
          distance = this.hits[0].distance;
        }
      }
      this.hits.length = 0;
      if (!nearest) { this.hide(); return; }
      if (nearest !== this.hovered) {
        this.mappingsUnsub?.();
        this.hovered = nearest;
        this.mappingsUnsub = createSignalBindingPersistence(this.viewer as RVViewer, nearest.target.target)
          .subscribe(() => { this.dataDirty = true; this.viewer.markRenderDirty(); });
        this.dataDirty = true;
      }
    }
    if (!this.dataDirty || !this.hovered) return;
    this.dataDirty = false;
    const { target, state } = this.hovered;
    const manager = this.viewer.signalBindingManager;
    if (!manager) { this.hide(); return; }
    const mappings = createSignalBindingPersistence(this.viewer as RVViewer, target.target).read();
    const slots = buildSlotRowModels(this.viewer as RVViewer, manager, target.id, target.node, mappings);
    const componentTypes = new Set(slots.map((slot) => slot.componentType).filter(Boolean));
    // Unavailable rows carry a reason instead of component metadata. Keep the
    // title informative for those targets too, using their registered types.
    if (componentTypes.size === 0) {
      const path = this.viewer.registry?.getPathForNode(target.node);
      if (path) for (const type of this.viewer.registry!.getComponentTypes(path)) componentTypes.add(type);
    }
    const data: SignalBadgeTooltipData = {
      type: 'signal-link-badge',
      label: target.target.label ?? target.node.name,
      componentType: [...componentTypes].join(', '),
      state,
      slots,
    };
    tooltipStore.show({ id: HOVER_ID, data, lifecycle: 'hover', mode: 'cursor', cursorPos: this.cursor, priority: 50 });
  }

  private isVisible(node: Object3D): boolean {
    for (let current: Object3D | null = node; current; current = current.parent) {
      if (!current.visible) return false;
    }
    return true;
  }

  invalidate(id: string): void {
    if (this.hovered?.target.id === id) this.hide();
  }

  refresh(id: string): void {
    if (this.hovered?.target.id !== id) return;
    this.dataDirty = true;
    this.viewer.markRenderDirty();
  }

  hide(): void {
    this.pointerInside = false;
    this.pointerDirty = false;
    this.dataDirty = false;
    this.hovered = null;
    this.hits.length = 0;
    this.mappingsUnsub?.();
    this.mappingsUnsub = null;
    tooltipStore.hide(HOVER_ID);
  }

  dispose(): void {
    this.hide();
    this.canvas?.removeEventListener('pointermove', this.onPointerMove);
    this.canvas?.removeEventListener('pointerleave', this.onPointerLeave);
    this.canvas?.removeEventListener('pointerdown', this.onPointerLeave);
    this.bindingsUnsub?.();
  }
}
