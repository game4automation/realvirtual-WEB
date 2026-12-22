// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * RvExtrasEditorPlugin — Hierarchy browser and extras editor plugin.
 *
 * Manages the hierarchy browser state, node selection, and overlay mutations.
 * The UI button lives in TopBar (system menu) alongside VR and Settings.
 * Clicking a node updates the selectedNodePath state; the PropertyInspector
 * reads and mutates overlay data via the methods here.
 */

import type { RVViewerPlugin } from '../rv-plugin';
import type { LoadResult } from '../engine/rv-scene-loader';
import type { RVViewer } from '../rv-viewer';
import { RvReferenceDrill } from '../engine/rv-reference-scope';
import { createPlacementRootOverride } from '../engine/rv-placement-root-pick';
import type { ContextMenuTarget } from './context-menu-store';
import { loadOverlay, saveOverlay, saveOriginals, loadOriginals, removeOriginals, type RVExtrasOverlay } from '../engine/rv-extras-overlay-store';
import { materialise as materialiseEdits } from './scene/rv-scene-edits';
import { getSceneStore } from './scene/scene-store-singleton';
import { getActiveEditTarget, getActivePersistenceTarget, inheritedFieldValueOf, type EditTarget } from './rv-edit-target';
import { signalScopeResetWouldRename } from './signal-scope-reset';
import { isReleased } from '../rv-release-gate';
import { referenceOverriddenFields } from './rv-field-override';
import { overrideTargetOf } from '../ops/rv-reference-guard';
import { baseComponentType } from './rv-inspector-helpers';
import { isEphemeralField } from './rv-value-resolver';
import { componentFieldRefusal, fieldWriteCommandOf, fieldWriteRefusalOf, getFieldDescriptor, isFieldDisplayReadonly } from '../engine/rv-component-registry';
import { overrideBaseOf } from '../engine/rv-asset-reference';
import { INSPECTOR_PANEL_WIDTH, INSPECTOR_MIN_WIDTH, INSPECTOR_MAX_WIDTH } from './layout-constants';
import { isCompactWidth } from '../../hooks/use-mobile-layout';
import { readLocalStorage, writeLocalStorage } from './rv-storage-keys';
import { bareStringReferenceRefusal, pickableReferenceFields } from './rv-reference-field';
import { componentMutationRefusal } from '../rv-view-lock-policy';
import { geometryRecipeRefusal, isGeometryRecipeField } from '../editor/rv-geometry-recipe';
import { placementWriteReady } from './placement-write-loader';
import { registerCoreWindows } from './core-window-openers';
import { toggleWindow } from './register-window';

// ─── Layout Object Helpers (for context menu) ──────────────────────────

/** Check if a context menu target has a LayoutObject component. */
function hasLayoutObject(target: ContextMenuTarget): boolean {
  return !!(target.extras as Record<string, unknown>)?.LayoutObject;
}

/** Check if a node at the given path is locked. */
function isNodeLocked(viewer: RVViewer, path: string): boolean {
  const node = viewer.registry?.getNode(path);
  const rv = node?.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined;
  return !!(rv?.LayoutObject?.Locked);
}

/**
 * Get the effective list of layout object paths for a context menu action.
 * If multiple objects are selected, returns all selected paths that have LayoutObject.
 * Otherwise returns just the target path.
 */
function getLayoutPaths(viewer: RVViewer, target: ContextMenuTarget): string[] {
  const sel = viewer.selectionManager;
  if (sel.count > 1) {
    const paths = [...sel.selectedPaths].filter(p => {
      const node = viewer.registry?.getNode(p);
      const rv = node?.userData?.realvirtual as Record<string, unknown> | undefined;
      return !!rv?.LayoutObject;
    });
    if (paths.length > 0) return paths;
  }
  return [target.path];
}

/** Get count of layout objects that will be affected. */
function getLayoutCount(viewer: RVViewer, target: ContextMenuTarget): number {
  return getLayoutPaths(viewer, target).length;
}

// ─── Editable Node Info ──────────────────────────────────────────────────

/**
 * @deprecated plan-754 — the hierarchy renders `Object3D`s, not a path scan.
 * Kept one release for out-of-tree callers; nothing in this repo produces it
 * any more. Use `hierarchy-rows.ts` / the `NodeRegistry` instead.
 */
export interface EditableNodeInfo {
  /** Full hierarchy path (e.g. 'DemoCell/Conveyor1'). */
  path: string;
  /** Component types present on this node (e.g. ['Drive', 'TransportSurface']). */
  types: string[];
}

/**
 * Source of a selectNode() call.
 * - 'tree'     — explicit selection from the hierarchy panel; sub-node paths
 *                under a LayoutObject must remain unchanged
 * - 'viewport' — 3D-viewport pick; resolves up to the LayoutObject root so
 *                clicking any sub-mesh selects the whole placed object
 * - 'api'      — programmatic call from plugins/tests; no resolution applied
 */
export type SelectionSource = 'tree' | 'viewport' | 'api';

// ─── Plugin State (external store for React) ─────────────────────────────

/** Default and min/max width for the hierarchy panel. */
export const HIERARCHY_MIN_WIDTH = 200;
export const HIERARCHY_MAX_WIDTH = 600;
export const HIERARCHY_DEFAULT_WIDTH = 280;

const LS_KEY_PANEL_WIDTH = 'rv-extras-editor-width';
const LS_KEY_INSPECTOR_WIDTH = 'rv-inspector-width';
const LS_KEY_PANEL_OPEN = 'rv-extras-editor-open';

/** Snapshot of plugin state for React consumption. */
export interface ExtrasEditorState {
  panelOpen: boolean;
  panelWidth: number;
  /** Live width of the property inspector panel (resizable, persisted). */
  inspectorWidth: number;
  overlay: RVExtrasOverlay | null;
  /**
   * Bumped whenever the scene graph changed structurally (model load, editor
   * op, placement). The hierarchy and the inspector re-read the graph on it —
   * it replaces the `editableNodes` array that used to BE the re-scan signal
   * (plan-754: there is no scan any more, the graph is the tree).
   */
  structureVersion: number;
  /**
   * The selected object. Authoritative since plan-754 D10: a node the registry
   * does not know is selectable and inspectable, and then has no path.
   */
  selectedNode: import('three').Object3D | null;
  selectedNodePath: string | null;
  /** Set by selectAndReveal(), consumed by HierarchyBrowser to expand ancestors and scroll-to. */
  revealPath: string | null;
  /** Set by selectAndRevealExclusive(): the hierarchy collapses every branch
   *  not on the revealed path when consuming the reveal. */
  revealCollapseOthers: boolean;
  /**
   * Set by selectObject() for a node WITHOUT a path (a chunk mesh, plan-505):
   * the hierarchy reveals it by walking its parent chain instead of a path.
   * Consumed (cleared) by the hierarchy together with {@link revealPath}.
   * Optional so a state literal that predates it (the hook's fallback, test
   * doubles) stays valid; absent means "nothing to reveal".
   */
  revealObject?: import('three').Object3D | null;
  /** Whether the property inspector should be shown (true when selected from hierarchy, false from 3D click). */
  showInspector: boolean;
  /** Whether the settings panel is open (shared so ButtonPanel can shift). */
  settingsOpen: boolean;
}

export type FieldEditState =
  | { kind: 'confirm'; value: unknown; previous: unknown; revision: number }
  | { kind: 'applying'; revision: number }
  | { kind: 'error'; reason: string; code?: 'shared-field'; revision: number };

// ─── Plugin ──────────────────────────────────────────────────────────────

export class RvExtrasEditorPlugin implements RVViewerPlugin {
  readonly id = 'rv-extras-editor';
  readonly core = true;

  // ── State ──
  private _panelOpen = false;
  private _panelWidth: number;
  private _inspectorWidth: number;
  private _overlay: RVExtrasOverlay | null = null;
  private _structureVersion = 0;
  private _selectedNode: import('three').Object3D | null = null;
  private _selectedNodePath: string | null = null;
  private _revealPath: string | null = null;
  /** While true, selection-changed selects without revealing (see
   *  {@link RvExtrasEditorPlugin.setRevealSuppressed}). */
  private _revealSuppressed = false;
  private _revealCollapseOthers = false;
  private _revealObject: import('three').Object3D | null = null;
  private _showInspector = false;
  private _settingsOpen = false;
  private _fieldEditStates = new Map<string, FieldEditState>();
  private _fieldEditTargets = new Map<string, object>();
  private _fieldEditRevision = 0;
  private _viewer: RVViewer | null = null;
  private _glbName: string | null = null;

