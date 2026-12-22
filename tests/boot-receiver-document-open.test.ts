// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installReceiverDocumentOpen } from '../src/boot/boot-start-model';
import { runDocumentOpen } from '../src/core/engine/rv-document-open';
import { setAppConfig } from '../src/core/rv-app-config';
import { receiverLoadFixture } from './helpers/receiver-lock-fixture';

beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['share.modeLock']));
afterEach(() => { vi.unstubAllGlobals(); setAppConfig({}); localStorage.removeItem('rv-active-mode'); });

it.each([undefined, 'https://deployment.example.test/customer/'])(
  'the installed sceneStore.openDocument wrapper carries delivery origin through nested loads: %s', async projectUrl => {
    const h = receiverLoadFixture();
    h.result.root.userData.realvirtual = { SceneSettings: { ShareLockMode: 'commissioning' } };
    const config = { hostedDeploy: true, ...(projectUrl ? { projectUrl } : {}) };
    setAppConfig(config);
    type ProjectStorePort = ReturnType<NonNullable<Parameters<typeof installReceiverDocumentOpen>[3]>>;
    // Both manifests can say customer; their backend identity decides origin.
    const delivered = { kind: 'customer' } as unknown as ReturnType<ProjectStorePort['getRootBackend']>;
    const linked = { kind: 'customer' } as unknown as NonNullable<ReturnType<ProjectStorePort['getBackend']>>;
    let current: ReturnType<ProjectStorePort['getBackend']> = delivered;
    const projectStore: ProjectStorePort = {
      getBackend: () => current,
      getRootBackend: vi.fn(() => delivered),
      getRemoteBackend: vi.fn(() => delivered),
    };
    type SceneStorePort = Parameters<typeof installReceiverDocumentOpen>[0];
    const load = vi.fn<SceneStorePort['openDocument']>(async function (this: SceneStorePort, id, opts) {
      expect(this).toBe(sceneStore);
      expect(opts?.modeDecidedByCaller).toBe(true);
      expect(opts?.openContext?.receiver?.deliveredByDeployment).toBe(current === delivered && config.hostedDeploy);
      // The production scene/model load consumes the context supplied by the wrapper.
      await h.controller._loadModelTrusted(`${id}.glb`, { openContext: opts?.openContext });
    });
    const sceneStore: SceneStorePort = { openDocument: load };
    const completed = vi.fn();
    installReceiverDocumentOpen(sceneStore, (load, opts) => runDocumentOpen({
      context: opts?.openContext, begin: () => h.controller.beginDocumentOpen(),
      current: () => h.controller.documentOpenId, load, complete: completed,
    }), config, () => projectStore, 'https://deployment.example.test/viewer/');

    await sceneStore.openDocument('delivered', { modeDecidedByCaller: true });
    expect([h.modes.activeMode, h.modes.lockSource]).toEqual(['commissioning', 'model']);
    current = linked;
    await sceneStore.openDocument('linked-customer', { modeDecidedByCaller: true });
    expect(h.modes.lockedMode).toBeNull();
    current = delivered;
    config.hostedDeploy = false; setAppConfig(config);
    await sceneStore.openDocument('deep-link-without-hosted', { modeDecidedByCaller: true });
    expect(h.modes.lockedMode).toBeNull();
    expect(completed).toHaveBeenCalledTimes(3);
    expect(load).toHaveBeenCalledTimes(3);
    if (projectUrl) expect(projectStore.getRemoteBackend).toHaveBeenCalledWith(projectUrl);
    else expect(projectStore.getRootBackend).toHaveBeenCalledTimes(3);
  },
);
