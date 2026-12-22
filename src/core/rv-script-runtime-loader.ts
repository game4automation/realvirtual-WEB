// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-script-runtime-loader.ts — the RUNTIME resolver of a `scriptRef`
 * (plan-718 §2.6 mode 2, stage 2b.1).
 *
 * Stage 2 gave `scriptRef` one resolver: the build glob. That resolver can only
 * ever find code that was present when the bundle was built, which is exactly
 * wrong for the case the reference model exists for — a project folder that is
 * copied onto a machine whose viewer was built without it. Today that project
 * logs "resolves to no bundled module" and runs no code at all.
 *
 * This module is the second resolver. It reads the **compiled `.js` sibling**
 * next to the referenced `.ts` out of the project itself and imports it with
 * `import(/* @vite-ignore *\/ url)` — the same mechanism `rv-plugin-loader.ts`
 * has used for external plugins since plan-182, and the same reason for the
 * ignore comment: the specifier is data, so Vite must not try to resolve it at
 * build time.
 *
 * ## Three properties worth stating, because each one is a decision
 *
 *  - **Bytes, not paths.** The source seam hands over bytes
 *    ({@link RuntimeScriptSource.readBytes}), which every project backend can
 *    do — OPFS/IndexedDB in the browser, a `FileSystemFileHandle` in a folder,
 *    a `fetch` in a bundled deploy. The bytes become a Blob URL, so the import
 *    works identically on all three. The price is that the `.js` sibling must be
 *    **self-contained**: a Blob URL has no directory, so a relative
 *    `import './util.js'` inside it cannot resolve. That is what
 *    `scripts/compile-project-scripts.mjs` bundles for (stage 2b.2).
 *  - **Cache-busting is structural, not a convention.** Different bytes produce
 *    a different Blob URL, and a URL the browser has never seen cannot be
 *    served from its module map. The `version` returned here is the content
 *    hash, so a caller keying a cache on it (and `ModelPluginManager` does)
 *    cannot hand back the previous version of a script that was just saved
 *    (R13). The optional URL fallback is read once through the same seam.
 *  - **Consent is asked between reading and importing.** Reading bytes executes
 *    nothing, so the question can be asked with knowledge of whether there is
 *    anything to ask about: a project with no `.js` sibling never prompts.
 *    Without a consent callback nothing runs — this loader fails CLOSED (R8).
 */

import { digestOfBytes } from './share/rv-share-trust-store';
import { sha256 } from './engine/rv-sha256';
import { debug, debugWarn } from './engine/rv-debug';
import {
  byteOriginOf, checkCodeBytes, codeMatchesRef, codeOpeningOf, codeSourceOf, hostedProjectInput,
  sharedHostedPage, trustedCodeOrigin, trustedPageCodeOrigin,
  type ByteOrigin, type CodeOpening,
} from './engine/rv-script-trust';
import { fetchServedBytes } from './persistence/rv-served-bytes';

// ─── The source seam ────────────────────────────────────────────────────

/**
 * Where a project's own files come from.
 *
 * `ProjectBackend` satisfies this structurally through `readDocument`, which
 * is deliberate — the loader must not import the project store (the same rule
 * `ModelPluginManager` follows), and a test must be able to state a project's
 * contents as an object literal.
 */
export interface RuntimeScriptSource {
  opening?: CodeOpening;
  documentOrigin?: ByteOrigin;
  isCurrent?(): boolean;
  /** Captured alongside this source, never re-read from a potentially different project. */
  projectIdentity?: { projectId: string; projectName: string; sourceOrigin: string | null };
  /** The bytes stored at a project-relative path, or null when nothing is. */
  readBytes(relPath: string): Promise<ArrayBuffer | null>;
  /**
   * An importable URL for a project-relative path, when the medium has one.
   *
   * Optional, and fetched only when {@link readBytes} returned no bytes.
   */
  resolveUrl?(relPath: string): Promise<string | null>;
}

/** Asked once per project before any of its native code runs (2b.3). */
export type RuntimeScriptConsent = (
  ctx: {
    scriptRef: string; jsRef: string; opening?: CodeOpening; verifiedOrigin?: boolean;
    projectIdentity?: RuntimeScriptSource['projectIdentity'];
    isCurrent?: () => boolean;
  },
) => boolean | Promise<boolean>;

/** Vite modules belong to the viewer build. A runtime sibling additionally
 * has to prove its own response and belong to this exact backend activation. */
