// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Texture } from 'three';
import { ownParsedParametricResources, ownParametricResources } from '../src/core/engine/rv-parametric-resources';

describe('parametric texture ownership', () => {
  it('retires parsed textures and shared decoded images exactly once, including resources already freed by bake', () => {
    const image = { close: vi.fn() };
    const map = new Texture(image as unknown as ImageBitmap), normalMap = new Texture(image as unknown as ImageBitmap);
    const geometry = new BoxGeometry(), material = new MeshStandardMaterial({map,normalMap});
    const root = new Group(); root.add(new Mesh(geometry,material),new Mesh(geometry,material));
    const spies = [geometry,material,map,normalMap].map(r=>vi.spyOn(r,'dispose'));
    const lease = ownParsedParametricResources(root);
    geometry.dispose(); map.dispose(); // destructive bake / asset disposal happened first
    lease.dispose(); lease.dispose();
    for (const spy of spies) expect(spy).toHaveBeenCalledOnce();
    expect(image.close).toHaveBeenCalledOnce();
    expect(lease.resources.has(normalMap)).toBe(true);
  });

  it('does not take a base-part texture into an assembly allocation lease', () => {
    const image = {close:vi.fn()}, texture = new Texture(image as unknown as ImageBitmap);
    const material = new MeshStandardMaterial({map:texture}), geometry = new BoxGeometry();
    const textureDispose=vi.spyOn(texture,'dispose');
    const lease=ownParametricResources(new Group(),[geometry],[material]);
    lease.dispose();
    expect(textureDispose).not.toHaveBeenCalled(); expect(image.close).not.toHaveBeenCalled();
    texture.dispose();
  });
});
