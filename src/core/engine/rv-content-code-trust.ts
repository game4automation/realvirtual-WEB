// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Volatile, exact-text evidence from verified GLB bytes, independent of user grants. */
import type { ByteOrigin } from './rv-script-trust';
import { contentCodeTrust } from './rv-script-trust';
import type { Object3D } from 'three';
import { ownExtrasOf, ownValue } from './rv-safe-keys';
import { trustedCodeSources, trustedCodePolicyGeneration, subscribeTrustedCodeSources } from '../project/rv-trusted-code-sources';
import { nativeConsentKey } from './rv-native-consent-key';
import { readGlbJson } from './rv-binary-resources';
import { unpackChildFamilies } from './rv-parametric-bundle';
import { CONTENT_TRUST_LIMITS, inventoryGlbCode, TRUSTED_LIBRARY_CODE_ORIGIN } from './rv-code-trust-inventory.mjs';
import { BUILD_TRUSTED_CODE_KEYS } from './rv-build-trusted-code';
export { CONTENT_TRUST_LIMITS } from './rv-code-trust-inventory.mjs';

export type TrustedCodeKind = 'WebComponent' | 'Sandbox' | 'Three';

/**
 * Origins whose NATIVE (`Three`) family code runs without the consent dialog
 * (Thomas 2026-12-10): only realvirtual publishes there - the hosted deploys and the
 * hosted library. Fixed in code, not user-editable; a file the user opens, a share link
 * (files.realvirtual.io) or a local project keeps the consent dialog.
 */
export const NATIVE_TRUSTED_CODE_ORIGINS: readonly string[] = Object.freeze([
  'https://web.realvirtual.io',
  'https://library.realvirtual.io',
]);
export interface ContentCodePolicy {
  revision: number;
  allows?: (root: Object3D, includes: (node: Object3D) => boolean,
    running?: readonly { node: Object3D; ok: boolean; meta: { code: string } }[]) => boolean;
  reload?: (root: Object3D, code: string, node?: Object3D) => void;
  /** plan-2810 A4: true = no implicit code consent for this document root, `share-main` included. */
  denies?: (root: Object3D) => boolean;
}
interface Evidence { kind: TrustedCodeKind; code: string; sources: Set<string>; matched: boolean }
const evidence = new Map<string, Evidence>();
const byText = { WebComponent: new Map<string, string>(), Sandbox: new Map<string, string>(), Three: new Map<string, string>() };
// Pending reloads retain only a known key or an unknown marker, never unknown source text.
const reloadKeys = new WeakMap<Object3D, string | null>();
let sourceChars = 0, sourceLinks = 0, hashing = 0, intakes = 0, intakeBytes = 0;

function revoke(): void {
  const allowed = trustedCodeSources();
  for (const [key, entry] of evidence) {
    for (const source of entry.sources) {
      if (allowed.includes(source) || (entry.kind === 'Three' && NATIVE_TRUSTED_CODE_ORIGINS.includes(source))) continue;
      entry.sources.delete(source); sourceLinks--;
    }
    if (!entry.sources.size) {
      evidence.delete(key); byText[entry.kind].delete(entry.code); sourceChars -= entry.code.length;
    }
  }
}
trustedCodeSources();
subscribeTrustedCodeSources(revoke);

