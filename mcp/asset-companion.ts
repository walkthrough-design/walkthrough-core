import { readFile, realpath, readdir, stat } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { MAX_ARCHIVE_BYTES, readAssetCompanion, readLinkedAssetCompanion, snapshotAssetArchive, snapshotAssetOmission } from '../src/asset-archive';
import { deepEvidenceAt, recordingHash } from '../src/recording';
import type { Recording } from '../src/index';
import { checkCancelled, result, ToolError } from './results';

const suffix = '.walkthrough-assets';
const next = 'Export the recording and matching asset companion to this server’s configured folder. Use a ref from view=node at the exact snapshot.';
const fileLimit = MAX_ARCHIVE_BYTES + 64 * 1024 + 4;

export async function inspectAsset(root: string, recording: Recording, request: {
  nodeId: number; at?: number; assetRef?: string; companionFile?: string; offset: number; limit: number; revision?: string;
}, signal: AbortSignal) {
  const snapshot = request.at === undefined ? undefined : deepEvidenceAt(recording, request.nodeId, request.at);
  if (!snapshot || snapshot.at !== request.at || snapshot.rootNodeId !== request.nodeId || !request.assetRef) {
    throw new ToolError('ASSET_SELECTION_REQUIRED', 'Pass the exact snapshot nodeId and at, and an assetRef from view=node.', next);
  }
  const ref = snapshot.css.refs.find(item => item.ref === request.assetRef);
  if (!ref) throw new ToolError('ASSET_NOT_FOUND', 'No such ref in this snapshot.', next);
  const archive = snapshotAssetArchive(recording, snapshot);
  const entry = archive?.refs.find(item => item.ref === ref.ref);
  const asset = entry && 'assetId' in entry ? archive?.assets.find(item => item.id === entry.assetId) : undefined;
  const selection = { nodeId: snapshot.rootNodeId, at: snapshot.at, ref: ref.ref };
  if (!asset) return result({ format: 'json', asset: { selection, outcome: entry && 'omission' in entry ? entry.omission : snapshotAssetOmission(recording, snapshot) ?? 'no-archive-row' } }, next);
  if (!request.companionFile) {
    const candidates = (await readdir(root, { withFileTypes: true })).filter(file => file.isFile() && file.name.endsWith(suffix))
      .map(file => file.name).sort();
    return result({ format: 'json', asset: { selection, outcome: 'archived', metadata: asset, companionFiles: candidates.slice(0, 12),
      moreCompanionFiles: Math.max(0, candidates.length - 12) } }, next);
  }
  const file = request.companionFile;
  if (basename(file) !== file || /[\\/]/.test(file) || !file.endsWith(suffix)) {
    throw new ToolError('ACCESS_DENIED', 'Only companion filenames in the configured folder are accepted.', next);
  }
  const path = await realpath(resolve(root, file));
  const info = await stat(path);
  if (dirname(path) !== root || !info.isFile() || info.size > fileLimit) {
    throw new ToolError('ACCESS_DENIED', 'Expected a bounded, regular companion inside the configured folder.', next);
  }
  const bytes = await readFile(path, { signal });
  if (bytes.length > fileLimit) throw new ToolError('INVALID_COMPANION', 'Companion exceeds its size limit.', next);
  const blob = new Blob([new Uint8Array(bytes)]);
  const { assetArchives: _assets, assetOmissions: _omissions, ...source } = recording as Recording & {
    assetArchives?: unknown; assetOmissions?: unknown;
  };
  const expected = await recordingHash(source);
  let matched;
  try {
    if (snapshot.linked) {
      const loaded = await readLinkedAssetCompanion(blob);
      const key = loaded.bucket.bucket;
      const link = snapshot.linked;
      const row = loaded.bucket.snapshots.find(item => item.at === snapshot.at && item.observedAt === snapshot.observedAt && item.rootNodeId === snapshot.rootNodeId);
      if (loaded.recordingHash === expected && key.key === link.key && key.captureAt === link.captureAt && key.rootNodeId === link.rootNodeId &&
        row?.refs.some(item => item.ref === ref.ref && 'assetId' in item && item.assetId === asset.id)) matched = loaded.blobs.get(asset.id);
    } else {
      const loaded = await readAssetCompanion(blob);
      const binding = loaded.binding;
      if (binding.recordingHash === expected && binding.at === snapshot.at && binding.observedAt === snapshot.observedAt &&
        binding.rootNodeId === snapshot.rootNodeId && loaded.archive.refs.some(item => item.ref === ref.ref && 'assetId' in item && item.assetId === asset.id)) {
        matched = loaded.blobs.get(asset.id);
      }
    }
  } catch { /* The untrusted companion never returns bytes without a successful format, digest and binding check. */ }
  checkCancelled(signal);
  if (!matched) throw new ToolError('COMPANION_MISMATCH', 'The companion does not match the recording, snapshot or ref.', next);
  const revision = asset.id.slice(7);
  const { offset } = request;
  if ((offset > 0 || request.revision) && request.revision !== revision) {
    throw new ToolError('STALE_INSPECTION', 'The continuation requires the revision of this asset.', next);
  }
  if (offset >= matched.size) throw new ToolError('INVALID_OFFSET', 'The byte offset is outside this asset.', next);
  const end = Math.min(offset + Math.min(request.limit, 16_384), matched.size);
  const chunk = Buffer.from(await matched.slice(offset, end).arrayBuffer()).toString('base64');
  return result({ format: 'json', asset: { selection, outcome: 'archived', metadata: asset,
    encoding: 'base64', offset, nextOffset: end < matched.size ? end : null, revision, chunk } }, next);
}
