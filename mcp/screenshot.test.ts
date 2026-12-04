import { expect, spyOn, test } from 'bun:test';
import { chromium, type Browser } from '@playwright/test';
import { readRecording, type Recording } from '../src/index';
import { screenshot, type ScreenshotDiagnostic } from './screenshot';

function fixture(): Recording {
  const childNodes = Array.from({ length: 1000 }, (_, i) => ({ type: 2, id: 100 + i * 2, tagName: 'div', attributes: { style: 'display:inline-block;width:25px;height:20px;background:#aabbcc' }, childNodes: [{ type: 3, id: 101 + i * 2, textContent: 'Item' }] }));
  return readRecording({
    format: 'walkthrough', version: 1, id: 'synthetic', name: 'Synthetic', createdAt: '2026-01-01T00:00:00Z', duration: 19500, complete: true, gaps: [], observations: [],
    source: { url: 'https://example.invalid/', title: 'Synthetic', viewport: { width: 1470, height: 835 } },
    events: [
      { type: 4, timestamp: 1000, data: { href: 'https://example.invalid/', width: 1470, height: 835 } },
      { type: 2, timestamp: 1001, data: { initialOffset: { top: 0, left: 0 }, node: { type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: 'html', attributes: {}, childNodes: [
        { type: 2, id: 3, tagName: 'head', attributes: {}, childNodes: [] },
        { type: 2, id: 4, tagName: 'body', attributes: {}, childNodes },
      ] }] } } },
      ...Array.from({ length: 1198 }, (_, i) => ({ type: 3, timestamp: 1002 + i * 16, data: { source: 0, texts: [{ id: 101, value: `Item ${i}` }], attributes: [], removes: [], adds: [] } })),
    ],
  });
}

test('1200-event replay keeps the same PNG/crop/warnings with 32MiB of unused validated evidence', async () => {
  // Isolate payload equivalence from process startup; each call still gets a real offline context.
  const browser = await chromium.launch({ headless: true });
  const close = browser.close.bind(browser);
  const closing = spyOn(browser, 'close').mockResolvedValue();
  const launch = spyOn(chromium, 'launch').mockResolvedValue(browser);
  try {
  const source = fixture();
  const small: ScreenshotDiagnostic[] = [], large: ScreenshotDiagnostic[] = [];
  const before = await screenshot(source, 3509, 100, undefined, 20000, d => small.push(d));
  source.observations = Array.from({ length: 32768 }, () => ({ at: 3509, trigger: 'click', element: { nodeId: 100, tag: 'div', selector: 'div', label: 'Opaque evidence', styles: { color: 'x'.repeat(1024) }, rect: { x: 0, y: 0, width: 25, height: 20 }, states: [], animations: [] } }));
  readRecording(source);
  const after = await screenshot(source, 3509, 100, undefined, 20000, d => large.push(d));
  const originalBytes = Buffer.byteLength(JSON.stringify({ recording: source, at: 3509, nodeId: 100 }));
  expect(after).toEqual(before);
  expect(after.image.readUInt32BE(16)).toBe(25);
  expect(after.image.readUInt32BE(20)).toBe(20);
  const payload = large.find(d => d.stage === 'payload')!;
  expect(payload.payloadBytes).toBe(small.find(d => d.stage === 'payload')!.payloadBytes);
  expect(originalBytes - payload.payloadBytes!).toBeGreaterThan(32 * 1024 * 1024);
  expect(payload.eventCount).toBe(1200);
  expect(JSON.stringify(large)).not.toMatch(/Opaque|example.invalid|xxxxxxxx/);
  expect(large.some(d => d.stage === 'replay' && typeof d.renderMs === 'number')).toBe(true);
  } finally { launch.mockRestore(); closing.mockRestore(); await close(); }
}, 30000);

for (const outcome of ['resolve', 'reject'] as const) test(`timeout bounds response cleanup and safely handles eventual close ${outcome}`, async () => {
  let finish!: () => void, fail!: (e: Error) => void, closes = 0;
  const closing = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
  const page = { setDefaultTimeout() {}, async setContent() {}, async addScriptTag() {}, evaluate: () => new Promise(() => {}) };
  const browser = { async newContext() { return { async route() {}, async newPage() { return page; } }; }, close() { closes++; return closing; } } as unknown as Browser;
  const launch = spyOn(chromium, 'launch').mockResolvedValue(browser);
  const diagnostics: ScreenshotDiagnostic[] = [];
  const started = performance.now();
  try {
    await expect(screenshot(fixture(), 3509, 100, undefined, 100, d => diagnostics.push(d))).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(performance.now() - started).toBeLessThan(1800);
    expect(closes).toBe(1);
    expect(diagnostics.some(d => d.stage === 'cleanup' && d.status === 'pending')).toBe(true);
    if (outcome === 'reject') fail(new Error('Opaque private path /private/secret')); else finish();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(closes).toBe(1);
    expect(diagnostics.at(-1)).toMatchObject({ stage: 'cleanup', status: outcome === 'reject' ? 'failed' : 'complete' });
    expect(JSON.stringify(diagnostics)).not.toContain('private');
  } finally { finish(); launch.mockRestore(); }
});

for (const outcome of ['resolve', 'reject'] as const) test(`launch ${outcome} after the deadline ends pending cleanup without rendering`, async () => {
  let resolve!: (browser: Browser) => void, reject!: (error: Error) => void;
  const pending = new Promise<Browser>((yes, no) => { resolve = yes; reject = no; });
  const launch = spyOn(chromium, 'launch').mockReturnValue(pending);
  let closes = 0, contexts = 0;
  const browser = { async close() { closes++; }, async newContext() { contexts++; throw new Error('Must not render after timeout'); } } as unknown as Browser;
  const diagnostics: ScreenshotDiagnostic[] = [];
  try {
    await expect(screenshot(fixture(), 3509, undefined, undefined, 30, d => diagnostics.push(d))).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(diagnostics.at(-1)).toMatchObject({ stage: 'cleanup', status: 'pending' });
    if (outcome === 'resolve') resolve(browser); else reject(new Error('Opaque launch error /private/secret'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(closes).toBe(outcome === 'resolve' ? 1 : 0);
    expect(contexts).toBe(0);
    expect(diagnostics.at(-1)).toMatchObject({ stage: 'cleanup', status: 'complete' });
    expect(JSON.stringify(diagnostics)).not.toContain('private');
  } finally { resolve(browser); launch.mockRestore(); }
});
