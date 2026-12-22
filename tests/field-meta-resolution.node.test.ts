// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import '../src/core/engine/rv-transport-surface';
import { fieldMetaOf } from '../src/core/engine/rv-field-meta';
import {
  getFieldDescriptor, getRegisteredSchema, getRegisteredSchemaTypes,
  registerComponentSchema, registerInstanceFieldResolver,
} from '../src/core/engine/rv-component-registry';

describe('fieldMetaOf', () => {
  it('normalizes numbered types and resolves aliases before the instance resolver', () => {
    registerComponentSchema('FieldMetaFoo', { Value: { type: 'number', aliases: ['OldValue'] } });
    registerInstanceFieldResolver('FieldMetaFoo', (field, data) =>
      field === 'Value' && data.dynamic ? { type: 'string' } : undefined);
    try {
      expect(fieldMetaOf('FieldMetaFoo_1', 'Value')).toEqual(fieldMetaOf('FieldMetaFoo', 'Value'));
      expect(fieldMetaOf('FieldMetaFoo_1', 'OldValue', { dynamic: true })).toEqual({ type: 'string' });
      expect(fieldMetaOf('FieldMetaFoo', 'OldValue', {})).toEqual({ type: 'number', aliases: ['OldValue'] });
    } finally {
      registerInstanceFieldResolver('FieldMetaFoo', null);
    }
  });

  it('uses ODT fallback without registering a LogicStep or changing the registry', () => {
    const type = 'LogicStep_WaitForZone';
    const before = getRegisteredSchemaTypes();
    expect(getRegisteredSchema(type)).toBeUndefined();
    expect(getFieldDescriptor(type, 'Zone')).toBeUndefined();
    expect(fieldMetaOf(`${type}_2`, 'Zone')).toMatchObject({ type: 'componentRef', refType: 'Zone' });
    expect(getRegisteredSchema(type)).toBeUndefined();
    expect(getFieldDescriptor(type, 'Zone')).toBeUndefined();
    expect(getRegisteredSchemaTypes()).toEqual(before);
  });

  it('returns the runtime descriptor unchanged when ODT declares refType', () => {
    const original = getRegisteredSchema('TransportSurface')!;
    registerComponentSchema('TransportSurface', { DriveReference: { type: 'string' } });
    try {
      expect(fieldMetaOf('TransportSurface', 'DriveReference')).toEqual({
        type: 'string',
      });
      expect(fieldMetaOf('TransportSurface', 'DriveReference')).toBe(getRegisteredSchema('TransportSurface')!.DriveReference);
      expect(fieldMetaOf('TransportSurface', 'MinGap')).toBeUndefined();
    } finally {
      registerComponentSchema('TransportSurface', original);
    }
  });

  it('returns an instance descriptor unchanged without adding ODT refType', () => {
    const descriptor = { type: 'string' } as const;
    registerInstanceFieldResolver('TransportSurface', () => descriptor);
    try {
      expect(fieldMetaOf('TransportSurface', 'DriveReference', {})).toBe(descriptor);
      expect(fieldMetaOf('TransportSurface', 'DriveReference', {})).not.toHaveProperty('refType');
    } finally {
      registerInstanceFieldResolver('TransportSurface', null);
    }
  });

  it('preserves nullable and exclusive bounds on BlockageBudget', () => {
    expect(fieldMetaOf('BlockageBudget', 'MaxWaitSec')).toMatchObject({ type: 'number', nullable: true, exclusiveMin: 0 });
    expect(fieldMetaOf('BlockageBudget', 'WarmupSec')).toMatchObject({ type: 'number', nullable: true, min: 0 });
  });

  it('keeps instance and runtime schemas ahead of ODT and never fills runtime omissions', () => {
    const type = 'LogicStep_WaitForZone';
    registerInstanceFieldResolver(type, field => field === 'Zone' ? { type: 'string' } : undefined);
    try {
      expect(fieldMetaOf(type, 'Zone', {})).toMatchObject({ type: 'string' });
    } finally {
      registerInstanceFieldResolver(type, null);
    }
    registerComponentSchema('FieldMetaRuntime', { Value: { type: 'boolean' } });
    expect(fieldMetaOf('FieldMetaRuntime', 'Value')).toEqual({ type: 'boolean' });
    expect(fieldMetaOf('FieldMetaRuntime', 'Missing')).toBeUndefined();
    expect(fieldMetaOf('FieldMetaUnknown', 'Missing')).toBeUndefined();
    const original = getRegisteredSchema('BlockageBudget')!;
    registerComponentSchema('BlockageBudget', { MaxWaitSec: { type: 'string' } });
    try {
      expect(fieldMetaOf('BlockageBudget', 'MaxWaitSec')).toEqual({ type: 'string' });
      expect(fieldMetaOf('BlockageBudget', 'WarmupSec')).toBeUndefined();
    } finally {
      registerComponentSchema('BlockageBudget', original);
    }
  });
});
