import { describe, expect, it } from 'vitest';
import { copyFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { promises as fsPromises } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { projectWriteLint } from './helpers/project-write-lint';

const guard = createRequire(import.meta.url)('../scripts/test-project-write-guard.cjs') as {
  installProjectWriteGuard(): { roots: string[] };
  createWriteRefusal(roots: string[]): (path: string | URL) => void;
};

function sources(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.(?:[cm]?[jt]sx?)$/.test(entry.name) ? [path] : [];
  });
}

describe('tests never write canonical projects (files-models rule 7)', () => {
  it('lints WEB and Private test sources, including their helpers', () => {
    const roots = [new URL('./', import.meta.url), new URL('../../realvirtual-WebViewer-Private~/tests/', import.meta.url)]
      .map(url => fileURLToPath(url)).filter(path => existsSync(path));
    expect(roots.flatMap(root => sources(root).flatMap(path => projectWriteLint(readFileSync(path, 'utf8'), path)))).toEqual([]);
  }, 120_000); // parses every test file of both repositories (~8 s on coder)

  it('does not resolve a name that several tests declare differently', () => {
    // deliver-release.node.test.ts: `const privateRoot = register()` (a temp dir) in many tests;
    // one shared value for the name would be a guess.
    const source = "const privateRoot = register(); const other = () => { const privateRoot = '../realvirtual-WebViewer-Private~'; };"
      + " writeFileSync(join(privateRoot, 'projects', 'x', 'project.json'), '{}');";
    expect(projectWriteLint(source, 'shadow.ts')).toEqual([]);
  });

  it('detects direct paths, locally computed paths and imported write aliases', () => {
    const direct = "fs.writeFileSync('../realvirtual-WebViewer-Private~/projects/Development/project.json', '{}');";
    const indirect = "import { writeFileSync as save } from 'node:fs'; const root = '../realvirtual-WebViewer-Private~'; const target = join(root, 'projects', 'Development', 'project.json'); save(target, '{}');";
    expect(projectWriteLint(direct, 'direct.ts')).toHaveLength(1);
    expect(projectWriteLint(indirect, 'helper.ts')).toHaveLength(1);
    expect(projectWriteLint("writeFileSync(new URL('../projects/Development/new.glb', import.meta.url), bytes);",
      '/workspace/realvirtual-WebViewer-Private~/tests/direct.ts')).toHaveLength(1);
    expect(projectWriteLint("rmSync('projects/Development/new.glb');",
      '/workspace/realvirtual-WebViewer-Private~/tests/direct.ts')).toHaveLength(1);
    expect(projectWriteLint("copyFileSync('../realvirtual-WebViewer-Private~/projects/Development/project.json', join(temp, 'project.json'));", 'copy.ts')).toEqual([]);
  });

  it('refuses direct and indirect filesystem writes, including the promises backend', async () => {
    const { roots } = guard.installProjectWriteGuard();
    if (!roots.length) return;
    const parent = join(roots[0], '__plan2537_absent_probe_parent__');
    expect(existsSync(parent)).toBe(false);
    const target = join(parent, 'probe');
    expect(() => writeFileSync(target, 'must refuse')).toThrow(/Tests must not write canonical Private projects/);
    const helper = (path: string) => writeFileSync(path, 'indirect');
    expect(() => helper(target)).toThrow(/Tests must not write canonical Private projects/);
    await expect(async () => fsPromises.writeFile(target, 'async')).rejects.toThrow(/Tests must not write canonical Private projects/);
    for (const mutate of [
      () => mkdirSync(target), () => rmSync(target, { force: true }),
      () => renameSync(target, `${target}-other`), () => copyFileSync('unused-source', target),
      () => openSync(target, 'w'), () => createWriteStream(target),
    ]) expect(mutate).toThrow(/Tests must not write canonical Private projects/);
  });

  it('allows writes to a temporary project copy and distinguishes a sibling prefix', () => {
    const temp = mkdtempSync(join(tmpdir(), 'rv-project-write-'));
    try {
      const copy = join(temp, 'copy.json');
      // Copy the real checked-in manifest; only its temporary copy is changed.
      copyFileSync(new URL('../../realvirtual-WebViewer-Private~/projects/Development/project.json', import.meta.url), copy);
      const manifest = JSON.parse(readFileSync(copy, 'utf8'));
      manifest.name = 'Temporary guard test copy';
      writeFileSync(copy, JSON.stringify(manifest));
      expect(JSON.parse(readFileSync(copy, 'utf8')).name).toBe('Temporary guard test copy');
      const refuse = guard.createWriteRefusal([join(temp, 'projects')]);
      expect(() => refuse(join(temp, 'projects-sibling/document.glb'))).not.toThrow();
      expect(() => refuse(pathToFileURL(join(temp, 'projects', 'new.glb')))).toThrow(/canonical/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });

  it('refuses new destinations through a junction or symlink alias', () => {
    const temp = mkdtempSync(join(tmpdir(), 'rv-project-alias-'));
    try {
      const canonical = join(temp, 'canonical');
      mkdirSync(canonical);
      const alias = join(temp, 'alias');
      symlinkSync(canonical, alias, process.platform === 'win32' ? 'junction' : 'dir');
      const refuse = guard.createWriteRefusal([canonical]);
      expect(() => refuse(join(alias, 'new-folder', 'new.glb'))).toThrow(/canonical/);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });
});
