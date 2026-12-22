// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import inventory from './fixtures/inspector-editor-inventory.json';
import {
  classifyInspectorEditors, inspectorInventoryDrift,
  type InspectorEditorComponent, type InspectorEditorEvidence, type InspectorEditorInventory, type InspectorEditorRegistration,
} from '../src/core/hmi/inspector-editor-classifier';
import { inspectorDiscovery, inspectorDiscoveryProblems, inspectorExclusions, inspectorSpots, loadInspectorRegistry, reviewProblems, withoutLineNumbers } from './helpers/inspector-editor-coverage';

const AUTO_REVIEW_CEILINGS: Array<[number, number]> = [[2,179],[7,12],[9,0],[10,10]]; // Frozen R4 baseline; plan-2429 Runtime is command-authored and excluded; generic routes are guarded in Browser. Plan-2477: explicitly approved LoadStack.Colors review (+1 for rules 2/7); approved path editors add exactly +3 for rule 2; main adds +2 for the Sign editors; plan-2522 adds the four reviewed collision fields (+4), approved by Thomas 2026-11-27; plan-2461 adds the three reviewed robot tool-change reference fields IKTarget.ToolSeat/IKTarget.ExpectedTool/ToolSeat.Robot (rule 2 -> 170 and rule 10 -> 10, the measured counts), approved by Thomas 2026-11-28; plan-2404 adds the requested HomeJoints numeric tuple renderer (+1 for rule 2); plan-2561 adds the reviewed IKPath.WorkObjectHomePos/WorkObjectHomeRot vector editors (+2 for rule 2 -> 173), approved by Thomas 2026-12-01.; plan-2563 adds the five SceneSettings mirror/sharing editors (rule 2 +5, rule 7 8 -> 12), approved by Thomas 2026-12-01, follow-up plan-2577 removes ShareLockMode again
// Frozen R4 baseline plus the seven explicitly reviewed plan-2397 external-axis fields
// below (seven rule-2 entries, one rule-10 entry). Generic routes remain guarded in Browser.
const AUTO_REVIEW_RULES: Record<string, readonly number[]> = {
  "AASLink.AASId": [2],
  "AssetSocket.Accepts": [2],
  "BarcodeReader.Field": [2],
  "BarcodeReader.Sensor": [2,10],
  "BlockageBudget.Exempt": [2],
  "BlockageBudget.ExpectedWaits": [2],
  "BlockageBudget.ExpectFlow": [2],
  "BlockageBudget.MaxIdleSec": [2],
  "BlockageBudget.MaxWaitSec": [2],
  "BlockageBudget.Scope": [2],
  "BlockageBudget.Severity": [2],
  "BlockageBudget.WarmupSec": [2],
  "BoxCollider.center": [2],
  "BoxCollider.isTrigger": [2],
  "BoxCollider.size": [2],
  // plan-2406 Phase 3C: the registered Takeover presentation (standard EnumEditor from the schema enum + the
  // transition hint); fits the existing rule-2 ceiling (no ceiling change).
  "ConnectionMode.Takeover": [2],
  // plan-2522 gate inventory: schema EnumEditor for values, absent and null;
  // provider/tier/read-only gates affect editability, never the editor kind.
  "CollisionRole.Override": [2],
  "CollisionShapeSet.Shapes": [2,7],
  "CustomRuntimeInstruction.ErrorColor": [2],
  "CustomRuntimeInstruction.steps": [2],
  "CustomRuntimeInstruction.UseCustomErrorColor": [2],
  // Schema-targeted LazyReferencePickerRow keeps an empty RobotIK reference pickable;
  // its lazy custom wrapper requires review of absent/null routing and picker target.
  "ExternalAxis.Robot": [2,10],
  "Fmu.FmuEmbed": [2],
  "Fmu.FmuVariables": [2,7],
  "IKPath.Path": [2,10],
  "IKPath.RobotIK": [2,10],
  "IKPath.StartNextPath": [2],
  "IKPath.WorkObjectHomePos": [2], // plan-2561: work-object home position editor; ceiling +1, approved by Thomas 2026-12-01
  "IKPath.WorkObjectHomeRot": [2], // plan-2561: work-object home rotation editor; ceiling +1, approved by Thomas 2026-12-01
  "IKTarget.AxisPos": [2],
  // EnumEditor uses canonical schema choices/default; changing mode only calls onEdit.
  "IKTarget.ExternalAxisMode": [2],
  // Fixed: shared FieldRow/NumberEditor with drive-range intersection; Auto: solved
  // readout with no edit/reset. Both routes need review beyond static dispatch evidence.
  "IKTarget.ExternalAxisPos": [2],
  "IKTarget.gripTarget": [2],
  // plan-2461, approved by Thomas 2026-11-28: registered ReferenceField wrapping
  // RobotReferenceField via LazyReferencePickerRow; absent/null routing and picker target need review.
  "IKTarget.ExpectedTool": [2,10],
  "IKTarget.ToolSeat": [2,10],
  "Lamp.OnColor": [2],
  "LoadStack.Colors": [2,7],
  "LoadStack.CountPath": [2],
  "LoadStack.ItemsPath": [2],
  "LoadStack.KeyPath": [2],
  "LocomotionPolicy.Axes": [2,10],
  "LocomotionPolicy.Decimation": [2],
  // Main merge: these three fields now register MUDataJsonField; custom composition requires review.
  "MUData.Data": [2],
  "MUData.LabelPaths": [2],
  "MUData.Fields": [2,7],
  "MUDataWriter.Constant": [2],
  "MUDataWriter.Field": [2],
  "MUDataWriter.Sensor": [2,10],
  "NodeKnowledge.Note": [2],
  "PalletYard.AgvDowntimeStochastic": [2],
  "PalletYard.AgvMtbf": [2],
  "PalletYard.AgvMttr": [2],
  "PalletYard.BatteryTarget": [2],
  "PalletYard.BatteryThreshold": [2],
  "PalletYard.ShippingDurationSec": [2],
  "PalletYard.ShippingEverySec": [2],
  "PalletYard.Size": [2],
  "PalletYard.SlotsPerModule": [2],
  "PalletYard.StationActive": [2],
  "PalletYard.StationActive.A1": [2],
  "PalletYard.StationActive.A10": [2],
  "PalletYard.StationActive.A11": [2],
  "PalletYard.StationActive.A12": [2],
  "PalletYard.StationActive.A13": [2],
  "PalletYard.StationActive.A14": [2],
  "PalletYard.StationActive.A15": [2],
  "PalletYard.StationActive.A16": [2],
  "PalletYard.StationActive.A2": [2],
  "PalletYard.StationActive.A3": [2],
  "PalletYard.StationActive.A4": [2],
  "PalletYard.StationActive.A5": [2],
  "PalletYard.StationActive.A6": [2],
  "PalletYard.StationActive.A7": [2],
  "PalletYard.StationActive.A8": [2],
  "PalletYard.StationActive.A9": [2],
  "PalletYard.StationActive.V1": [2],
  "PalletYard.StationActive.V10": [2],
  "PalletYard.StationActive.V11": [2],
  "PalletYard.StationActive.V12": [2],
  "PalletYard.StationActive.V13": [2],
  "PalletYard.StationActive.V14": [2],
  "PalletYard.StationActive.V15": [2],
  "PalletYard.StationActive.V16": [2],
  "PalletYard.StationActive.V2": [2],
  "PalletYard.StationActive.V3": [2],
  "PalletYard.StationActive.V4": [2],
  "PalletYard.StationActive.V5": [2],
  "PalletYard.StationActive.V6": [2],
  "PalletYard.StationActive.V7": [2],
  "PalletYard.StationActive.V8": [2],
  "PalletYard.StationActive.V9": [2],
  "PalletYard.StationRatePerHour": [2],
  "PalletYard.StationRatePerHour.A1": [2],
  "PalletYard.StationRatePerHour.A10": [2],
  "PalletYard.StationRatePerHour.A11": [2],
  "PalletYard.StationRatePerHour.A12": [2],
  "PalletYard.StationRatePerHour.A13": [2],
  "PalletYard.StationRatePerHour.A14": [2],
  "PalletYard.StationRatePerHour.A15": [2],
  "PalletYard.StationRatePerHour.A16": [2],
  "PalletYard.StationRatePerHour.A2": [2],
  "PalletYard.StationRatePerHour.A3": [2],
  "PalletYard.StationRatePerHour.A4": [2],
  "PalletYard.StationRatePerHour.A5": [2],
  "PalletYard.StationRatePerHour.A6": [2],
  "PalletYard.StationRatePerHour.A7": [2],
  "PalletYard.StationRatePerHour.A8": [2],
  "PalletYard.StationRatePerHour.A9": [2],
  "PalletYard.VehicleCount": [2],
  "ParametricComponent.Values": [2],
  "Path.type": [2],
  "PLCInputBool.Generated": [2],
  "PLCInputFloat.Generated": [2],
  "PLCInputInt.Generated": [2],
  "PLCInputText.Generated": [2],
  "PLCOutputBool.Generated": [2],
  "PLCOutputFloat.Generated": [2],
  "PLCOutputInt.Generated": [2],
  "PLCOutputText.Generated": [2],
  "Primitive.Axis": [2],
  "Primitive.Diameter": [2],
  "Primitive.Height": [2],
  "Primitive.Length": [2],
  "Primitive.Pivot": [2],
  "Primitive.Segments": [2],
  "Primitive.Shape": [2],
  "Primitive.Snaps": [2],
  "Primitive.SnapTypeId": [2],
  "Primitive.TopDiameter": [2],
  "Primitive.WallThickness": [2],
  "Primitive.Width": [2],
  "RibbonPath.Rollers": [2,10],
  "RobotIK.Axis": [2],
  // NumberEditor takes the schema default and minimum 0 for the dimensionless
  // joint-limit reserve weight; the custom lazy wrapper remains review evidence.
  "RobotIK.ExternalAxisJointReserveWeight": [2],
  // NumberEditor takes the non-negative schema bound and 1/m display unit for
  // preferred-offset cost; absent/null values must retain this numeric route.
  "RobotIK.ExternalAxisOffsetWeight": [2],
  // Preferred offset is signed: NumberEditor takes the mm unit and no lower
  // bound from the schema, unlike the three cost weights.
  "RobotIK.ExternalAxisPreferredOffset": [2],
  // Travel cost uses the schema default, minimum 0 and 1/m unit in NumberEditor;
  // link-dependent visibility must not change its declared numeric editor kind.
  "RobotIK.ExternalAxisTravelWeight": [2],
  // plan-2404: shared numeric tuple with per-axis units, an explicit empty state,
  // preserved mismatched values and a command-backed capture action need review.
  "RobotIK.HomeJoints": [2],
  "RobotIK.TCP": [2],
  "RobotIK.ToolOffset": [2],
  "RobotIK.a1": [2],
  "RobotIK.a2": [2],
  "RobotIK.b": [2],
  "RobotIK.c1": [2],
  "RobotIK.c2": [2],
  "RobotIK.c3": [2],
  "RobotIK.c4": [2],
  "RuntimeMetadata.content": [2],
  "SceneButtonMoveable.activeMaterial": [2],
  "SceneButtonMoveable.baseMaterial": [2],
  "SceneButtonMoveable.currentOffset": [2],
  "SceneButtonMoveable.renderer": [2],
  "SceneSettings.fixedTimeStepHz": [2],
  // plan-2563: the SceneSettings Start* list fields reuse the approved WebStartLayout StartLayoutField
  // (mirror fields); ShareLockMode is a standard EnumEditor with readable labels until plan-2577.
  "SceneSettings.ShareLockMode": [2],
  "SceneSettings.StartAutoFilters": [2,7],
  "SceneSettings.StartGroups": [2,7],
  "SceneSettings.StartOverlays": [2,7],
  "SceneSettings.StartPanels": [2,7],
  // plan-2522 gate inventory: canonical EnumEditor choices and NumberEditor
  // schema defaults/positive bounds/units keep absent/null on the same route.
  "SceneSettings.collisionPairs": [2],
  "SceneSettings.collisionStartToleranceDeg": [2],
  "SceneSettings.collisionStartToleranceMm": [2],
  "Sensor.AdditionalRayCastLayers": [2],
  "Sensor.Mode": [2],
  "Sign.SignName": [2], // plan-2480 2.4 / R1-12: the one custom renderer of Sign (preview + "Choose sign..."); ceiling +1, approved 2026-11-19
  // plan-2709: schema-bounded shared text-list editor; absent/null stays a list, writes through onEdit.
  "Showcase.TryThis": [2],
  "Sign.SizeMm": [2], // plan-2480: the standard NumberEditor with liveCommit off (Primitive precedent) - a live commit re-mounts the row and loses keystrokes; ceiling +1, approved 2026-11-19
  "Sound.CoastDown": [2],
  "Sound.Variant": [2],
  "Sound.Volume": [2],
  "Source.Spawn": [2],
  "Source.SpawnDistance": [2],
  "Source.SpawnInterval": [2],
  // plan-2461, approved by Thomas 2026-11-28: registered ReferenceField wrapping
  // RobotReferenceField via LazyReferencePickerRow; absent/null routing and picker target need review.
  "ToolSeat.Robot": [2,10],
  "TransferStation.DockPort": [2],
  "TransportSurface.ScrollMaterialName": [2],
  "WebLabel.Text": [2],
  "WebOperatorPanel.Config": [2],
  "WebPhysicsZone.LimitToLayers": [2],
  "WebPhysicsZone.StaticColliders": [2],
  "WebPhysicsZone2D.Guides": [2],
  "WebSoundEvent.Edge": [2],
  "WebSoundEvent.MinInterval": [2],
  "WebSoundEvent.Render": [2],
  "WebSoundEvent.Sound": [2],
  "WebSoundEvent.Volume": [2],
  "WebStartLayout.AutoFilters": [2,7],
  "WebStartLayout.Groups": [2,7],
  "WebStartLayout.Overlays": [2,7],
  "WebStartLayout.Panels": [2,7],
  "WebVisibility.ErrorColor": [2],
};
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('inspector editor inventory â€” Community (plan-2446 Phase 0)', () => {
  // The scan is synchronous and CPU-bound. It took 34 s isolated on razor and over 60 s
  // under full-suite load on the 6-thread desktopmsi (17.12.2026).
  const SCAN_TIMEOUT_MS = 180_000;
  const writeInventory = process.env.RV_INSPECTOR_INVENTORY_WRITE === '1';
  let components: InspectorEditorComponent[];
  let findings: InspectorEditorInventory;
  let spots: ReturnType<typeof inspectorSpots>;
  let injected: InspectorEditorComponent[];
  let fixture: string;
  beforeAll(() => {
    // No private import, alias, glob or filesystem probe. Scan the public tree once.
    // This public seam is called only by the Private robot-tool-tcp feature.
    // The loader rejects this declaration if any Community source references it.
    components = loadInspectorRegistry(ROOT, ROOT, { inactiveRegistrars: ['registerRobotToolSocketInspector'] });
    findings = classifyInspectorEditors(components);
    spots = inspectorSpots(ROOT);
    if (writeInventory) {
      const pointEditorFile = 'src/core/hmi/rv-ik-path-field-renderer.body.tsx';
      const pointEditorLines = readFileSync(resolve(ROOT, pointEditorFile), 'utf8').split(/\r?\n/);
      const editLine = pointEditorLines.findIndex(line => line.includes('const executeEdit = async'));
      expect(editLine, 'IKPath.Path command dispatcher anchor').toBeGreaterThanOrEqual(0);
      inventory.curatedReview['IKPath.Path'].location = `${pointEditorFile}:${editLine + 1}`;

      // Explicit rebaseline only: curated findings remain manually maintained.
      expect(inspectorDiscoveryProblems(components)).toEqual([]);
      const predicate = Object.fromEntries(Object.entries(findings).filter(([, entry]) => entry.kind === 'predicate'));
      const review = Object.fromEntries(Object.entries(findings).filter(([, entry]) => entry.kind === 'review'));
      const counts = Object.fromEntries([1, 2, 3, 7, 9, 10, 12].map(rule => [rule, {
        predicate: Object.values(predicate).filter(entry => entry.rules.includes(rule)).length,
        review: new Set([...Object.entries(review), ...Object.entries(inventory.curatedReview)]
          .filter(([, entry]) => entry.rules.includes(rule)).map(([key]) => key)).size,
      }]));
      expect(reviewProblems(ROOT, review, ROOT)).toEqual([]);
      Object.assign(inventory, {
        plan: '2446 Phase 0 R4 (absorbs plan-2294)',
        coverage: { componentTypes: components.length,
          fields: components.reduce((sum, component) => sum + Object.keys(component.schema).length, 0),
          rawFields: components.reduce((sum, component) => sum + Object.keys(component.rawFields ?? {}).length, 0) },
        counts, discovery: inspectorDiscovery(components), exclusions: inspectorExclusions(components), predicate, review, ...spots
      });
      // One record per line keeps the inventory diff reviewable.
      const json = '{\n' + Object.entries(inventory).map(([key, value]) =>
        '  ' + JSON.stringify(key) + ': ' + (value && typeof value === 'object' && !Array.isArray(value)
          ? '{\n' + Object.entries(value).map(([name, entry]) => '    ' + JSON.stringify(name) + ': ' + JSON.stringify(entry)).join(',\n') + '\n  }'
          : Array.isArray(value) ? '[\n' + value.map(entry => '    ' + JSON.stringify(entry)).join(',\n') + '\n  ]'
          : JSON.stringify(value))).join(',\n') + '\n}\n';
      writeFileSync(resolve(ROOT, 'tests/fixtures/inspector-editor-inventory.json'), json);
    }

    fixture = mkdtempSync(resolve(tmpdir(), 'rv-inspector-registry-'));
    mkdirSync(resolve(fixture, 'src/features'), { recursive: true });
    writeFileSync(resolve(fixture, 'src/features/fixture.body.tsx'), `
      import { MUDataStructListRenderer as MUData } from '@rv/core/hmi/rv-struct-list-field-renderer';
      import { ReferencePickerRow } from '@rv/core/hmi/ReferencePickerRow';
      const TYPE = 'InjectedLazy';
      class Model { static schema = {
        EmptyNumber: { type: 'number' }, MissingVector: { type: 'vector3' },
        DefaultVector: { type: 'vector3', default: { x: 400, y: 300, z: 250 } },
        Items: { type: 'json' }, Slot: { type: 'componentRef', signal: 'PLCOutputBool' },
        Targets: { type: 'componentRefArray', refTarget: 'node' },
        Target: { type: 'componentRef', refSignalTypes: ['PLCOutputFloat'] },
        DeclaredText: { type: 'string', default: '' }, WrongText: { type: 'string', default: '' }, LyingText: { type: 'string', default: '' },
      }; }
      function BadNumber({ value }) { return value == null ? <StringEditor /> : <NumberEditor />; }
      function DeadStruct() { return false && <MUData />; }
      function EmptySlot() { return renderRows([], slotModel.renderRow); }
      function WrongPicker() { return <ReferencePickerRow target={{ kind: 'node' }} array={false} />; }
      import { StringEditor, NumberEditor, EnumEditor } from './rv-field-editors';
      function NumberWrapper() { return <NumberEditor />; }
      function LyingWrapper() { return <EnumEditor />; }
      function TextWrapper() { return <StringEditor value="" />; }
      export function activate() {
        registerComponent({ type: TYPE, schema: Model.schema, create: () => null });
        fieldRendererRegistry.register({ componentType: TYPE, fieldName: 'EmptyNumber', component: BadNumber });
        fieldRendererRegistry.register({ componentType: TYPE, fieldName: 'Items', component: DeadStruct });
        fieldRendererRegistry.register({ componentType: TYPE, fieldName: 'Slot', component: EmptySlot });
        fieldRendererRegistry.register({ componentType: TYPE, fieldName: 'Targets', component: WrongPicker });
        fieldRendererRegistry.register({ componentType: TYPE, fieldName: 'Target', component: WrongPicker });
        fieldRendererRegistry.register({ componentType: TYPE, fieldName: 'DeclaredText', component: TextWrapper, standardEditor: 'string' });
        fieldRendererRegistry.register({ componentType: TYPE, fieldName: 'LyingText', component: LyingWrapper, standardEditor: 'string' });
        fieldRendererRegistry.register({ componentType: TYPE, fieldName: 'WrongText', component: NumberWrapper, standardEditor: 'number' });
      }
    `);
    // Synthetic registrations are discovered once too; production files stay untouched.
    injected = loadInspectorRegistry(fixture, ROOT);
  }, SCAN_TIMEOUT_MS);
  afterAll(() => { if (fixture) rmSync(fixture, { recursive: true, force: true }); });

  it('matches every discovered field, renderer and consumed raw field individually', () => {
    expect(inspectorDiscoveryProblems(components)).toEqual([]);
    expect(withoutLineNumbers(inspectorDiscovery(components))).toEqual(withoutLineNumbers(inventory.discovery));
    expect(withoutLineNumbers(inspectorExclusions(components))).toEqual(withoutLineNumbers(inventory.exclusions));
    for (const key of ['MUData.Fields', 'CollisionShapeSet.Shapes', 'WebStartLayout.Panels',
      'ParametricComponent.Params', 'ParametricComponent.Values', 'RobotIK.Axis']) {
      const dot = key.indexOf('.'), type = key.slice(0, dot), field = key.slice(dot + 1);
      const component = components.find(component => component.componentType === type);
      expect(component?.schema[field] ?? component?.rawFields?.[field], key).toBeDefined();
    }
    const parametric = components.find(component => component.componentType === 'ParametricComponent');
    expect(parametric?.excludedFields?.Params?.reason).toContain('Blueprint definition command');
    expect(parametric?.excludedFields?.Runtime?.reason).toContain('definition/field commands only');
    expect(parametric?.registeredFields).not.toContain('Runtime');
    expect(parametric?.registeredFields).toContain('Values');
    expect(findings['ParametricComponent.Values']?.kind).toBe('review');
    expect(findings['RobotIK.Axis']).toBeUndefined();
    const robot = components.find(component => component.componentType === 'RobotIK')!;
    expect(robot.schema.ToolSocket).toMatchObject({ type: 'componentRef', refType: 'AssetSocket' });
    expect(robot.registeredFields).not.toContain('ToolSocket');
    // Community uses the generic picker in the asset editor and ReferenceDisplay
    // outside it. The inactive feature registrar supplies no full-row renderer.
    expect(robot.fields.ToolSocket).toEqual({
      editor: 'reference-picker', absentEditor: 'reference-picker', nullEditor: 'reference-picker',
      structArray: false, registration: undefined,
      standardRoute: { kind: 'picker', target: { kind: 'component', componentType: 'AssetSocket' }, array: false },
      declaredTarget: { kind: 'component', componentType: 'AssetSocket' },
      location: robot.fields.ToolSocket!.location,
    });
    expect(findings['RobotIK.ToolSocket']).toBeUndefined();
  });

  it('discovers Global on all PLC signals with the BooleanEditor route', () => {
    const signals = components.filter(component => /^PLC(Input|Output)(Bool|Float|Int|Text)$/.test(component.componentType));
    expect(signals).toHaveLength(8);
    for (const component of signals) {
      expect(component.schema.Global).toMatchObject({ type: 'boolean', default: false });
      expect(component.fields.Global).toMatchObject({ editor: 'boolean', absentEditor: 'boolean', nullEditor: 'boolean' });
      expect(component.consumedFields).toContain('Global');
      expect(findings[`${component.componentType}.Global`]).toBeUndefined();
    }
  });

  it('requires an inactive registrar to exist and have no source references', { timeout: SCAN_TIMEOUT_MS }, () => {
    const root = resolve(fixture, 'inactive-registrar');
    mkdirSync(resolve(root, 'src'), { recursive: true });
    const file = resolve(root, 'src/optional.ts');
    const declaration = `
      registerComponent({ type: 'Optional', schema: { Target: { type: 'componentRef' } }, create: () => null });
      export function registerOptional() {
        fieldRendererRegistry.register({ componentType: 'Optional', fieldName: 'Target', component: OptionalPicker });
      }
    `;
    writeFileSync(file, declaration);
    const options = { inactiveRegistrars: ['registerOptional'] };
    expect(loadInspectorRegistry(root, ROOT, options).find(component => component.componentType === 'Optional')?.registeredFields).toEqual([]);
    expect(loadInspectorRegistry(root, ROOT).find(component => component.componentType === 'Optional')?.registeredFields).toEqual(['Target']);
    expect(() => loadInspectorRegistry(root, ROOT, { inactiveRegistrars: ['missingRegistrar'] })).toThrow('Inactive registrar not discovered');
    writeFileSync(file, declaration + '\nregisterOptional();\n');
    expect(() => loadInspectorRegistry(root, ROOT, options)).toThrow('Inactive registrar registerOptional is referenced');
  });

  it('has exactly the frozen predicates and discovered reviews', () => {
    expect(inspectorInventoryDrift(findings, { ...inventory.predicate, ...inventory.review } as InspectorEditorInventory)).toEqual([]);
    expect(reviewProblems(ROOT, inventory.review as InspectorEditorInventory)).toEqual([]);
    // New baseline after the explicitly authorized Phase 0 correction. Changes
    // beyond these per-rule ceilings need a new review decision.
    if (writeInventory) return; // Growth is reviewed before updating the frozen approvals.
    for (const [key, finding] of Object.entries(inventory.review)) {
      expect(finding.rules.filter(rule => !AUTO_REVIEW_RULES[key]?.includes(rule)), key).toEqual([]);
    }
    for (const [rule, ceiling] of AUTO_REVIEW_CEILINGS) {
      expect(Object.values(inventory.review).filter(entry => entry.rules.includes(rule)).length).toBeLessThanOrEqual(ceiling);
    }
  });

  it('discovers all eight deferred IntegratedReference fields as display-only archive data', () => {
    // Reviewed for inspector-editors 8 (plan-2492): archive of the integrated
    // reference, written only by integration; the inspector is display-only.
    // The dedicated archive presentation follows in Phase 3. This inventory uses
    // schema.readonly for display-only fields, not a deviation/review exception.
    const archive = components.find(component => component.componentType === 'IntegratedReference');
    expect(archive).toBeDefined();
    const fields = ['Binding', 'SourceSha256', 'PayloadSha256', 'IntegratedAt',
      'Recursive', 'IdRule', 'RootMerges', 'Baseline'];
    expect(Object.keys(archive!.schema).sort()).toEqual([...fields].sort());
    expect(archive!.registeredFields).toEqual([]);
    expect(archive!.consumedFields).toEqual([]);
    for (const field of fields) {
      expect(archive!.schema[field].readonly, field).toBe(true);
      expect(archive!.schema[field].signal, field).toBeUndefined();
      expect(archive!.fields[field].registration, field).toBeUndefined();
      expect(archive!.excludedFields?.[field], field).toBeUndefined();
      expect(findings[`IntegratedReference.${field}`], field).toBeUndefined();
    }
  });

  it('keeps the curated review list from growing and checks its cited source lines', () => {
    // Manual review ceiling: additions require a contract/plan decision. Removing
    // a fixed exception is allowed; metadata cannot prove these React behaviours.
    const allowed = new Set([
      'Sound.Volume', 'WebLabel.Text', 'TransferStation.DockPort', 'BlockageBudget.ExpectedWaits',
      'BlockageBudget.MaxWaitSec', 'LayoutObject.Locked', 'Splat.CropMinX', 'Group.GroupName',
      'WebLabel.TextColor', 'WebOperatorPanel.Config', 'BoxCollider.size', 'Sensor.AdditionalRayCastLayers',
      'IKPath.Path', 'RibbonPath.Rollers',
    ]);
    expect(Object.keys(inventory.curatedReview).filter(key => !allowed.has(key))).toEqual([]);
    for (const [rule, ceiling] of [[1, 4], [3, 3], [12, 9]]) {
      expect(Object.values(inventory.curatedReview).filter(entry => entry.rules.includes(rule!)).length).toBeLessThanOrEqual(ceiling!);
    }
    expect(reviewProblems(ROOT, inventory.curatedReview as InspectorEditorInventory)).toEqual([]);
  });

  it('keeps a reproducible occurrence list without changing lint selectors', { timeout: SCAN_TIMEOUT_MS }, () => {
    // Compare by kind, file and source text: line numbers shift with every unrelated edit above a spot.
    const byFile = (list: Array<{ kind: string; location: string; source: string }>) =>
      list.map(({ location, ...spot }) => ({ ...spot, file: location.replace(/:\d+$/, '') }));
    expect(spots.monospaceLiteralsInSrc).toBe(inventory.monospaceLiteralsInSrc);
    expect(byFile(spots.spots)).toEqual(byFile(inventory.spots));
  });

  it('discovers inline schemas inside lazy activation functions', () => {
    expect(injected.map(component => component.componentType)).toEqual(['InjectedLazy']);
    expect(injected[0]?.schema.EmptyNumber?.type).toBe('number');
    expect(classifyInspectorEditors(injected)['InjectedLazy.MissingVector']?.rules).toContain(2);
  });

  it('rule 2: a declared Vector3 default keeps the real selector stable for absent and null values', () => {
    const component = injected[0]!;
    expect(component.fields.DefaultVector).toMatchObject({ editor: 'vector3', absentEditor: 'vector3', nullEditor: 'vector3' });
    const findings = classifyInspectorEditors(injected);
    expect(findings['InjectedLazy.DefaultVector']).toBeUndefined();
    expect(findings['InjectedLazy.MissingVector']?.rules).toContain(2);
  });

  it('never accepts source symbols in custom renderers as positive standard proof', () => {
    const component = injected[0]!;
    // This component has no ODT definition; struct semantics are an injected
    // descriptor fact, not guessed from the renderer's JSX.
    const findings = classifyInspectorEditors([{ ...component, fields: { ...component.fields,
      Items: { ...component.fields.Items!, structArray: true } } }]);
    for (const [field, rules] of [['EmptyNumber', [2]], ['Items', [2, 7]], ['Slot', [2, 9]], ['Targets', [2, 10]], ['Target', [2, 10]]] as const) {
      expect(findings[`InjectedLazy.${field}`]).toMatchObject({ kind: 'review', reason: 'custom renderer', rules: [...rules] });
      expect(findings[`InjectedLazy.${field}`]?.location).toMatch(/fixture.body.tsx:\d+$/);
    }
  });

  it('verifies the inventoried LibrarySelector editors from their implementations', () => {
    for (const [key, editor] of Object.entries(inventory.verifiedStandardEditors)) {
      const [type, field] = key.split('.');
      const component = components.find(component => component.componentType === type)!;
      expect(component.fields[field!]!.registration).toMatchObject({ kind: 'standard-editor', editor });
      expect(findings[key]).toBeUndefined();
    }
  });
  it('reads explicit standard-editor registration metadata and still rejects a schema mismatch', () => {
    const component = injected[0]!;
    expect(component.fields.DeclaredText?.registration).toMatchObject({ kind: 'standard-editor', editor: 'string' });
    const findings = classifyInspectorEditors(injected);
    expect(findings['InjectedLazy.DeclaredText']).toBeUndefined();
    expect(findings['InjectedLazy.WrongText']).toMatchObject({ kind: 'predicate', rules: [2] });
    expect(findings['InjectedLazy.LyingText']).toMatchObject({ kind: 'review', reason: 'custom renderer' });
  });

  it('reports a missing renderer field or raw field even if other fields keep totals unchanged', () => {
    const component = components.find(component => component.componentType === 'RobotIK')!;
    const { Axis: _axis, ...schemaWithoutAxis } = component.schema;
    expect(inspectorDiscoveryProblems([{ ...component, schema: schemaWithoutAxis }])).toContain(
      'Renderer or consumed raw field without discovered field: RobotIK.Axis');
    const rendered = components.find(component => component.componentType === 'ParametricComponent')!;
    const { Values: _values, ...schema } = rendered.schema;
    expect(inspectorDiscoveryProblems([{ ...rendered, schema }])).toContain(
      'Renderer or consumed raw field without discovered field: ParametricComponent.Values');
  });
});

