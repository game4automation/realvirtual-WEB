// plan-2030 F1: the frame-paced hover ray resolves a frame AFTER the pointermove, so the
// hovered node can change while the pointer stands still. 'object-hover' must be emitted on
// a node change too, not only on a >4px move — else GenericTooltipController never sees the
// hover and no tooltip (DES, metadata, ...) appears. The render loop cannot run in a unit
// test, so this guards the emit condition in the source.
// plan-2459 Phase 1 (contentNode): a change of the hovered CONTENT node counts as a node change too.
import { describe, it, expect } from 'vitest';
import { readViewerSources } from './helpers/viewer-source-files';

describe('object-hover emit condition', () => {
  it('emits on a changed hovered node, not only on pointer movement', () => {
    const src = readViewerSources();
    // (1) nodeChanged compares BOTH the hovered node and the hovered content node
    const decl = /const nodeChanged\s*=([^;]*);/.exec(src);
    expect(decl, 'nodeChanged declaration').not.toBeNull();
    expect(decl![1]).toMatch(/hoveredNode\s*!==\s*this\.lastEmittedHoverNode/);
    expect(decl![1]).toMatch(/rm\.hoveredContentNode\s*!==\s*this\.lastEmittedContentNode/);
    // (2) the emit block records both, so the next frame does not re-emit
    const block = /if \(driveChanged \|\| movedEnough \|\| nodeChanged\) \{([\s\S]*?)\n\s*\}/.exec(src);
    expect(block, 'emit block').not.toBeNull();
    expect(block![1], 'emit block emits object-hover').toMatch(/this\.v\.emit\(\s*'object-hover'/);
    expect(block![1]).toMatch(/this\.lastEmittedHoverNode\s*=\s*hoveredNode;/);
    expect(block![1]).toMatch(/this\.lastEmittedContentNode\s*=\s*rm\.hoveredContentNode;/);
  });
});