  /** Snapshot of original GLB values before any override was applied.
   *  Key: `${nodePath}/${componentType}/${fieldName}` → original value */
  private _originals = new Map<string, unknown>();

  constructor() {
    const storedWidth = readLocalStorage(LS_KEY_PANEL_WIDTH);
    this._panelWidth = storedWidth ? Math.max(HIERARCHY_MIN_WIDTH, Math.min(HIERARCHY_MAX_WIDTH, Number(storedWidth))) : HIERARCHY_DEFAULT_WIDTH;
    const storedInspectorWidth = readLocalStorage(LS_KEY_INSPECTOR_WIDTH);
    this._inspectorWidth = storedInspectorWidth ? Math.max(INSPECTOR_MIN_WIDTH, Math.min(INSPECTOR_MAX_WIDTH, Number(storedInspectorWidth))) : INSPECTOR_PANEL_WIDTH;
    this._panelOpen = readLocalStorage(LS_KEY_PANEL_OPEN) === 'true';
    // Selection is deliberately NOT restored (plan-754 D10): the old
    // `rv-extras-editor-selected` key was global across documents, so it handed
    // whatever loaded next a selected path from a completely different model.
    this._snapshot = {
      panelOpen: this._panelOpen,
      panelWidth: this._panelWidth,
      inspectorWidth: this._inspectorWidth,
      overlay: null,
      structureVersion: 0,
      selectedNode: null,
      selectedNodePath: null,
      revealPath: null,
      revealCollapseOthers: false,
      revealObject: null,
      showInspector: false,
      settingsOpen: false,
    };
  }

  // ── External store subscription (React) ──
  private _listeners = new Set<() => void>();

  /** Cached snapshot — MUST be a stable reference between notifications.
   *  Creating a new object in getSnapshot causes infinite React re-renders. */
  private _snapshot: ExtrasEditorState = {
    panelOpen: false,
    panelWidth: HIERARCHY_DEFAULT_WIDTH,
    inspectorWidth: INSPECTOR_PANEL_WIDTH,
    overlay: null,
    structureVersion: 0,
    selectedNode: null,
    selectedNodePath: null,
    revealPath: null,
    revealCollapseOthers: false,
    revealObject: null,
    showInspector: false,
    settingsOpen: false,
  };

  /** Subscribe for React useSyncExternalStore. */
  subscribe = (listener: () => void): (() => void) => {
    this._listeners.add(listener);
    return () => { this._listeners.delete(listener); };
  };

  /** Snapshot getter for React useSyncExternalStore. Returns stable reference. */
  getSnapshot = (): ExtrasEditorState => this._snapshot;

  private notify(): void {
    this._snapshot = {
      panelOpen: this._panelOpen,
      panelWidth: this._panelWidth,
      inspectorWidth: this._inspectorWidth,
      overlay: this._overlay,
      structureVersion: this._structureVersion,
      selectedNode: this._selectedNode,
      selectedNodePath: this._selectedNodePath,
      revealPath: this._revealPath,
      revealCollapseOthers: this._revealCollapseOthers,
      revealObject: this._revealObject,
      showInspector: this._showInspector,
      settingsOpen: this._settingsOpen,
    };
    for (const listener of this._listeners) listener();
  }

  // ── Public API ──

  get panelOpen(): boolean { return this._panelOpen; }
  get revealSuppressed() { return this._revealSuppressed; }

  togglePanel(): void {
    this._panelOpen = !this._panelOpen;
    writeLocalStorage(LS_KEY_PANEL_OPEN, String(this._panelOpen));
    // Coordinate with LeftPanelManager for mutual exclusion
    if (this._viewer) {
      if (this._panelOpen) {
        this._viewer.leftPanelManager.open('hierarchy', this._panelWidth);
      } else {
        this._viewer.leftPanelManager.close('hierarchy');
      }
    }
    this.notify();
  }

  setSettingsOpen(open: boolean): void {
    this._settingsOpen = open;
    this.notify();
  }

  setPanelWidth(width: number): void {
    this._panelWidth = Math.max(HIERARCHY_MIN_WIDTH, Math.min(HIERARCHY_MAX_WIDTH, width));
    writeLocalStorage(LS_KEY_PANEL_WIDTH, String(this._panelWidth));
    this.notify();
  }

  setInspectorWidth(width: number): void {
    this._inspectorWidth = Math.max(INSPECTOR_MIN_WIDTH, Math.min(INSPECTOR_MAX_WIDTH, width));
    writeLocalStorage(LS_KEY_INSPECTOR_WIDTH, String(this._inspectorWidth));
    this.notify();
  }

  /**
   * Update the selected node path and snapshot it to localStorage.
   *
   * `source` differentiates click origins: viewport picks resolve up to the
   * enclosing LayoutObject (matches the whole-object hover/click highlight),
   * tree/api selections stay on the explicit path.
   */
  selectNode(path: string, showInspector?: boolean): void;
  selectNode(path: string, source: SelectionSource): void;
  selectNode(path: string, showInspector: boolean, source: SelectionSource): void;
  selectNode(
    path: string,
    showInspectorOrSource: boolean | SelectionSource = false,
    sourceArg: SelectionSource = 'api',
  ): void {
    const show = typeof showInspectorOrSource === 'boolean' ? showInspectorOrSource : false;
    const source: SelectionSource = typeof showInspectorOrSource === 'string'
      ? showInspectorOrSource
      : sourceArg;
    if (source === 'viewport') {
      // Reference wins over LayoutObject: decision 22 says the unit of selection
      // is the OUTERMOST reference, and a reference always encloses whatever
      // LayoutObject markers sit inside the file it points at. Resolving to the
      // inner marker first would select a part of another asset — the very thing
      // the rule exists to prevent.
      const reference = this.findOutermostReferenceAncestor(path);
      if (reference) path = reference;
      else {
        const resolved = this.findLayoutObjectAncestor(path);
        if (resolved) path = resolved;
      }
    }
    this._selectedNodePath = path;
    this._selectedNode = this._viewer?.registry?.getNode(path) ?? null;
    this._showInspector = show;
    this.notify();
  }

  /**
   * Select a scene OBJECT (plan-754 D10) — the form that works for a node the
   * registry does not know: a chunk mesh, a light, the floor. Its path is
   * derived where one exists, and is simply null where it does not, which is
   * what puts the inspector into its read-only mode.
   */
  selectObject(node: import('three').Object3D, showInspector = false, reveal = true): void {
    this._selectedNode = node;
    this._selectedNodePath = this._viewer?.registry?.getPathForNode(node) ?? null;
    // plan-505 F6: a path-less node (a chunk mesh picked in 3D or via MCP) can
    // be hidden by the "Show baked geometry" toggle — ask the hierarchy to
    // reveal it by object. A registered node keeps the path-based reveal.
    // `reveal = false` is for callers whose row is already on screen (a click
    // in the hierarchy itself), so the list does not jump.
    if (reveal && this._selectedNodePath === null && !this._revealSuppressed) this._revealObject = node;
    this._showInspector = showInspector;
    this.notify();
  }

  /**
   * Object form of {@link requestReveal} for a node without a path (plan-505):
   * the hierarchy expands the node's parent chain (and a chunk's fold row) and
   * scrolls to it, without changing the selection.
   */
  requestRevealObject(node: import('three').Object3D): void {
    this._revealObject = node;
    this.notify();
  }

  /** Cache for ancestor lookups; invalidated whenever editableNodes refresh. */
  private _ancestorCache = new Map<string, string | null>();

  /**
   * Walk up the registered hierarchy from `path` and return the path of the
   * nearest ancestor (inclusive) whose Three.js node carries a
   * `userData.realvirtual.LayoutObject` marker. Returns null if no such
   * ancestor exists. Cached per-path; cleared on `refreshEditableNodes`.
   */
  findLayoutObjectAncestor(path: string): string | null {
    if (this._ancestorCache.has(path)) return this._ancestorCache.get(path)!;
    if (!this._viewer?.registry) return null;
    const node = this._viewer.registry.getNode(path);
    if (!node) return null;
    let current: import('three').Object3D | null = node;
    while (current) {
      const rv = current.userData?.realvirtual as Record<string, unknown> | undefined;
      if (rv?.LayoutObject) {
        const ancestor = this._viewer.registry.getPathForNode(current);
        this._ancestorCache.set(path, ancestor);
        return ancestor;
      }
      current = current.parent;
    }
    this._ancestorCache.set(path, null);
    return null;
  }

