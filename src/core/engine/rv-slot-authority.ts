// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-slot-authority.ts — slot-level write-authority service (plan-320).
 *
 * Names WHO may write a slot: the component as the local stand-in for the
 * missing PLC (`component`), a bound CONNECT source (`bound`), or the operator
 * force (`forced`). Remote ownership (multiuser) stays a SEPARATE upstream
 * layer (plan-320 Phase 3) — it is NOT a fifth authority value.
 *
 * Structure (all module-level registries, axis-ownership pattern):
 *  - **SlotId / SignalChannelId** — branded string keys. A SlotId is the
 *    NUL-separated 4-tuple `elementId \u0000 componentPath \u0000 componentType
 *    \u0000 slot` (same `\u0000` convention as `bindingKey()`/`ownerKey` in
 *    rv-signal-binding-manager.ts — node names regularly contain spaces, so
 *    NUL is the only collision-free separator). `makeSlotId()` is called ONLY
 *    on bind/unbind/claim; the result is cached on the binding/claim entry —
 *    NEVER in the 60 Hz tick().
 *  - **Bidirectional slot↔channel index** — `SlotId → SignalChannelId`
 *    (fan-out explicit) plus an incrementally maintained reverse index
 *    `SignalChannelId → SlotId[]` (required by the Phase-4 shadow gate:
 *    writes arrive at channel level).
 *  - **Claim/release registry** — latent claim STACK per slot: `forced`
 *    overlays `bound` without destroying it; releasing the force restores
 *    `bound` (the redispatch itself stays with the binding manager's
 *    `wasForced` edge). `component` is the claimless default; `none` exists
 *    only for slots without a component (pure `deriveSlotAuthority`).
 *  - **Live-control gate** — the former rv-live-control.ts global set plus the
 *    `liveControlled` instance-flag registrar. Per-tick READERS
 *    (rv-transport-manager sensor grid skip, rv-drives-playback gates,
 *    RVSensor/RVDriveSimple init closures) keep reading their cached boolean
 *    instance field — the service updates the flag on claim/release; no
 *    service lookup or string building happens in any tick.
 *
 * Lifecycle: the STATE OWNER is `rv-viewer.ts` — it calls
 * {@link resetSlotAuthority} unconditionally in its model-switch path
 * (`clearModel()`), NOT via the conditionally gated SignalBindingManager
 * re-creation in `loadModel()`. (The template registries rv-axis-ownership /
 * rv-live-control historically had their reset functions called only from
 * test `afterEach` — this service is actively wired instead.)
 */

// ─── Branded key types ───────────────────────────────────────────────────────

/** Canonical slot identity: elementId \u0000 componentPath \u0000 componentType \u0000 slot. */
export type SlotId = string & { readonly __rvSlotId: unique symbol };

/** Value/force/provider channel identity — the SignalStore signal NAME. */
export type SignalChannelId = string & { readonly __rvSignalChannelId: unique symbol };

/** NUL separator — codebase convention (bindingKey()/ownerKey, provider keys). */
export const SLOT_ID_SEPARATOR = '\u0000';

/**
 * Build the canonical SlotId. `componentType` is folded INTO the key (binding
 * decision: no fourth persistence field — persisted `SignalMapping`s stay at
 * componentPath + slot and the type is re-derived from the active registry
 * instance on reload). Callers pass '' when no registry instance is resolvable
 * (defined, non-throwing fallback for legacy mappings).
 *
 * Allocation rule (ownerKey template): call ONLY on bind/unbind/claim and cache
 * the result — never in the 60 Hz tick().
 */
export function makeSlotId(
  elementId: string,
  componentPath: string,
  componentType: string,
  slot: string,
): SlotId {
  return (
    elementId + SLOT_ID_SEPARATOR
    + componentPath + SLOT_ID_SEPARATOR
    + componentType + SLOT_ID_SEPARATOR
    + slot
  ) as SlotId;
}

/** Brand a SignalStore signal name as a channel id. */
export function makeSignalChannelId(signalName: string): SignalChannelId {
  return signalName as SignalChannelId;
}

/**
 * Writer id of the SignalBindingManager relay — the ONE local writer that is
 * expected on a 'bound' slot. Shared between the binding manager and the
 * Phase-4 shadow write gate so the relay is never flagged against its own
 * claim.
 */
