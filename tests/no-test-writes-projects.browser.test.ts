import { expect, it } from 'vitest';
import { commands } from 'vitest/browser';

declare module 'vitest/browser' {
  interface BrowserCommands {
    projectWriteGuardProbe(): Promise<{ hasPrivate: boolean; refusal?: string; temporaryCopy?: string }>;
  }
}

it('refuses browser-command writes to canonical projects and permits a temporary copy', async () => {
  const result = await commands.projectWriteGuardProbe();
  if (!result.hasPrivate) return; // Community checkout has no Private project tree.
  expect(result.refusal).toContain('Tests must not write canonical Private projects/');
  expect(result.temporaryCopy).toBe('Temporary guard test copy');
});