export function hasTrustedCode(kind: TrustedCodeKind, code: string): boolean {
  trustedCodeSources(); // Also reconcile a same-page storage change before any decision.
  const key = byText[kind].get(code);
  return !!code && key !== undefined && evidence.has(key);
}
// The execution recheck already has the runtime-derived key (after material awaits).
export function hasTrustedCodeKey(kind: TrustedCodeKind, key: string): boolean {
  trustedCodeSources();
  return evidence.get(key)?.kind === kind;
}
/** Unknown text is never hashed or retained. Only intake can create evidence. */
export async function checkTrustedCode(kind: TrustedCodeKind, code: string): Promise<boolean> {
  const allowed = hasTrustedCode(kind, code);
  if (allowed) noteMatch(byText[kind].get(code)!);
  return allowed;
}
function noteMatch(key: string): void {
  const entry = evidence.get(key);
  if (!entry || entry.matched) return;
  entry.matched = true;
  console.info(`[code-consent] Trusted ${entry.kind} code matched from ${[...entry.sources].join(', ')}`);
}
contentCodeTrust.allows = (root, includes, running = []) => {
  const matched = new Set<string>();
  let found = false, allowed = true;
  root.traverse(node => {
    if (!allowed || !includes(node)) return;
    const raw = ownValue(ownExtrasOf(node.userData), 'WebComponent');
    if (ownValue(raw, 'Active') === false) return;
    const override = reloadKeys.get(node);
    if (override === null || override !== undefined && !evidence.has(override)) { found = true; allowed = false; return; }
    const code = override === undefined ? ownValue(raw, 'Code') : evidence.get(override)!.code;
    if (typeof code === 'string' && code) { found = true; allowed = hasTrustedCode('WebComponent', code); if (allowed) matched.add(byText.WebComponent.get(code)!); }
  });
  // A reload changes instance.meta, not necessarily the authored tree. Every
  // still-running instance participates, including a neighbour's old text.
  for (const inst of running) if (inst.ok && includes(inst.node)) {
    found = true; if (!hasTrustedCode('WebComponent', inst.meta.code)) return false;
    matched.add(byText.WebComponent.get(inst.meta.code)!);
  }
  if (found && allowed) for (const key of matched) noteMatch(key);
  return found && allowed;
};
contentCodeTrust.reload = (root, code, node = root) => {
  reloadKeys.set(node, hasTrustedCode('WebComponent', code) ? byText.WebComponent.get(code)! : null);
};

