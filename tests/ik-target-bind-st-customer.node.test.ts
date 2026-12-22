// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, resolve } from 'node:path';
import { norm, resolveSpec, staticSpecifiers } from './helpers/static-import-graph';
import { describe, expect, it, vi } from 'vitest';
const loaded = vi.hoisted(() => {
  Object.defineProperty(globalThis, '__RV_RELEASED_GATES__', { value: [], configurable: true, writable: true });
  return { value: false };
});
// Vitest executes this factory only when the module is imported. Even a caught
// import failure cannot hide the flag, so any attempted load fails the guard.
vi.mock('../src/core/hmi/ik-target-bind-st-command', () => {
  loaded.value = true;
  throw new Error('Customer commands must never load the ST binding module');
});
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { robotPathCommandDescriptors } from '../src/core/hmi/robot-path-command-descriptors';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import type { RVViewer } from '../src/core/rv-viewer';

describe('ST point binding customer descriptor', () => {
  // Since plan-2527 the release gate is runtime: the lazy chunk remains public
  // AGPL code, with no tier leak. Tier-boundary rules 5/6 require stub-backed
  // private seams and known/unavailable commands. Decision (A), 2026-11-28.
  it('ik.target.openStBinding stays known and refuses UI/MCP without loading its implementation', async () => {
    const id = 'ik.target.openStBinding';
    expect(loaded.value).toBe(false);
    const descriptor = robotPathCommandDescriptors().find(d => d.id === id)!;
    expect(descriptor).toMatchObject({ id, available: false, toolClass: 'read' });
    const ensure = vi.fn(), viewer = { features: { ensure } } as unknown as RVViewer;
    const commands = new CommandRegistry(); commands.register(descriptor);
    const args = { target: '#point', group: '', variable: 'P_Pick' };
    expect(descriptor.unavailableReason).toEqual(expect.any(String));
    expect(commands.enabled(descriptor.id, args, viewer)).toEqual({ reason: descriptor.unavailableReason });
    expect(loaded.value).toBe(false);
    expect(await commands.execute(descriptor.id, args, { viewer, origin: 'ui' })).toEqual({ ok: false, kind: 'unavailable', reason: descriptor.unavailableReason });
    expect(loaded.value).toBe(false);
    const result = await runCommandStep({ command: descriptor.id, args, registry: commands, viewer, doc: null });
    expect(result.result).toEqual({ ok: false, kind: 'unavailable', reason: descriptor.unavailableReason });
    expect(loaded.value).toBe(false);
    expect(await descriptor.impl()).toBeNull();
    expect(loaded.value).toBe(false);
    expect(ensure).not.toHaveBeenCalled();
  });
  it('keeps the public chunk lazy and its static closure inside the public/stub tree', () => {
    const root = resolve(__dirname, '..'), src = resolve(root, 'src');
    const entry = resolve(src, 'core/hmi/ik-target-bind-st-command.ts');
    const descriptors = readFileSync(resolve(src, 'core/hmi/robot-path-command-descriptors.ts'), 'utf8');
    expect(staticSpecifiers(descriptors)).not.toContain('./ik-target-bind-st-command');
    expect(descriptors).toContain("import('./ik-target-bind-st-command')");

    // vite.config.ts: VITE_PUBLIC_BUILD forces HAS_PRIVATE=false, selecting
    // src/private-stubs for @rv-private even with the private sibling present.
    const config = readFileSync(resolve(root, 'vite.config.ts'), 'utf8');
    expect(config).toMatch(/const HAS_PRIVATE = existsSync\(PRIVATE_DIR\) && !process\.env\.VITE_PUBLIC_BUILD/);
    expect(config).toMatch(/'@rv-private': HAS_PRIVATE\s*\? PRIVATE_DIR\s*: resolve\(__dirname, 'src\/private-stubs'\)/);
    // SUBST drives and symlinks must compare against the same physical tree.
    const canonical = (path: string) => {
      const real = norm(realpathSync(path));
      return process.platform === 'win32' ? real.toLowerCase() : real;
    };
    const publicRoot = canonical(root), stubRoot = canonical(resolve(src, 'private-stubs'));
    const assertPublic = (path: string) => {
      const real = canonical(path);
      expect(real.startsWith(`${publicRoot}/`), path).toBe(true);
      expect(real, path).not.toMatch(/(?:^|\/)realvirtual-WebViewer-Private~(?:\/|$)/i);
      return real;
    };
    const require = createRequire(resolve(root, 'package.json'));
    const pending = [entry], seen = new Set<string>();
    while (pending.length) {
      const file = pending.pop()!;
      const real = assertPublic(file);
      if (seen.has(real)) continue;
      seen.add(real);
      expect(seen.size, 'bounded public static closure').toBeLessThan(3000);
      for (const spec of staticSpecifiers(readFileSync(file, 'utf8')).sort()) {
        expect(spec, file).not.toContain('realvirtual-WebViewer-Private~');
        // Bundler asset queries and non-code extensions are leaves. Resolve
        // and validate the physical asset, but never parse it as source code.
        const bare = spec.split(/[?#]/, 1)[0];
        const asset = /[?&](?:raw|url)(?:[=&]|$)/.test(spec)
          || (!!extname(bare) && !/\.(?:[cm]?[jt]sx?)$/.test(bare));
        if (asset) {
          let path: string;
          if (bare.startsWith('.')) path = resolve(dirname(file), bare);
          else if (bare.startsWith('@rv-private/')) path = resolve(src, 'private-stubs', bare.slice('@rv-private/'.length));
          else if (bare.startsWith('@rv/')) path = resolve(src, bare.slice('@rv/'.length));
          else if (bare.startsWith('/')) path = resolve(root, 'public', bare.slice(1));
          else path = require.resolve(bare, { paths: [dirname(file)] });
          expect(existsSync(path), `${file}: missing asset ${spec}`).toBe(true);
          expect(statSync(path).isFile(), path).toBe(true);
          const assetReal = assertPublic(path);
          if (bare.startsWith('@rv-private/')) expect(assetReal.startsWith(`${stubRoot}/`), spec).toBe(true);
          continue;
        }
        let target: string | null;
        if (spec === '@rv-private' || spec.startsWith('@rv-private/')) {
          // Shared resolver, with a public-relative path instead of its
          // checkout-dependent private alias. Missing stubs fail closed.
          target = resolveSpec(resolve(src, 'alias.ts'), `./private-stubs/${spec.slice('@rv-private'.length).replace(/^\//, '')}`);
          expect(target, `${file}: ${spec} must resolve to a customer stub`).not.toBeNull();
          expect(canonical(target!).startsWith(`${stubRoot}/`)).toBe(true);
        } else {
          target = resolveSpec(file, spec);
          // The shared TS resolver omits explicit JS helper edges; follow those
          // too rather than silently truncating the public closure.
          if (!target && spec.startsWith('.') && /\.(?:mjs|js)$/.test(spec)) {
            const helper = resolve(dirname(file), spec);
            if (existsSync(helper)) target = helper;
          }
          if (spec.startsWith('.') || spec.startsWith('@rv/')) {
            expect(target, `${file}: unresolved static import ${spec}`).not.toBeNull();
          }
        }
        if (target && !seen.has(canonical(target))) pending.push(target);
      }
    }
    expect(seen.has(canonical(entry))).toBe(true);
  });
});
