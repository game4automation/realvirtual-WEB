// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { ViewerEvents } from '../rv-viewer-events';
import { NodeRegistry } from './rv-node-registry';
import { referenceChain } from './rv-reference-scope';
import { mainConnectionModes, type MainConnectionModeHost } from './rv-connection-mode-resolve';
import { clearProblem, reportProblem, type ProblemInput } from '../hmi/problems-store';

export const MODEL_SETTING_PLACEMENT_IGNORED = 'model-setting-placement-ignored';
export const CONNECTION_MODE_DUPLICATE = 'connection-mode-duplicate';

type AuditEvent = 'model-loaded' | 'layout-content-added' | 'layout-content-removed' | 'placements-materialized'
  | 'editor-structure-changed' | 'component-reloaded' | 'component-field-changed' | 'model-cleared';
interface Host extends MainConnectionModeHost {
  whenSceneReady(): Promise<void>;
  on<K extends AuditEvent>(event: K, listener: (data: ViewerEvents[K]) => void): () => void;
}
let nextOwner = 0;

function block(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

/** Compare JSON values structurally; object property order is not an authored difference. */
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => equal(v, b[i]));
  }
  const left = block(a), right = block(b);
  return !!left && !!right && Object.keys(left).length === Object.keys(right).length
    && Object.keys(left).every(key => Object.hasOwn(right, key) && equal(left[key], right[key]));
}

/** One viewer-owned audit, off the tick path. Init installs listeners only (plugins 3/4).
 * Every whole-scene check awaits scene-ready, including late/nested placements and edits.
 * IDs belong to this owner and live objects, not display paths or bare file-local NodeIds.
 */
export class ModelSettingPlacementOwner {
  private readonly prefix = `model-settings:${++nextOwner}:`;
  private readonly entries = new Set<string>();
  private readonly off: (() => void)[];
  private revision = 0;
  private disposed = false;

  constructor(private readonly host: Host) {
    const refresh = () => this.refresh();
    this.off = [
      host.on('model-loaded', refresh),
      host.on('layout-content-added', refresh),
      host.on('layout-content-removed', refresh),
      host.on('placements-materialized', refresh),
      host.on('editor-structure-changed', refresh),
      host.on('component-reloaded', refresh),
      host.on('component-field-changed', ({ componentType }) => {
        if (/^(?:SceneSettings|ConnectionMode)(?:_\d+)?$/.test(componentType)) this.refresh();
      }),
      host.on('model-cleared', () => this.clear()),
    ];
  }

  /** Also called by the lazy boot seam after the model-loaded event that loaded this module. */
  refresh(): void {
    if (this.disposed) return;
    const revision = ++this.revision, root = this.host.currentModelRoot;
    void this.host.whenSceneReady().then(() => {
      if (this.disposed || revision !== this.revision || root !== this.host.currentModelRoot) return;
      this.audit(root);
    }).catch(error => console.warn('[model-settings] placement check failed:', error));
  }

  private audit(root: Object3D | null): void {
    const next = new Set<string>();
    const report = (key: string, problem: Omit<ProblemInput, 'id'>) => {
      const id = this.prefix + key;
      next.add(id);
      reportProblem({ ...problem, id });
    };
    const controllers = mainConnectionModes(this.host);
    if (controllers.length > 1) {
      const paths = controllers.map(component => this.path(component.node));
      report(CONNECTION_MODE_DUPLICATE, {
        code: CONNECTION_MODE_DUPLICATE, severity: 'warning', componentType: 'ConnectionMode',
        nodePath: paths[0], title: 'Several ConnectionMode components in the main model',
        detail: `Only the first in document order decides: ${paths[0]}. Other instances: ${paths.slice(1).join(', ')}.`,
      });
    }
    const main = block(root?.userData.realvirtual?.SceneSettings) ?? {};
    // Aggregate every component instance within its nearest placement, including its root.
    const placements = new Map<Object3D, Map<string, Set<string>>>();
    root?.traverse(node => {
      if (node === root) return;
      const chain = referenceChain(node, root);
      const placement = chain[chain.length - 1];
      if (!placement) return;
      for (const [type, raw] of Object.entries(node.userData.realvirtual ?? {})) {
        const data = block(raw), base = type.replace(/_\d+$/, '');
        if (!data || (base !== 'SceneSettings' && base !== 'ConnectionMode')) continue;
        const fields = base === 'ConnectionMode' ? Object.keys(data)
          : Object.keys(data).filter(field => field !== 'fixedTimeStepHz' && !equal(data[field], main[field]));
        // An empty ConnectionMode still declares its schema-default StartMode/Takeover.
        if (base === 'ConnectionMode') fields.push('StartMode', 'Takeover');
        if (!fields.length) continue;
        let components = placements.get(placement);
        if (!components) placements.set(placement, components = new Map());
        let names = components.get(base);
        if (!names) components.set(base, names = new Set());
        fields.forEach(field => names.add(field));
      }
    });
    for (const [placement, components] of placements) {
      const path = this.path(placement);
      for (const [type, fields] of components) report(`${placement.uuid}:${type}`, {
        code: MODEL_SETTING_PLACEMENT_IGNORED, severity: 'info', componentType: type, nodePath: path,
        title: `${placement.name || '(unnamed)'} — ${type} settings are ignored`,
        detail: `Ignored: only the main model decides. Placement ${path}: ${[...fields].sort().map(field => `${type}.${field}`).join(', ')}.`,
      });
    }
    for (const id of this.entries) if (!next.has(id)) clearProblem(id);
    this.entries.clear();
    for (const id of next) this.entries.add(id);
  }

  private path(node: Object3D): string {
    return this.host.registry?.getPathForNode(node) ?? NodeRegistry.computeNodePath(node);
  }

  private clear(): void {
    ++this.revision;
    for (const id of this.entries) clearProblem(id);
    this.entries.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.off.forEach(off => off());
    this.clear();
  }
}
