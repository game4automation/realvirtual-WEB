// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { ReceiverOpenOptions } from '../share/rv-receiver-lock';
import { LoadAbortedError } from './rv-scene-loader';

export interface OpenIntent {
  readonly id: number;
  readonly kind: 'document' | 'project-switch';
  readonly label: string;
}

export type OpenOutcome<T = void> =
  | { status: 'opened'; value: T }
  | { status: 'superseded' }
  | { status: 'failed'; error: unknown };

let activeIntent: OpenIntent | undefined;
export function currentOpenIntent(): OpenIntent | undefined { return activeIntent; }
export function beginIntent(options: Pick<OpenIntent, 'kind' | 'label'>): OpenIntent {
  return activeIntent = Object.freeze({ ...options, id: ++openingSerial });
}

export interface OpenRequest {
  /** Reserved click order only. The running load owns its id until commit. */
  readonly openId: number;
  readonly context: DocumentOpenContext | undefined;
  current(): boolean;
  check(): void;
  commit(): DocumentOpenContext;
}

/** Keep click order during asynchronous validation without interrupting the current load. */
export function prepareOpen(kind: OpenIntent['kind'], label: string, inherited?: DocumentOpenContext | OpenRequest): OpenRequest {
  if (inherited && 'commit' in inherited) return inherited;
  let context = inherited;
  const openId = context?.openId ?? ++openingSerial;
  const current = () => context ? owns(context) : !activeIntent || activeIntent.id < openId;
  function check() { if (!current()) throw new OpenSupersededError(); }
  function commit(): DocumentOpenContext {
    check();
    if (!context) {
      activeIntent = Object.freeze({ kind, label, id: openId });
      context = kind === 'document' ? { openId, completeOnLoad: true } : { openId };
    }
    return context;
  }
  return { openId, get context() { return context; }, current, check, commit };
}

export function owns(intent: OpenIntent | DocumentOpenContext): boolean {
  return ('id' in intent ? intent.id : intent.openId) === activeIntent?.id;
}
/** A refused editor return propagates through nested open handlers with its original error. */
export const returnRefusals = new WeakMap<Error, number>();

export class OpenSupersededError extends LoadAbortedError {
  constructor(label = 'document') { super(label); this.name = 'OpenSupersededError'; }
}
export function assertOwns(intent: OpenIntent | DocumentOpenContext): void {
  if (!owns(intent)) throw new OpenSupersededError('label' in intent ? intent.label : String(intent.openId));
}

/** Allocate at the action, and pass the same context to every descendant. */
export function documentOpenContext(label: string, inherited?: DocumentOpenContext, preserveDocumentOpen = false): DocumentOpenContext {
  if (inherited) { assertOwns(inherited); return inherited; }
  // An editor restore belongs to the logical open on screen; a new intent would release its pending mode entry.
  if (preserveDocumentOpen && activeIntent) return { openId: activeIntent.id };
  return { openId: beginIntent({ kind: 'document', label }).id, completeOnLoad: true };
}

/** Pure decision shared by the boot and subsequent document-open chains. */
export function nextDocumentOpenId(current: number, internalReload = false): number {
  return internalReload ? current : current + 1;
}

// Grants are shared by viewers in one realm; their opening ids must not collide.
let openingSerial = 0;
/** A newer request can see the parked editor before it commits an intent. */
export function latestPreparedOpenId(): number { return openingSerial; }
export function allocateDocumentOpenId(current = 0): number {
  openingSerial = Math.max(openingSerial, current);
  return beginIntent({ kind: 'document', label: 'document' }).id;
}

/** The caller supplies the completed mode/HMI/scene joins; no dependency on main. */
export function completeDocumentOpen(
  openId: number, current: number, emitted: number, emit: (event: { openId: number }) => void,
): number {
  if (openId > 0 && openId === current && openId > emitted) {
    emit({ openId });
    return openId;
  }
  return emitted;
}

/** A context belongs to one logical open, including its mode handoff. */
export interface DocumentOpenContext {
  readonly openId: number;
  /** Hosted start owns its existing error card and Problems report. */
  /** Routing defers intermediate lookup failures until its fallback candidates settle. */
  readonly failureReport?: 'hosted-start' | 'deferred';
  readonly receiver?: ReceiverOpenOptions;
  /** A byte fetch allocated this open; the next tracked load owns its completion. */
  readonly completeOnLoad?: boolean;
}

/** One result contract through resolution, installation and the caller's readiness join. */
export async function runOpenOutcome<T>(context: DocumentOpenContext | (() => boolean), work: () => Promise<T>): Promise<OpenOutcome<T>> {
  const current = typeof context === 'function' ? context : () => owns(context);
  try {
    if (!current()) throw new OpenSupersededError();
    const value = await work();
    if (!current()) throw new OpenSupersededError();
    return { status: 'opened', value };
  } catch (error) {
    if (!current() || error instanceof LoadAbortedError) return { status: 'superseded' };
    return { status: 'failed', error };
  }
}

export async function runDocumentOpen<T>(options: {
  context?: DocumentOpenContext;
  preserve?: boolean;
  begin: () => number;
  editorExplicit?: boolean;
  setEditorExplicit?: (explicit: boolean) => void;
  current: () => number;
  load: (context: DocumentOpenContext) => Promise<T>;
  handoff?: () => Promise<void>;
  complete: (openId: number) => void;
}): Promise<T> {
  const ownsOpen = (!options.context || options.context.completeOnLoad === true) && !options.preserve;
  // Consume a prefetch handoff once. Nested scene/model loads inherit the id
  // and origin, but completion remains with this outer tracked load.
  const context = options.context?.completeOnLoad === true
    ? { openId: options.context.openId, receiver: options.context.receiver }
    : options.context ?? { openId: options.preserve ? options.current() : options.begin() };
  if (ownsOpen && options.editorExplicit !== undefined) options.setEditorExplicit?.(options.editorExplicit);
  if (context.openId !== options.current()) throw new OpenSupersededError();
  if (activeIntent) assertOwns(context);
  const result = await options.load(context);
  if (activeIntent) assertOwns(context);
  if (context.openId !== options.current()) { if (activeIntent) throw new OpenSupersededError(); return result; }
  if (options.handoff) await options.handoff();
  if (activeIntent) assertOwns(context);
  if (ownsOpen && context.openId === options.current()) options.complete(context.openId);
  return result;
}