export const SIGNAL_BINDING_RELAY_WRITER_ID = 'component:signal-binding-manager';

// ─── Remote-ownership layer + authority ranking (plan-320 Phase 3) ───────────

/**
 * Rollout flag for the remote-vs-force ranking (plan-320 Phase 3):
 *  - `strict` (default) — `remote > forced`: while a remote session owner is
 *    active, remote writes override operator forces (target ranking
 *    `remote > forced > bound > component`).
 *  - `legacy` — the pre-plan-320 behavior (`forced > remote`): the store's
 *    force check drops remote writes like any other interface update. Pure
 *    rollback lever, no code revert needed.
 */
export type AuthorityRanking = 'strict' | 'legacy';

let _authorityRanking: AuthorityRanking = 'strict';

/** Configure the remote-vs-force ranking (viewer options; default 'strict'). */
export function setAuthorityRanking(ranking: AuthorityRanking): void {
  _authorityRanking = ranking;
}

/** The currently configured remote-vs-force ranking. */
export function getAuthorityRanking(): AuthorityRanking {
  return _authorityRanking;
}

/**
 * Whether a remote session owner currently pre-empts local write authority.
 *
 * Remote ownership is the UPSTREAM layer above the slot authority union — it
 * is NOT a fifth authority value (binding decision). The MultiuserPlugin
 * raises the flag BEFORE the first snapshot signal dispatch (atomic snapshot,
 * R4-1) and it stays raised across transport drops until the session is left
 * (deterministic reconnect state); `resetSlotAuthority()` clears it on every
 * model switch so a new model never inherits foreign ownership (9.8).
 */
let _remoteOwnershipActive = false;

/** Raise/clear the upstream remote-ownership layer (MultiuserPlugin). */
export function setRemoteOwnershipActive(active: boolean): void {
  _remoteOwnershipActive = active;
}

/** True while a remote session owner pre-empts local write authority. */
export function isRemoteOwnershipActive(): boolean {
  return _remoteOwnershipActive;
}

/**
 * True when a remote write may pass through an operator force — the central
 * ranking decision (`remote > forced` under 'strict' with an active remote
 * owner). Consulted by the SignalStore ONLY in its already-forced branch
 * (hot-path rule: no ranking lookup on ordinary writes) and by the force UI
 * for the "overridden by remote owner" hint.
 */
export function remoteWriteOverridesForce(): boolean {
  return _remoteOwnershipActive && _authorityRanking === 'strict';
}

// ─── Bidirectional slot ↔ channel index ─────────────────────────────────────

const _slotToChannel = new Map<SlotId, SignalChannelId>();
const _channelToSlots = new Map<SignalChannelId, SlotId[]>();

/**
 * Register (or move) the channel a slot writes/reads. Maintains the reverse
 * index incrementally — two slots on one channel are two entries with the
 * same channel (fan-out explicit, test 9.2).
 */
export function registerSlotChannel(slotId: SlotId, channelId: SignalChannelId): void {
  const previous = _slotToChannel.get(slotId);
  if (previous === channelId) return;
  if (previous !== undefined) removeReverse(previous, slotId);
  _slotToChannel.set(slotId, channelId);
  let slots = _channelToSlots.get(channelId);
  if (!slots) {
    slots = [];
    _channelToSlots.set(channelId, slots);
  }
  slots.push(slotId);
}

/** Remove a slot from both index directions. */
export function unregisterSlotChannel(slotId: SlotId): void {
  const channel = _slotToChannel.get(slotId);
  if (channel === undefined) return;
  _slotToChannel.delete(slotId);
  removeReverse(channel, slotId);
}

function removeReverse(channel: SignalChannelId, slotId: SlotId): void {
  const slots = _channelToSlots.get(channel);
  if (!slots) return;
  const idx = slots.indexOf(slotId);
  if (idx >= 0) slots.splice(idx, 1);
  if (slots.length === 0) _channelToSlots.delete(channel);
}

/** The channel a slot is indexed against, or undefined. */
export function channelForSlot(slotId: SlotId): SignalChannelId | undefined {
  return _slotToChannel.get(slotId);
}

