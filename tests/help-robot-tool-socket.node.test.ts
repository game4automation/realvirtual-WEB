// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createPlannerCommandDescriptors } from '../src/plugins/layout-planner/planner-commands';
import { createIkCommandDescriptors } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';

const read = (file: string) => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const help = (topic: string) => read(`src/plugins/mcp-bridge/help/${topic}.md`);
const robot = help('robot').split('## Tool on a placed robot')[1]?.split('\n## ')[0] ?? '';
const layout = help('layout');
const sockets = layout.split('## Sockets')[1]?.split('\n## ')[0] ?? '';

it('keeps the socket examples on the registered commands and their argument schemas', () => {
  const descriptors = [...createPlannerCommandDescriptors(), ...createIkCommandDescriptors()];
  // The descriptor schemas list all names. These are the inputs for the explicit socket route.
  const keys: Record<string, string[]> = {
    'layout.snapAttach': ['targetId', 'socketAddress', 'catalogId'],
    'layout.socketReplace': ['socketAddress', 'catalogId'],
    'layout.detach': ['targetId', 'socketAddress'],
    'ik.robot.state': ['path'],
  };
  const calls = (section: string) => [...section.matchAll(/web_(execute|query)\("([^"]+)", (\{[^}]*\})\)/g)]
    .map(([, door, id, json]) => {
      const descriptor = descriptors.find(d => d.id === id)!;
      expect(descriptor, id).toBeDefined();
      expect(descriptor.readOnly).toBe(door === 'query');
      const args = JSON.parse(json);
      for (const param of descriptor.mcp?.params ?? []) {
        if (param.required) expect(args).toHaveProperty(param.name);
      }
      expect(Object.keys(args).sort()).toEqual([...keys[id]].sort());
      for (const key of keys[id]) {
        expect(descriptor.argsSchema).toHaveProperty(key, 'string');
        expect(args[key]).toEqual(expect.stringMatching(/\S/));
      }
      return { id, args };
    });
  const steps = calls(robot);
  expect(steps.map(step => step.id)).toEqual([
    'layout.snapAttach', 'ik.robot.state', 'layout.socketReplace', 'ik.robot.state', 'layout.detach', 'ik.robot.state',
  ]);
  expect(calls(sockets)).toEqual([steps[0], steps[2], steps[4]]);
  expect(steps[0].args.catalogId).not.toBe(steps[2].args.catalogId);
  expect(steps[4].args.targetId).toBe(steps[0].args.targetId);
  expect(steps[3]).toEqual(steps[1]);
  expect(steps[5]).toEqual(steps[1]);
  const socket = steps[0].args.socketAddress;
  const answers = [...robot.matchAll(/^\/\/ (\{.*\})\r?$/gm)].map(([, json]) => JSON.parse(json));
  expect(answers).toHaveLength(6);
  steps.forEach(({ id, args }, i) => {
    expect(answers[i]).toMatchObject({ ok: true, command: id, status: 'ok', recorded: false });
    if (id === 'ik.robot.state') {
      expect(answers[i].value).toMatchObject(i === 5
        ? { tcpSource: 'tcp', toolAddress: null } : { tcpSource: 'tool', toolAddress: socket });
    } else {
      expect(args.socketAddress).toBe(socket);
      expect(answers[i].value).toMatchObject({ socketAddress: socket, assetId: args.catalogId ?? null });
    }
  });
  expect(answers[0].value).toMatchObject({ ownSnapName: expect.any(String), matchingCounterSnaps: 1 });
  expect(layout).toMatch(/^6\. `layout\.snapAttach` \(targetId, catalogId, targetSnapName\)/m);
  for (const section of [robot, sockets]) expect(section).toContain('`Kinematic.Parent` has no effect across placements');
});

it('describes the Kinematic.Parent placement boundary in the schema split and the specification', () => {
  const descriptions = JSON.parse(read('schema/v1/rv-odt.descriptions.json'));
  const parent = descriptions['$defs/Kinematic/properties/Parent'];
  const section = read('schema/v1/specification.md').split('#### 7d.2 Kinematic')[1]?.split('\n#### ')[0] ?? '';
  for (const description of [parent, section]) {
    expect(description).toContain('StoredPathValue');
    expect(description).toContain('idVersion');
    expect(description).toContain('unresolvedPath');
    expect(description).toMatch(/no effect across placements/i);
  }
  expect(section).toMatch(/^\| `Parent` \| string \| "" \| .*no effect across placements/im);
});

it('records the stable socket.replace gate and its approved transition from beta', () => {
  const { gates, transitions } = JSON.parse(read('release-gates.json'));
  const id = 'socket.replace';
  expect(gates[id]).toMatchObject({ stage: 'stable', since: '2026-12-16', approvedBy: 'thomas' });
  expect(gates[id].docs).toContain('robotics/robot-tool-change.md');
  expect(transitions).toContainEqual(expect.objectContaining({
    id, from: 'beta', to: 'stable', date: '2026-12-16', approvedBy: 'thomas',
  }));
});