  /** Drill state for the reference selection rule (plan-703 §2.4.1). */
  private readonly _referenceDrill = new RvReferenceDrill();
  /** Same shape of cache as `_ancestorCache`, cleared with it. */
  private _referenceCache = new Map<string, string | null>();

  /**
   * The OUTERMOST enclosing `AssetReference` of `path` (inclusive), or null.
   *
   * The sibling of {@link findLayoutObjectAncestor}: same walk, same cache
   * discipline, different marker — and outermost rather than nearest, because a
   * nested reference belongs to a file the open document cannot restructure
   * either (F8). Honours the current drill level, so a double-click that went
   * one level in keeps selecting at that level until the anchor changes.
   *
   * Cheap and OUTSIDE the picking path: this runs on the already-resolved hit,
   * at the same place the LayoutObject resolution has always run
   * (`contract-bake-picking.md` §2.4 rule 1).
   */
  findOutermostReferenceAncestor(path: string): string | null {
    const cached = this._referenceCache.get(path);
    if (cached !== undefined && this._referenceDrill.drillLevel === 0) return cached;
    if (!this._viewer?.registry) return null;
    const node = this._viewer.registry.getNode(path);
    if (!node) return null;

    const result = this._referenceDrill.select(
      node, 'viewport', this._viewer.currentModelRoot ?? null,
    );
    if (!result.resolved) {
      if (this._referenceDrill.drillLevel === 0) this._referenceCache.set(path, null);
      return null;
    }
    const resolved = this._viewer.registry.getPathForNode(result.node);
    if (this._referenceDrill.drillLevel === 0) this._referenceCache.set(path, resolved);
    return resolved;
  }

  /**
   * Double-click in the viewport: one reference level in (decision 22).
   *
   * Returns the newly selected path, or null when the hit is not inside a
   * reference at all — the caller then keeps its ordinary double-click meaning.
   */
  drillIntoReference(path: string): string | null {
    if (!this._viewer?.registry) return null;
    const node = this._viewer.registry.getNode(path);
    if (!node) return null;
    const result = this._referenceDrill.drillIn(node, this._viewer.currentModelRoot ?? null);
    const next = this._viewer.registry.getPathForNode(result.node);
    if (!next) return null;
    this.selectNode(next, 'api');
    return next;
  }

  /** Escape: one reference level back out. */
  drillOutOfReference(path: string): string | null {
    if (!this._viewer?.registry) return null;
    const node = this._viewer.registry.getNode(path);
    if (!node) return null;
    const result = this._referenceDrill.drillOut(node, this._viewer.currentModelRoot ?? null);
    const next = this._viewer.registry.getPathForNode(result.node);
    if (!next) return null;
    this.selectNode(next, 'api');
    return next;
  }

  /** Forget the drill level — a fresh gesture starts at the outermost again. */
  resetReferenceDrill(): void {
    this._referenceDrill.reset();
  }

  /** Convenience: read the currently selected node path. */
  getSelectedPath(): string | null {
    return this._selectedNodePath;
  }

  /** Convenience: read the currently selected object (plan-754 D10). */
  getSelectedNode(): import('three').Object3D | null {
    return this._selectedNode;
  }

  clearSelection(): void {
    this._selectedNodePath = null;
    this._selectedNode = null;
    this._showInspector = false;
    this.notify();
  }

  /**
   * Select a node and request the hierarchy browser to reveal it
   * by expanding all ancestor tree nodes and scrolling to it.
   * Opens the panel if currently closed.
   */
  selectAndReveal(path: string, showInspector = true): void {
    if (!this._panelOpen) {
      this._panelOpen = true;
      writeLocalStorage(LS_KEY_PANEL_OPEN, 'true');
      // Coordinate with LeftPanelManager for mutual exclusion
      if (this._viewer) {
        this._viewer.leftPanelManager.open('hierarchy', this._panelWidth);
      }
    }
    this._selectedNodePath = path;
    this._selectedNode = this._viewer?.registry?.getNode(path) ?? null;
    this._revealPath = path;
    this._showInspector = showInspector;
    this.notify();
  }

  /**
   * Like selectAndReveal, but asks the hierarchy browser to collapse every
   * branch that is not on the revealed path — the revealed node ends up as
   * the only open line of the tree. Used when a freshly created node should
   * get full focus (e.g. the auto-created Kinematic node on group assignment).
   * Preserves the current inspector visibility instead of forcing it open.
   */
  selectAndRevealExclusive(path: string): void {
    this._revealCollapseOthers = true;
    this.selectAndReveal(path, this._showInspector);
  }

  /**
   * Request the hierarchy browser to reveal an already-selected node (expand
   * ancestors + scroll into view) WITHOUT changing the selection or opening the
   * inspector. Used to keep the focused node visible across hierarchy view
   * changes (e.g. toggling a type filter on/off).
   */
  requestReveal(path: string): void {
    this._revealPath = path;
    this.notify();
  }

  /**
   * Suppress/restore hierarchy reveal on scene selection changes. While
   * suppressed, `selection-changed` still moves the hierarchy's selected node
   * (so the tree stays in sync) but does NOT expand ancestors or scroll to it.
   *
   * Used by the Kinematics window's Auto Assign mode: collecting parts fires a
   * rapid select → assign → re-select cycle per click, and revealing each one
   * would keep expanding and scroll-jumping the tree under the user.
   */
  setRevealSuppressed(suppressed: boolean): void {
    this._revealSuppressed = suppressed;
  }

  /** Clear the revealPath after the hierarchy browser has consumed it. */
  clearReveal(): void {
    if (this._revealPath || this._revealObject) {
      this._revealPath = null;
      this._revealObject = null;
      this._revealCollapseOthers = false;
      this.notify();
    }
  }

  /** Unsubscribe functions for viewer events. */
  private _eventUnsubs: (() => void)[] = [];
  /** Ancestor override for LayoutObject hover resolution. */
  private _layoutAncestorOverride: ((mesh: import('three').Object3D) => import('three').Object3D | null) | null = null;
  /** Cleanup handle for the SceneStore subscription (keeps `_overlay` cache fresh). */
  private _sceneStoreUnsub: (() => void) | null = null;

  /** The RVViewer instance (available after onModelLoaded). */
  get viewer(): RVViewer | null { return this._viewer; }

  /** The GLB file name derived from the model URL (available after onModelLoaded). */
  get glbName(): string | null { return this._glbName; }

  // ── Overlay Mutation ──

  /** Ensure an overlay object exists, creating one if needed. */
  private ensureOverlay(): RVExtrasOverlay {
    if (!this._overlay) {
      this._overlay = {
        $schema: 'rv-extras-overlay/1.0',
        $source: 'property-inspector',
        nodes: {},
      };
    }
    return this._overlay;
  }

  /** Key for the originals map. */
  private origKey(nodePath: string, componentType: string, fieldName: string): string {
    return `${nodePath}/${componentType}/${fieldName}`;
  }

  /** Snapshot the current (original) value before first override.
   *  Persists to localStorage sidecar for reset-after-reload support. */
  private snapshotOriginal(nodePath: string, componentType: string, fieldName: string): void {
    const key = this.origKey(nodePath, componentType, fieldName);
    if (this._originals.has(key)) return; // already captured
    const rv = this.readSceneField(nodePath, componentType, fieldName);
    this._originals.set(key, rv);
    // Persist originals sidecar to LS
    if (this._glbName) saveOriginals(this._glbName, this._originals);
  }

  /** Read a field value from the live scene node. */
  private readSceneField(nodePath: string, componentType: string, fieldName: string): unknown {
    if (!this._viewer?.registry) return undefined;
    const node = this._viewer.registry.getNode(nodePath);
    if (!node) return undefined;
    const rv = node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined;
    return rv?.[componentType]?.[fieldName];
  }

  /**
   * Update a single field. Routes through SceneStore.applyOp so the change
   * enters the unified op log and participates in undo/redo. The legacy
   * localStorage write is kept ONLY for the boot path (no SceneStore yet);
   * SceneStore-driven sessions persist via the per-base draft autosave.
   */
  /** Why the last field edit was refused by the active edit target (plan-2013 §2.6); null = not refused. */
  get lastRefusal(): string | null { return this._lastRefusal; }
  private _lastRefusal: string | null = null;

  private refuseRestrictedEdit(): boolean {
    const refusal = componentMutationRefusal();
    if (!refusal) return false;
    this._lastRefusal = refusal;
    return true;
  }

