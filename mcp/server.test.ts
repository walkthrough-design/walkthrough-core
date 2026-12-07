import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { createExport, recordingHash, type Recording, type Remix } from '../src/index';
import { MAX_IMAGE_RESULT_BYTES, MAX_TEXT_RESULT_BYTES, result, safely, ToolError } from './results';
import { capturedSelection } from '../context';
import { screenshot, type ScreenshotDiagnostic } from './screenshot';
import * as screenshots from './screenshot';
import { createServer } from './server';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { chromium } from '@playwright/test';

let directory: string;
let folder: string;
let client: Client;
let transport: StdioClientTransport;
let requests = 0;
const trap = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch() { requests++; return new Response('not allowed'); } });
const source: Recording = {
  format: 'walkthrough', version: 1, id: 'mcp-test', name: 'Menu reference', createdAt: '2026-11-17T00:00:00Z', duration: 1000, complete: true,
  source: { url: 'https://example.invalid', title: 'Menu', viewport: { width: 640, height: 480 } }, gaps: ['No original source logic'],
  observations: [{ at: 100, trigger: 'click', element: { nodeId: 6, tag: 'button', selector: 'button', label: 'Open menu', styles: { color: 'red' }, rect: { x: 0, y: 0, width: 120, height: 40 }, states: [], animations: [] } }],
  events: [
    { type: 4, timestamp: 1000, data: { href: 'https://example.invalid', width: 640, height: 480 } },
    { type: 2, timestamp: 1001, data: { initialOffset: { top: 0, left: 0 }, node: { type: 0, id: 1, childNodes: [{ type: 2, id: 2, tagName: 'html', attributes: {}, childNodes: [
      { type: 2, id: 3, tagName: 'head', attributes: {}, childNodes: [{ type: 2, id: 9, tagName: 'script', attributes: { src: `http://127.0.0.1:${trap.port}/script` }, childNodes: [] }] },
      { type: 2, id: 4, tagName: 'body', attributes: { style: 'margin:0' }, childNodes: [
        { type: 2, id: 6, tagName: 'button', attributes: { style: 'width:120px;height:40px;background:red;border:0' }, childNodes: [{ type: 3, id: 7, textContent: 'Menu' }] },
        { type: 2, id: 8, tagName: 'img', attributes: { src: `http://127.0.0.1:${trap.port}/image` }, childNodes: [] },
      ] },
    ] }] } } },
    { type: 3, timestamp: 1500, data: { source: 0, adds: [], removes: [], texts: [], attributes: [{ id: 6, attributes: { style: 'width:120px;height:40px;background:blue;border:0' } }] } },
  ],
};
async function call(name: string, args: Record<string, unknown> = {}) { return await client.callTool({ name, arguments: args }) as CallToolResult; }
function body(result: CallToolResult) {
  expect(result.isError).not.toBe(true);
  const item = result.content[0];
  if (item.type !== 'text') throw new Error('Expected text');
  const parsed = JSON.parse(item.text);
  expect(result.structuredContent).toEqual(parsed);
  return parsed;
}
function failure(result: CallToolResult) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toBeUndefined();
  const first = result.content[0];
  if (first.type !== 'text') throw new Error('Expected error text');
  const error = JSON.parse(first.text).error;
  expect(error.nextAction.length).toBeGreaterThan(0);
  return error;
}

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'walkthrough-mcp-'));
  folder = join(directory, 'exports');
  await mkdir(folder);
  await writeFile(join(folder, 'menu.json'), JSON.stringify(source));
  await writeFile(join(folder, 'broken.json'), '{');
  await writeFile(join(directory, 'outside.json'), JSON.stringify(source));
  await symlink(join(directory, 'outside.json'), join(folder, 'escape.json'));
  const remix: Remix = { format: 'walkthrough-remix', version: 1, id: 'remix-test', name: 'Blue menu', createdAt: source.createdAt, recordingId: source.id, recordingHash: await recordingHash(source), selection: { at: 100, capturedAt: 100, provenance: 'captured', element: source.observations[0].element, overrides: { color: 'blue' } }, options: { structure: true, styles: true, states: true, animations: true, interactions: true }, task: 'Adapt this menu', target: 'src/Menu.tsx' };
  await writeFile(join(folder, 'remix.json'), JSON.stringify(remix));
  transport = new StdioClientTransport({ command: process.execPath, args: [new URL('./server.ts', import.meta.url).pathname, '--recordings', folder], cwd: directory, stderr: 'pipe' });
  client = new Client({ name: 'walkthrough-test', version: '1.0.0' });
  await client.connect(transport);
});
afterAll(async () => { await client?.close(); trap.stop(true); if (directory) await rm(directory, { recursive: true, force: true }); });