/** All slots indexed against a channel (fan-out view). Never undefined. */
export function slotsForChannel(channelId: SignalChannelId): readonly SlotId[] {
  return _channelToSlots.get(channelId) ?? EMPTY_SLOTS;
}

const EMPTY_SLOTS: readonly SlotId[] = [];

// ─── Authority derivation (pure) ─────────────────────────────────────────────

/**
 * Who currently writes a slot.
 *  - `none`      — slot without a component (nothing local would write it).
 *  - `component` — claimless default: the component simulates the missing PLC.
 *  - `bound`     — a live CONNECT/internal binding overrides the component.
 *  - `forced`    — operator force overlays everything below (latent stack).
 */
export type SlotAuthority = 'none' | 'component' | 'bound' | 'forced';

/** Input to {@link deriveSlotAuthority} — plain data, no service lookup. */
export interface SlotAuthorityState {
  /** Whether a component exists for the slot (false → 'none'). */
  hasComponent: boolean;
  /** Whether a live binding currently claims the slot. */
  bound: boolean;
  /** Whether an operator force currently overlays the slot. */
  forced: boolean;
}

/**
 * Pure authority derivation (type style of rv-signal-activity.ts). The
 * ranking within this service is `forced > bound > component`; the upstream
 * remote-ownership layer (Phase 3) is consulted by callers, never encoded as
 * a fifth value here.
 */
export function deriveSlotAuthority(state: SlotAuthorityState): SlotAuthority {
  if (!state.hasComponent) return 'none';
  if (state.forced) return 'forced';
  if (state.bound) return 'bound';
  return 'component';
}

// ─── Claim/release registry (latent stack) ───────────────────────────────────

interface SlotClaims {
  bound: boolean;
  forced: boolean;
}

const _claims = new Map<SlotId, SlotClaims>();
let _claimRevision = 0;
/** Changes only with claim/role metadata, including model teardown. */
export function slotAuthorityRevision(): number { return _claimRevision; }

/** Read-only claim metadata, including slots without a channel index. */
export function forEachSlotClaim(visit: (claims: Readonly<SlotClaims>, id: SlotId) => void): void { _claims.forEach(visit); }

function claimsFor(slotId: SlotId): SlotClaims {
  let claims = _claims.get(slotId);
  if (!claims) {
    claims = { bound: false, forced: false };
    _claims.set(slotId, claims);
  }
  return claims;
}

function pruneClaims(slotId: SlotId, claims: SlotClaims): void {
  if (!claims.bound && !claims.forced) _claims.delete(slotId);
}

/** A live binding takes the slot ('bound'). Idempotent. */
export function claimBound(slotId: SlotId): void {
  const claims = claimsFor(slotId);
  if (!claims.bound) { claims.bound = true; _claimRevision++; }
}

/** The binding released the slot (unbind/disconnect) — falls back to 'component'. */
export function releaseBound(slotId: SlotId): void {
  const claims = _claims.get(slotId);
  if (!claims?.bound) return;
  claims.bound = false;
  _claimRevision++;
  pruneClaims(slotId, claims);
}

/**
 * Operator force overlays the slot ('forced') — a LATENT claim: an underlying
 * 'bound' claim is kept, not displaced. Idempotent.
 */
export function claimForced(slotId: SlotId): void {
  const claims = claimsFor(slotId);
  if (!claims.forced) { claims.forced = true; _claimRevision++; }
}

/**
 * Force released — restores 'bound' when the binding claim is still present
 * (latent stack, wasForced template). The value redispatch after unforce is
 * the binding manager's job, not this registry's.
 */
export function releaseForced(slotId: SlotId): void {
  const claims = _claims.get(slotId);
  if (!claims?.forced) return;
  claims.forced = false;
  _claimRevision++;
  pruneClaims(slotId, claims);
}

/**
 * Current authority of a slot. `component` is the claimless default — 'none'
 * (no component at all) is only derivable via {@link deriveSlotAuthority}
 * because this registry only ever learns about slots that have components.
 */
export function getSlotAuthority(slotId: SlotId): SlotAuthority {
  const claims = _claims.get(slotId);
  if (!claims) return 'component';
  if (claims.forced) return 'forced';
  if (claims.bound) return 'bound';
  return 'component';
}

/** Diagnostics/tests: number of slots with at least one active claim. */
export function claimedSlotCount(): number {
  return _claims.size;
}

