// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-web-operator-panel.ts — the operator panel as DATA in the model (plan-543).
 *
 * A `WebOperatorPanel` component on any node carries a plan-542
 * `OperatorPanelConfig` as a JSON string (`Config`). The viewer-owned
 * {@link WebOperatorPanelHost} turns every such component of the loaded model
 * (main model and placements) into one operator window; a station needs no
 * code. The panel is authored in the web editor (JSON field), by MCP
 * (`web_editor_add_component` + `web_editor_set_field`, guide
 * `web_help("operator-panel")`) or by a build script, and travels with the GLB.
 *
 *  - **Component** {@link RVWebOperatorPanel} — pure data, `Web*` convention
 *    (UI-only marker, no Unity runtime function). `init` / `reapplyConfig` /
 *    `dispose` announce themselves on a change channel, so an editor add, a
 *    field edit or a removal reaches the host without a reload.
 *  - **Host** {@link WebOperatorPanelHost} — React-free. Scans the registry,
 *    keeps one {@link OperatorPanelController} per component (signals in,
 *    snapshot out, operator writes as `hmi`), rebuilds a controller only when
 *    its component's fields changed, reports unusable configs in the Problems
 *    panel, and publishes the entry list the overlay
 *    (`hmi/operator-devices/WebOperatorPanelHost.tsx`) renders.
 *
 * The controller host lives in rv-web-operator-panel-host.ts behind import().
 * This eager module registers only the data component and change channel.
 */

import type { Object3D } from 'three';
import type { ComponentSchema, RVComponent } from './rv-component-registry';
import { isReleased } from '../rv-release-gate';
import { loadSchemaFromSpec, registerComponent, registerFieldCandidateCheck, setComponentInstance } from './rv-component-registry';
import type { NodeRegistry } from './rv-node-registry';
import type {
  OperatorPanelController, OperatorPanelHostViewer,
} from '../hmi/operator-devices/operator-panel-model';

/** Component type key. */
export const WEB_OPERATOR_PANEL_TYPE = 'WebOperatorPanel';
export const PANEL_PRESENTATION_FIELDS = ['Placement', 'Area', 'ShowOn'];
export const panelPresentationField = (field: string) => PANEL_PRESENTATION_FIELDS.includes(field);
export type PanelArea = 'bottom-left' | 'bottom-right' | 'middle-left' | 'middle-right';

registerFieldCandidateCheck(WEB_OPERATOR_PANEL_TYPE, (_, changes) => {
  if (!isReleased('hmi.gameView') && Object.keys(changes).some(panelPresentationField)) return 'Panel presentation requires hmi.gameView';
});

/** Problems-panel code of an unusable panel config. */
export const WEB_OPERATOR_PANEL_PROBLEM = 'web-operator-panel-config';

/** Screen corner a panel window first appears in; several panels per corner stack. */
export const WEB_OPERATOR_PANEL_DOCKS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'] as const;
export type WebOperatorPanelDock = (typeof WEB_OPERATOR_PANEL_DOCKS)[number];

/** Normalise an authored `Dock`; unknown → `top-left` (the schema default). */
export function parseDock(raw: unknown): WebOperatorPanelDock {
  return (WEB_OPERATOR_PANEL_DOCKS as readonly unknown[]).includes(raw) ? raw as WebOperatorPanelDock : 'top-left';
}

// ─── Change channel ────────────────────────────────────────────────────

const _changeListeners = new Set<() => void>();

/** Subscribe to "a WebOperatorPanel was created, edited or disposed"; returns the unsubscribe. */
export function subscribeWebOperatorPanelChanges(cb: () => void): () => void {
  _changeListeners.add(cb);
  return () => { _changeListeners.delete(cb); };
}

function announceChange(): void {
  for (const cb of _changeListeners) {
    try { cb(); } catch (e) { console.warn('[WebOperatorPanel] change listener failed:', e); }
  }
}

// ─── Component ─────────────────────────────────────────────────────────

/** UI-only marker for realvirtual WEB 3D-HMI: an operator panel window described as JSON. */
export class RVWebOperatorPanel implements RVComponent {
  static readonly schema: ComponentSchema = loadSchemaFromSpec(WEB_OPERATOR_PANEL_TYPE);

  readonly node: Object3D;
  isOwner = true;
  /** Window title; empty = the config's `title`. */
  Title = '';
  /** The `OperatorPanelConfig` as a JSON string. */
  Config = '';
  Dock: WebOperatorPanelDock = 'top-left';
  StartCollapsed = false;
  Placement: 'Window' | 'Floating' = 'Window';
  Area: PanelArea = 'bottom-right';
  ShowOn: 'All' | 'Desktop' | 'Mobile' = 'All';
  /** True after {@link dispose} (component removed); the host drops it. */
  disposed = false;

  constructor(node: Object3D) {
    this.node = node;
  }

  init(): void {
    this._normalizeConfig();
    this.Dock = parseDock(this.Dock);
    this.disposed = false;
    announceChange();
  }

  /** IMPLEMENTS RVComponent::reapplyConfig — an editor / MCP field edit. */
  reapplyConfig(): void {
    this._normalizeConfig();
    this.Dock = parseDock(this.Dock);
    announceChange();
  }

  /** Legacy object extras must also be usable through the live string field. */
  private _normalizeConfig(): void {
    const source = this.configSource;
    if (source !== null && typeof source === 'object') this.Config = JSON.stringify(source);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    announceChange();
  }

  /**
   * The authored config: the JSON string, or — when an MCP `valueJson`
   * carried the object itself — that object as stored in the node's extras
   * (the string field would read "[object Object]").
   */
  get configSource(): unknown {
    if (typeof this.Config === 'string' && this.Config !== '[object Object]') return this.Config;
    const rv = this.node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined;
    return rv?.[WEB_OPERATOR_PANEL_TYPE]?.Config ?? this.Config;
  }
}

registerComponent({
  type: WEB_OPERATOR_PANEL_TYPE,
  displayName: 'Web Operator Panel',
  schema: RVWebOperatorPanel.schema,
  capabilities: { authorable: true, ui: { badge: '#5c6bc0' } },
  create: (node) => new RVWebOperatorPanel(node),
  afterCreate: (instance, node) => setComponentInstance(node, instance),
});

// ─── Host ──────────────────────────────────────────────────────────────

/** One operator window of the loaded model. Replaced (new object) when its component changes. */
export interface WebOperatorPanelEntry {
  /** Node path of the component — the entry's identity. */
  readonly nodePath: string;
  /** Window id (remembered position / collapsed state): the config `id`, unique per model. */
  readonly panelId: string;
  /** `Title`, else the config's title, else "Operator panel". */
  readonly title: string;
  readonly dock: WebOperatorPanelDock;
  readonly floatingArea?: PanelArea;
  /** Position in its dock's stack (0 = first). */
  readonly dockIndex: number;
  readonly open: boolean;
  readonly startCollapsed: boolean;
  readonly controller: OperatorPanelController;
  readonly component: RVWebOperatorPanel;
  /** Config problems (JSON, structure, unknown signals); empty = usable. */
  readonly errors: readonly string[];
  /**
   * True while the panel is STARTING UP rather than broken (plan-673): signals
   * it names are missing and a lazy feature that may still register them has
   * not settled. `errors` then holds the one "waiting for n signals" sentence.
   */
  readonly pending: boolean;
}

/** What the host needs from the viewer. */
export interface WebOperatorPanelHostTarget extends OperatorPanelHostViewer {
  readonly registry: NodeRegistry | null | undefined;
}
