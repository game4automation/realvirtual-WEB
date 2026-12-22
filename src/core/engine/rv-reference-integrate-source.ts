// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Effective source files of ONE integration, retained by the payload, never by the live scene. */
import type { Object3D } from 'three';
import { getDecodeIdentity, identityIdOf, type FileIdentity } from './rv-decode-identity';
import type { IntegratedSources } from './rv-integrated-reference';
import { visitReferences } from './rv-node-path-rewrite.mjs';
import { hasLegacyHint, isProjectBackedProvider, isQualifiedRef, LIBRARY_PROJECTS_PROVIDER_ID, resolveDocumentRef, sameScope, type DocumentScope } from '../library/library-origin';
import { getRawOdtDef } from './rv-component-registry';
import type { ComponentFeatureSource } from './rv-component-features';

export interface IntegrationSource {
  tree: Object3D;
  /** The placement loader's canonical key (cycle identity, including the project). */
  key: string;
  sourceSha256: string;
  scope: DocumentScope;
  identity?: FileIdentity | null;
  sources: IntegratedSources;
  /** Source file per non-embedded reference node id; absent in a one-level payload. */
  inner: Record<string, IntegrationSource>;
}

const sourceFiles = new WeakMap<Object3D, IntegrationSource>();
export function carryIntegrationSource(source: IntegrationSource): void { sourceFiles.set(source.tree, source); }
export function integrationSourceOf(tree: Object3D): IntegrationSource {
  return sourceFiles.get(tree) ?? {
    tree, key: '', sourceSha256: '', scope: null, identity: getDecodeIdentity(tree),
    sources: (tree.userData.realvirtual?.IntegratedSources ?? {}) as IntegratedSources, inner: {},
  };
}

/** The payload can carry types from recursively captured files that are not in
 * the visible tree. Await the existing feature loaders before schema-based
 * root/slot decisions. This prescan constructs no runtime instances. */
export async function ensureIntegrationComponentTypes(source: IntegrationSource, features?: ComponentFeatureSource): Promise<void> {
  const [{ collectComponentTypes }, { ensureComponentTypes }, { lazyCoreComponentFeatures }] = await Promise.all([
    import('./rv-component-types'), import('./rv-component-features'), import('./rv-lazy-core-components'),
  ]);
  const seen = new Set<IntegrationSource>();
  const pending = [source]; const types = new Set<string>();
  while (pending.length) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const type of collectComponentTypes(file.tree)) types.add(type);
    pending.push(...Object.values(file.inner));
  }
  await ensureComponentTypes(types, features, lazyCoreComponentFeatures);
}

export interface IntegrationFinding {
  code: 'reference-missing' | 'reference-ambiguous';
  path: string;
  referrerId: string | null;
}

export class IntegrationSourceError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** A KNOWN document-reference value, not an arbitrary object that happens to have assetId. */
function qualifyDocumentReference(value: unknown, from: DocumentScope): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const record = value as { assetId?: unknown; providerId?: string; sourceId?: string; path?: unknown };
  if (typeof record.assetId !== 'string' || !record.assetId) return;
  if ((record.providerId === LIBRARY_PROJECTS_PROVIDER_ID && !record.sourceId)
    || (record.sourceId && !record.providerId)) throw new IntegrationSourceError('integration-source-scope-incomplete',
    `Document reference "${record.assetId}" does not fully identify its source project. Open the part and save that reference again.`);
  // Qualified and legacy-hinted references already have their own resolver semantics.
  // Preserve path: dropping a hint would change how the loader resolves the value.
  if (isQualifiedRef(record) || hasLegacyHint(record)) return;
  if (from) {
    record.providerId = from.providerId;
    record.sourceId = from.sourceId;
    return;
  }
  if (typeof record.path === 'string' && record.path) throw new IntegrationSourceError('integration-source-hint-ambiguous',
    `Reference "${record.assetId}" uses a path hint without a named source project. Open the part and give that reference an explicit project before moving it.`);
  const resolved = resolveDocumentRef({ catalogId: record.assetId }, null);
  if (!('hit' in resolved) || !isProjectBackedProvider(resolved.hit.registered.providerId)) {
    throw new IntegrationSourceError('integration-source-scope-missing', `The original project of "${record.assetId}" is unknown. Open the part in its project and save its reference before trying again.`);
  }
  record.providerId = LIBRARY_PROJECTS_PROVIDER_ID;
  record.sourceId = resolved.hit.registered.source.id;
  record.assetId = resolved.hit.assetId;
}

