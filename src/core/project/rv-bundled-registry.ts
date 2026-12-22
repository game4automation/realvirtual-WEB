// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-bundled-registry — every project the deploy ships read-only (plan-2331 B1/B12).
 *
 * Two kinds of member, one list:
 *
 *  - **the demo** (`DemoRealvirtual`, `prj_sample`) — synchronous, exactly as
 *    before: it is the store's lazy `getBundledBackend()` singleton and needs
 *    nothing from this registry to be opened;
 *  - **the other bundled projects** — one `BundledBackend` per entry of the
 *    deploy's `demo-projects.json`, reading `<BASE_URL>projects/<code>/`, with
 *    the id its OWN `project.json` declares.
 *
 * ## The readiness contract (B12)
 *
 * `demo-projects.json` is read ONCE ({@link BundledRegistry.load}); `ready`
 * resolves when that read and every member's manifest read settled, or after
 * {@link BUNDLED_REGISTRY_TIMEOUT_MS} — then the registry is the demo alone and
 * says so on the console. Every open that may name a non-demo member (boot
 * restore, `?project=`, recents, search hits) awaits `ready`; the demo never
 * waits. `onChange` tells the dashboard and the search index when the list
 * changed.
 *
 * ## No project.json, no project (documents-projects rule 1)
 *
 * An entry whose folder serves no valid manifest is NOT a member — no
 * synthesised project, no folder glob. It is recorded as a named
 * {@link BundledProjectError} and reported once.
 *
 * ## Script trust gets DATA, not this module (B7)
 *
 * After it settles the registry pushes its folders to the engine's trust gate
 * (`setBundledScriptRoots`). The engine never imports the project layer.
 */

import { BundledBackend, DEMO_PROJECT_ID, DEMO_PROJECT_NAME, DEMO_PROJECT_SLUG } from './backends/bundled-backend';
import type { ProjectBackend } from './backends/project-backend';
import { loadDemoProjects, type DemoProjectEntry } from './rv-demo-projects';
import { setBundledScriptRoots, type BundledScriptRoots } from '../engine/rv-script-trust';

/** How long the registry waits for `demo-projects.json` and its manifests. */
export const BUNDLED_REGISTRY_TIMEOUT_MS = 10_000;

/** One bundled project the deploy ships. */
export interface BundledProjectEntry {
  /** The id its own `project.json` declares. */
  projectId: string;
  /** Display label: the list's name (start document), else the manifest name. */
  name: string;
  /** `project.json.code` from the list; the demo's slug for the demo. */
  code: string;
  backend: BundledBackend;
  isDemo: boolean;
  kind?: string;
  /** Absolute preview URL, when the list names one. */
  thumbnailUrl?: string;
}

/** A listed bundled project that could not become a member (rule 1). */
export class BundledProjectError extends Error {
  readonly projectCode: string;
  readonly reason: 'manifest-missing' | 'duplicate-id';
  constructor(projectCode: string, reason: BundledProjectError['reason'], message: string) {
    super(message);
    this.name = 'BundledProjectError';
    this.projectCode = projectCode;
    this.reason = reason;
  }
}

export interface BundledRegistryOptions {
  /** The demo backend — the store's singleton, read lazily. */
  demo: () => BundledBackend;
  fetchImpl?: typeof fetch;
  /** Absolute deploy base the list and every folder resolve against. */
  baseHref?: () => string;
  timeoutMs?: number;
  /** Test seam; defaults to `new BundledBackend(opts)`. */
  createBackend?: (opts: { baseUrl: string; basePath: string; fetchImpl?: typeof fetch }) => BundledBackend;
  /** Where the settled folders go; defaults to the engine's trust gate. */
  publishRoots?: (roots: BundledScriptRoots) => void;
}

function defaultBaseHref(demo: BundledBackend): string {
  const page = typeof document !== 'undefined' && document.baseURI
    ? document.baseURI
    : (typeof location !== 'undefined' ? location.href : 'http://localhost/');
  return new URL(demo.baseUrl, page).href;
}

export class BundledRegistry {
  private readonly _opts: BundledRegistryOptions;
  private _members: BundledProjectEntry[] = [];
  private _errors: BundledProjectError[] = [];
  private _load: Promise<void> | null = null;
  private _settled = false;
  private _demoKind?: string;
  private _listeners = new Set<() => void>();

  constructor(opts: BundledRegistryOptions) {
    this._opts = opts;
  }

  /** Resolves once the one load settled (or timed out). Starts it if needed. */
  get ready(): Promise<void> { return this.load(); }

  /** True once {@link ready} resolved. */
  get isReady(): boolean { return this._settled; }

  /** The demo member — always there, never waits. */
  demo(): BundledProjectEntry {
    return {
      projectId: DEMO_PROJECT_ID,
      name: DEMO_PROJECT_NAME,
      code: DEMO_PROJECT_SLUG,
      backend: this._opts.demo(),
      isDemo: true,
      kind: this._demoKind,
    };
  }