// ─── Slot write-role registry (plan-353 F6) ─────────────────────────────────

/**
 * What a slot is FOR, from the slot's side:
 *  - `control`  — the slot commands the model (PLC output → drive/conveyor).
 *  - `feedback` — the slot reports model state back (sensor/position → PLC input).
 *  - `unknown`  — the role could not be derived; treated like `control`, i.e.
 *                 conservatively, so an underived slot never gains a right.
 *
 * Same triple as the binding manager's private `SlotRole`, deliberately: this
 * registry is a MIRROR with a defined lifecycle, not a second derivation.
 * `_deriveSlotRole()` stays the only place a role is computed.
 */
export type SlotWriteRole = 'control' | 'feedback' | 'unknown';

const _slotRoles = new Map<SlotId, SlotWriteRole>();

/**
 * Publish a slot's role so the write gate can see it (plan-353 F6).
 *
 * Called on bind, on every role change and never per tick — the write path only
 * ever READS this map, which is what keeps the gate allocation-free: the role is
 * a Map lookup there, not a derivation.
 */
export function registerSlotWriteRole(slotId: SlotId, role: SlotWriteRole): void {
  if (_slotRoles.get(slotId) !== role) _claimRevision++;
  _slotRoles.set(slotId, role);
}

/** Forget a slot's role (unbind / element removed). */
export function clearSlotWriteRole(slotId: SlotId): void {
  if (_slotRoles.delete(slotId)) _claimRevision++;
}

/**
 * A slot's role, defaulting to `'control'` for anything never registered.
 *
 * The default is the CONSERVATIVE one on purpose: `control` is exactly the
 * pre-plan-353 behaviour (a bound slot rejects local writes), so an unregistered
 * slot — a hand-built fixture, a direct-property slot that has no channel, a
 * code path that forgot to mirror — can only ever keep the old rule, never
 * silently acquire the feedback exemption.
 */
export function getSlotWriteRole(slotId: SlotId): SlotWriteRole {
  return _slotRoles.get(slotId) ?? 'control';
}

/** Diagnostics/tests: number of slots with a registered role. */
export function slotWriteRoleCount(): number {
  return _slotRoles.size;
}

/** UI summary of the dominating authority on a value channel (plan-320 Phase 5). */
export interface ChannelAuthorityInfo {
  /** Highest authority among the slots indexed against the channel. */
  authority: SlotAuthority;
  /** True when the upstream remote-ownership layer pre-empts local writers. */
  remoteOwned: boolean;
}

/**
 * Dominating authority of a channel for UI display (badge/tooltip/popover):
 * the highest-ranking claim among all slots bound onto the channel
 * (`forced > bound > component`), plus the upstream remote-ownership flag.
 * Returns null when no slot is indexed against the channel (nothing claimed
 * a slot writing this signal). Display-path only — never called per tick.
 */
export function describeChannelAuthority(channelId: SignalChannelId): ChannelAuthorityInfo | null {
  const slots = _channelToSlots.get(channelId);
  if (!slots || slots.length === 0) return null;
  let highest: SlotAuthority = 'component';
  for (const slotId of slots) {
    const authority = getSlotAuthority(slotId);
    if (authority === 'forced') { highest = 'forced'; break; }
    if (authority === 'bound') highest = 'bound';
  }
  return { authority: highest, remoteOwned: _remoteOwnershipActive };
}

// ─── Live-control gate (migrated from rv-live-control.ts) ────────────────────

/** Opaque, equal owners of each instance-scoped signal. No provider knowledge. */
const _controlled = new Map<string, Set<string>>();
const EMPTY_LIVE_CONTROL_OWNERS: ReadonlySet<string> = new Set<string>();

/** Live-control transition listeners, per scoped signal name (plan-418). */
interface LiveControlListener { name: string; callback: (controlled: boolean) => void }
const _liveControlListeners = new Map<string, Set<LiveControlListener>>();

/**
 * Claim a scoped signal name for an opaque owner.
 *
 * Called for EVERY slot of every bound element in the 60 Hz tick
 * (rv-signal-binding-manager.ts), so the no-op case must stay cheap: the
 * membership test short-circuits before any set mutation, and listeners are
 * only consulted on a REAL state change — a steady-state tick allocates
 * nothing and calls nothing.
 */
