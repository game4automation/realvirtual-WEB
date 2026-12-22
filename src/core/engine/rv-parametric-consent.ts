// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { ByteOrigin } from './rv-script-trust';
import type { Object3D } from 'three';
import { byteOriginOf, codeSourceOf, trustedCodeOrigin, UNKNOWN_BYTE_ORIGIN } from './rv-script-trust';
/**
 * The runtime the STORED rule code of `node` asks for, without parsing the rest:
 * absent = `Sandbox`; an unknown value counts as `Three` for every gate (the
 * stricter rule), while the parser refuses to run it.
 */
import { canRegenerate, storedParametricRuntime, type ParametricRuntime, type StandstillView } from './rv-parametric-component';
import type { NativeConsentToken } from './rv-parametric-native';
import { nativeRunConsent } from './rv-native-run-consent';
import { checkParametricRequest, type ParametricRunOptions } from './rv-parametric-request';
import { checkTrustedCode } from './rv-content-code-trust';

/** Sandbox retains its script-origin decisions. Native code uses effective-text
 * keys and the concrete document opening, independently of byte provenance. */
/** Local input and existing grants run directly. Interactive callers retain
 * their dialog; automatic loads and non-interactive commands opt out explicitly. */
export async function requestParametricGeneratorConsent(origin: ByteOrigin, scope: object, opts: ParametricRunOptions = {}): Promise<boolean> {
  checkParametricRequest(opts.signal);
  if (origin.originClass === 'local-input') return true;
  if (trustedCodeOrigin(origin)) return true;
  const { requestScriptCodeConsent, codeConsent, scriptOriginConsentKey } = await import('../project/rv-code-consent');
  checkParametricRequest(opts.signal);
  const domain = origin.sourceUrl ? codeSourceOf(origin) : origin.sourceOrigin;
  const key = scriptOriginConsentKey(domain ?? null);
  const allowDialog = opts.allowConsentDialog ?? !opts.requestedByCommand;
  if (!allowDialog && codeConsent(key) !== 'granted') {
    if (opts.requestedByCommand) {
      throw opts.consentRequired?.([key]) ?? new Error('Parametric generator consent is required.');
    }
    return false;
  }
  const allowed = await requestScriptCodeConsent(domain ?? null, 1, scope, false, undefined, opts.signal);
  if (opts.requestedByCommand) {
    checkParametricRequest(opts.signal);
    if (!allowed) {
      const reason = 'Parametric generator consent was denied or cancelled.';
      throw opts.consentRequired?.([key], reason) ?? new Error(reason);
    }
  }
  return allowed;
}

/** Native consent has already produced its single Problems entry. */
export function isNativeRunRuleRefusal(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'consent-required';
}

function storedCode(family: Object3D | null): string {
  const code = (family?.userData?.realvirtual?.ParametricComponent as { Code?: unknown } | undefined)?.Code;
  return typeof code === 'string' ? code : '';
}

/**
 * Where the rule code runs (plan-2429). `Sandbox` (default, every family without
 * the field): QuickJS, pure data result. `Three`: the real three.js in this tab
 * with full tab authority, behind the consent rule of `rv-parametric-consent.ts`.
 */

export function parametricCodeSnapshot(family: Object3D): Readonly<{ runtime: ParametricRuntime; code: string }> {
  return Object.freeze({ runtime: storedParametricRuntime(family), code: storedCode(family) });
}

/** Standstill is checked again after consent. Native requests end immediately
 * with consent-required; only Sandbox can wait for its existing script dialog. */