describe('classifier counterprobes â€” injected fields', () => {
  const good: InspectorEditorEvidence = { editor: 'number', absentEditor: 'number', nullEditor: 'number' };
  const probe = (schema: InspectorEditorComponent['schema'], fields: InspectorEditorComponent['fields']) =>
    classifyInspectorEditors([{ componentType: 'Injected', schema, fields }]);

  it('rule 2: catches a value-dependent editor, including null and absent values', () => {
    expect(probe({ Number: { type: 'number' } }, { Number: good })).toEqual({});
    for (const mutation of [{ absentEditor: 'string' }, { nullEditor: 'string' }, { editor: 'string' }]) {
      expect(probe({ Number: { type: 'number' } }, { Number: { ...good, ...mutation } })['Injected.Number']?.rules).toEqual([2]);
    }
  });

  const location = 'src/fixture-renderer.tsx:1';
  const custom: InspectorEditorRegistration = { kind: 'custom', location };

  it('rule 2: custom null-dependent number renderers require review unless registered as standard wrappers', () => {
    const evidence = { ...good, editor: 'registered:BadNumber', nullEditor: 'string', registration: custom };
    expect(probe({ Number: { type: 'number' } }, { Number: evidence })['Injected.Number']).toMatchObject({
      kind: 'review', rules: [2], reason: 'custom renderer', location,
    });
    expect(probe({ Number: { type: 'number' } }, { Number: { ...good,
      registration: { kind: 'standard-editor', editor: 'number', location } } })).toEqual({});
  });

  it('rule 7: accepts only registered standard struct metadata, including the dead-JSX counterprobe', () => {
    const evidence = { ...good, editor: 'object', absentEditor: 'object', nullEditor: 'object', structArray: true };
    expect(probe({ Items: { type: 'json' } }, { Items: evidence })['Injected.Items']).toMatchObject({ kind: 'predicate', rules: [7] });
    expect(probe({ Items: { type: 'json' } }, { Items: { ...evidence, registration: custom } })['Injected.Items'])
      .toMatchObject({ kind: 'review', rules: [2, 7] });
    expect(probe({ Items: { type: 'json' } }, { Items: { ...evidence,
      registration: { kind: 'standard-struct', location } } })).toEqual({});
  });

  it('rule 9: accepts the guarded generic slot or matching standard registration', () => {
    const evidence = { ...good, editor: 'signal-slot', absentEditor: 'signal-slot', nullEditor: 'signal-slot' };
    const schema = { Signal: { type: 'componentRef' as const, signal: 'PLCOutputBool' as const } };
    expect(probe(schema, { Signal: evidence })['Injected.Signal']).toMatchObject({ kind: 'predicate', rules: [9] });
    expect(probe(schema, { Signal: { ...evidence, standardRoute: { kind: 'slot', signal: 'PLCOutputBool' } } })).toEqual({});
    expect(probe(schema, { Signal: { ...evidence, standardRoute: { kind: 'slot', signal: 'PLCInputFloat' } } })['Injected.Signal']?.rules).toContain(9);
    expect(probe(schema, { Signal: { ...evidence, standardRoute: { kind: 'slot', signal: 'PLCOutputBool' }, registration: custom } })['Injected.Signal'])
      .toMatchObject({ kind: 'review', reason: 'custom renderer', rules: [2, 9] });
    expect(probe(schema, { Signal: { ...evidence,
      registration: { kind: 'standard-slot', signal: 'PLCOutputBool', location } } })).toEqual({});
    expect(probe(schema, { Signal: { ...evidence,
      registration: { kind: 'standard-slot', signal: 'PLCInputFloat', location } } })['Injected.Signal']?.rules).toContain(9);
    expect(probe({ Signal: { ...schema.Signal, readonly: true } }, { Signal: evidence })['Injected.Signal']?.rules).toEqual([9]);
  });

  it('rule 10: verifies declared picker target AND list mode, even for empty references', () => {
    for (const type of ['componentRef', 'componentRefArray'] as const) {
      const evidence: InspectorEditorEvidence = { editor: 'reference-picker', absentEditor: 'reference-picker', nullEditor: 'reference-picker' };
      const schema = { Target: { type, refType: 'Drive' } };
      const registration: InspectorEditorRegistration = { kind: 'standard-picker', target: { kind: 'component', componentType: 'Drive' },
        array: type === 'componentRefArray', location };
      expect(probe(schema, { Target: evidence })['Injected.Target']).toMatchObject({ kind: 'predicate', rules: [10] });
      expect(probe(schema, { Target: { ...evidence, registration } })).toEqual({});
      const standardRoute = { kind: 'picker' as const, target: registration.target, array: registration.array };
      expect(probe(schema, { Target: { ...evidence, standardRoute } })).toEqual({});
      for (const mutation of [{ target: { kind: 'node' as const } }, { array: !registration.array },
        { target: { kind: 'component' as const, componentType: 'Sensor' } }]) {
        expect(probe(schema, { Target: { ...evidence, registration: { ...registration, ...mutation } } })['Injected.Target']?.rules).toContain(10);
        expect(probe(schema, { Target: { ...evidence, standardRoute: { ...standardRoute, ...mutation } } })['Injected.Target']?.rules).toContain(10);
      }
      expect(probe(schema, { Target: { ...evidence, registration: custom } })['Injected.Target'])
        .toMatchObject({ kind: 'review', rules: [2, 10] });
      expect(probe(schema, { Target: { ...evidence, standardRoute, registration: custom } })['Injected.Target'])
        .toMatchObject({ kind: 'review', reason: 'custom renderer', rules: [2, 10] });
    }
    const schema = { Signal: { type: 'componentRef' as const, refSignalTypes: ['PLCInputFloat', 'PLCOutputFloat'] } };
    const evidence: InspectorEditorEvidence = { editor: 'reference-picker', absentEditor: 'reference-picker', nullEditor: 'reference-picker',
      registration: { kind: 'standard-picker', target: { kind: 'signal', signalTypes: ['PLCOutputFloat', 'PLCInputFloat'] }, array: false, location } };
    expect(probe(schema, { Signal: evidence })).toEqual({});
    expect(probe(schema, { Signal: { ...evidence,
      registration: { kind: 'standard-picker', target: { kind: 'signal', signalTypes: ['PLCInputFloat'] }, array: false, location } } })['Injected.Signal']?.rules).toContain(10);
  });

  it('fails on new deviations and on stale, fixed exceptions', () => {
    const actual = probe({ N: { type: 'number' } }, { N: { ...good, absentEditor: 'string' } });
    expect(inspectorInventoryDrift(actual, {})).toEqual([expect.stringContaining('New deviation: Injected.N')]);
    expect(inspectorInventoryDrift({}, actual)).toEqual([expect.stringContaining('aus Inventar streichen')]);
  });
});