export function claimLiveControl(scopedName: string, owner: string, reason?: LiveControlReleaseReason): void {
  let owners = _controlled.get(scopedName);
  if (owners) {
    if (owners.has(owner)) {
      // After an instance reset (flag cleared as before plan-2406) the steady owner re-derives it at the next claim.
      if (_rederiveAfterReset.size !== 0) _rederiveMarked(scopedName);
      return;
    }
    // The first DIRECT owner of a signal that only had binding owners is a takeover edge for its consumers
    // (their flag is already raised by the binding, so no flag transition would announce it).
    const firstDirect = owner !== 'binding' && !hasDirectOwner(owners);
    owners.add(owner);
    if (firstDirect) _liveControlEdge(scopedName, true, owner, reason, true);
    return;
  }
  owners = new Set<string>();
  owners.add(owner);
  _controlled.set(scopedName, owners);
  _liveControlEdge(scopedName, true, owner, reason);
}

/**
 * Why the last owner of a signal let go, or the first one claimed it. `scope-transfer` marks a direct owner
 * released because the takeover scope switched into a whole-model takeover: the same external source keeps
 * writing the signal, so consumers must keep following it instead of latching a hand-back hold. On the claim
 * edge it marks the opposite transfer, an EXISTING whole-model takeover becoming per-signal ownership. A
 * consumer does NOT decide from it whether to keep its running command: every first direct claim retires local
 * motion (RVDrive.stop), and the controller then re-applies the stored level of each newly claimed signal ONCE
 * through the signal re-apply registry, so every consumer restores a settled external command by its own
 * input semantics (plan-2406 3C). Edge data only; never stored, nothing per tick or per write.
 */
export type LiveControlReleaseReason = 'scope-transfer';

const _renameListeners = new Set<(oldName: string, newName: string) => void>();

/** Observe signal renames moved by {@link renameLiveControlSignal}; returns the unsubscribe function. */
export function subscribeLiveControlRename(callback: (oldName: string, newName: string) => void): () => void {
  _renameListeners.add(callback);
  return () => { _renameListeners.delete(callback); };
}

/** Test-only diagnostic: number of live-control rename subscriptions still registered. */
export function liveControlRenameListenerCount(): number { return _renameListeners.size; }

/** Instances whose own reset cleared the flag; the next claim of a signal they are registered for re-derives it. */
const _rederiveAfterReset = new Set<LiveControlledCarrier>();

/** An instance cleared its own flag at reset: re-derive it when its signals are claimed again (no edge, no hook). */
export function markLiveControlRederive(instance: LiveControlledCarrier): void {
  if (_instanceSignals.has(instance)) _rederiveAfterReset.add(instance); // only an instance that has registrations can recover
}

/** Retire a pending re-derivation mark (the instance is disposed / unregistered). */
export function clearLiveControlRederive(instance: LiveControlledCarrier): void { _rederiveAfterReset.delete(instance); }

/** Number of pending re-derivation marks (tests / diagnostics): returns to 0 once every marked instance recovered or left. */
export function pendingLiveControlRederiveCount(): number { return _rederiveAfterReset.size; }

function _rederiveMarked(scopedName: string): void {
  const instances = _signalInstances.get(scopedName);
  if (!instances) return;
  for (const instance of instances.keys()) {
    if (!_rederiveAfterReset.delete(instance)) continue;
    _refreshInstanceLiveControl(instance);
  }
}

/** True when a signal name still carries authority state: owners (a pending 800 ms release holds its owner),
 * transition listeners or instance registrations. */
export function hasLiveControlState(name: string): boolean {
  return _controlled.has(name) || _liveControlListeners.has(name) || _signalInstances.has(name);
}

/**
 * A signal rename moves every name-keyed authority record with it: the owners, the instance
 * registrations (and their reverse index and handles) and the transition listeners with their handles
 * (signals rule 8). Called by `SignalStore.renameSignal`, so a rename and its inverse keep the claims of the
 * old name effective. The target name carries no authority state: the store refuses a collision with
 * retained state BEFORE any mutation (see {@link hasLiveControlState}), so nothing is merged here.
 */
