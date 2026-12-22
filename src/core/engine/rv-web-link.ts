// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { ComponentContext, RVComponent } from './rv-component-registry';
import { loadSchemaFromSpec, registerComponent, removeComponentInstance } from './rv-component-registry';
import { classifyWebLinkUrl } from './rv-web-link-url';
import { getWebLinkHost, type WebLinkHost } from './rv-web-link-host';
export type { WebLinkHost } from './rv-web-link-host';
import {
  DOC_BASE_URL, releaseResolvedLink, resolveMetadataLink,
  type MetadataLinkTarget,
} from './rv-link-target';

const PROBE_TIMEOUT_MS = 3000;

/** Only this origin's HTTP(S) files or backend-issued blob URLs may serve a relative WebLink. */
function isSafeProjectTarget(url: string): boolean {
  try {
    const resolved = new URL(url, document.baseURI);
    return resolved.origin === window.location.origin
      && (resolved.protocol === 'http:' || resolved.protocol === 'https:'
        || (resolved.protocol === 'blob:' && /^blob:https?:\/\//i.test(resolved.href)));
  } catch {
    return false;
  }
}

export class RVWebLink implements RVComponent {
  static readonly schema = loadSchemaFromSpec('WebLink');
  isOwner = true;
  Url = '';
  Label = '';
  private _key = 'WebLink';
  private _ctx?: ComponentContext;
  private _target: MetadataLinkTarget | null = null;
  private _generation = 0;
  private _resolvedUrl: string | null = null;
  private _lastOpen = -Infinity;
  private _offModelClear?: () => void;

  constructor(readonly node: Object3D, private readonly host: WebLinkHost = getWebLinkHost()) {}

  /** The factory records the exact extras key, including duplicate suffixes. */
  setExtrasKey(key: string): void { this._key = key; }

  init(ctx: ComponentContext): void {
    this._offModelClear?.();
    this._ctx = ctx;
    this._offModelClear = ctx.events?.on('model-cleared', () => this.dispose());
    this.reapplyConfig();
  }

  reapplyConfig(): void {
    if (!this._ctx || this._resolvedUrl === this.Url) return;
    this._resolvedUrl = this.Url;
    this._lastOpen = -Infinity;
    this._resolveTarget();
  }

  private _resolveTarget(): void {
    const generation = ++this._generation;
    releaseResolvedLink(this._target);
    this._target = null;
    const kind = classifyWebLinkUrl(this.Url);
    if (kind === 'rejected') {
      console.warn(`[WebLink] Rejected URL on "${this.node.name}":`, this.Url);
      return;
    }
    if (kind === 'empty') return;
    const url = this.Url.trim();
    // Absolute URLs need no I/O and are ready even in the init task.
    if (kind === 'web') { this._target = { kind: 'web', href: url }; return; }
    void resolveMetadataLink(url, this.host.source()).then(async target => {
      if (generation !== this._generation || !this._ctx) {
        releaseResolvedLink(target);
        return;
      }
      this._target = target;
      if (target.kind === 'project') {
        let missing = false;
        try {
          // Bundled backends also return relative HTTP URLs without checking the file.
          // Probe once per resolution (per Url value and model load); the result lives
          // only in _target, with no cache across loads.
          const protocol = new URL(target.url, document.baseURI).protocol;
          if (isSafeProjectTarget(target.url) && (protocol === 'http:' || protocol === 'https:')) {
            const response = await (this.host.probe ?? fetch)(target.url, {
              method: 'HEAD', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
            });
            missing = response.status === 404 || response.status === 410
              || (response.ok && /^text\/html/i.test(response.headers.get('content-type') ?? '')
                && !/\.html?$/i.test(url));
          }
        } catch {
          // Unavailable or unsupported HEAD requests keep the backend's project target.
        }
        if (generation !== this._generation || !this._ctx || this._target !== target) {
          // Once stored, the target is released by replacement or disposal, or belongs to the PDF viewer.
          return;
        }
        if (missing) {
          this._target = { kind: 'doc', href: `${DOC_BASE_URL}${url}` };
          releaseResolvedLink(target);
          console.info(`[WebLink] "${this.node.name}": "${url}" is no file of the open project, opening the documentation page`);
        }
      }
    });
  }

  onClick(data: Parameters<NonNullable<RVComponent['onClick']>>[0]): void {
    if (!this._ctx || this._ctx.authoring || data.mode === 'editor' || data.longPress || (data.clickCount ?? 0) > 1
      || this.node.userData.realvirtual?.[this._key]?._enabled === false
      || this._resolvedUrl !== this.Url || !this._target) return;
    // Project targets came from a relative path; keep metadata and documentation links unchanged.
    if (this._target.kind === 'project' && !isSafeProjectTarget(this._target.url)) {
      console.warn(`[WebLink] Rejected URL on "${this.node.name}":`, this.Url);
      releaseResolvedLink(this._target);
      this._target = null;
      return;
    }
    // Suppress the second pointerup of a double click without delaying the first open.
    const now = performance.now();
    if (now - this._lastOpen < 400) return;
    this._lastOpen = now;
    if (this.host.open(this._target, this.Label || this.Url)) this._resolveTarget();
  }

  dispose(): void {
    this._offModelClear?.();
    this._offModelClear = undefined;
    ++this._generation;
    releaseResolvedLink(this._target);
    this._target = null;
    removeComponentInstance(this.node, this);
    this._ctx = undefined;
    this._resolvedUrl = null;
  }
}

registerComponent({
  type: 'WebLink', schema: RVWebLink.schema,
  capabilities: {
    authorable: true, pick: 'action', clickWhenGated: true,
    ui: { tooltip: 'web-link', priority: 9, pinOnClick: false, badge: '#4fc3f7', filter: 'Web links', category: 'hmi' },
  },
  create: node => new RVWebLink(node),
  beforeSchema: (instance, _extras, key) => (instance as RVWebLink).setExtrasKey(key ?? 'WebLink'),
});
