// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { lazy, Suspense } from 'react';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';

const Editor = lazy(() => import('./rv-asset-socket-field-renderer'));
function AssetSocketAcceptsField(props: FieldRendererProps) {
  return <Suspense fallback={null}><Editor {...props} /></Suspense>;
}
fieldRendererRegistry.register({ componentType: 'AssetSocket', fieldName: 'Accepts', component: AssetSocketAcceptsField });