  getFieldEditState(nodePath: string, componentType: string, fieldName: string): FieldEditState | undefined {
    const key = this.origKey(nodePath, componentType, fieldName);
    return this._fieldEditTargets.get(key) === getActiveEditTarget() ? this._fieldEditStates.get(key) : undefined;
  }

  updateOverlayField(nodePath: string, componentType: string, fieldName: string, value: unknown, onSettled?: (write: Promise<void>) => void, boundTarget?: EditTarget, acceptedCandidate = false): boolean {
    this._lastRefusal = null;
    if (this.refuseRestrictedEdit()) return false;
    const target = boundTarget ?? getActiveEditTarget();
    if (!placementWriteReady(componentType, this._viewer?.registry?.getNode(nodePath)?.userData.realvirtual?.[componentType], { [fieldName]: value }, this._viewer,
      () => this.updateOverlayField(nodePath, componentType, fieldName, value, onSettled, target, acceptedCandidate),
      reason => this.refuseFieldEdit(target, nodePath, componentType, fieldName, reason), nodePath)) return false;
    const referenceRefusal = bareStringReferenceRefusal(componentType, fieldName, value);
    if (referenceRefusal) {
      this._lastRefusal = referenceRefusal;
      return false;
    }
    // Never write a field its schema marks read-only for display (readonly:true
    // OR scope:'des') — defense in depth in case the inspector UI (which already
    // hides the editor) is bypassed.
    if (isFieldDisplayReadonly(getFieldDescriptor(baseComponentType(componentType), fieldName))) {
      console.warn(`[rvExtrasEditor] Refusing to edit readonly field ${componentType}.${fieldName}`);
      return false;
    }
    // plan-2330: a field with its own writer (a SceneSettings root field) is never an
    // overlay field write — the same refusal `component.setFields` gives.
    const ownedRefusal = fieldWriteRefusalOf(baseComponentType(componentType), fieldName);
    if (ownedRefusal) {
      this._lastRefusal = ownedRefusal;
      return false;
    }

    // Block edits on sub-paths of locked LayoutObjects. The LayoutObject root
    // itself remains editable so the user can unlock it without first
    // un-editing every nested field.
    const ancestor = this.findLayoutObjectAncestor(nodePath);
    if (ancestor && ancestor !== nodePath) {
      const obj = this._viewer?.registry?.getNode(ancestor);
      const rv = obj?.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined;
      if (rv?.LayoutObject?.Locked === true) {
        this._lastRefusal = `LayoutObject ${ancestor} is locked`;
        console.warn(`[rvExtrasEditor] Cannot edit ${nodePath}: ${this._lastRefusal}`);
        return false;
      }
    }

    // Never persist ephemeral runtime state (e.g. a drive's CurrentPosition, a
    // sensor's Occupied) as an override. Only config fields can become overrides
    // and be saved — otherwise drafts/layouts accumulate meaningless runtime
    // snapshots that mis-seed the simulation on reload.
    if (this._viewer && isEphemeralField(this._viewer, nodePath, componentType, fieldName)) {
      console.warn(`[rvExtrasEditor] Refusing to persist runtime field ${componentType}.${fieldName}`);
      return false;
    }

    // No-op guard: drag handlers fire continuously with the same value;
    // bail out before allocating ops or touching localStorage.
    const prev = this.readSceneField(nodePath, componentType, fieldName);
    if (Object.is(prev, value) && !isGeometryRecipeField(componentType, fieldName)) return true;

    if (isGeometryRecipeField(componentType, fieldName)) {
      if (this.refuseGeometryRecipe(target, nodePath, componentType, fieldName)) return false;
      return this.applyVariantField(target, this.origKey(nodePath, componentType, fieldName), nodePath, componentType, fieldName, value, prev, false, onSettled);
    }
    // plan-2013 §2.6 (Gate R1 #5): a target that can refuse answers first — a refusal
    // writes nothing (no overlay entry, no userData) and reaches the caller as `false`.
    const reason = acceptedCandidate ? undefined : componentFieldRefusal(componentType,
      this._viewer?.registry?.getNode(nodePath)?.userData?.realvirtual?.[componentType] ?? {}, { [fieldName]: value }, nodePath, this.fieldWriteContext(nodePath));
    const verdict = reason ? { ok: false as const, reason, code: undefined }
      : target.trySetField?.(nodePath, componentType, fieldName, value) ?? { ok: true as const };
    if (!verdict.ok) {
      this.refuseFieldEdit(target, nodePath, componentType, fieldName, verdict.reason, verdict.code);
      return false;
    }
    this._fieldEditStates.delete(this.origKey(nodePath, componentType, fieldName));
    // The variant in the scene writes only inside its apply transaction: no optimistic
    // overlay entry, no synchronous userData write — the transaction is the one writer.
    if (target.available && target.persistsTo === 'variant') {
      const key = this.origKey(nodePath, componentType, fieldName);
      if ((this._viewer?.simTime ?? 0) > 0) {
        this._fieldEditStates.set(key, { kind: 'confirm', value, previous: prev, revision: ++this._fieldEditRevision });
        this._fieldEditTargets.set(key, target);
        this.notify();
        return true;
      }
      return this.applyVariantField(target, key, nodePath, componentType, fieldName, value, prev, false, onSettled);
    }

    // Snapshot original before first base/asset override (for the legacy reset path).
    this.snapshotOriginal(nodePath, componentType, fieldName);
    if (target.available) {
      // Unawaited edits reflect the override immediately; the SceneStore later
      // materialises the same value from committed history. Awaited commands
      // publish only after the document accepts the op. Capturing
      // a target pins the document; it must not enable an optimistic field write.
      if (!onSettled) {
        const ov = this.ensureOverlay();
        ov.nodes[nodePath] ??= {};
        (ov.nodes[nodePath][componentType] ??= {})[fieldName] = value;
        // Also write userData synchronously NOW (mirrors the legacy fallback
        // below). The op below is deferred through the target's op queue, so
        // without this the inspector's optimistic re-render reads the OLD value
        // from userData; and the store's later subscription no-ops (the overlay
        // is already equal), so no second re-render ever corrects it. Writing
        // userData here makes the re-render read the new value immediately.
        this.applyFieldToScene(nodePath, componentType, fieldName, value);
        this.notify();
      }

      // Op-based path — the target pushes a `setField` op into its document
      // (SceneStore outside the editor, AssetDocument inside); the executor
      // writes userData + reapplies schema.
      const write = () => onSettled && target.setFieldAsync
        ? target.setFieldAsync(nodePath, componentType, fieldName, value, prev)
        : target.setField(nodePath, componentType, fieldName, value, prev);
      // A planner reference-list pick, removal or reorder is a discrete edit,
      // not a continuous gesture. Keep each choice in its own history step;
      // plain setField ops on the same field otherwise coalesce by time.
      // The existing target still owns the op, override routing and rollback.
      const discreteList = onSettled && target.persistsTo === 'scene'
        && pickableReferenceFields(componentType).some(p => p.field === fieldName && p.array);
      const settled = discreteList
        ? target.withTransaction(`Set ${fieldName}`, async () => { await write(); })
        : write();
      if (settled) onSettled?.(settled);
      // plan-774 F1: on placed content in the asset editor the op writes the
      // instance override on the reference node, which the badge reads from then
      // on. Nothing re-materialises this cache for an AssetDocument, so the
      // optimistic entry is dropped once the op settled (applied or refused) —
      // left standing it kept the badge lit after an undo removed the override.
      if (settled && this.isPlacedAssetEdit(nodePath)) {
        const drop = (): void => {
          // A newer edit of the same field owns the entry; its own settle drops it.
          if (!Object.is(this._overlay?.nodes[nodePath]?.[componentType]?.[fieldName], value)) return;
          this.pruneOverlayEntry(nodePath, componentType, fieldName);
          this.notify();
        };
        void settled.then(drop, drop);
      }
      this.emitLockChange(nodePath, componentType, fieldName, value);
      return true;
    }

    // Legacy fallback — pre-SceneStore boot or test environments.
    const overlay = this.ensureOverlay();
    if (!overlay.nodes[nodePath]) overlay.nodes[nodePath] = {};
    if (!overlay.nodes[nodePath][componentType]) overlay.nodes[nodePath][componentType] = {};
    overlay.nodes[nodePath][componentType][fieldName] = value;
    this.applyFieldToScene(nodePath, componentType, fieldName, value);
    if (this._glbName) saveOverlay(this._glbName, overlay);
    this.notify();
    this.emitLockChange(nodePath, componentType, fieldName, value);
    return true;
  }

