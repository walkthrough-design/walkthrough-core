import { expect, test } from 'bun:test';
import { z } from 'zod';
import { inspectPaging, inspectResult } from './inspect';

test('a passive panel state returns complete nodes in separate, selection-bound JSON pages', () => {
  const serialized = JSON.stringify({
    source: { at: 100, provenance: 'captured' }, element: { nodeId: 2, label: 'Menu' },
    interaction: {
      structure: { at: 100, provenance: 'captured', truncated: false, nodes: [
        { nodeId: 4, parentId: null, tag: 'div', text: '', content: [{ nodeId: 5 }], attributes: {}, styles: {} },
        { nodeId: 5, parentId: 4, tag: 'span', text: 'Before', attributes: {}, styles: { color: 'red' }, motionStyles: { 'transition-duration': '50ms' } },
      ] },
      panelStates: { baseAt: 100, omitted: [{ from: 450, to: 450, count: 1, reason: 'byte-budget' }], states: [
        { at: 200, nodes: 2, removed: [], added: [], changed: [{ nodeId: 5, text: 'First preview',
          styles: { color: 'blue' }, motionStyles: { 'transition-duration': '180ms' } }], truncated: false },
        { at: 300, nodes: 2, removed: [], added: [], changed: [{ nodeId: 5, text: 'Second preview', unsetStyles: ['color'] }], truncated: false },
      ] },
    },
  });
  const call = (params: Record<string, unknown>) => inspectResult(serialized, 'json', z.object(inspectPaging).parse(params));
  const overview = call({ view: 'overview' }).structuredContent!.overview as { panelChanges: { states: { previewText: unknown }[]; omitted: unknown[] } };
  expect(overview.panelChanges.states[0]?.previewText).toEqual([{ nodeId: 5, text: 'First preview' }]);
  expect(overview.panelChanges.omitted).toEqual([{ from: 450, to: 450, count: 1, reason: 'byte-budget' }]);
  const args = { view: 'state', stateSource: 'panel', stateIndex: 1, nodeLimit: 1 };
  const page = call(args).structuredContent!.state as { nextOffset: number; revision: string; nodes: { nodeId: number }[] };
  expect(page.nodes[0]?.nodeId).toBe(4);
  const next = call({ ...args, offset: page.nextOffset, revision: page.revision }).structuredContent!.state;
  expect(next).toMatchObject({ nextOffset: null, nodes: [{ nodeId: 5, text: 'Second preview', styles: { 'transition-duration': '180ms' } }] });
  expect(() => call({ ...args, stateIndex: 0, offset: page.nextOffset, revision: page.revision })).toThrow(/selection or state changed/i);
});