export function nativeCodeContext(source: RuntimeScriptSource, scriptRef: string, jsRef: string, code?: ByteOrigin) {
  let projectIdentity = source.projectIdentity;
  const { opening, documentOrigin } = source;
  // The parsed document checks its own opening's manifest, including both
  // build pins. A sibling still needs the ordinary page check on every input.
  const chain = [opening?.manifest, documentOrigin, ...(code ? [code] : [])];
  const realm = code ? 'page' : 'bundle';
  const weak = chain.findIndex(origin => !origin || !trustedPageCodeOrigin(origin, realm));
  const verifiedOrigin = !!opening && !opening.closed && !!documentOrigin
    && codeOpeningOf(documentOrigin) === opening
    && (weak === -1 || (!code && trustedPageCodeOrigin(documentOrigin, 'bundle')))
    && (!code || codeOpeningOf(code) === opening);
  if (verifiedOrigin && !code && projectIdentity?.sourceOrigin === 'unknown') {
    projectIdentity = { ...projectIdentity, sourceOrigin: location.origin };
  }
  if (projectIdentity && projectIdentity.sourceOrigin !== null && !verifiedOrigin && (opening || documentOrigin)) {
    // A known foreign manifest must not turn an anonymous document or
    // runtime blob into a reusable permission for the manifest's domain.
    const domains = chain.map(item => item && codeSourceOf(item, realm));
    let domain = domains.every(Boolean) ? domains[weak] : undefined;
    if (sharedHostedPage() && domain === location.origin && (!opening || !documentOrigin
      || !hostedProjectInput(opening, documentOrigin) || (code && !hostedProjectInput(opening, code)))) {
      domain = undefined;
    }
    projectIdentity = { ...projectIdentity, sourceOrigin: domain ?? 'unknown' };
  }
  return { scriptRef, jsRef, projectIdentity, verifiedOrigin, opening, isCurrent: source.isCurrent };
}

/** Opt-in standalone deployments use the same immutable import input. */
export async function preloadExternalPlugins(
  identity: string, documentOrigin: ByteOrigin, viewer: unknown, current: () => boolean,
  project?: { source?: RuntimeScriptSource | null; consent?: RuntimeScriptConsent },
): Promise<void> {
  const hosted = sharedHostedPage();
  const source = project?.source;
  const active = () => current() && (hosted
    ? !!source?.opening && !!source.projectIdentity && source.isCurrent?.() !== false
      && hostedProjectInput(source.opening, documentOrigin)
    : trustedPageCodeOrigin(documentOrigin));
  const name = identity.replace(/^.*\//, '').replace(/\.glb$/i, '');
  for (const path of ['./project-plugin.js', `./models/${name}/model-plugin.js`]) {
    if (!active()) return;
    try {
      const bytes = await fetchServedBytes(path);
      if (!active()) return;
      if (hosted) {
        // Optional plugins are served beside the viewer, outside the backend.
        // Ask only for an existing, verified response and use the project's decision.
        if (!trustedCodeOrigin(byteOriginOf(bytes))) continue;
        if (!await project?.consent?.({ scriptRef: path, jsRef: path, verifiedOrigin: false,
          projectIdentity: source?.projectIdentity, opening: source?.opening, isCurrent: active }) || !active()) return;
      } else if (!trustedPageCodeOrigin(byteOriginOf(bytes))) continue;
      const url = URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }));
      try {
        const mod = await import(/* @vite-ignore */ url);
        if (active() && typeof mod.default === 'function') mod.default(viewer);
      } finally { URL.revokeObjectURL(url); }
    } catch { /* optional standalone module absent or invalid */ }
  }
}

export interface LoadRuntimeScriptOptions {
  source: RuntimeScriptSource;
  /**
   * The consent gate. **Omitting it denies**: native project code is exactly
   * the thing that must not run because a wiring step was forgotten.
   */
  consent?: RuntimeScriptConsent;
  /** Import seam, reached after consent; version permits scoped module reuse. */
  importer?: (url: string, version: string) => Promise<unknown>;
}

export interface RuntimeScriptLoad {
  /** The module's default export, instantiated if it was a class. */
  value: unknown;
  /** The full module namespace, for callers that use named exports. */
  namespace: Record<string, unknown>;
  /** The `.js` path that was actually loaded. */
  jsRef: string;
  /** Content hash of the loaded bytes — the cache-busting token. */
  version: string;
}

/** Why {@link loadRuntimeScript} returned nothing. Diagnostics, not control flow. */
export type RuntimeScriptFailure =
  | 'not-a-script-ref'
  | 'no-sibling'
  | 'denied'
  | 'import-failed';

// ─── Paths ──────────────────────────────────────────────────────────────

/**
 * The compiled sibling of a reference: `scripts/a.ts` → `scripts/a.js`.
 *
 * A reference that already names a `.js` file IS its own sibling — a project
 * may ship compiled code and no source. Anything else (a `.json`, a folder)
 * returns null rather than a guess.
 */