  confirmFieldEdit(nodePath: string, componentType: string, fieldName: string): boolean {
    if (this.refuseRestrictedEdit()) return false;
    const key = this.origKey(nodePath, componentType, fieldName);
    const state = this._fieldEditStates.get(key);
    const target = getActiveEditTarget();
    if (state?.kind !== 'confirm' || this._fieldEditTargets.get(key) !== target) return false;
    return this.applyVariantField(target, key, nodePath, componentType, fieldName, state.value, state.previous);
  }

  cancelFieldEdit(nodePath: string, componentType: string, fieldName: string): void {
    const key = this.origKey(nodePath, componentType, fieldName);
    if (this._fieldEditStates.get(key)?.kind !== 'confirm') return;
    this._fieldEditStates.delete(key);
    this._fieldEditTargets.delete(key);
    this.notify();
  }

  private applyVariantField(
    target: EditTarget,
    key: string,
    nodePath: string,
    componentType: string,
    fieldName: string,
    value: unknown,
    prev: unknown,
    reset = false,
    onSettled?: (settled: Promise<void>) => void,
  ): boolean {
    if (this.refuseRestrictedEdit()) return false;
    this._lastRefusal = null;
    const revision = ++this._fieldEditRevision;
    this._fieldEditStates.set(key, { kind: 'applying', revision });
    this._fieldEditTargets.set(key, target);
    this.notify();
    let settled: void | Promise<void>;
    try {
      settled = reset
        ? target.unsetFieldAsync
          ? target.unsetFieldAsync(nodePath, componentType, fieldName, prev)
          : target.withTransaction(`Reset ${fieldName}`, async () => { target.unsetField(nodePath, componentType, fieldName, prev); })
        : onSettled && target.setFieldAsync
          ? target.setFieldAsync(nodePath, componentType, fieldName, value, prev)
          : target.setField(nodePath, componentType, fieldName, value, prev);
    } catch (err) { settled = Promise.reject(err); }
    if (settled) onSettled?.(settled);
    if (settled) void settled.then(() => {
      if (this._fieldEditStates.get(key)?.revision === revision) {
        this._fieldEditStates.delete(key);
        this._fieldEditTargets.delete(key);
      }
      this.notify();
    }, (err: unknown) => {
      if (this._fieldEditStates.get(key)?.revision !== revision) return;
      const reason = err instanceof Error ? err.message : String(err);
      this._lastRefusal = reason;
      this._fieldEditStates.set(key, { kind: 'error', reason, revision });
      this.notify();
    });
    else {
      this._fieldEditStates.delete(key);
      this._fieldEditTargets.delete(key);
      this.notify();
    }
    return true;
  }

  private refuseFieldEdit(target: EditTarget, nodePath: string, componentType: string, fieldName: string, reason: string, code?: 'shared-field'): void {
    const key = this.origKey(nodePath, componentType, fieldName);
    this._lastRefusal = reason;
    this._fieldEditStates.set(key, { kind: 'error', reason, code, revision: ++this._fieldEditRevision });
    this._fieldEditTargets.set(key, target);
    this.notify();
  }

  private refuseGeometryRecipe(target: EditTarget, nodePath: string, componentType: string, fieldName: string): boolean {
    const refusal = geometryRecipeRefusal(this._viewer, target.assetDocument ?? null, nodePath, componentType, fieldName);
    if (!refusal) return false;
    this.refuseFieldEdit(target, nodePath, componentType, fieldName, refusal.reason);
    return true;
  }

  /**
   * plan-774 F1: is an edit of `nodePath` an instance override in the asset
   * editor — placed content (inside a reference of the open file) with the
   * editor's document as the persistence target? There the executor writes the
   * override on the reference node, and that record is the badge source.
   */
  private isPlacedAssetEdit(nodePath: string): boolean {
    if (getActivePersistenceTarget() !== 'asset' || !this._viewer) return false;
    const node = this._viewer.registry?.getNode(nodePath);
    return !!node && overrideTargetOf(node, this._viewer.currentModelRoot ?? null) !== null;
  }

  /** The fields of `componentType` an enclosing reference overrides on `nodePath` — asset editor and planner scene targets. */
  private instanceOverriddenFields(nodePath: string, componentType: string): readonly string[] {
    const persistenceTarget = getActivePersistenceTarget();
    if ((persistenceTarget !== 'asset' && persistenceTarget !== 'scene') || !this._viewer) return [];
    return referenceOverriddenFields(this._viewer, nodePath, componentType);
  }

  /** `LayoutObject.Locked` has no live component behind it, so the planner
   *  cannot hear it through `component-field-changed`; tell it directly. */
  private emitLockChange(nodePath: string, componentType: string, fieldName: string, value: unknown): void {
    if (componentType !== 'LayoutObject' || fieldName !== 'Locked') return;
    this._viewer?.emit('layout-lock-changed', { path: nodePath, locked: value === true });
  }

  /**
   * Drop an overlay entry optimistically — the erase half of the optimistic
   * write in {@link updateOverlayField}.
   *
   * Without it the cache only ever GROWS on the op-based path: `unsetField` is
   * deferred through the target's queue, and the SceneStore subscription that
   * would re-materialise the truth only runs where SceneStore IS the target.
   * Inside the asset editor the document is an `AssetDocument`, nothing
   * re-materialises, and a reverted field stayed marked as overridden until the
   * next model load — in the badge and, since Lauf 12, in the descend hint's
   * count. Same idempotence argument as the write: where the subscription does
   * run it recomputes the identical (absent) entry and no-ops.
   *
   * `componentType`/`fieldName` narrow the scope; omitting `fieldName` drops the
   * whole component, omitting both drops the node.
   */
  private pruneOverlayEntry(nodePath: string, componentType?: string, fieldName?: string): void {
    const nodeOverrides = this._overlay?.nodes[nodePath];
    if (!nodeOverrides) return;
    if (componentType === undefined) {
      delete this._overlay!.nodes[nodePath];
      return;
    }
    const fields = nodeOverrides[componentType];
    if (!fields) return;
    if (fieldName === undefined) delete nodeOverrides[componentType];
    else delete fields[fieldName];
    if (fields && Object.keys(fields).length === 0) delete nodeOverrides[componentType];
    if (Object.keys(nodeOverrides).length === 0) delete this._overlay!.nodes[nodePath];
  }

  /** Refuse an entire generic reset before its optimistic overlay pruning or first op. */
  private fieldWriteContext(nodePath: string) {
    const registry = this._viewer?.registry, node = registry?.getNode(nodePath);
    return registry && node ? { registry, node } : undefined;
  }

  private resetChanges(target: EditTarget, nodePath: string, componentType: string, fields: readonly string[]): Record<string, unknown> {
    const node = this._viewer?.registry?.getNode(nodePath);
    return Object.fromEntries(fields.map(field => {
      if (fieldWriteCommandOf(baseComponentType(componentType), field) !== 'signal.scopeField.set') {
        return [field, target.available ? target.inheritedFieldValue?.(nodePath, componentType, field)
          : this._originals.get(this.origKey(nodePath, componentType, field))];
      }
      const base = node && overrideBaseOf(node, componentType, field);
      return [field, base ? base.value : target.available
        ? inheritedFieldValueOf(nodePath, componentType, field, this.readSceneField(nodePath, componentType, field))
        : this._originals.get(this.origKey(nodePath, componentType, field))];
    }));
  }

