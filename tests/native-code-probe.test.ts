// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial } from 'three';
import { hasNativeByteInput, hasNativeGlb } from '../src/core/engine/rv-native-byte-admission';
import { nativeByteGlb, nativeByteMacro } from './helpers/native-byte-glb';

const extras = (Runtime: unknown) => ({ realvirtual: { ParametricComponent: { Runtime, Code: 'native' } } });

describe('the eager native hint never misses an executable carrier', () => {
  it.each(['nodes', 'meshes', 'primitives', 'scenes'] as const)('%s in actual GLB bytes', carrier => {
    expect(hasNativeGlb(nativeByteGlb('native', { carrier }))).toBe(true);
    expect(hasNativeGlb(nativeByteGlb('sandbox', { carrier, runtime: 'Sandbox' }))).toBe(false);
  });

  it.each(['root', 'nodes', 'meshes', 'primitives', 'scenes', 'cameras', 'animations', 'materials', 'images', 'lights'])(
    'JSON carrier %s, including unsupported/case-varied runtimes', carrier => {
      for (const runtime of ['Three', 'three', 'THREE', 'Future', null, 7]) {
        const item = { extras: extras(runtime) };
        const json = carrier === 'root' ? item : carrier === 'primitives' ? { meshes: [{ primitives: [item] }] }
          : carrier === 'lights' ? { extensions: { KHR_lights_punctual: { lights: [item] } } } : { [carrier]: [item] };
        expect(hasNativeByteInput({ json }), `${carrier}/${JSON.stringify(runtime)}`).toBe(true);
      }
    });

  it('walks deeply nested trees, geometry and material userData without loading an inventory', () => {
    const root = new Group(), parent = new Group(), family = new Group(); root.add(parent); parent.add(family);
    family.userData = extras('Future');
    expect(hasNativeByteInput({ root })).toBe(true);
    family.userData = extras('Sandbox');
    expect(hasNativeByteInput({ root })).toBe(false);
    const geometry = new BoxGeometry(), material = new MeshStandardMaterial();
    const mesh = new Mesh(geometry, [material]); family.add(mesh);
    try {
      geometry.userData = extras(null); expect(hasNativeByteInput({ root })).toBe(true);
      geometry.userData = {}; material.userData = extras(7); expect(hasNativeByteInput({ root })).toBe(true);
    } finally { geometry.dispose(); material.dispose(); }
  });

  it('detects code-only, runtime-only and structured macro arguments conservatively', () => {
    for (const [command, args] of [
      ['web_editor_parametric_define', { code: 'native' }],
      ['editor.setField', { componentType: 'ParametricComponent', fieldName: 'Code', valueJson: '"native"' }],
      ['editor.setField', { componentType: 'ParametricComponent', fieldName: 'Runtime', valueJson: '"Three"' }],
      ['editor.parametricAccept', { definition: { Runtime: 'Three', Code: 'native' } }],
      ['component.setFields', { type: 'ParametricComponent', props: '{"Code":"native"}' }],
      ['editor.addComponent', { type: 'ParametricComponent', propsJson: '{"Runtime":null}' }],
    ] as const) {
      expect(hasNativeByteInput({ macros: [nativeByteMacro(command, args)] }), command).toBe(true);
    }
    expect(hasNativeByteInput({ macros: [nativeByteMacro('editor.setField', {
      componentType: 'Drive', fieldName: 'Speed', valueJson: '1',
    })] })).toBe(false);
  });

  it.each(['editor.parametricAccept', 'editor.parametricDraft', 'web_editor_parametric_define'])(
    '%s admits a code-only definition without a replay root', command => {
      expect(hasNativeByteInput({ macros: [nativeByteMacro(command, { definition: { Code: 'next native code' } })] })).toBe(true);
    });

  it('uses the parsed JSON without reading the GLB bytes again', () => {
    const bytes = new ArrayBuffer(0);
    expect(hasNativeGlb(bytes, undefined, { nodes: [{ extras: extras('Three') }] })).toBe(true);
    expect(hasNativeGlb(bytes, undefined, { nodes: [{ extras: extras('Sandbox') }] })).toBe(false);
    expect(hasNativeGlb(bytes, undefined, { asset: { extras: { realvirtual: { parametricChildren: [{}] } } } })).toBe(true);
  });

  it('reads known carriers without visiting unrelated JSON or large userData payloads', () => {
    const unreadable = { get payload() { throw new Error('Unrelated payload was visited'); } };
    const large = new Float32Array(100_000);
    Object.defineProperty(large, 'payload', { enumerable: true, get() { throw new Error('TypedArray was enumerated'); } });
    const root = new Group(), geometry = new BoxGeometry(), material = new MeshStandardMaterial();
    root.add(new Mesh(geometry, material));
    root.userData = { geometry: unreadable, vertices: large, unrelated: unreadable };
    geometry.userData = { vertices: large, unrelated: unreadable }; material.userData = { unrelated: unreadable };
    try {
      expect(hasNativeByteInput({ root, json: { buffers: unreadable, accessors: unreadable, extensions: { unrelated: unreadable },
        nodes: [{ extras: { unrelated: unreadable } }] } })).toBe(false);
      material.userData.realvirtual = { ParametricComponent: { Runtime: 'Three', Code: 'native' } };
      expect(hasNativeByteInput({ root })).toBe(true);
    } finally { geometry.dispose(); material.dispose(); }
  });

  it('treats child-bundle declarations as suspicious even when the parent is Sandbox', () => {
    const bytes = nativeByteGlb('sandbox', { runtime: 'Sandbox', patch: json => {
      json.asset.extras = { realvirtual: { parametricChildren: [{ Family: 'Child' }] } };
    } });
    expect(hasNativeGlb(bytes)).toBe(true);
  });
});