test('stdio initializes, discovers tools, lists valid exports, paginates and inspects selected evidence', async () => {
  const tools = await client.listTools();
  expect(tools.tools.map(tool => tool.name).sort()).toEqual(['get_recording_steps', 'get_remix', 'get_replay_screenshot', 'inspect_interaction', 'list_recordings', 'list_remixes']);
  expect(tools.tools.every(tool => tool.annotations?.readOnlyHint)).toBe(true);
  expect(tools.tools.every(tool => tool.outputSchema?.type === 'object')).toBe(true);
  const first = body(await call('list_recordings', { limit: 1 }));
  expect(first.nextOffset).toBe(1);
  expect(first.skipped[0].file).toBe('broken.json');
  const list = body(await call('list_recordings'));
  expect(list.entries.map((item: { file: string }) => item.file)).toEqual(['menu.json']);
  expect(JSON.stringify(list)).not.toContain('childNodes');
  const steps = body(await call('get_recording_steps', { file: 'menu.json', query: 'menu' }));
  expect(steps.steps[0]).toMatchObject({ at: 100, evidenceAt: 100, nodeId: 6 });
  const evidence = body(await call('inspect_interaction', { file: 'menu.json', nodeId: 6, at: 100 }));
  expect(evidence.format).toBe('json');
  expect(evidence.evidence).toBeDefined();
  expect(JSON.stringify(evidence)).toContain('red');
  const selective = body(await call('inspect_interaction', { file: 'menu.json', nodeId: 6, include: { styles: false, animations: false } }));
  expect(JSON.stringify(selective)).not.toContain('"color"');
  const prompt = await call('inspect_interaction', { file: 'menu.json', nodeId: 6, format: 'prompt', task: 'Adapt to existing menu', target: 'src/Menu.tsx' });
  expect(JSON.stringify(prompt)).toContain('src/Menu.tsx');
});

test('rejects path traversal, escaped symlinks, invalid files, missing nodes and out-of-range time', async () => {
  for (const file of ['../outside.json', join(directory, 'outside.json'), 'escape.json']) expect(failure(await call('get_recording_steps', { file })).code).toBe('ACCESS_DENIED');
  expect(failure(await call('get_recording_steps', { file: 'broken.json' })).code).toBe('INVALID_RECORDING');
  expect(failure(await call('get_recording_steps', { file: 'missing.json' })).code).toBe('FILE_NOT_FOUND');
  const missing = failure(await call('inspect_interaction', { file: 'menu.json', nodeId: 99 }));
  expect(missing.code).toBe('NODE_NOT_FOUND');
  expect(JSON.stringify(missing)).toContain('Node 99 is not in this recording. Captured nodes: 6.');
  expect(failure(await call('inspect_interaction', { file: 'menu.json', nodeId: 6, at: 1001 })).code).toBe('TIME_OUT_OF_RANGE');
  expect((await call('get_recording_steps', { file: 'menu.json', limit: 101 })).isError).toBe(true);
});

test('restores a remix only with its matching source and preserves original files', async () => {
  expect(body(await call('list_remixes')).entries[0].file).toBe('remix.json');
  const restored = body(await call('get_remix', { file: 'remix.json', recordingFile: 'menu.json' }));
  expect(restored.remix).toMatchObject({ task: 'Adapt this menu', target: 'src/Menu.tsx' });
  expect(JSON.stringify(restored.evidence)).toContain('blue');
  await writeFile(join(folder, 'changed.json'), JSON.stringify({ ...source, name: 'Different content' }));
  expect(failure(await call('get_remix', { file: 'remix.json', recordingFile: 'changed.json' })).code).toBe('SOURCE_MISMATCH');
  expect(await readFile(join(folder, 'menu.json'), 'utf8')).toBe(JSON.stringify(source));
});