export function jsSiblingOf(scriptRef: string): string | null {
  const ref = String(scriptRef ?? '').trim().replace(/\\/g, '/').replace(/^\.?\//, '');
  if (ref === '') return null;
  if (/\.[cm]?js$/i.test(ref)) return ref;
  const m = /^(.*)\.(tsx?|mts|cts)$/i.exec(ref);
  return m ? `${m[1]}.js` : null;
}

// ─── Hashing ────────────────────────────────────────────────────────────

/**
 * A short content hash of the bytes.
 *
 * SHA-256 through the shared native/JavaScript helper,
 * FNV-1a only if hashing fails. The token is a cache key, not a security claim — the
 * fallback only has to distinguish two versions of a file the user just saved.
 */
export async function hashBytes(bytes: ArrayBuffer): Promise<string> {
  try {
    const digest = await sha256(bytes);
    return Array.from(new Uint8Array(digest).slice(0, 8))
      .map(b => b.toString(16).padStart(2, '0'))
      .join('');
  } catch { /* fall through to FNV */ }
  const view = new Uint8Array(bytes);
  let h = 0x811c9dc5;
  for (let i = 0; i < view.length; i++) {
    h ^= view[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

// ─── Export shape ───────────────────────────────────────────────────────

/**
 * The thing a module meant to hand over: its default export, `new`-ed when it
 * is a class.
 *
 * Both spellings are supported for the same reason `rv-plugin-loader.ts`
 * supports them — `export default class X` and `export default new X()` are
 * both idiomatic, and which one a project author picked is not something the
 * loader should have an opinion about. A module with no default export hands
 * over its namespace, which is how a `registerModelPlugins`/
 * `unregisterModelPlugins` pair written as two named exports arrives.
 */
export function resolveModuleExport(namespace: Record<string, unknown>): unknown {
  const candidate = 'default' in namespace ? namespace.default : namespace;
  if (typeof candidate === 'function') {
    try {
      return new (candidate as new () => unknown)();
    } catch (e) {
      debugWarn('plugins', `Runtime script default export could not be constructed: ${e}`);
      return null;
    }
  }
  return candidate;
}

// ─── The load ───────────────────────────────────────────────────────────

let _lastFailure: RuntimeScriptFailure | null = null;

/** Why the most recent {@link loadRuntimeScript} returned null. */
export function lastRuntimeScriptFailure(): RuntimeScriptFailure | null {
  return _lastFailure;
}

/**
 * Load the compiled sibling of `scriptRef` out of the project, or null.
 *
 * Null is the ordinary answer in three of the four failure modes — no sibling,
 * consent refused, import threw — and every one of them is a state the caller
 * handles the same way: no project code. {@link lastRuntimeScriptFailure} tells
 * them apart for diagnostics without turning a normal state into an exception.
 */
export async function loadRuntimeScript(
  scriptRef: string,
  opts: LoadRuntimeScriptOptions,
): Promise<RuntimeScriptLoad | null> {
  _lastFailure = null;
  const jsRef = jsSiblingOf(scriptRef);
  if (!jsRef) {
    _lastFailure = 'not-a-script-ref';
    return null;
  }

  let bytes: ArrayBuffer | null;
  try {
    bytes = await opts.source.readBytes(jsRef);
    if (!bytes?.byteLength) {
      const url = await opts.source.resolveUrl?.(jsRef);
      if (url) bytes = await fetchServedBytes(url);
    }
  } catch {
    // Includes authentication errors. Never retry by importing a plain URL.
    bytes = null;
  }
  if (!bytes?.byteLength) {
    _lastFailure = 'no-sibling';
    return null;
  }

  const origin = byteOriginOf(bytes);
  const snapshot = bytes.slice(0);
  const current = () => !opts.source.opening?.closed && opts.source.isCurrent?.() !== false;
  let granted = false;
  try {
    if (!codeMatchesRef(origin, jsRef)) { _lastFailure = 'denied'; return null; }
    await checkCodeBytes(origin, snapshot);
    const context = nativeCodeContext(opts.source, scriptRef, jsRef, origin);
    granted = current() && !!opts.consent && await opts.consent(context);
  } catch (e) {
    debugWarn('plugins', `Consent gate failed for "${jsRef}" — denying: ${e}`);
    granted = false;
  }
  if (!granted) {
    debugWarn(
      'plugins',
      `Native project code "${jsRef}" was NOT loaded: this project has no consent to run `
      + 'executable code. Open the project and confirm the prompt to allow it.',
    );
    _lastFailure = 'denied';
    return null;
  }

  const version = await digestOfBytes(snapshot);
  if (!version || !current()) { _lastFailure = 'denied'; return null; }
  const objectUrl = URL.createObjectURL(new Blob([snapshot], { type: 'text/javascript' }));

  try {
    const importer = opts.importer ?? ((u: string) => import(/* @vite-ignore */ u));
    const namespace = (await importer(objectUrl, version)) as Record<string, unknown>;
    if (!current() || !namespace || typeof namespace !== 'object') {
      _lastFailure = 'import-failed';
      return null;
    }
    debug('plugins', `Runtime script "${jsRef}" loaded (v${version || 'n/a'})`);
    return { value: resolveModuleExport(namespace), namespace, jsRef, version };
  } catch (e) {
    debugWarn('plugins', `Runtime script "${jsRef}" failed to import: ${e}`);
    _lastFailure = 'import-failed';
    return null;
  } finally {
    // The module graph holds what it needs; the URL is only the fetch handle.
    URL.revokeObjectURL(objectUrl);
  }
}
