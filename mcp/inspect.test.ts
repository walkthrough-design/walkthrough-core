import { expect, test } from 'bun:test';
import { z } from 'zod';
import { inspectPaging, inspectResult } from './inspect';
import { MAX_TEXT_RESULT_BYTES } from './results';

const args = z.object(inspectPaging);
const wireBytes = (value: unknown) => Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, result: value }));
const changes = [{ nodeId: 2, text: '"\\é🙂'.repeat(15000) }];
const states = [
  { at: 110, nodes: 2, truncated: false, removed: [], added: [], changed: changes },
  { at: 120, nodes: 2, truncated: true, removed: [], added: [], changed: [{ nodeId: 2, text: 'New' }] },
];
const omitted = [{ from: 140, to: 160, count: 3, reason: 'byte-budget' }];
const panelStates = { baseAt: 100, states, omitted };
const exported = JSON.stringify({ element: { nodeId: 2 }, interaction: { structure: { at: 100, nodes: [] }, panelStates } });

test('summary lists every retained visited state, discloses omissions and locates recoverable sections', () => {
  const summaryResult = inspectResult(exported, 'json', args.parse({ view: 'summary' }));
  const summary = summaryResult.structuredContent!.summary as { panelStates: unknown[]; omittedPanelStates: unknown[]; omittedSections: string[]; panelStateBaseAt: number };
  expect(summary.panelStateBaseAt).toBe(100);
  expect(summary.panelStates).toEqual([
    { index: 0, at: 110, nodes: 2, truncated: false, added: 0, changed: 1, removed: 0, text: [changes[0].text.slice(0, 80)] },
    { index: 1, at: 120, nodes: 2, truncated: true, added: 0, changed: 1, removed: 0, text: ['New'] },
  ]);
  expect(summary.omittedPanelStates).toEqual(omitted);
  expect(summary.omittedSections).toEqual(['evidence', 'panelStructure', 'panelStates', 'panelState', 'gaps']);
});

test('reassembles a large panel state and panel-state section without dropping characters', () => {
  for (const [section, expected] of [['panelStates', panelStates], ['panelState', states[0]]] as const) {
    let offset: number | null = 0;
    let revision: string | undefined;
    const chunks: string[] = [];
    while (offset !== null) {
      const result = inspectResult(exported, 'json', args.parse({ view: 'page', section, stateIndex: 0, offset, limit: 32768, revision }));
      expect(wireBytes(result)).toBeLessThan(MAX_TEXT_RESULT_BYTES);
      const page = result.structuredContent!.page as { chunk: string; nextOffset: number | null; revision: string };
      expect(page.chunk.at(-1)).not.toMatch(/[\uD800-\uDBFF]/);
      chunks.push(page.chunk);
      revision = page.revision;
      offset = page.nextOffset;
    }
    expect(chunks.length).toBeGreaterThan(1);
    expect(JSON.parse(chunks.join(''))).toEqual(expected);
  }
});

test('large prompt text recovers across page boundaries, including a split emoji', () => {
  const prompt = `A🙂${'\u0000'.repeat(MAX_TEXT_RESULT_BYTES)}`;
  const summary = inspectResult(prompt, 'prompt', args.parse({})).structuredContent!.summary as { revision: string; omittedSections: string[] };
  expect(summary.omittedSections).toEqual(['text']);
  let offset: number | null = 0;
  const chunks: string[] = [];
  while (offset !== null) {
    const result = inspectResult(prompt, 'prompt', args.parse({
      view: 'page', section: 'text', offset, revision: summary.revision, limit: offset === 0 ? 2 : 32768,
    }));
    expect(wireBytes(result)).toBeLessThan(MAX_TEXT_RESULT_BYTES);
    const page = result.structuredContent!.page as { chunk: string; nextOffset: number | null; encoding: string };
    expect(page.encoding).toBe('text');
    chunks.push(page.chunk);
    offset = page.nextOffset;
  }
  expect(chunks[0]).toBe('A');
  expect(chunks.join('')).toBe(prompt);
});


test('an oversized single structure node is recoverable and a removed section invalidates its cursor', () => {
  const structure = { nodes: [{ nodeId: 2, styles: { color: 'é🙂"'.repeat(110_000) } }] };
  const evidence = JSON.stringify({ structure });
  const first = inspectResult(evidence, 'json', args.parse({ view: 'page', section: 'structure', limit: 32768 }));
  const metadata = first.structuredContent!.page as { revision: string; nextOffset: number; chunk: string };
  expect(wireBytes(first)).toBeLessThan(MAX_TEXT_RESULT_BYTES);
  expect(metadata.nextOffset).toBeGreaterThan(0);
  expect(() => JSON.parse(metadata.chunk)).toThrow();
  expect(() => inspectResult('{}', 'json', args.parse({
    view: 'page', section: 'structure', offset: metadata.nextOffset, revision: metadata.revision,
  }))).toThrow(expect.objectContaining({ code: 'STALE_INSPECTION' }));
  const chunks = [metadata.chunk];
  let offset: number | null = metadata.nextOffset;
  while (offset !== null) {
    const response = inspectResult(evidence, 'json', args.parse({
      view: 'page', section: 'structure', offset, revision: metadata.revision, limit: 32768,
    }));
    expect(wireBytes(response)).toBeLessThan(MAX_TEXT_RESULT_BYTES);
    const page = response.structuredContent!.page as { chunk: string; nextOffset: number | null };
    chunks.push(page.chunk);
    offset = page.nextOffset;
  }
  expect(JSON.parse(chunks.join(''))).toEqual(structure);
});
