// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2299 §9.4: public website arrivals, independent of consent.
export const USECASE_ARRIVALS = [
  { name: 'Simulation and design', doc: 'doc_deltapickerdemo_1b8uocx', mode: 'commissioning' },
  { name: 'Virtual commissioning', doc: 'doc_laserweldingassemblystation_1n66y05', mode: 'commissioning' },
  { name: 'Discrete event simulation', doc: 'doc_palletyard_hzmdb6', mode: 'des' },
  { name: '3D HMI', doc: 'doc_demorealvirtualweb_7l7hfw', mode: 'hmi' },
].map(arrival => ({ ...arrival, search: `?doc=${arrival.doc}&mode=${arrival.mode}&entry=usecase` }));
