import { expect, test } from 'bun:test';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { assetId, packAssetCompanion, type AssetArchive } from '../src/asset-archive';
import { DEEP_EVIDENCE_TAG, readRecording, recordingHash, type DeepEvidence } from '../src/index';

test('local MCP resolves only the exact companion, binding, snapshot and ref under the exports root', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'walkthrough-mcp-assets-'));
  const root = join(temp, 'exports');
  await Bun.write(join(root, '.keep'), '');
  const service = new Client({ name: 'asset-companion-test', version: '1' });
  try {
    const recording = readRecording(await Bun.file(new URL('../examples/close-menu.json', import.meta.url)).json());
    const snapshot: DeepEvidence = {
      version: 1, provenance: 'live-selection', at: 180, observedAt: '2026-12-03T10:00:00.123Z',
      rootNodeId: 70, viewport: { width: 800, height: 600 },
      element: { nodeId: 70, tag: 'img', selector: 'img', label: 'Synthetic image',
        rect: { x: 0, y: 0, width: 16, height: 16 }, styles: {}, states: [], animations: [] },
      structure: { truncated: false, nodes: [{ nodeId: 70, parentId: null, tag: 'img', text: '', styles: {}, attributes: {} }] },
      css: { provenance: 'captured', rules: [], keyframes: [], fontFaces: [], properties: [], pseudo: [], customProperties: [], animations: [],
        sheets: [], refs: [{ ref: 'a1', kind: 'image', source: { nodeId: 70, property: 'src' }, urlClass: 'same-origin' }], omitted: [] },
    };
    recording.events.push({ type: 5, timestamp: recording.events[0]!.timestamp + snapshot.at,
      data: { tag: DEEP_EVIDENCE_TAG, payload: snapshot } });
    recording.events.sort((a, b) => a.timestamp - b.timestamp);
    const bytes = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAF0lEQVR4nGP4z8BAEiJN9aiGUQ1DSgMAkPn/Afnh+ngAAAAASUVORK5CYII=', 'base64'));
    const digest = await assetId(bytes);
    const image = new Blob([bytes], { type: 'image/png' });
    const archive: AssetArchive = { version: 1, assets: [{ id: digest, mediaType: 'image/png',
      byteLength: bytes.length, width: 16, height: 16 }], refs: [{ ref: 'a1', assetId: digest }] };
    const binding = { recordingHash: await recordingHash(recording), rootNodeId: snapshot.rootNodeId, at: snapshot.at, observedAt: snapshot.observedAt };
    const companions = new Map([[digest, image]]);
    await Bun.write(join(root, 'test.walkthrough-assets'), await packAssetCompanion(binding, archive, companions));
    await Bun.write(join(root, 'wrong.walkthrough-assets'), await packAssetCompanion({ ...binding, at: 181 }, archive, companions));
    await writeFile(join(temp, 'outside.walkthrough-assets'), 'outside');
    await symlink(join(temp, 'outside.walkthrough-assets'), join(root, 'escape.walkthrough-assets'));
    await Bun.write(join(root, 'test.json'), JSON.stringify({ ...recording, assetArchives: [{
      at: snapshot.at, observedAt: snapshot.observedAt, rootNodeId: snapshot.rootNodeId, archive,
    }] }));
    await service.connect(new StdioClientTransport({ command: process.execPath, args: [new URL('./server.ts', import.meta.url).pathname, '--recordings', root] }));
    const call = async (params: Record<string, unknown> = {}) => await service.callTool({ name: 'inspect_interaction', arguments: {
      file: 'test.json', nodeId: 70, at: 180, view: 'asset', assetRef: 'a1', ...params,
    } }) as CallToolResult;
    const overview = await call();
    expect(overview.structuredContent?.asset).toMatchObject({ outcome: 'archived', companionFiles: ['test.walkthrough-assets', 'wrong.walkthrough-assets'] });
    expect((await call({ companionFile: 'escape.walkthrough-assets' })).isError).toBe(true);
    expect((await call({ companionFile: '../outside.walkthrough-assets' })).isError).toBe(true);
    expect((await call({ companionFile: 'wrong.walkthrough-assets' })).isError).toBe(true);
    expect((await call({ at: 181 })).isError).toBe(true);
    let offset: number | null = 0;
    let revision: string | undefined;
    const assembled: Buffer[] = [];
    while (offset !== null) {
      const response = await call({ companionFile: 'test.walkthrough-assets', offset, limit: 32, revision });
      expect(response.isError).not.toBe(true);
      const asset = response.structuredContent!.asset as { chunk: string; nextOffset: number | null; revision: string; offset: number };
      expect(asset.offset).toBe(offset);
      offset = asset.nextOffset;
      revision = asset.revision;
      assembled.push(Buffer.from(asset.chunk, 'base64'));
    }
    expect(Buffer.concat(assembled)).toEqual(Buffer.from(bytes));
  } finally { await service.close(); await rm(temp, { recursive: true, force: true }); }
}, 8000);
