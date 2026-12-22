// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-command-context — the MCP side of a command dispatch (plan-499 F15/F21).
 *
 * The bridge resolves a tool's binding exactly ONCE per call, at the very
 * beginning and before any wait ({@link buildCallContext}): which command, which
 * command args, which button, which document and which selection. That one
 * {@link McpCallContext} travels as the trailing argument of `method.apply` into
 * the tool body, whose only job is {@link dispatchBoundCommand} plus the
 * serialisation of the value. Nothing resolves twice, nothing is parked in a
 * global — so the button the choreography pressed, the args the command ran
 * with and the document it wrote to cannot drift apart.
 *
 * {@link bindStandalone} builds the same context for a DIRECT method call
 * (tests, internal callers that bypass the bridge).
 */

import type { RVViewer } from '../rv-viewer';
import {
  getToolEntry,
  resolveBinding,
  type McpCallContext,
  type ToolCommandBinding,
} from '../engine/rv-mcp-tools';
import { commandRegistry, CommandError, type CommandRegistry, type ExecuteResult } from './rv-command-registry';
import { nativeConsentFailure } from '../project/rv-native-consent-protocol';
import { runCommandStep } from '../../plugins/mcp-bridge/rv-mcp-command-tools';

export type { McpCallContext } from '../engine/rv-mcp-tools';

let callSeq = 0;

/**
 * Build the per-call context: resolve the binding once and capture document
 * identity + selection NOW (before choreography, before the impl loads).
 */
export function buildCallContext(
  binding: ToolCommandBinding | undefined,
  wire: Readonly<Record<string, unknown>>,
  viewer: RVViewer | undefined,
  callId?: string | number,
  registry: CommandRegistry = commandRegistry,
): McpCallContext {
  const { bound, refusal } = resolveBinding(binding, wire ?? {});
  const captured = registry.captureContext(viewer);
  const buttonKey = bound
    ? (bound.buttonKey ?? registry.buttonKeyOf(bound.id, bound.args))
    : null;
  return {
    callId: String(callId ?? `call-${++callSeq}`),
    bound: bound ? { id: bound.id, args: bound.args, buttonKey } : null,
    refusal,
    handle: captured.handle,
    selection: captured.selection,
  };
}

/**
 * Standalone context for a direct method call: reads the method's decorator
 * binding and resolves it against the given wire args. Production calls come
 * through the bridge with a ready context and never reach this.
 */
export function bindStandalone(
  instance: object,
  methodKey: string,
  wire: Readonly<Record<string, unknown>>,
  viewer: RVViewer | undefined,
  registry: CommandRegistry = commandRegistry,
): McpCallContext {
  const entry = getToolEntry(instance, methodKey);
  return buildCallContext(entry?.command, wire, viewer, undefined, registry);
}

/** Result of a dispatch that had nothing to dispatch (unbound / branch refused). */
export type UnboundResult = { readonly ok: false; readonly kind: 'unbound'; readonly reason: string | null };

/**
 * THE one dispatch of a bound tool body: `execute(id, args, {origin:'mcp'})`
 * with the call's pre-resolved binding, button and early-captured context.
 * Returns `kind:'unbound'` without dispatching when no branch matched or a
 * required value was missing (`reason` = the branch refusal, or null).
 */
export async function dispatchBoundCommand<R = unknown>(
  ctx: McpCallContext,
  viewer?: RVViewer,
  registry: CommandRegistry = commandRegistry,
): Promise<ExecuteResult<R> | UnboundResult> {
  if (!ctx.bound) return { ok: false, kind: 'unbound', reason: ctx.refusal };
  // plan-641: the alias path runs through the SAME wrapper as web_execute — so a
  // bound web_editor_* call is recorded as a macro line while a recording runs.
  const step = await runCommandStep({
    command: ctx.bound.id,
    args: ctx.bound.args,
    ...(ctx.bound.buttonKey ? { buttonKey: ctx.bound.buttonKey } : {}),
    ...(viewer ? { viewer } : {}),
    captured: { handle: ctx.handle, selection: ctx.selection },
    meta: ctx.meta ?? null,
    registry,
  });
  return step.result as ExecuteResult<R>;
}

/** Serialise the value/refusal returned by a bound alias. */
export function commandResultJson<R>(
  r: { readonly ok: true; readonly value: R } | { readonly ok: false; readonly reason: string | null; readonly kind?: string; readonly details?: Readonly<Record<string, unknown>> },
  shape: (value: R) => unknown = (value) => value,
): string {
  return JSON.stringify(r.ok ? shape(r.value) : commandErrorJson(r));
}

/** Serialise a failed dispatch the way every tool reports errors: `{error, ...details}`. */
export function commandErrorJson(r: { reason: string | null; kind?: string; details?: Readonly<Record<string, unknown>> }): Record<string, unknown> {
  const consent = nativeConsentFailure(r);
  return { error: r.reason ?? 'Nothing to do', ...(r.details ?? {}), ...(consent ?? {}) };
}

/**
 * plan-641 Nachtrag 2026-10-21 - a command whose body is an existing tool routine
 * that answers JSON: `{error, ...details}` becomes a CommandError (so the bound
 * tool serialises it back to the same shape), anything else is the value.
 */
export function valueOrThrowToolJson(json: string): Record<string, unknown> {
  const parsed = JSON.parse(json) as Record<string, unknown>;
  if (typeof parsed['error'] === 'string') {
    const consent = nativeConsentFailure(parsed);
    if (consent) throw Object.assign(new Error(consent.reason), consent, { code: consent.kind });
    const { error, ...details } = parsed;
    throw new CommandError(error as string, details);
  }
  return parsed;
}
