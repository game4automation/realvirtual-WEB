// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import { hasNativeEditOp } from '../ops/rv-native-op-check';
import type { RvOp } from '../ops/rv-unified-ops';
import type { RVViewer } from '../rv-viewer';
import type { NativeEditOptions } from '../project/rv-native-consent-protocol';
import { admitFromEdit, nativeGrants } from '../project/rv-native-grants';
import { nativeConsentKey } from './rv-native-consent-key';
import { requireNativeGrant } from './rv-native-run-consent';
import { reportNativeConsentRequired } from './rv-parametric-problems';
import { intakeNativeBytes } from './rv-native-byte-intake';
import { nativeOpeningReady, completedNativeLoads } from '../project/rv-native-lifecycle-hooks';

/** A dispatch captures its target before import(); every join keeps that target. */
export async function intakeNativeEditOpIfCurrent(viewer: RVViewer, op: RvOp,
  options: NativeEditOptions | undefined, current: () => boolean): Promise<void> {
  if (!current()) throw new Error('The editing document changed');
  await intakeNativeEditOp(viewer, op, options, current);
  if (!current()) throw new Error('The editing document changed');
}

/** THE edit decision, shared by field writers and execution before an op exists.
 * A byte reader can only request an existing grant. It never reaches edit admission. */
export async function intakeNativeEdit(openId: number | undefined, definition: Record<string, unknown>,
  options: NativeEditOptions = {}, current: () => boolean = () => true, names: readonly string[] = []): Promise<void> {
  if (definition.Runtime === undefined || definition.Runtime === 'Sandbox') return;
  // Only direct edits join the initial byte inventory. A loaded macro/codePath
  // remains byte intake and cannot use the opening's editing permission.
  if (!options.nativeCodeSource && openId && !completedNativeLoads.has(openId)) {
    const ready = nativeOpeningReady.get(openId);
    if (ready) {
      await ready();
      if (!current() || !completedNativeLoads.has(openId)) throw new Error('The editing document changed');
    }
  }
  const runtime = typeof definition.Runtime === 'string' ? definition.Runtime : JSON.stringify(definition.Runtime);
  const code = typeof definition.Code === 'string' ? definition.Code : '';
  if (options.nativeCodeSource) {
    const keys = await intakeNativeBytes(openId, { definitions: [definition], onCode: source => {
      if (openId) nativeGrants.rememberCode(openId, source.key, source.runtime, source.code, names);
    } }, false, current);
    if (!current()) throw new Error('The editing document changed');
    for (const key of keys) requireNativeGrant(openId, key);
    return;
  }
  const key = await nativeConsentKey(runtime, code);
  if (!current()) throw new Error('The editing document changed');
  if (openId) nativeGrants.rememberCode(openId, key, runtime, code, names);
  const state = openId ? nativeGrants.inspectOpening(openId) : null;
  if (state?.unanswered.includes(key) || state?.denied.includes(key)) { requireNativeGrant(openId, key, true); return; }
  try {
    // Reapplying an admitted definition is not another admission. In particular
    // the ops produced by Accept cannot turn codePath into a direct edit.
    if (state?.status === 'none' || !openId) throw nativeGrants.consentRequired(openId, [key], true);
    if (!nativeGrants.isGranted(openId, key)) admitFromEdit(openId, key);
  } catch (e) {
    reportNativeConsentRequired(e as { requestId: string; keys: string[]; openId: number | null });
    throw e;
  }
}

/** Only NEW explicit field/component writes pass here. Clone/import/history
 * operations deliberately have no branch, including inside a composite. */
export async function intakeNativeEditOp(viewer: Pick<RVViewer, 'documentOpenId' | 'currentModelRoot' | 'registry'>,
  op: RvOp, options?: NativeEditOptions, isCurrent = () => true): Promise<void> {
  if (!hasNativeEditOp(viewer, op, options)) return;
  const openId = viewer.documentOpenId, root = viewer.currentModelRoot;
  const current = () => isCurrent() && viewer.documentOpenId === openId && viewer.currentModelRoot === root;
  const states = new Map<Object3D, Record<string, unknown>>();
  const visit = async (item: RvOp): Promise<void> => {
    if (!current()) throw new Error('The editing document changed');
    if (item.kind === 'composite') { for (const child of item.ops) await visit(child); return; }
    if (!['setField', 'addComponent'].includes(item.kind) || !('componentType' in item)
        || item.componentType !== 'ParametricComponent') return;
    const node = viewer.registry?.getNode(item.nodePath);
    if (!node) return; // The executor owns target validation.
    const state = states.get(node) ?? { ...node.userData.realvirtual?.ParametricComponent };
    if (item.kind === 'setField') {
      if (item.fieldName !== 'Code' && item.fieldName !== 'Runtime') return;
      state[item.fieldName] = item.value;
    } else if (item.kind === 'addComponent') Object.assign(state, item.fields);
    states.set(node, state);
    const effective = options?.nativeDefinition ?? state;
    if (effective.Runtime === undefined || effective.Runtime === 'Sandbox') return;
    await intakeNativeEdit(openId, effective, options, current, [node.name]);
    if (!current()) throw new Error('The editing document changed');
  };
  await visit(op);
}
