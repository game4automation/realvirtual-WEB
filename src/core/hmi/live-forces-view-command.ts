// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * live-forces-view-command — the open half of `view.liveForces` (plan-2282 R1-2, R2-4).
 *
 * The descriptor lives in `view-commands.ts` and loads this module on first use
 * (it stays out of the eager startup graph); the implementation is Private
 * (tier-boundary 6): the `mechanism-live-forces` feature body registers it per
 * viewer through {@link registerLiveForcesViewImpl}. What is here is a stub-safe
 * FORWARDER: in a build that declares the feature, `run()` ensures it first
 * (plugins rule 9 — a command ensures its feature explicitly) and then hands the
 * call over; in a build without it (community), `enabled()` refuses with
 * {@link LIVE_FORCES_UNAVAILABLE} and nothing private is loaded to say so.
 * A view command: display state only, no undo step, no macro line (commands-mcp 3/6).
 */

import type { CommandImpl } from './rv-command-registry';
import { VIEW_LIVE_FORCES_COMMAND } from './view-commands';

/** The declared on-demand feature that carries the window (Private tier manifest). */
export const LIVE_FORCES_FEATURE_ID = 'mechanism-live-forces';
export const LIVE_FORCES_UNAVAILABLE = 'unavailable: live forces need the commercial mechanism feature';
export const LIVE_FORCES_MODE_INVALID = 'mode must be one of force|motor';
export const LIVE_FORCES_SPANS = [30, 10, 5, 2] as const;
export const LIVE_FORCES_SPAN_INVALID = 'span must be one of 30|10|5|2 seconds';

/** Display spans supported by the mechanism's full sampling window. */
export function liveForcesSpans(windowS: number): readonly number[] {
  return LIVE_FORCES_SPANS.filter((span) => span <= windowS);
}

export interface LiveForcesViewArgs {
  /** Open (true) / close (false) the Axis Forces window; omitted = unchanged. */
  readonly open?: boolean;
  /** Which quantity the window plots. */
  readonly mode?: 'force' | 'motor' | string;
  /** Display-only freeze of chart, table and arrows; the sampling never stops. */
  readonly frozen?: boolean;
  /** Displayed seconds, one of the spans offered for the mechanism's ForceWindow. */
  readonly span?: number;
  /** Mechanism with LiveForces on that the window shows. */
  readonly mechanismPath?: string;
}

/** What the Private implementation answers — the window state after the call. */
export interface LiveForcesViewState {
  readonly open: boolean;
  readonly mode: 'force' | 'motor';
  readonly frozen: boolean;
  /** Selected display span; null until a supported sampling window is available. */
  readonly span: number | null;
  readonly mechanismPath: string | null;
  readonly livePaths: readonly string[];
}

type LiveForcesImpl = CommandImpl<LiveForcesViewArgs, LiveForcesViewState>;
interface FeatureHost { readonly features?: { isDeclared(id: string): boolean; ensure(id: string, trigger: `command:${string}`): Promise<void> } }

const liveForcesImpls = new WeakMap<object, LiveForcesImpl>();

/** Called by the Private feature body; the returned function unregisters. */
export function registerLiveForcesViewImpl(viewer: object, impl: LiveForcesImpl): () => void {
  liveForcesImpls.set(viewer, impl);
  return () => { if (liveForcesImpls.get(viewer) === impl) liveForcesImpls.delete(viewer); };
}

function liveForcesDeclared(viewer: unknown): boolean {
  const features = (viewer as FeatureHost | undefined)?.features;
  return typeof features?.isDeclared === 'function' && features.isDeclared(LIVE_FORCES_FEATURE_ID);
}

export const viewLiveForces: CommandImpl<LiveForcesViewArgs, LiveForcesViewState> = {
  enabled: (ctx, a) => {
    const viewer = ctx?.viewer as object | undefined;
    const impl = viewer ? liveForcesImpls.get(viewer) : undefined;
    if (impl) return impl.enabled(ctx, a);
    if (!liveForcesDeclared(viewer)) return { reason: LIVE_FORCES_UNAVAILABLE };
    // Declared but not active yet: the arguments are all that can be judged here.
    if (a?.mode !== undefined && a.mode !== 'force' && a.mode !== 'motor') return { reason: LIVE_FORCES_MODE_INVALID };
    if (a?.span !== undefined && !LIVE_FORCES_SPANS.some((span) => span === a.span)) return { reason: LIVE_FORCES_SPAN_INVALID };
    return true;
  },
  run: async (ctx, a) => {
    const viewer = ctx.viewer as (object & FeatureHost) | undefined;
    if (!viewer || !liveForcesDeclared(viewer)) throw new Error(LIVE_FORCES_UNAVAILABLE);
    await viewer.features!.ensure(LIVE_FORCES_FEATURE_ID, `command:${VIEW_LIVE_FORCES_COMMAND}`);
    const impl = liveForcesImpls.get(viewer);
    if (!impl) throw new Error(LIVE_FORCES_UNAVAILABLE);
    // The feature just activated: judge with the real rule now (same strings as the views).
    const en = impl.enabled(ctx, a);
    if (en !== true) throw new Error(en.reason);
    return impl.run(ctx, a);
  },
};
