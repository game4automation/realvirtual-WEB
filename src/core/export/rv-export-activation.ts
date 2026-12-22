// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import {
  exportProviderRegistry,
  type DocumentExportContext,
  type DocumentExportProvider,
  type ExportProviderRegistry,
} from './rv-export-provider';
import type { FeatureBody, FeatureLoader, FeatureTrigger } from '../rv-feature-loader';
import type { RVViewer } from '../rv-viewer';
import type { ComponentType } from 'react';
import type { ActiveDocumentFileExport, ActiveDocumentView } from '../editor/active-document-view';
import { needsTermsForAction, requireTermsForAction, TERMS_REFUSAL } from '../hmi/usage-gate';

export interface ExportDialogProps {
  exp: ActiveDocumentFileExport;
  view: ActiveDocumentView;
  onClose: () => void;
}

/** Pure data accepted by a thin feature declaration. */
export interface DocumentExportDeclaration { id: string; label: string; order: number }
export type DocumentExportEntry = (DocumentExportProvider & { owner?: string }) | (DocumentExportDeclaration & { owner: string; declared: true });
export type RegisterExportProvider = (provider: DocumentExportProvider) => () => void;

/** All provider access paths gate before producing bytes, including legacy eager providers. */
export async function runExport(provider: DocumentExportProvider, ctx: DocumentExportContext, modeId: string) {
  if (needsTermsForAction() && !await requireTermsForAction('Export document')) throw new Error(TERMS_REFUSAL);
  return provider.run(ctx, modeId);
}

/** Stored with declarations; click-time state is populated only by this module. */
export interface ExportOwner {
  id: string;
  entries: readonly DocumentExportDeclaration[];
  ensure(trigger: FeatureTrigger, isCurrent: () => boolean): Promise<void>;
  invalidate(): void;
  current?: () => boolean;
  registrar?: () => RegisterExportProvider;
  pending?: { promise: Promise<void>; requests: Set<() => boolean> };
}

function owns(registry: ExportProviderRegistry, owner: ExportOwner): boolean {
  return registry.owners.get(owner.id) === owner;
}

interface ActivationRegistration { provider: DocumentExportProvider; registered?: DocumentExportProvider }

function registrar(registry: ExportProviderRegistry, owner: ExportOwner,
  staged: Map<string, ActivationRegistration>, committed: () => boolean): RegisterExportProvider {
  const current = owner.current;
  return provider => {
    if (!current?.() || !owner.entries.some(entry => entry.id === provider.id)) return () => {};
    const registration: ActivationRegistration = { provider };
    staged.set(provider.id, registration);
    if (committed()) {
      registry.register(provider, owner);
      registration.registered = registry.get(provider.id);
    }
    return () => {
      if (staged.get(provider.id) === registration) staged.delete(provider.id);
      if (registration.registered && registry.get(provider.id) === registration.registered) registry.unregister(provider.id);
    };
  };
}

function discardActivation(registry: ExportProviderRegistry, owner: ExportOwner, failed = false): void {
  // An error in a live activation is still reported by FeatureLoader; all captured registrars expire.
  owner.current = failed ? undefined : () => false;
  for (const { id } of owner.entries) {
    if (registry.ownerOf(id) === owner) registry.unregister(id);
  }
  owner.invalidate();
}

/** Deliver the body through a context captured for this owner and activation only. */
export async function activateFeatureExports(
  owner: ExportOwner, body: FeatureBody, viewer: RVViewer,
  reports: Set<() => boolean>, loader: FeatureLoader,
): Promise<boolean> {
  const registry = exportProviderRegistry;
  if (!owns(registry, owner)) { owner.invalidate(); return false; }
  const current = () => owns(registry, owner) && owner.current === current
    && (loader.isActive(owner.id) || [...reports].some(check => check()));
  owner.current = current;
  const staged = new Map<string, ActivationRegistration>();
  let committed = false;
  owner.registrar = () => registrar(registry, owner, staged, () => committed);
  if (!current()) { owner.invalidate(); return false; }
  try {
    if (await body.activate(viewer, viewer._pluginContext?.forPlugin(owner.id)) === false) {
      discardActivation(registry, owner);
      return false;
    }
  } catch (error) {
    discardActivation(registry, owner, current());
    throw error;
  }
  if (current()) {
    committed = true;
    for (const registration of staged.values()) {
      if (!current()) { discardActivation(registry, owner); return false; }
      registry.register(registration.provider, owner);
      registration.registered = registry.get(registration.provider.id);
    }
    return true;
  }
  discardActivation(registry, owner);
  return false;
}

/** Explicit click/dispatch only: concurrent requests share one ensure per owner. */
export async function resolveExport(
  registry: ExportProviderRegistry, id: string, isCurrent: () => boolean,
  owners: readonly ExportOwner[],
): Promise<DocumentExportProvider> {
  const unavailable = () => new Error(`Export "${id}" is unavailable.`);
  if (!isCurrent()) throw unavailable();
  const owner = owners.find(entry => entry.entries.some(e => e.id === id));
  if (owner && !owns(registry, owner)) throw unavailable();
  const loaded = registry.get(id);
  if (loaded) {
    const registeredOwner = registry.ownerOf(id);
    if ((owner && registeredOwner !== owner) || (registeredOwner && (!owns(registry, registeredOwner) || !registeredOwner.current?.()))) throw unavailable();
    return loaded;
  }
  if (!owner) throw unavailable();
  if (!owner.pending) {
    const requests = new Set([isCurrent]);
    const current = () => owns(registry, owner) && [...requests].some(check => check());
    const promise = Promise.resolve().then(async () => {
      await owner.ensure(`command:export.${id}`, current);
      // Re-enabled while an obsolete activation was settling: start the new owner's body.
      if (current() && !owner.current && !registry.get(id)) await owner.ensure(`command:export.${id}`, current);
    });
    owner.pending = { promise, requests };
    const clear = () => { if (owner.pending?.promise === promise) owner.pending = undefined; };
    void promise.then(clear, clear);
  } else owner.pending.requests.add(isCurrent);
  await owner.pending.promise;
  const provider = registry.get(id);
  if (!isCurrent() || !owns(registry, owner) || !owner.current?.() || !provider || registry.ownerOf(id) !== owner) throw unavailable();
  return provider;
}

/** Bind after activation and reject a presenter that outlived its provider. */
export function bindResolvedExport(
  registry: ExportProviderRegistry, provider: DocumentExportProvider,
  bind: (provider: DocumentExportProvider) => ActiveDocumentFileExport,
): ActiveDocumentFileExport {
  const exp = bind(provider);
  if (provider.present) exp.present = async () => {
    const Dialog = await provider.present!();
    if (registry.get(provider.id) !== provider) throw new Error(`Export "${provider.id}" is unavailable.`);
    return Dialog;
  };
  return exp;
}