  /** Demo first, then the loaded members in list order. */
  list(): BundledProjectEntry[] {
    return [this.demo(), ...this._members];
  }

  /** The non-demo members loaded so far. */
  others(): BundledProjectEntry[] {
    return [...this._members];
  }

  /** The member with this project id, or null. The demo answers synchronously. */
  get(projectId: string | null | undefined): BundledProjectEntry | null {
    if (!projectId) return null;
    if (projectId === DEMO_PROJECT_ID) return this.demo();
    return this._members.find(m => m.projectId === projectId) ?? null;
  }

  /**
   * A member named by id OR code, case-insensitively — what `?project=` and a
   * restored last-project value may carry (B3). The demo's slug and id count.
   */
  resolveName(value: string | null | undefined): BundledProjectEntry | null {
    const named = (value ?? '').trim().toLowerCase();
    if (!named) return null;
    if (named === DEMO_PROJECT_SLUG || named === DEMO_PROJECT_ID.toLowerCase()) return this.demo();
    return this._members.find(m => m.projectId.toLowerCase() === named || m.code === named) ?? null;
  }

  /** Is this backend one of the NON-demo members? Identity, never the id. */
  isMemberBackend(backend: ProjectBackend | object | null | undefined): boolean {
    return !!backend && this._members.some(m => m.backend === backend);
  }

  /** Named failures of the last load. */
  errors(): BundledProjectError[] {
    return [...this._errors];
  }

  /** Called after the list changed (the load settled). Returns the unsubscribe. */
  onChange(listener: () => void): () => void {
    this._listeners.add(listener);
    return () => { this._listeners.delete(listener); };
  }

  /** Read `demo-projects.json` once; later calls return the same promise. */
  load(): Promise<void> {
    if (!this._load) this._load = this._run();
    return this._load;
  }

  private async _run(): Promise<void> {
    const timeoutMs = this._opts.timeoutMs ?? BUNDLED_REGISTRY_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timedOut = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), timeoutMs); });
    let outcome: { members: BundledProjectEntry[]; errors: BundledProjectError[] } | 'timeout';
    try {
      outcome = await Promise.race([this._read(), timedOut]);
    } catch (e) {
      console.warn('[bundled-registry] The bundled project list could not be read:', e);
      outcome = { members: [], errors: [] };
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (outcome === 'timeout') {
      console.warn(`[bundled-registry] demo-projects.json did not settle within ${timeoutMs} ms — `
        + 'only the demo project is available in this session.');
      outcome = { members: [], errors: [] };
    }
    this._members = outcome.members;
    this._errors = outcome.errors;
    for (const error of outcome.errors) console.warn(`[bundled-registry] ${error.message}`);
    this._settled = true;
    (this._opts.publishRoots ?? setBundledScriptRoots)({
      ready: true,
      roots: this._members.map(m => m.backend.basePath),
    });
    for (const listener of [...this._listeners]) {
      try { listener(); } catch (e) { console.warn('[bundled-registry] listener threw:', e); }
    }
  }

  private async _read(): Promise<{ members: BundledProjectEntry[]; errors: BundledProjectError[] }> {
    const demo = this._opts.demo();
    const fetchImpl = this._opts.fetchImpl
      ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    if (!fetchImpl) return { members: [], errors: [] };
    const baseHref = this._opts.baseHref?.() ?? defaultBaseHref(demo);
    const [listed, demoManifest] = await Promise.all([
      loadDemoProjects(fetchImpl, baseHref), demo.readManifest().catch(() => null),
    ]);
    this._demoKind = demoManifest?.kind;
    const create = this._opts.createBackend ?? (o => new BundledBackend(o));
    const read = await Promise.all(listed.map(async (entry: DemoProjectEntry) => {
      const backend = create({ baseUrl: demo.baseUrl, basePath: entry.href, ...(this._opts.fetchImpl ? { fetchImpl } : {}) });
      const manifest = await backend.readManifest().catch(() => null);
      return { entry, backend, manifest };
    }));
    const members: BundledProjectEntry[] = [];
    const errors: BundledProjectError[] = [];
    const ids = new Set<string>([DEMO_PROJECT_ID]);
    for (const { entry, backend, manifest } of read) {
      if (!manifest || typeof manifest.id !== 'string' || manifest.id === '') {
        errors.push(new BundledProjectError(entry.code, 'manifest-missing',
          `Bundled project "${entry.code}" has no readable project.json at ${entry.href} — it is not offered.`));
        continue;
      }
      if (ids.has(manifest.id)) {
        errors.push(new BundledProjectError(entry.code, 'duplicate-id',
          `Bundled project "${entry.code}" declares the id "${manifest.id}" a bundled project already has — it is not offered.`));
        continue;
      }
      ids.add(manifest.id);
      members.push({
        projectId: manifest.id,
        kind: manifest.kind,
        name: entry.name || manifest.name || entry.code,
        code: entry.code,
        backend,
        isDemo: false,
        ...(entry.thumbnail ? { thumbnailUrl: new URL(entry.thumbnail, baseHref).href } : {}),
      });
    }
    return { members, errors };
  }
}