/** Snapshot the policy generation before the caller's first await. */
export async function recordTrustedGlbCode(bytes: ArrayBuffer, origin: ByteOrigin,
  generation = trustedCodePolicyGeneration()): Promise<void> {
  const sources = trustedCodeSources();
  if (generation !== trustedCodePolicyGeneration()) return;
  const fetchedSources: Partial<Record<TrustedCodeKind, string>> = {};
  try {
    const url = new URL(origin.sourceUrl!);
    if (['http:', 'https:'].includes(url.protocol) && url.origin === origin.sourceOrigin) {
      if (sources.includes(url.origin)) {
        fetchedSources.WebComponent = fetchedSources.Sandbox = fetchedSources.Three = url.origin;
      }
      if (NATIVE_TRUSTED_CODE_ORIGINS.includes(url.origin)) fetchedSources.Three = url.origin;
    }
  } catch { /* No fetched evidence; only a build-embedded exact match can admit code. */ }
  // Embedded keys mirror the source policy for their kind: Sandbox is editable,
  // Three retains main's fixed hosted-library rule even after Settings removal.
  const embeddedKinds: TrustedCodeKind[] = [];
  if (BUILD_TRUSTED_CODE_KEYS.length > 0) {
    if (sources.includes(TRUSTED_LIBRARY_CODE_ORIGIN)) embeddedKinds.push('Sandbox');
    if (NATIVE_TRUSTED_CODE_ORIGINS.includes(TRUSTED_LIBRARY_CODE_ORIGIN)) embeddedKinds.push('Three');
  }
  if (!Object.keys(fetchedSources).length && !embeddedKinds.length) return;
  // Count active AND queued buffers before the first await. Overflow contributes
  // no optional evidence and takes the ordinary consent/refusal path.
  if (intakes >= CONTENT_TRUST_LIMITS.intakes || intakeBytes + bytes.byteLength > CONTENT_TRUST_LIMITS.intakeBytes) return;
  const byteLength = bytes.byteLength;
  intakes++; intakeBytes += byteLength;
  const current = () => generation === trustedCodePolicyGeneration();
  // Parallel loads (a layout plus its library parts) queue instead of being dropped.
  const previous = intakeQueue;
  let release!: () => void;
  intakeQueue = new Promise<void>(resolve => { release = resolve; });
  await previous;
  try { if (current()) await intakeOne(bytes, fetchedSources, embeddedKinds, current); }
  finally { intakes--; intakeBytes -= byteLength; release(); }
}
let intakeQueue: Promise<void> = Promise.resolve();
async function intakeOne(bytes: ArrayBuffer, fetchedSources: Partial<Record<TrustedCodeKind, string>>,
  embeddedKinds: readonly TrustedCodeKind[], current: () => boolean): Promise<void> {
  const staged = new Map<string, { kind: TrustedCodeKind; code: string; sources: Set<string> }>();
  let inspected = 0, inspectedChars = 0;
  const admit = async (kind: TrustedCodeKind, code: string): Promise<void> => {
    const fetchedSource = fetchedSources[kind];
    if (!fetchedSource && !embeddedKinds.includes(kind)) return;
    if (!current() || !code || staged.size >= CONTENT_TRUST_LIMITS.keys
      || inspected >= CONTENT_TRUST_LIMITS.keys || inspectedChars + code.length > CONTENT_TRUST_LIMITS.sourceChars
      || hashing >= CONTENT_TRUST_LIMITS.hashes) return;
    inspected++; inspectedChars += code.length;
    const known = byText[kind].get(code);
    hashing++;
    try {
      const key = known ?? await nativeConsentKey(kind, code);
      // CodeHash, origin strings, project ids and remembered grants supply no evidence.
      const sources = new Set<string>();
      if (fetchedSource) sources.add(fetchedSource);
      if (embeddedKinds.includes(kind) && BUILD_TRUSTED_CODE_KEYS.includes(key)) sources.add(TRUSTED_LIBRARY_CODE_ORIGIN);
      if (current() && sources.size && !staged.has(key)) staged.set(key, { kind, code, sources });
    } catch { /* No evidence means the ordinary consent path. */ }
    finally { hashing--; }
  };
  for (const { kind, code } of inventoryGlbCode(new Uint8Array(bytes), {
    readJson: readGlbJson,
    unpack: (buffer, budget) => unpackChildFamilies(buffer, budget).map(child => child.bytes),
  }, () => current() && inspected < CONTENT_TRUST_LIMITS.keys && inspectedChars < CONTENT_TRUST_LIMITS.sourceChars)) await admit(kind, code);
  if (!current()) return;
  // Commit atomically after every await. An intake overlapping ANY policy
  // change contributes nothing, even when an origin was removed and re-added.
  for (const [key, { kind, code, sources }] of staged) for (const source of sources) {
    if (sourceLinks >= CONTENT_TRUST_LIMITS.links) break;
    const entry = evidence.get(key);
    if (entry) {
      if (!entry.sources.has(source)) { entry.sources.add(source); sourceLinks++; }
    } else if (evidence.size < CONTENT_TRUST_LIMITS.keys && sourceChars + code.length <= CONTENT_TRUST_LIMITS.sourceChars) {
      evidence.set(key, { kind, code, sources: new Set([source]), matched: false });
      byText[kind].set(code, key); sourceChars += code.length; sourceLinks++;
    }
  }

  const inventoriedSources = new Set([...staged.values()].flatMap(entry => [...entry.sources]));
  if (current()) console.info(`[code-consent] Inventoried trusted code from ${[...inventoriedSources].join(', ')} (${evidence.size} keys)`);
}

export function trustedCodeStatus() {
  trustedCodeSources();
  const sources = new Map<string, { keys: number; matchedKeys: number }>();
  for (const entry of evidence.values()) for (const source of entry.sources) {
    const row = sources.get(source) ?? { keys: 0, matchedKeys: 0 };
    row.keys++; if (entry.matched) row.matchedKeys++; sources.set(source, row);
  }
  return { origins: [...trustedCodeSources()], generation: trustedCodePolicyGeneration(), keys: evidence.size,
    memoizedSources: byText.WebComponent.size + byText.Sandbox.size + byText.Three.size, sourceChars, hashing, intakes, intakeBytes,
    sources: [...sources].map(([origin, counts]) => ({ origin, ...counts })) };
}