test('returns actual PNGs at different replay times, supports node crops and makes no source requests', async () => {
  const before = await call('get_replay_screenshot', { file: 'menu.json', at: 100, nodeId: 6 });
  expect(before.isError, JSON.stringify(before)).not.toBe(true);
  const after = await call('get_replay_screenshot', { file: 'menu.json', at: 600, nodeId: 6 });
  expect(after.isError, JSON.stringify(after)).not.toBe(true);
  const a = before.content[1], b = after.content[1];
  if (a.type !== 'image' || b.type !== 'image') throw new Error('Expected MCP images');
  const png = Buffer.from(a.data, 'base64');
  expect(png.subarray(1, 4).toString()).toBe('PNG');
  expect(png.readUInt32BE(16)).toBe(120);
  expect(png.readUInt32BE(20)).toBe(40);
  expect(a.data).not.toBe(b.data);
  expect(requests).toBe(0);
  expect(failure(await call('get_replay_screenshot', { file: 'menu.json', at: 100, nodeId: 999 })).code).toBe('NODE_NOT_FOUND');
}, 30000);

test('bounds full serialized results including UTF-8, duplicate structured data and base64', async () => {
  const small = result({ text: 'é'.repeat(1000) }, 'Narrow the request.');
  expect(Buffer.byteLength(JSON.stringify(small))).toBeLessThan(MAX_TEXT_RESULT_BYTES);
  for (const action of [
    () => result({ text: 'é'.repeat(MAX_TEXT_RESULT_BYTES / 4) }, 'Narrow the request.'),
    () => result({ requestedAt: 0 }, 'Crop the image.', Buffer.alloc(MAX_IMAGE_RESULT_BYTES)),
  ]) {
    const error = failure(await safely(new AbortController().signal, async () => action()));
    expect(error.code).toBe('RESPONSE_TOO_LARGE');
    expect(error.retryable).toBe(false);
  }
});

test('stdio summarizes large exports and reconstructs the full evidence under the wire limit', async () => {
  const large = structuredClone(source);
  large.observations[0].element.styles.color = '🙂"'.repeat(100_000);
  await writeFile(join(folder, 'large.json'), JSON.stringify(large));
  try {
    const args = { file: 'large.json', nodeId: 6 };
    const oversized = await call('inspect_interaction', args);
    const { summary } = body(oversized);
    expect(summary.nodeId).toBe(6);
    expect(summary.omittedSections).toContain('evidence');
    expect(Buffer.byteLength(JSON.stringify(oversized))).toBeLessThan(2000);
    const chunks: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const response = await call('inspect_interaction', { ...args, view: 'page', section: 'evidence', offset, limit: 32768, revision: summary.revision });
      expect(Buffer.byteLength(JSON.stringify({ jsonrpc: '2.0', id: 1, result: response }))).toBeLessThan(MAX_TEXT_RESULT_BYTES);
      const { page } = body(response);
      expect(page.offset).toBe(offset);
      if (page.nextOffset !== null) expect(page.nextOffset).toBeGreaterThan(offset);
      chunks.push(page.chunk);
      offset = page.nextOffset;
    }
    expect(chunks.length).toBeGreaterThan(1);
    expect(JSON.parse(chunks.join(''))).toEqual(JSON.parse(createExport(large, capturedSelection(large, 6), 'json', { structure: true, styles: true, animations: true, states: true, interactions: true })));
    expect(body(await call('inspect_interaction', { ...args, include: { styles: false, interactions: false } })).evidence).toBeDefined();
    expect(failure(await call('inspect_interaction', { ...args, view: 'page', section: 'evidence', offset: 1 })).code).toBe('STALE_INSPECTION');
    await writeFile(join(folder, 'large.json'), JSON.stringify({ ...large, observations: [{ ...large.observations[0], element: { ...large.observations[0].element, label: 'Updated evidence' } }] }));
    expect(failure(await call('inspect_interaction', { ...args, view: 'page', section: 'evidence', offset: 1, revision: summary.revision })).code).toBe('STALE_INSPECTION');
  } finally { await rm(join(folder, 'large.json')); }
});