export function renameLiveControlSignal(oldName: string, newName: string): void {
  if (hasLiveControlState(oldName)) {
    const owners = _controlled.get(oldName);
    if (owners) { _controlled.delete(oldName); _controlled.set(newName, owners); }
    const listeners = _liveControlListeners.get(oldName);
    if (listeners) {
      _liveControlListeners.delete(oldName);
      for (const entry of listeners) entry.name = newName;
      _liveControlListeners.set(newName, listeners);
    }
    const instances = _signalInstances.get(oldName);
    if (instances) {
      _signalInstances.delete(oldName);
      _signalInstances.set(newName, instances);
      for (const instance of instances.keys()) {
        const signals = _instanceSignals.get(instance);
        const count = signals?.get(oldName);
        if (signals && count !== undefined) { signals.delete(oldName); signals.set(newName, count); }
      }
    }
    const refs = _registrationRefs.get(oldName);
    if (refs) {
      _registrationRefs.delete(oldName);
      for (const ref of refs) ref.name = newName;
      _registrationRefs.set(newName, refs);
    }
  }
  // The controller keeps its own name-keyed snapshots, so it hears every rename.
  for (const listener of _renameListeners) listener(oldName, newName);
}

/** Release exactly this owner; another owner's claim is never displaced. */
export function releaseLiveControl(scopedName: string, owner: string, reason?: LiveControlReleaseReason): void {
  const owners = _controlled.get(scopedName);
  if (!owners?.delete(owner) || owners.size > 0) return;
  _controlled.delete(scopedName);
  _liveControlEdge(scopedName, false, owner, reason);
}

/** Allocation-free owner inspection. Callers must not mutate the returned set. */
export function liveControlOwners(scopedName: string): ReadonlySet<string> {
  return _controlled.get(scopedName) ?? EMPTY_LIVE_CONTROL_OWNERS;
}

/** Compatibility adapter: the binding manager owns exactly the `binding` key. */
export function setSignalLiveControlled(scopedName: string, controlled: boolean): void {
  if (controlled) claimLiveControl(scopedName, 'binding');
  else releaseLiveControl(scopedName, 'binding');
}

function hasDirectOwner(owners: ReadonlySet<string>): boolean {
  for (const owner of owners) if (owner !== 'binding') return true;
  return false;
}

/** `upgrade`: the instances were controlled already (by a binding); hooks see `wasControlled = false`, listeners hear nothing. */
function _liveControlEdge(scopedName: string, controlled: boolean, owner: string, reason?: LiveControlReleaseReason, upgrade = false): void {
  const instances = _signalInstances.get(scopedName);
  if (instances) for (const instance of instances.keys()) {
    const wasControlled = !upgrade && instance.liveControlled === true;
    _refreshInstanceLiveControl(instance);
    instance.onLiveControlChanged?.(scopedName, controlled, owner, wasControlled, reason);
  }
  const listeners = upgrade ? undefined : _liveControlListeners.get(scopedName);
  if (!listeners) return;
  for (const listener of listeners) listener.callback(controlled);
}

/**
 * Observe the live-control TRANSITIONS of one scoped signal name; returns the
 * unsubscribe function.
 *
 * A writer that only reacts to its own source changing (`RVConnectSignal`)
 * has no way to notice that the
 * suppression it respected has been lifted, and would keep the stale value
 * until the source happens to change again. The callback fires only on an
 * actual `false → true` / `true → false` edge, never on a repeat.
 *
 * Subscriptions are model state: {@link resetSlotAuthority} drops them all, so
 * a model switch cannot leak callbacks into the next scene.
 */
export function subscribeLiveControl(
  scopedName: string,
  callback: (controlled: boolean) => void,
): () => void {
  let listeners = _liveControlListeners.get(scopedName);
  if (!listeners) {
    listeners = new Set();
    _liveControlListeners.set(scopedName, listeners);
  }
  // The handle follows a signal rename: renameLiveControlSignal re-points `entry.name`.
  const entry: LiveControlListener = { name: scopedName, callback };
  listeners.add(entry);
  return () => {
    const current = _liveControlListeners.get(entry.name);
    if (!current) return;
    current.delete(entry);
    if (current.size === 0) _liveControlListeners.delete(entry.name);
  };
}

