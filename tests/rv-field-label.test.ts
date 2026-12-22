// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';
import { fieldDisplayLabel } from '../src/core/hmi/rv-field-label';

describe('fieldDisplayLabel', () => {
  it.each([
    ['TensileStiffnessNPerM', 'Tensile stiffness N per m'],
    ['SourceGenerateOnDistance', 'Source generate on distance'],
    ['MUType', 'MU type'], ['PLCInputID', 'PLC input ID'],
    ['TargetURL', 'Target URL'], ['SpeedRPM', 'Speed RPM'],
    ['LengthMm', 'Length mm'], ['AngleDeg', 'Angle deg'],
    ['DelayMs', 'Delay ms'], ['MmMode', 'Mm mode'],
    ['Part Count', 'Part Count'], ['', ''],
    // plural acronyms keep their form (an upper-case run + "s" at a word end)
    ['DeleteMUs', 'Delete MUs'], ['MaxNumberMUs', 'Max number MUs'],
    ['CollisionRoleForMUs', 'Collision role for MUs'], ['GenerateUVs', 'Generate UVs'],
    ['SignalIDsCount', 'Signal IDs count'], ['DeleteMus', 'Delete MUs'],
    // regression pairs from the real schema list
    ['GenerateMU', 'Generate MU'], ['DeleteAllMU', 'Delete all MU'],
    ['TargetSpeed', 'Target speed'], ['IsRunning', 'Is running'],
    ['FmuStartOverrides', 'Fmu start overrides'], ['PLCInputBool', 'PLC input bool'],
    ['ErrorID', 'Error ID'], ['DrivesUs', 'Drives us'],
  ])('%s becomes %s', (name, expected) => expect(fieldDisplayLabel(name)).toBe(expected));
  it('prefers label, then title, and ignores blank or invalid metadata', () => {
    expect(fieldDisplayLabel('FieldName', { label: 'Custom label', title: 'Title' })).toBe('Custom label');
    expect(fieldDisplayLabel('FieldName', { label: ' ', title: 'Title' })).toBe('Title');
    expect(fieldDisplayLabel('FieldName', { label: 12 })).toBe('Field name');
  });
});
