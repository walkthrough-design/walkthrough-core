import { expect, test } from 'bun:test';
import { z } from 'zod';
import { capturedSelection, deepCapturePage } from '../context';
import { createExport, DEEP_EVIDENCE_TAG, readRecording, type DeepEvidence } from '../src/index';
import type { AssetArchive } from '../src/asset-archive';
import { inspectPaging, inspectResult } from './inspect';

test('a picker-only root exports the fresh snapshot, with exact CSS omissions on pages', async () => {
  const recording = readRecording(await Bun.file(new URL('../examples/close-menu.json', import.meta.url)).json());
  const snapshot: DeepEvidence = {
    version: 1, provenance: 'live-selection', at: 200, observedAt: '2026-12-03T10:00:00.123Z',
    viewport: { width: 800, height: 600 }, rootNodeId: 70,
    element: { nodeId: 70, tag: 'div', label: 'Picked card', selector: '#card', rect: { x: 1, y: 2, width: 100, height: 50 },
      styles: {}, states: [], animations: [] },
    structure: { truncated: false, nodes: [{ nodeId: 70, parentId: null, tag: 'div', text: '', styles: {}, attributes: {} }] },
    css: { provenance: 'captured', rules: [], keyframes: [], fontFaces: [], properties: [], pseudo: [], customProperties: [],
      animations: [], sheets: [{ index: 0, kind: 'linked', readable: false, rules: 0 }],
      refs: [{ ref: 'a1', kind: 'image', urlClass: 'cross-origin', source: { nodeId: 70, property: 'src' } }],
      omitted: [{ kind: 'sheet', count: 1, reason: 'stylesheet not readable (cross-origin)' }] },
  };
  const event = (item: DeepEvidence) => ({ type: 5 as const, timestamp: recording.events[0]!.timestamp + item.at,
    data: { tag: DEEP_EVIDENCE_TAG, payload: item } });
  recording.events.push(event(snapshot), event({ ...snapshot, at: 300, observedAt: '2026-12-03T10:00:00.223Z' }));
  recording.events.sort((a, b) => a.timestamp - b.timestamp);
  readRecording(recording);
  const archive: AssetArchive = { version: 1, assets: [], refs: [{ ref: 'a1', omission: 'permission-denied' }] };
  const withArchive = { ...recording, assetArchives: [{ at: snapshot.at, observedAt: snapshot.observedAt, rootNodeId: 70, archive }] };
  expect(deepCapturePage(recording, 0, 1)).toEqual({ entries: [{ at: 200, observedAt: snapshot.observedAt, rootNodeId: 70 }], nextOffset: 1 });
  expect(capturedSelection(recording, 4, 250).element.nodeId).toBe(4);
  expect(() => capturedSelection(recording, 70, 199)).toThrow();
  const selection = capturedSelection(recording, 70, 250);
  expect(selection.capturedAt).toBe(200);
  const options = { structure: true, styles: true, states: true, animations: true, interactions: true };
  const exported = createExport(withArchive, selection, 'json', options);
  const full = JSON.parse(exported);
  expect(full).not.toHaveProperty('behaviorSummary');
  expect(full.deepEvidence).toEqual({ ...snapshot, assetArchive: archive });
  expect(JSON.parse(createExport(recording, selection, 'json', { ...options, animations: false }))).not.toHaveProperty('deepEvidence');
  expect(createExport(recording, selection, 'prompt', options)).toContain(snapshot.observedAt);

  const paging = z.object(inspectPaging);
  const summary = inspectResult(exported, 'json', paging.parse({ view: 'summary' })).structuredContent!.summary as {
    revision: string; omittedSections: string[]; deepEvidence: unknown;
  };
  expect(summary.omittedSections).toContain('deepEvidence');
  expect(summary.deepEvidence).toEqual({ at: 200, observedAt: snapshot.observedAt, rootNodeId: 70, unreadableSheets: 1, omissionKinds: 1 });
  const page = inspectResult(exported, 'json', paging.parse({ view: 'page', section: 'deepEvidence', revision: summary.revision }));
  expect((page.structuredContent!.page as { chunk: string }).chunk).toBe(JSON.stringify({ ...snapshot, assetArchive: archive }));
});
