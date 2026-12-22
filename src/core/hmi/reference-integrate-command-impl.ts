// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Command admission and argument resolution; mutation has exactly one scene entry. Lazy. */
import { CommandError, type CommandContext, type CommandImpl } from './rv-command-registry';
import { getSceneStore } from './scene/scene-store-ref';
import { integrationDocumentRefusal } from './scene/scene-base-switch';
import { collectPlacementNodes } from './scene/rv-scene-glb-read';
import { getAssetReference } from '../engine/rv-asset-reference';
import { parseNodeAddress } from '../engine/rv-node-id';
import { IntegrationRefusal, reportIntegrationRefusal } from '../engine/rv-reference-integrate-refusals';

export interface ReferenceIntegrateArgs { address: string; recursive?: boolean }

function nodeAt(ctx: CommandContext, address: string) {
  if (!address.includes('#')) return null;
  const { nodeId, occurrence } = parseNodeAddress(address);
  return ctx.viewer.registry?.getNodeByAddress(nodeId, occurrence) ?? null;
}

function validArgs(raw: ReferenceIntegrateArgs): boolean {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw)
    && typeof raw.address === 'string' && !!raw.address.trim()
    && (raw.recursive === undefined || typeof raw.recursive === 'boolean')
    && Object.keys(raw).every(key => key === 'address' || key === 'recursive');
}

function resolveArgs(ctx: CommandContext, raw: ReferenceIntegrateArgs): ReferenceIntegrateArgs {
  if (!validArgs(raw)) throw new IntegrationRefusal('integration-invalid-args');
  const input = raw.address.trim();
  // Only caller input can be a path. An address never falls back to a name.
  const node = input.includes('#') ? nodeAt(ctx, input) : ctx.viewer.registry?.findNodeForUser(input)?.node;
  if (!node) throw new IntegrationRefusal('integration-address-unknown');
  const address = ctx.viewer.registry!.getAddressForNode(node);
  if (!address) throw new IntegrationRefusal('integration-address-unknown');
  return { address, recursive: raw.recursive ?? false };
}

/** Macro preparation must preserve the same domain code as ordinary dispatch. */
function macroArgs<A>(resolve: (ctx: CommandContext, raw: A) => A): (ctx: CommandContext, raw: A) => A {
  return (ctx, raw) => {
    try { return resolve(ctx, raw); }
    catch (error) {
      if (error instanceof IntegrationRefusal) throw new CommandError(error.message, { code: error.code }, 'disabled');
      throw error;
    }
  };
}

// Registry execute calls enabled and run with the same captured context/raw args.
// Keep that call's resolved input, so a UI dispatch resolves a typed path once too.
// prepare/resolveArgs itself stays pure; MCP passes its returned address to execute.
const admitted = new WeakMap<CommandContext, { raw: ReferenceIntegrateArgs; args: ReferenceIntegrateArgs }>();

function documentRefusal(ctx: CommandContext): IntegrationRefusal | null {
  const store = getSceneStore();
  return store ? integrationDocumentRefusal(ctx.viewer, store) : new IntegrationRefusal('integration-no-document');
}

function targetRefusal(ctx: CommandContext, args: ReferenceIntegrateArgs): IntegrationRefusal | null {
  const node = nodeAt(ctx, args.address);
  if (!node) return new IntegrationRefusal('integration-address-unknown');
  if (node.userData.realvirtual?.IntegratedReference) return new IntegrationRefusal('integration-already-integrated');
  const ref = getAssetReference(node);
  if (!ref || ref.embedded || !ctx.viewer.currentModelRoot
    || !collectPlacementNodes(ctx.viewer.currentModelRoot).some(entry => entry.node === node)) {
    return new IntegrationRefusal('integration-not-placement');
  }
  if (ref.enabled === false) return new IntegrationRefusal('integration-disabled-reference', node.name);
  if (ctx.viewer.placements.state === 'materializing') return new IntegrationRefusal('integration-reference-loading', node.name);
  if (!ctx.viewer.placements.instanceOf(node)) return new IntegrationRefusal('integration-reference-missing', node.name);
  return null;
}

const disabled = (error: IntegrationRefusal) => ({ reason: error.message, details: { code: error.code } });

async function execute(ctx: CommandContext, action: () => Promise<void>): Promise<void> {
  try {
    const refusal = documentRefusal(ctx);
    if (refusal) throw refusal;
    await action();
  } catch (error) {
    // Preserve every domain code/text, including the capture's source hash refusal.
    // The entry/executor may already have reported this exact error; publication deduplicates.
    if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
      reportIntegrationRefusal(error, 'command', error.code);
      throw new CommandError(error.message, { code: error.code }, 'disabled');
    }
    throw error;
  }
}

export const referenceIntegrate: CommandImpl<ReferenceIntegrateArgs> = {
  resolveArgs: macroArgs(resolveArgs),
  enabled(ctx, raw) {
    try {
      const refusal = documentRefusal(ctx);
      if (refusal) return disabled(refusal);
      const args = resolveArgs(ctx, raw);
      const blocked = targetRefusal(ctx, args);
      if (blocked) return disabled(blocked);
      admitted.set(ctx, { raw, args });
      return true;
    } catch (error) {
      if (error instanceof IntegrationRefusal) return disabled(error);
      throw error;
    }
  },
  async run(ctx, raw) {
    await execute(ctx, async () => {
      const cached = admitted.get(ctx); admitted.delete(ctx);
      const args = cached?.raw === raw ? cached.args : resolveArgs(ctx, raw);
      const refusal = targetRefusal(ctx, args);
      if (refusal) throw refusal;
      const store = getSceneStore()!;
      const sw = await store.baseSwitch();
      if (ctx.isCurrent?.() === false || getSceneStore() !== store) throw new IntegrationRefusal('integration-document-changed');
      await sw.integrate([parseNodeAddress(args.address).nodeId], { recursive: args.recursive });
    });
  },
};

function resolveAllArgs(_ctx: CommandContext, raw: Record<string, never>): Record<string, never> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).length) throw new IntegrationRefusal('integration-invalid-args');
  return {};
}

function allPlacements(ctx: CommandContext): string[] {
  return ctx.viewer.currentModelRoot ? collectPlacementNodes(ctx.viewer.currentModelRoot)
    .filter(entry => { const ref = getAssetReference(entry.node); return !!ref && !ref.embedded; })
    .map(entry => entry.placement.id) : [];
}

export const documentIntegrateReferences: CommandImpl<Record<string, never>> = {
  resolveArgs: macroArgs(resolveAllArgs),
  enabled(ctx, raw) {
    try {
      resolveAllArgs(ctx, raw);
      const refusal = documentRefusal(ctx) ?? (!allPlacements(ctx).length ? new IntegrationRefusal('integration-nothing-to-integrate') : null);
      return refusal ? disabled(refusal) : true;
    } catch (error) {
      if (error instanceof IntegrationRefusal) return disabled(error);
      throw error;
    }
  },
  async run(ctx, raw) {
    await execute(ctx, async () => {
      resolveAllArgs(ctx, raw);
      const ids = allPlacements(ctx);
      if (!ids.length) throw new IntegrationRefusal('integration-nothing-to-integrate');
      const store = getSceneStore()!;
      const sw = await store.baseSwitch();
      if (ctx.isCurrent?.() === false || getSceneStore() !== store) throw new IntegrationRefusal('integration-document-changed');
      await sw.integrate(ids, { recursive: true, all: true });
    });
  },
};