interface RefSchema { $ref?: string; properties?: Record<string, RefSchema>; items?: RefSchema }

/** Only schema-declared document references and AssetReference patches on known override sites. */
export function qualifyIntegrationReferences(extras: unknown, from: DocumentScope, to: DocumentScope): void {
  if (sameScope(from, to) || !extras || typeof extras !== 'object' || Array.isArray(extras)) return;
  const walk = (value: unknown, schema: RefSchema): void => {
    if (value === undefined || value === null) return;
    if (schema.$ref === '#/$defs/AssetReference') { qualifyDocumentReference(value, from); return; }
    if (schema.$ref?.startsWith('#/$defs/')) {
      const definition = getRawOdtDef(schema.$ref.slice('#/$defs/'.length));
      if (definition) walk(value, definition as RefSchema);
      return;
    }
    if (Array.isArray(value)) { if (schema.items) for (const item of value) walk(item, schema.items); return; }
    if (!value || typeof value !== 'object') return;
    for (const [field, childSchema] of Object.entries(schema.properties ?? {})) walk((value as Record<string, unknown>)[field], childSchema);
  };
  for (const [key, value] of Object.entries(extras)) {
    const type = key.replace(/_\d+$/, '');
    if (type === 'AssetReference') { qualifyDocumentReference(value, from); continue; }
    if (type === 'AssetOverrides' && value && typeof value === 'object') {
      for (const field of ['byAddress', 'byNodeId', 'byPath', 'legacyByPath']) {
        const patches = (value as Record<string, unknown>)[field];
        if (patches && typeof patches === 'object') for (const patch of Object.values(patches)) qualifyIntegrationReferences(patch, from, to);
      }
      continue;
    }
    const schema = getRawOdtDef(type);
    if (schema) walk(value, schema as RefSchema);
  }
}

/** Migrate on a private copy through the SAME file record as the loader. Never use the copy's paths. */
export function migrateIntegrationReferences(
  original: Object3D, copy: Object3D, identity: FileIdentity | null | undefined,
): IntegrationFinding[] {
  const findings: IntegrationFinding[] = [];
  const walk = (source: Object3D, target: Object3D): void => {
    const rv = target.userData.realvirtual as Record<string, unknown> | undefined;
    if (rv) visitReferences(rv, (ref) => {
      if (ref.form === 'unresolved') {
        findings.push({ code: ref.reason === 'ambiguous' ? 'reference-ambiguous' : 'reference-missing',
          path: ref.unresolvedPath!, referrerId: identityIdOf(source) });
        return;
      }
      if (ref.form !== 'path' || !ref.path.trim()) return;
      // Override VALUES belong to this file. Their target KEYS are not visited here.
      const kind = ref.kind === 'name' ? 'name' : 'path';
      // The loader migrates only an unversioned file's original byte references. A path
      // added later, or one in an idVersion file, must not acquire a new migration verdict.
      const migrates = identity?.migrated && identity.isFileReference(ref.path, kind);
      const verdict = !migrates ? undefined : kind === 'name'
        ? identity.migrateName(ref.path, identityIdOf(source)) : identity.migratePath(ref.path);
      const form = verdict?.address !== undefined ? { address: verdict.address }
        : { unresolvedPath: ref.path, reason: verdict?.reason ?? 'missing' };
      const value: Record<string, unknown> = { ...form };
      if (ref.kind === 'ref') {
        value.type = 'ComponentReference';
        const old = ref.value as Record<string, unknown>;
        if (typeof old.componentType === 'string') value.componentType = old.componentType;
        if ('address' in form && typeof old.componentIndex === 'number') value.componentIndex = old.componentIndex;
      }
      ref.set(value);
      if (!('address' in form)) findings.push({
        code: form.reason === 'ambiguous' ? 'reference-ambiguous' : 'reference-missing',
        path: ref.path, referrerId: identityIdOf(source),
      });
    });
    // A foreign file's old inline children are not content of this file (same boundary as loading).
    if (rv?.AssetReference && (rv.AssetReference as { embedded?: boolean }).embedded !== true) return;
    source.children.forEach((child, i) => walk(child, target.children[i]!));
  };
  walk(original, copy);
  return findings;
}