  private async scopeResetPairs(target: EditTarget, nodePath: string, changes: Record<string, Record<string, unknown>>): Promise<boolean | null> {
    const node = this._viewer?.registry?.getNode(nodePath);
    const before = JSON.stringify([node?.userData.realvirtual, this._overlay]);
    try {
      const pairs = await signalScopeResetWouldRename(this._viewer, nodePath, changes);
      if (getActiveEditTarget() !== target || this._viewer?.registry?.getNode(nodePath) !== node
        || JSON.stringify([node?.userData.realvirtual, this._overlay]) !== before) {
        throw new Error('The editing target changed during reset preflight.');
      }
      return pairs;
    } catch (error) {
      this.refuseFieldEdit(target, nodePath, '', '', error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  private refuseResetFields(target: EditTarget, nodePath: string, componentType: string, fields: readonly string[], pairs = false): boolean {
    if (!fields.length) return false;
    const changes = this.resetChanges(target, nodePath, componentType, fields);
    const owner = fields.filter(field => pairs || fieldWriteCommandOf(baseComponentType(componentType), field) !== 'signal.scopeField.set')
      .map(field => fieldWriteRefusalOf(baseComponentType(componentType), field)).find(Boolean);
    const reason = (owner ? `${owner}. Use the field reset instead.` : undefined)
      ?? componentFieldRefusal(componentType,
        this._viewer?.registry?.getNode(nodePath)?.userData?.realvirtual?.[componentType] ?? {}, changes, nodePath, this.fieldWriteContext(nodePath));
    if (reason) { this.refuseFieldEdit(target, nodePath, componentType, fields[0] ?? '', reason); return true; }
    return false;
  }

  private placementResetReady(target: EditTarget, nodePath: string, componentType: string, fields: readonly string[], retry: () => void): boolean {
    const changes = Object.fromEntries(fields.map(field => [field, target.available
      ? target.inheritedFieldValue?.(nodePath, componentType, field) : this._originals.get(this.origKey(nodePath, componentType, field))]));
    return placementWriteReady(componentType, this._viewer?.registry?.getNode(nodePath)?.userData.realvirtual?.[componentType], changes, this._viewer, retry,
      reason => this.refuseFieldEdit(target, nodePath, componentType, fields[0] ?? '', reason), nodePath);
  }

  /**
   * Reset a single field override. Op-based path emits an `unsetField` op;
   * the executor restores the prev value from the inverse path.
   */
  resetField(nodePath: string, componentType: string, fieldName: string): void {
    if (this.refuseRestrictedEdit()) return;
    const prev = this.readSceneField(nodePath, componentType, fieldName);
    const target = getActiveEditTarget();
    const inherited = target.inheritedFieldValue?.(nodePath, componentType, fieldName);
    const reason = fieldWriteRefusalOf(baseComponentType(componentType), fieldName) ?? componentFieldRefusal(componentType,
      this._viewer?.registry?.getNode(nodePath)?.userData?.realvirtual?.[componentType] ?? {}, { [fieldName]: inherited }, nodePath, this.fieldWriteContext(nodePath));
    const verdict = reason ? { ok: false as const, reason }
      : target.persistsTo === 'variant' ? target.trySetField?.(nodePath, componentType, fieldName, inherited ?? null) : undefined;
    if (verdict && !verdict.ok) { this.refuseFieldEdit(target, nodePath, componentType, fieldName, verdict.reason); return; }
    if (!this.placementResetReady(target, nodePath, componentType, [fieldName], () => this.resetField(nodePath, componentType, fieldName))) return;
    this._lastRefusal = null;
    this._fieldEditStates.delete(this.origKey(nodePath, componentType, fieldName));
    if (isGeometryRecipeField(componentType, fieldName)) {
      if (this.refuseGeometryRecipe(target, nodePath, componentType, fieldName)) return;
      this.applyVariantField(target, this.origKey(nodePath, componentType, fieldName), nodePath, componentType, fieldName, undefined, prev, true);
      return;
    }
    if (target.available) {
      target.unsetField(nodePath, componentType, fieldName, prev);
      this.pruneOverlayEntry(nodePath, componentType, fieldName);
      this.notify();
      return;
    }

    // Legacy fallback
    if (!this._overlay) return;
    const nodeOverrides = this._overlay.nodes[nodePath];
    if (!nodeOverrides?.[componentType]) return;
    delete nodeOverrides[componentType][fieldName];
    const key = this.origKey(nodePath, componentType, fieldName);
    if (this._originals.has(key)) {
      this.applyFieldToScene(nodePath, componentType, fieldName, this._originals.get(key));
      this._originals.delete(key);
    }
    if (Object.keys(nodeOverrides[componentType]).length === 0) delete nodeOverrides[componentType];
    if (Object.keys(nodeOverrides).length === 0) delete this._overlay.nodes[nodePath];
    if (this._glbName) {
      saveOverlay(this._glbName, this._overlay);
      removeOriginals(this._glbName, [key]);
    }
    this.notify();
  }

  /**
   * Reset all overrides for a component. Wrapped in a transaction so the
   * batch is one undo step.
   */
  async resetComponent(nodePath: string, componentType: string): Promise<void> {
    if (this.refuseRestrictedEdit()) return;
    const target = getActiveEditTarget();
    // plan-774 F1: in the asset editor an instance override read from the file
    // (no optimistic overlay entry after a reopen) is reset by the same ops —
    // the executor clears it on the reference node and restores the live value.
    // The planner scene target uses the same union after save and reopen:
    // only the unsetField op may clear the live record and capture it for undo.
    const instanceFields = target.available ? this.instanceOverriddenFields(nodePath, componentType) : [];
    const fields = [...new Set([...Object.keys(this._overlay?.nodes[nodePath]?.[componentType] ?? {}), ...instanceFields])];
    const pairs = isReleased('signals.placementLocal')
      ? await this.scopeResetPairs(target, nodePath, { [componentType]: this.resetChanges(target, nodePath, componentType, fields) }) : false;
    if (pairs === null || this.refuseResetFields(target, nodePath, componentType, fields, pairs)) return;
    if (!this.placementResetReady(target, nodePath, componentType, fields, () => this.resetComponent(nodePath, componentType))) return;
    if (target.available && (this._overlay?.nodes[nodePath]?.[componentType] || instanceFields.length > 0)) {
      void target.withTransaction(`Reset ${componentType}`, async () => {
        for (const fieldName of fields) {
          const prev = this.readSceneField(nodePath, componentType, fieldName);
          target.unsetField(nodePath, componentType, fieldName, prev);
        }
      });
      this.pruneOverlayEntry(nodePath, componentType);
      this.notify();
      return;
    }

    // Legacy fallback
    if (!this._overlay) return;
    const nodeOverrides = this._overlay.nodes[nodePath];
    if (!nodeOverrides?.[componentType]) return;
    const removedKeys: string[] = [];
    for (const fieldName of Object.keys(nodeOverrides[componentType])) {
      const key = this.origKey(nodePath, componentType, fieldName);
      if (this._originals.has(key)) {
        this.applyFieldToScene(nodePath, componentType, fieldName, this._originals.get(key));
        this._originals.delete(key);
        removedKeys.push(key);
      }
    }
    delete nodeOverrides[componentType];
    if (Object.keys(nodeOverrides).length === 0) delete this._overlay.nodes[nodePath];
    if (this._glbName) {
      saveOverlay(this._glbName, this._overlay);
      if (removedKeys.length > 0) removeOriginals(this._glbName, removedKeys);
    }
    this.notify();
  }

  /**
   * Reset all overrides for a node — emits one transaction wrapping all
   * unsetField primitives so undo restores the entire node in one step.
   */
  async resetNode(nodePath: string): Promise<void> {
    if (this.refuseRestrictedEdit()) return;
    const target = getActiveEditTarget();
    // plan-774 F1: per component the same union as `resetComponent` — the
    // optimistic overlay AND the instance overrides read from the file.
    const nodeOv = this._overlay?.nodes[nodePath] ?? {};
    const byComponent = new Map(Object.entries(nodeOv).map(([type, fields]) => [type, new Set(Object.keys(fields))] as const));
    if (target.available) {
      const live = this._viewer?.registry?.getNode(nodePath)?.userData?.realvirtual as Record<string, unknown> | undefined;
      for (const componentType of Object.keys(live ?? {})) {
        const fields = this.instanceOverriddenFields(nodePath, componentType);
        if (fields.length === 0) continue;
        const set = byComponent.get(componentType) ?? new Set<string>();
        for (const f of fields) set.add(f);
        byComponent.set(componentType, set);
      }
    }
    const scopeChanges = Object.fromEntries([...byComponent].map(([type, fields]) => [type, this.resetChanges(target, nodePath, type, [...fields])]));
    const pairs = isReleased('signals.placementLocal') ? await this.scopeResetPairs(target, nodePath, scopeChanges) : false;
    if (pairs === null) return;
    for (const [componentType, fields] of byComponent) {
      if (this.refuseResetFields(target, nodePath, componentType, [...fields], pairs)) return;
    }
    for (const [componentType, fields] of byComponent) {
      if (!this.placementResetReady(target, nodePath, componentType, [...fields], () => this.resetNode(nodePath))) return;
    }
    if (target.available && (this._overlay?.nodes[nodePath] || byComponent.size > 0)) {
      const work: Array<{ componentType: string; fieldName: string; prev: unknown }> = [];
      for (const [componentType, fields] of byComponent) {
        for (const fieldName of fields) {
          work.push({ componentType, fieldName, prev: this.readSceneField(nodePath, componentType, fieldName) });
        }
      }
      if (work.length === 0) return;
      void target.withTransaction(`Reset node`, async () => {
        for (const w of work) {
          target.unsetField(nodePath, w.componentType, w.fieldName, w.prev);
        }
      });
      this.pruneOverlayEntry(nodePath);
      this.notify();
      return;
    }

    // Legacy fallback
    if (!this._overlay) return;
    const nodeOverrides = this._overlay.nodes[nodePath];
    const removedKeys: string[] = [];
    if (nodeOverrides) {
      for (const [componentType, fields] of Object.entries(nodeOverrides)) {
        for (const fieldName of Object.keys(fields)) {
          const key = this.origKey(nodePath, componentType, fieldName);
          if (this._originals.has(key)) {
            this.applyFieldToScene(nodePath, componentType, fieldName, this._originals.get(key));
            this._originals.delete(key);
            removedKeys.push(key);
          }
        }
      }
    }
    delete this._overlay.nodes[nodePath];
    if (this._glbName) {
      saveOverlay(this._glbName, this._overlay);
      if (removedKeys.length > 0) removeOriginals(this._glbName, removedKeys);
    }
    this.notify();
  }

  /**
   * Apply a single field value to the live scene node's userData.realvirtual.
   */
  private applyFieldToScene(nodePath: string, componentType: string, fieldName: string, value: unknown): void {
    if (!this._viewer?.registry) return;
    const node = this._viewer.registry.getNode(nodePath);
    if (!node) return;

    const rv = node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined;
    if (!rv?.[componentType]) return;
    // Replace the component object with a shallow clone (new identity) rather
    // than mutating in place. The inspector's ComponentSection memoises its
    // field rows on the `data` object reference, so an in-place mutation is
    // invisible until the panel remounts. A fresh object lets React's memos
    // recompute and the displayed value update immediately.
    rv[componentType] = { ...rv[componentType], [fieldName]: value };
  }

  // ── Layout Context Menu ──

  /** Register context menu items for LayoutObject nodes (lock, delete, edit, set position). */
  private _registerLayoutContextMenu(viewer: RVViewer): void {
    const plugin = this;

    viewer.contextMenu.register({
      pluginId: 'layout-objects',
      items: [
        // ── Edit (open hierarchy + inspector) ──
        {
          id: 'layout.edit',
          label: 'Edit',
          order: 10,
          condition: hasLayoutObject,
          action: (target) => {
            plugin.selectAndReveal(target.path, true);
          },
        },
        // ── Lock / Unlock ──
        {
          id: 'layout.lock',
          label: (target) => {
            const paths = getLayoutPaths(viewer, target);
            const allLocked = paths.every(p => isNodeLocked(viewer, p));
            const count = paths.length;
            const verb = allLocked ? 'Unlock' : 'Lock';
            return count > 1 ? `${verb} (${count})` : verb;
          },
          order: 20,
          condition: hasLayoutObject,
          action: (target) => {
            const paths = getLayoutPaths(viewer, target);
            const allLocked = paths.every(p => isNodeLocked(viewer, p));
            const newLocked = !allLocked;
            for (const p of paths) {
              plugin.updateOverlayField(p, 'LayoutObject', 'Locked', newLocked);
            }
          },
        },
        // ── Set Transform ──
        {
          id: 'layout.settransform',
          label: (target) => {
            const count = getLayoutCount(viewer, target);
            return count > 1 ? `Set Transform (${count})` : 'Set Transform';
          },
          order: 30,
          condition: (target) => {
            if (!hasLayoutObject(target)) return false;
            // Hide if all are locked
            return getLayoutPaths(viewer, target).some(p => !isNodeLocked(viewer, p));
          },
          // The Set Transform window's toggle for this node (plan-2578 P4, W3):
          // `ui.panel.toggle {panelId:'set-position', target}`.
          action: (target) => {
            const paths = getLayoutPaths(viewer, target).filter(p => !isNodeLocked(viewer, p));
            if (paths.length === 0) return;
            const node = viewer.registry?.getNode(paths[0]);
            const address = (node && viewer.registry?.getAddressForNode(node)) || undefined;
            // Without an address the opener takes the selection (the node this menu is for).
            void toggleWindow('set-position', address, viewer);
          },
        },
        // ── Delete ──
        {
          id: 'layout.delete',
          label: (target) => {
            const count = getLayoutCount(viewer, target);
            return count > 1 ? `Delete (${count})` : 'Delete';
          },
          order: 200,
          danger: true,
          dividerBefore: true,
          condition: (target) => {
            if (!hasLayoutObject(target)) return false;
            return getLayoutPaths(viewer, target).some(p => !isNodeLocked(viewer, p));
          },
          action: (target) => {
            const paths = getLayoutPaths(viewer, target).filter(p => !isNodeLocked(viewer, p));
            if (paths.length === 0) return;
            // The layout-planner plugin owns the actual scene/store/SceneStore
            // mutation — it listens for `layout-objects-deleted` and routes
            // through its own removal pipeline (undo-safe). Don't mutate
            // visibility here; the planner clears the selection itself.
            viewer.emit('layout-objects-deleted', { paths });
          },
        },
      ],
    });
  }

  // ── Lifecycle ──

  /** Release of the core window openers (Hierarchy, Settings, Inspector, Annotations). */
  private _offWindows: (() => void) | null = null;

  /** The core docked windows join the panel registry for the viewer's lifetime (plan-2578 P4). */
  init(viewer: RVViewer): void {
    this._offWindows?.();
    this._offWindows = registerCoreWindows(viewer, this);
  }

  onModelLoaded(_result: LoadResult, viewer: RVViewer): void {
    this._viewer = viewer;
    // A fresh graph: the hierarchy re-reads the scene on this (plan-754).
    this._structureVersion++;

    // Load overlay state. Priority:
    //   1) Materialise the active unified Scene's edit log into an overlay —
    //      wins when the load came through the new SceneStore (op-based).
    //   2) Legacy localStorage (rv-extras-overlay:<glbName>) — kept for the
    //      boot path that loads a GLB directly without going through the
    //      Scene panel (e.g. ?model=). The originals sidecar is loaded the
    //      same way for reset-after-reload support.
    const modelUrl = viewer.currentModelUrl;
    if (modelUrl) {
      this._glbName = modelUrl.split('/').pop() ?? modelUrl;
      const scene = viewer.currentScene;
      if (scene) {
        // Materialise the scene's op log into an overlay snapshot — read-only
        // CACHE for the inspector's "is this field overridden?" rendering.
        // Inspector mutations now flow through SceneStore.applyOp (see
        // updateOverlayField above); the SceneStore subscription below keeps
        // this cache fresh after undo/redo or external edits.
        this._overlay = materialiseEdits(scene.edits.ops).overlay;
      } else {
        this._overlay = loadOverlay(this._glbName);
      }

      // Originals sidecar: legacy-only. Future PR may capture originals
      // during loadGLB traversal so this side store can be retired.
      this._originals = loadOriginals(this._glbName);

      // Subscribe to SceneStore so _overlay stays in sync with the op log
      // (e.g. after undo / redo or external applyOp calls). The
      // subscription is torn down in dispose().
      const sceneStore = getSceneStore();
      if (sceneStore && !this._sceneStoreUnsub) {
        this._sceneStoreUnsub = sceneStore.subscribe(() => {
          // Materialise from the store's LIVE op log (its draft snapshot), not
          // viewer.currentScene.edits.ops — the latter is a stale copy that is
          // only refreshed on load/save, so it never reflects in-progress edits.
          // Reading it here was why a freshly-edited field's override mark was
          // wiped right after it appeared (and only showed up again on reload).
          const ops = sceneStore.getSnapshot().draft?.edits.ops
            ?? viewer.currentScene?.edits.ops;
          if (!ops) return;
          const next = materialiseEdits(ops).overlay;
          // Only notify if the overlay actually changed structurally.
          if (JSON.stringify(this._overlay) !== JSON.stringify(next)) {
            this._overlay = next;
            this.notify();
          }
        });
      }
    }

    // Register layout object context menu items
    this._registerLayoutContextMenu(viewer);

    // Placement-root promotion, in the authoring modes only (contract-bake-picking
    // rule 15a): in planner and editor a hit inside a LayoutObject resolves to its
    // root; in HMI, commissioning and DES the innermost pick owner wins, so the
    // drives and sensors of a placed asset are hovered and selected themselves.
    if (viewer.raycastManager) {
      this._layoutAncestorOverride = createPlacementRootOverride(() => viewer.modes?.activeMode);
      viewer.raycastManager.addAncestorOverride(this._layoutAncestorOverride);
    }

    // Subscribe to selection-changed for loose-coupled scene interaction.
    // Preserve the current inspector visibility — switching the selected
    // object in the 3D scene should follow the inspector to the new node
    // when it's open, NOT close it (the prior `false` literal closed the
    // inspector on every scene selection change).
    this._eventUnsubs.push(
      viewer.on('selection-changed', (snapshot) => {
        const path = snapshot.primaryPath;
        const node = snapshot.primaryNode;
        if (!path && !node) {
          this.clearSelection();
        } else if (!path) {
          // An unregistered node (chunk mesh, light, overlay). It has no path,
          // so it is revealed BY OBJECT (plan-505 F6): a chunk picked in 3D may
          // sit behind a collapsed fold row or the "Show baked geometry" toggle.
          this.selectObject(node!, this._showInspector, this._panelOpen);
        } else if (this._panelOpen && !this._revealSuppressed) {
          this.selectAndReveal(path, this._showInspector);
        } else {
          this.selectNode(path, this._showInspector);
        }
      }),
    );

    // Subscribe to object-focus (canvas double-click + F key) — opens the
    // Property Inspector alongside the camera-zoom that the viewer's built-in
    // handler already performs. We accept any path the registry knows; the
    // inspector itself decides what to render (empty state for nodes without
    // rv_extras components).
    this._eventUnsubs.push(
      viewer.on('object-focus', ({ path, openInspector }) => {
        if (!path) return;
        // F-key "frame selected" sets openInspector=false — frame the camera but
        // do NOT open/reveal the hierarchy (the node is already selected).
        if (openInspector === false) return;
        // Compact (mobile) layout: don't open the fullscreen hierarchy/inspector.
        // Select silently — the mobile selection sheet renders the inspector and
        // its own breadcrumb/children navigation.
        if (isCompactWidth(window.innerWidth)) {
          this.selectNode(path, true);
          return;
        }
        this.selectAndReveal(path, true);
      }),
    );

    // Asset-editor structural ops (STEP import, delete, rename, add/remove
    // component — incl. undo/redo and draft replay) mutate the scene without a
    // model reload; tell the hierarchy to re-read the graph.
    this._eventUnsubs.push(
      viewer.on('editor-structure-changed', () => this._scheduleStructureBump()),
    );

    // Subscribe to LeftPanelManager: close hierarchy when another panel opens
    this._eventUnsubs.push(
      viewer.leftPanelManager.subscribe(() => {
        const snap = viewer.leftPanelManager.getSnapshot();
        if (snap.activePanel !== null && snap.activePanel !== 'hierarchy' && this._panelOpen) {
          this._panelOpen = false;
          writeLocalStorage(LS_KEY_PANEL_OPEN, 'false');
          this.notify();
        }
      }),
    );

    // If panel was persisted as open, register with LPM so it knows about us
    if (this._panelOpen) {
      viewer.leftPanelManager.open('hierarchy', this._panelWidth);
    }

    this.notify();
  }

  /**
   * Remove all overlay entries whose path falls under the given prefix
   * (i.e. the prefix itself OR `${prefix}/...`).
   *
   * Called when a LayoutObject is deleted so re-placing a catalog item
   * with the same root name doesn't inherit the previous instance's
   * sub-overlay state. Returns the number of paths purged (legacy path
   * only — SceneStore op-log entries are not retroactively rewritten;
   * they unwind via the standard undo/redo replay).
   */
  purgeOverlaysForSubtree(prefix: string): number {
    if (!this._overlay) return 0;
    const toDelete: string[] = [];
    for (const path of Object.keys(this._overlay.nodes)) {
      if (path === prefix || path.startsWith(prefix + '/')) toDelete.push(path);
    }
    for (const path of toDelete) delete this._overlay.nodes[path];
    // Also clear originals snapshot entries for the subtree
    const removedKeys: string[] = [];
    for (const key of this._originals.keys()) {
      if (key === prefix || key.startsWith(prefix + '/')) {
        removedKeys.push(key);
      }
    }
    for (const key of removedKeys) this._originals.delete(key);
    if (this._glbName && toDelete.length > 0) {
      saveOverlay(this._glbName, this._overlay);
      if (removedKeys.length > 0) removeOriginals(this._glbName, removedKeys);
    }
    if (toDelete.length > 0) this.notify();
    return toDelete.length;
  }

  /**
   * Coalesced structural notification — safe to call once per structural op.
   *
   * Before plan-754 this scheduled a FULL `scene.traverse` that rebuilt the
   * path-string projection the hierarchy rendered; on a bulk edit that cost
   * `ops × sceneSize` (measured: 158 ms of traversing nobody was looking at on
   * a 4493-node assembly with 434 moves, plan-359 Phase 2). There is no scan
   * left — the hierarchy reads `Object3D.children` — so all that remains is the
   * "something moved" tick, and the only thing worth keeping is the coalescing:
   *
   * **Macrotask, not microtask.** A transaction `await`s its ops and a microtask
   * fires BETWEEN those awaits, which turns "once per transaction" back into
   * "once per op". `setTimeout(0)` collapses the whole transaction into one tick.
   */
  private _bumpScheduled = false;
  private _scheduleStructureBump(): void {
    if (this._bumpScheduled) return;
    this._bumpScheduled = true;
    setTimeout(() => {
      this._bumpScheduled = false;
      this._bumpStructure();
    }, 0);
  }

  /** Publish "the scene graph changed" and drop the caches that described the
   *  old shape. */
  private _bumpStructure(): void {
    if (!this._viewer) return;
    this._structureVersion++;
    this._ancestorCache.clear();
    // Same lifetime, same reason: both cache a parent walk over a tree that has
    // just changed. The drill level goes with them — the anchor it referred to
    // may not exist any more.
    this._referenceCache.clear();
    this._referenceDrill.reset();
    this.notify();
  }

  /**
   * @deprecated plan-754 — a no-op kept for one release.
   *
   * The hierarchy renders the scene graph directly, so there is no node list to
   * refresh; structural change arrives through `editor-structure-changed` and
   * three.js `childadded`/`childremoved`. Out-of-tree callers exist (the private
   * PLC program node calls it guarded), so removing the method outright would
   * break them for no gain. It still publishes the structural tick, which is
   * exactly what every caller actually wanted.
   */
  refreshEditableNodes(): void {
    this._bumpStructure();
  }

  // ── Hierarchy root override (plan-301 §2.9 — asset editor "Runtime view") ──

  /** While set, the hierarchy panel lists THIS subtree instead of the
   *  registry-backed scene scan (see {@link setHierarchyRootOverride}). */
  private _hierarchyRootOverride: import('three').Object3D | null = null;

  /**
   * Additive, optional root override for the hierarchy panel. A caller can
   * point the tree at a preview subtree while every other
   * `currentModelRoot` consumer keeps pointing at the (hidden, untouched)
   * editor root. Pass null to restore the normal scan.
   */
  setHierarchyRootOverride(root: import('three').Object3D | null): void {
    this._hierarchyRootOverride = root;
    this._bumpStructure();
  }

  /** The active hierarchy root override, or null. */
  get hierarchyRootOverride(): import('three').Object3D | null {
    return this._hierarchyRootOverride;
  }

  onModelCleared(): void {
    // Unsubscribe viewer events
    for (const unsub of this._eventUnsubs) unsub();
    this._eventUnsubs.length = 0;

    // Unsubscribe from SceneStore
    if (this._sceneStoreUnsub) {
      this._sceneStoreUnsub();
      this._sceneStoreUnsub = null;
    }

    // Remove ancestor override
    if (this._layoutAncestorOverride && this._viewer?.raycastManager) {
      this._viewer.raycastManager.removeAncestorOverride(this._layoutAncestorOverride);
      this._layoutAncestorOverride = null;
    }

    this._overlay = null;
    this._selectedNodePath = null;
    this._selectedNode = null;
    this._hierarchyRootOverride = null;
    this._structureVersion++;
    this._viewer = null;
    this._glbName = null;
    this.notify();
  }

  dispose(): void {
    this.onModelCleared();
    this._offWindows?.();
    this._offWindows = null;
    this._listeners.clear();
  }
}