export async function parametricGeneratorAllowed(
  viewer: object | null | undefined, origin: ByteOrigin, runtime: ParametricRuntime = 'Sandbox',
  family: Object3D | null = null, code: string = storedCode(family),
  documentOpenId: number | undefined = (viewer as { documentOpenId?: number } | null)?.documentOpenId,
  opts: ParametricRunOptions = {},
): Promise<boolean | NativeConsentToken> {
  const host = viewer as { documentOpenId?: number; currentModelRoot?: Object3D | null } | null | undefined;
  const root = host?.currentModelRoot;
  const still = (): boolean => !opts.signal?.aborted && !!viewer && canRegenerate(viewer as unknown as StandstillView)
    && host?.documentOpenId === documentOpenId && host?.currentModelRoot === root;
  const initial = family ? parametricCodeSnapshot(family) : null;
  const unchanged = () => !family || storedParametricRuntime(family) === initial!.runtime && storedCode(family) === initial!.code;
  const stable = () => still() && unchanged();
  checkParametricRequest(opts.signal);
  if (runtime === 'Sandbox' && stable() && await checkTrustedCode('Sandbox', code)) return stable();
  if (runtime !== 'Three') return stable() && await requestParametricGeneratorConsent(origin, viewer!, opts) && stable();
  const token = await nativeRunConsent(documentOpenId, code);
  return still() ? token : false;
}

/** A family may live below the document root, which holds the byte token. */
export function parametricFamilyByteOrigin(family: Object3D): ByteOrigin {
  for (let node: Object3D | null = family; node; node = node.parent) {
    const origin = byteOriginOf(node);
    if (origin !== UNKNOWN_BYTE_ORIGIN) return origin;
  }
  return UNKNOWN_BYTE_ORIGIN;
}

/**
 * The placement gate (`canRunParametricGenerator`): asked with the placed
 * tree's byte origin and the family whose STORED code would run.
 */
export function parametricPlacementGate(viewer: object | null | undefined,
  documentOpenId = (viewer as { documentOpenId?: number } | null)?.documentOpenId,
): (family: Object3D, origin: ByteOrigin, opts?: ParametricRunOptions) => Promise<boolean | NativeConsentToken> {
  return async (family, origin, opts) => {
    const verdict = await parametricGeneratorAllowed(viewer, origin, storedParametricRuntime(family), family,
      storedCode(family), documentOpenId, opts);
    if (!verdict && viewer && !canRegenerate(viewer as StandstillView)) {
      throw Object.assign(new Error(`Parametric family "${family.name}": ${(viewer as StandstillView).simTime ? 'generation was deferred because the simulation ran during loading. Press Reset before retrying.' : 'generation was deferred because the simulation is not stopped.'}`),
        { code: 'parametric-deferred' });
    }
    return verdict;
  };
}

export interface GeneratorConsentOptions extends ParametricRunOptions {
  /** Runtime of the code that runs; default the family's stored runtime. */
  runtime?: ParametricRuntime;
  /**
   * The effective code that runs; default the family's stored code.
   */
  code?: string;
  documentOpenId?: number;
}

/**
 * Shared executing-entry guard, including cache-miss draft replay. Native code
 * uses the opening's grants; the token covers the effective text (`null` for Sandbox).
 */
export async function requireParametricGeneratorConsent(
  viewer: object | null | undefined, family: Object3D, opts: GeneratorConsentOptions = {},
): Promise<NativeConsentToken | null> {
  const runtime = opts.runtime ?? storedParametricRuntime(family);
  const verdict = await parametricGeneratorAllowed(viewer, parametricFamilyByteOrigin(family), runtime, family,
    opts.code ?? storedCode(family), opts.documentOpenId ?? (viewer as { documentOpenId?: number } | null)?.documentOpenId, opts);
  if (verdict) return typeof verdict === 'object' ? verdict : null;
  if (viewer && !canRegenerate(viewer as StandstillView)) {
    throw Object.assign(new Error(`Parametric generator for "${family.name}" ${(viewer as StandstillView).simTime ? 'was deferred because the simulation ran during loading. Press Reset before retrying.' : 'was deferred because the simulation is not stopped.'}`),
      { code: 'parametric-generator-refused' });
  }
  throw Object.assign(new Error(runtime === 'Three'
    ? `Component code of "${family.name}" was not run: the simulation must be stopped. The saved geometry is kept.`
    : `Parametric generator for "${family.name}" refused: consent is required and the simulation must be stopped.`),
  { code: 'parametric-generator-refused' });
}