test('cancelled work never returns success and cancellation takes precedence over incidental failures', async () => {
  const controller = new AbortController();
  const response = await safely(controller.signal, async () => {
    controller.abort();
    throw new Error('private filesystem path must not leak');
  });
  expect(failure(response).code).toBe('CANCELLED');
  expect(JSON.stringify(response)).not.toContain('private filesystem');
  expect(failure(await safely(new AbortController().signal, async () => { throw new Error('/private/unexpected'); })).code).toBe('INTERNAL_ERROR');
  expect(failure(await safely(new AbortController().signal, async () => { throw new ToolError('BUSY', 'Busy.', 'Retry later.', true); })).retryable).toBe(true);
});

test('a real MCP cancellation rejects the request and leaves the stdio server usable', async () => {
  const controller = new AbortController();
  const pending = client.callTool({ name: 'get_replay_screenshot', arguments: { file: 'menu.json', at: 100, nodeId: 6 } }, undefined, { signal: controller.signal });
  const timer = setTimeout(() => controller.abort(), 10);
  try { await expect(pending).rejects.toBeDefined(); }
  finally { clearTimeout(timer); }
  expect(body(await call('get_recording_steps', { file: 'menu.json' })).steps[0].nodeId).toBe(6);
});

test('cancelling while Chromium launches closes the eventual browser; total deadline includes startup', async () => {
  const controller = new AbortController();
  const launch = chromium.launch.bind(chromium);
  let resolveClosed: () => void;
  const closed = new Promise<void>(resolve => { resolveClosed = resolve; });
  const spy = spyOn(chromium, 'launch').mockImplementation(async options => {
    const browser = await launch(options);
    browser.on('disconnected', () => resolveClosed());
    controller.abort();
    return browser;
  });
  try {
    await expect(screenshot(source, 100, 6, controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
    await closed;
  } finally { spy.mockRestore(); }
  await expect(screenshot(source, 100, 6, undefined, 1)).rejects.toMatchObject({ code: 'TIMEOUT' });
}, 30000);


test('stdio tool keeps screenshot busy until deferred browser cleanup completes', async () => {
  const server = await createServer(folder);
  const peer = new Client({ name: 'cleanup-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), peer.connect(b)]);
  let notify!: (value: ScreenshotDiagnostic) => void;
  const spy = spyOn(screenshots, 'screenshot').mockImplementation(async (_recording, _at, _nodeId, _signal, _timeout, diagnostic) => {
    notify = diagnostic!;
    notify({ stage: 'cleanup', status: 'pending', elapsedMs: 1, stageMs: 1 });
    throw new ToolError('TIMEOUT', 'Synthetic timeout', 'Retry later');
  });
  const call = () => peer.callTool({ name: 'get_replay_screenshot', arguments: { file: 'menu.json', at: 100 } }) as Promise<CallToolResult>;
  try {
    expect(failure(await call()).code).toBe('TIMEOUT');
    expect(failure(await call()).code).toBe('BUSY');
    expect(spy).toHaveBeenCalledTimes(1);
    notify({ stage: 'cleanup', status: 'failed', elapsedMs: 2, stageMs: 2 });
    expect(failure(await call()).code).toBe('BUSY');
    expect(spy).toHaveBeenCalledTimes(1);
    notify({ stage: 'cleanup', status: 'complete', elapsedMs: 2, stageMs: 2 });
    expect(failure(await call()).code).toBe('TIMEOUT');
    expect(spy).toHaveBeenCalledTimes(2);
    notify({ stage: 'cleanup', status: 'complete', elapsedMs: 2, stageMs: 2 });
  } finally { spy.mockRestore(); await peer.close(); await server.close(); }
});