/** True when the given instance-scoped signal name is currently live-controlled. */
export function isSignalLiveControlled(scopedName: string): boolean {
  return _controlled.size > 0 && _controlled.has(scopedName);
}

/**
 * True when ANY live-controlled signal name starts with `prefix` — the generic
 * "is this component wired?" check. A placed component scopes ALL its signals
 * with `<root>.`, so `prefix = '<root>.'` matches exactly its own signals (and
 * never a sibling `<root>_2.`). Empty prefix (standalone, no LayoutObject
 * scope) → true when anything at all is live-controlled.
 *
 * SDK contract surface: `self.isWired` (material-flow-self.ts) delegates here —
 * signature and semantics are frozen for third-party behaviors.
 */
export function isAnyLiveControlled(prefix: string): boolean {
  if (_controlled.size === 0) return false;
  if (!prefix) return true;
  for (const name of _controlled.keys()) if (name.startsWith(prefix)) return true;
  return false;
}

/** Number of live-controlled signals (fast "any active?" check + test aid). */
export function liveControlledCount(): number {
  return _controlled.size;
}

/**
 * Clear all live-control state. Used on service reset / test reset.
 *
 * Deliberately silent: this is a teardown, not a handover — the subscribers it
 * would notify are being torn down with it. (The RELEASE path that matters to
 * them, an unbind on a live scene, goes through `setSignalLiveControlled`.)
 * Subscriptions themselves are dropped by {@link resetSlotAuthority}.
 */
export function clearLiveControl(): void {
  for (const owners of _controlled.values()) owners.clear();
  _controlled.clear();
  for (const instance of _instanceSignals.keys()) _refreshInstanceLiveControl(instance);
}

// ─── liveControlled instance-flag registrar (hot-path read rule) ─────────────

/** Minimal shape of components/drives carrying a cached liveControlled flag. */
export interface LiveControlledCarrier {
  liveControlled?: boolean;
  /** Synchronous signal edge, before the owner's first value reaches consumers. */
  onLiveControlChanged?(signal: string, controlled: boolean, owner: string, wasControlled: boolean, reason?: LiveControlReleaseReason): void;
}

/**
 * Instances whose `liveControlled` flag was raised through the service —
 * tracked so {@link resetSlotAuthority} can clear stale flags on a model
 * switch even when the owning manager's dispose path was skipped.
 */
const _flaggedInstances = new Set<LiveControlledCarrier>();

/** Reference counted because overlapping bind targets may resolve one instance. */
const _signalInstances = new Map<string, Map<LiveControlledCarrier, number>>();
const _instanceSignals = new Map<LiveControlledCarrier, Map<string, number>>();
/** Registration handles per scoped signal name, re-pointed by a rename. */
const _registrationRefs = new Map<string, Set<{ name: string }>>();
/** Direct-property slots have no store signal; retain their binding-only gate. */
const _directInstanceControl = new Set<LiveControlledCarrier>();

/**
 * Register a resolved signal consumer outside the tick. Flags are the OR of its
 * effective signal gates, updated synchronously BEFORE transition listeners.
 * Keep registrations for the model lifetime, including after a binding unbinds:
 * an interface can still own the signal consumed by the same instance.
 */
export function registerInstanceLiveControl(
  instance: LiveControlledCarrier | null | undefined,
  scopedName: string,
): () => void {
  if (!instance) return () => {};
  let instances = _signalInstances.get(scopedName);
  if (!instances) _signalInstances.set(scopedName, instances = new Map());
  instances.set(instance, (instances.get(instance) ?? 0) + 1);
  let signals = _instanceSignals.get(instance);
  if (!signals) _instanceSignals.set(instance, signals = new Map());
  signals.set(scopedName, (signals.get(scopedName) ?? 0) + 1);
  // The registration follows a signal rename (renameLiveControlSignal re-points `ref.name`).
  const ref = { name: scopedName };
  let refs = _registrationRefs.get(scopedName);
  if (!refs) _registrationRefs.set(scopedName, refs = new Set());
  refs.add(ref);
  _refreshInstanceLiveControl(instance);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    // A model reset may already have replaced the registration maps.
    if (_instanceSignals.get(instance) !== signals) return;
    const name = ref.name;
    const own = _registrationRefs.get(name);
    own?.delete(ref);
    if (own?.size === 0) _registrationRefs.delete(name);
    const currentInstances = _signalInstances.get(name) ?? instances;
    const count = (signals.get(name) ?? 1) - 1;
    if (count > 0) {
      signals.set(name, count);
      currentInstances.set(instance, count);
    } else {
      signals.delete(name);
      currentInstances.delete(instance);
      if (currentInstances.size === 0) _signalInstances.delete(name);
      if (signals.size === 0) _instanceSignals.delete(instance);
    }
    _refreshInstanceLiveControl(instance);
  };
}

