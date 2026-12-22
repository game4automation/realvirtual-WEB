// SPDX-License-Identifier: AGPL-3.0-only
import { test, expect } from 'playwright/test';
import { newProject } from '../src/core/project/rv-project-types';
test('planner entry creates once and reload restores the same browser document', async ({ page }) => {
  const hosted = newProject('Hosted fixture');
  hosted.id = 'hosted-fixture';
  hosted.documents = [{ id: 'hosted-start', path: 'start.glb', name: 'Start' }];
  hosted.settings = { start: { document: 'hosted-start', mode: 'hmi' } };
  const library = newProject('Fixture library');
  library.id = 'prj_realvirtual_hosted_library';
  library.documents = [{ id: 'Part_A', path: 'part.glb', name: 'Fixture part', collections: ['Robots'] }];
  await page.route('**/settings.json', async route => {
    const response = await route.fetch();
    await route.fulfill({ json: { ...await response.json(), kind: 'demo', projectUrl: 'p/', hostedDeploy: true } });
  });
  await page.route('**/p/project.json', route => route.fulfill({ json: hosted }));
  await page.route('https://library.realvirtual.io/index.json', route => route.fulfill({ json: {
    schemaVersion: 1, updatedAt: '2026-11-10', libraries: [{ slug: 'realvirtual', projectId: library.id, name: library.name, updatedAt: '2026-11-10', documents: library.documents }],
  } }));
  await page.route('https://library.realvirtual.io/realvirtual/project.json', route => route.fulfill({ json: library }));
  await page.goto('/?entry=planner&library=realvirtual&part=Part_A');
  const consent = page.getByRole('button', { name: /accept|agree|continue/i }).first();
  if (await consent.isVisible()) await consent.click();
  await expect(page).toHaveURL(/\?doc=[^&]+&mode=planner/, { timeout: 45000 });
  await expect(page.locator('[data-library-revealed="true"]')).toBeVisible();
  const url = page.url();
  const rows = await page.evaluate(() => JSON.parse(localStorage.getItem('rv-project/browser/workspace-default')!).documents);
  await page.reload();
  await expect(page).toHaveURL(url);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('rv-project/browser/workspace-default')!).documents)).toEqual(rows);
  await page.goto('/?entry=planner');
  await expect(page).toHaveURL(/\?doc=[^&]+&mode=planner/, { timeout: 45000 });
  expect(page.url()).not.toBe(url);
});
