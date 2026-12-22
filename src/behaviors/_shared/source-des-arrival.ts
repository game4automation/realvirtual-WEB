// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Side-effect-free seam between the DES runner and the `Source` behaviour.
 *
 * The DES runner must not import `behaviors/Source.ts`: that module registers its definition
 * (`defineLibraryComponent`, name patterns such as `*Source*`) as a load side effect, so loading it
 * with every runner makes the generic Source bind catalogue nodes that already carry a specific
 * component (e.g. "Pallet Source"). This module imports only types; `Source.ts` plugs its exit
 * observer in when ITS module loads (`setSourceExitObserver`).
 */
import type { Object3D } from 'three';
import type { RngSource } from '../../core/rv-rng-distribution';
import type { WebComponentDesSources } from '../../core/engine/rv-web-component-registry';
import type { RV } from './behavior-kit';
import type { SourceLocal } from '../Source';

export type ArrivalSampler = (rng: RngSource, mean: number) => number;

type ExitObserver = (self: object, mu: unknown) => void;

// The stream a sampler draws from is the component's runner-owned seeded stream (`self.rngFor`).
const arrivalSamplers = new WeakMap<object, ArrivalSampler>();
let exitObserver: ExitObserver | null = null;

/** Sampler bound to one Source instance by the DES runner, if any. */
export function sourceArrivalSampler(self: object): ArrivalSampler | undefined {
  return arrivalSamplers.get(self);
}

/** Set once by `Source.ts` at module load: starts the next arrival clock at the actual hand-over. */
export function setSourceExitObserver(fn: ExitObserver): void {
  exitObserver = fn;
}

/** Binds the DES arrival sampler of one Source instance and returns its MU-exit observer. */
export function bindSourceDesArrival<M>(self: object, sampler: ArrivalSampler): (mu: M) => void {
  arrivalSamplers.set(self, sampler);
  return mu => exitObserver?.(self, mu);
}

type GenerationRequester = (self: object) => { id: number; generation?: number } | null;
let generationRequester: GenerationRequester | null = null;

/** Set once by `Source.ts` at module load: the ONE request path of a DES source (signal edge and script call). */
export function setSourceGenerationRequester(fn: GenerationRequester): void {
  generationRequester = fn;
}

/**
 * Asks the Source `self` for one MU - the same request a rising edge of `SourceGenerate` makes
 * (`self.source(path).spawn()` of a Model-Script in DES). Returns the MU minted by this call, or
 * null when it is queued behind a held unit or the quantity limit is reached.
 */
export function requestSourceGeneration(self: object): { id: number; generation?: number } | null {
  return generationRequester?.(self) ?? null;
}

/** The slice of a runner instance `scriptSources` reads. */
interface SourceInstanceLike {
  readonly def: { readonly kind: string };
  readonly self: object;
  readonly adapter: { readonly node: Object3D };
}

/**
 * The DES sources behind `self.source(path).spawn()` of Model-Scripts. A call is handed to the Source
 * behaviour's ONE request function ({@link requestSourceGeneration}), the same a rising edge of
 * `SourceGenerate` uses, so it counts, queues under back-pressure and honours LimitNumber like an edge.
 * `guard` wraps the call in the runner's run-preparation guard (a released run refuses it).
 */
export function scriptSources(
  instances: readonly SourceInstanceLike[],
  guard: (fn: () => ReturnType<typeof requestSourceGeneration>) => () => ReturnType<typeof requestSourceGeneration>,
  root: Object3D | null,
): WebComponentDesSources {
  const rel = (n: Object3D): string => {
    const parts: string[] = [];
    for (let cur: Object3D | null = n; cur && cur !== root; cur = cur.parent) parts.unshift(cur.name);
    return parts.join('/');
  };
  return {
    find: (path, node) => {
      const sources = instances.filter(i => i.def.kind === 'source');
      const named = sources.filter(i => i.adapter.node.name === path);
      const hit = node ? sources.find(i => i.adapter.node === node)
        : sources.find(i => rel(i.adapter.node) === path) ?? (named.length === 1 ? named[0] : undefined);
      return hit ? { node: hit.adapter.node, request: guard(() => requestSourceGeneration(hit.self)) } : null;
    },
  };
}

// ── The DES modes of the Source (bodies in source-des-modes.ts, loaded with the DES runner) ──

/** Absolute sim time of the one queued arrival; absent while a unit is pending. */
export const ARRIVAL_DUE = '__sourceArrivalDue';
/** Absolute sim time of the queued release-only retry while a unit is pending. */
export const ARRIVAL_RETRY = '__sourceArrivalRetry';
/** Open (counted, not yet minted) generation requests. */
export const OPEN_REQUESTS = '__sourceOpenRequests';

type SourceSelf = RV.Self<SourceLocal>;

/** What the modes call back into; `Source.ts` fills it at its module load. */
export interface SourceDesHost {
  emitIfDownstreamFree(self: SourceSelf, mint: boolean): void;
  spawnCounted(self: SourceSelf): RV.MU;
  generationInterval(self: SourceSelf): number;
  intervalMode(self: SourceSelf): boolean;
  signalMode(self: SourceSelf): boolean;
}

/** The mode bodies `Source.ts` calls from its `des` hooks. */
export interface SourceDesModes {
  onArrivalEvent(self: SourceSelf): void;
  releaseArrival(self: SourceSelf): void;
  serveRequests(self: SourceSelf): RV.MU | null;
  onGenerateSignal(self: SourceSelf, value: unknown): void;
}

let desHost: SourceDesHost | null = null;
let desModes: SourceDesModes | null = null;

export function setSourceDesHost(host: SourceDesHost): void { desHost = host; }
export function installSourceDesModes(modes: SourceDesModes): void { desModes = modes; }

export function sourceDesHost(): SourceDesHost {
  if (!desHost) throw new Error('Source: the Source behaviour is not loaded');
  return desHost;
}

/** The modes; they exist once the DES runner is loaded, and only a DES run asks for them. */
export function sourceDesModes(): SourceDesModes {
  if (!desModes) throw new Error('Source: the DES modes are not loaded (they load with the DES runner)');
  return desModes;
}
