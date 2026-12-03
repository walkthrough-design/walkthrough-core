import { expect, test } from 'bun:test';
import { createExport, MOTION_TAG, type Observation, type Recording } from './index';

const box = { x: 0, y: 0, width: 100, height: 40 };
const trigger = { nodeId: 6, tag: 'button', selector: '#toggle', label: 'Toggle', rect: box, styles: {}, states: [], animations: [] };
const panel = { ...trigger, nodeId: 10, tag: 'div', selector: '#panel' };
const node = (nodeId: number, text: string) => ({
  nodeId, parentId: nodeId === 10 ? null : 10, tag: 'div', text, styles: {}, attributes: {},
  content: nodeId === 10 ? [{ nodeId: 11 }] : [{ text }],
});
const state = (at: number, expanded: boolean, text?: string): Observation => ({
  at, trigger: 'state-change', element: { ...trigger, attributes: { 'aria-expanded': String(expanded), 'aria-controls': 'panel' } },
  ...(text === undefined ? {} : { panel: {
    element: panel, targetId: 'panel', relation: 'aria-controls', structure: { nodes: [node(10, ''), node(11, text)], truncated: false },
  } }),
});
const recording: Recording = {
  format: 'walkthrough', version: 1, id: 'behavior-summary', name: 'Synthetic panel', createdAt: '2026-01-01T00:00:00Z',
  source: { url: 'https://example.invalid/', title: 'Synthetic panel', viewport: { width: 800, height: 600 } },
  duration: 200, complete: true, gaps: [], observations: [
    state(10, false), state(30, true, 'First card'),
    { at: 48, eventAt: 47, trigger: 'pointerover', element: { ...panel, nodeId: 11, states: [':hover'] } },
    state(50, true, 'Second card'), state(80, true, 'Third card'), state(100, false),
  ],
  events: [{ type: 5, timestamp: 1051, data: { tag: MOTION_TAG, payload: {
    id: 1, at: 51, currentTime: 0, playbackRate: 1, playState: 'running',
    definition: { nodeId: 11, initial: false, keyframes: [{ opacity: 0 }, { opacity: 1 }],
      timing: { duration: 200, iterations: 1, delay: 0, endDelay: 0, iterationStart: 0, easing: 'linear', direction: 'normal', fill: 'none' } },
  } } }],
};

test('exports a deterministic brief with real delta reconstruction and valid references', () => {
  const selection = { at: 30, element: trigger, provenance: 'captured' as const, overrides: {} };
  const options = { structure: true, styles: true, interactions: true, animations: true, states: true };
  const json = createExport(recording, selection, 'json', options);
  const data = JSON.parse(json);
  const summary = data.behaviorSummary;
  expect(summary).toMatchObject({
    version: 1, baseAt: 30, triggerNodeId: 6, panelNodeId: 10,
    checkpoints: [{ at: 10, state: 'closed' }, { at: 30, state: 'open' }, { at: 100, state: 'closed' }],
    reconstruction: { deltaIndex: 0, nodeId: 11, operation: 'change', before: { text: 'First card' }, after: { text: 'Second card' } },
  });
  expect(summary.transitions.map((item: { at: number }) => item.at)).toEqual([50, 80]);
  const transition = summary.transitions[0];
  expect(transition.observedBefore).toMatchObject({ at: 48, eventAt: 47, trigger: 'pointerover', nodeId: 11 });
  expect(data.interaction.events[transition.eventIndex]).toMatchObject({ at: 48, nodeId: 11 });
  expect(data.motionTimeline.samples[transition.motion[0].sampleIndex].id).toBe(1);
  expect(transition.motion[0].nodeId).toBe(11);
  expect(createExport(recording, selection, 'json', options)).toBe(json);
  const prompt = createExport(recording, selection, 'prompt', options);
  expect(prompt.indexOf('## Observed behavior summary')).toBeGreaterThan(0);
  expect(prompt.indexOf('Second card')).toBeLessThan(prompt.indexOf('## Recorded evidence'));
  const excluded = JSON.parse(createExport(recording, selection, 'json', { ...options, animations: false, interactions: false, states: false })).behaviorSummary;
  expect(excluded.checkpoints).toEqual([]);
  expect(excluded.transitions[0]).toMatchObject({ motion: [], motionTrackCount: 0 });
  expect(excluded.transitions[0]).not.toHaveProperty('observedBefore');
  expect(excluded.transitions[0]).not.toHaveProperty('eventIndex');
  expect(JSON.parse(createExport(recording, selection, 'json', { ...options, structure: false })).behaviorSummary).not.toHaveProperty('reconstruction');
});