/** The single derivation point for cached component/drive flags. */
function _refreshInstanceLiveControl(instance: LiveControlledCarrier): void {
  let controlled = _directInstanceControl.has(instance);
  const signals = _instanceSignals.get(instance);
  if (!controlled && signals) {
    for (const signal of signals.keys()) {
      if (isSignalLiveControlled(signal)) { controlled = true; break; }
    }
  }
  instance.liveControlled = controlled;
  if (controlled) _flaggedInstances.add(instance);
  else _flaggedInstances.delete(instance);
  if (_rederiveAfterReset.size !== 0) _rederiveAfterReset.delete(instance); // re-derived through this path: the mark is done
}

/**
 * Compatibility gate for direct-property consumers without a signal channel.
 * Signal owners are always included by the same flag derivation; a binding
 * release here cannot lower an instance flag still held by a signal owner.
 */
export function setInstanceLiveControlled(
  instance: LiveControlledCarrier | null | undefined,
  controlled: boolean,
): void {
  if (!instance) return;
  if (controlled) _directInstanceControl.add(instance);
  else _directInstanceControl.delete(instance);
  _refreshInstanceLiveControl(instance);
}

/**
 * After an instance's own reset cleared its flag (as before plan-2406): raise it again ONLY when a direct,
 * non-binding owner (an interface claim of Signal scope) still holds one of its signals. Binding owners are
 * re-derived by the binding manager's next tick, exactly as without plan-2406, so a default-mode reset is unchanged.
 */
export function restoreDirectLiveControl(instance: LiveControlledCarrier): void {
  if (!holdsDirectLiveControl(instance)) return;
  instance.liveControlled = true;
  _flaggedInstances.add(instance);
}

/** True when a direct (non-binding) owner holds any signal this instance is registered for. */
export function holdsDirectLiveControl(instance: LiveControlledCarrier): boolean {
  const signals = _instanceSignals.get(instance);
  if (!signals) return false;
  for (const name of signals.keys()) {
    const owners = _controlled.get(name);
    if (owners && hasDirectOwner(owners)) return true;
  }
  return false;
}

/** The first direct (non-binding) owner key of a signal, or null. */
export function directLiveControlOwner(name: string): string | null {
  const owners = _controlled.get(name);
  if (owners) for (const owner of owners) if (owner !== 'binding') return owner;
  return null;
}

// ─── Model-switch reset (state owner: rv-viewer.ts) ─────────────────────────

/**
 * Unconditional full reset — claims, slot↔channel indexes, live-control gate,
 * raised instance flags. Wired ACTIVELY into the model-switch path of
 * `rv-viewer.ts` (`clearModel()`), independent of any feature-flag gating.
 */
export function resetSlotAuthority(): void {
  _claimRevision++;
  _claims.clear();
  _slotToChannel.clear();
  _channelToSlots.clear();
  // Roles belong to the bindings of the model being torn down (plan-353 F6):
  // left behind, they would answer for identically-keyed slots of the NEXT
  // model, and a stale `feedback` is a write right handed to the wrong scene.
  _slotRoles.clear();
  for (const owners of _controlled.values()) owners.clear();
  _controlled.clear();
  // Transition subscriptions belong to the model that registered them.
  _liveControlListeners.clear();
  for (const instance of _flaggedInstances) instance.liveControlled = false;
  _flaggedInstances.clear();
  _signalInstances.clear();
  _instanceSignals.clear();
  _registrationRefs.clear();
  _rederiveAfterReset.clear();
  _directInstanceControl.clear();
  // Phase 3: a model switch never inherits foreign remote ownership (9.8).
  // The RANKING config is intentionally NOT reset — it is viewer configuration,
  // not model state.
  _remoteOwnershipActive = false;
}
