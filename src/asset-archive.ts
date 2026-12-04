// Portable metadata. Binary bytes belong only in a separate local companion.
export const MAX_ARCHIVE_BYTES = 4 * 1024 * 1024;
export const MAX_RASTER_BYTES = 512 * 1024;
export const MAX_FONT_BYTES = 256 * 1024;
export const MAX_IMAGE_PIXELS = 1_048_576;
export const MAX_ARCHIVE_PIXELS = 4 * MAX_IMAGE_PIXELS;
export const MAX_ARCHIVE_ASSETS = 32;
export const MAX_ASSET_REFS = 64;
export const MAX_LINKED_ARCHIVE_SNAPSHOTS = 8;

const mediaTypes = ['image/png', 'image/jpeg', 'image/webp', 'font/woff2'] as const;
const omissionReasons = ['unavailable', 'permission-denied', 'unsupported-url', 'private-query', 'unsupported-type', 'invalid-bytes', 'byte-limit', 'pixel-limit', 'slot-limit', 'cancelled'] as const;
export type ArchiveMediaType = typeof mediaTypes[number];
export type AssetOmission = typeof omissionReasons[number];
export interface ArchivedAsset {
  id: string;
  mediaType: ArchiveMediaType;
  byteLength: number;
  width?: number;
  height?: number;
}
export interface AssetArchive {
  version: 1;
  assets: ArchivedAsset[];
  refs: ({ ref: string; assetId: string } | { ref: string; omission: AssetOmission })[];
}

export const assetByteLimit = (type: ArchiveMediaType) => type === 'font/woff2' ? MAX_FONT_BYTES : MAX_RASTER_BYTES;

const exact = (value: object, ...keys: string[]) => Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const integer = (value: unknown, limit: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= limit;

export function readAssetArchive(value: unknown): AssetArchive {
  const invalid = () => { throw new Error('Invalid asset archive metadata.'); };
  if (!object(value) || !exact(value, 'version', 'assets', 'refs') || value.version !== 1 ||
    !Array.isArray(value.assets) || value.assets.length > MAX_ARCHIVE_ASSETS || !Array.isArray(value.refs) || value.refs.length > MAX_ASSET_REFS) return invalid();
  const ids = new Set<string>(), refs = new Set<string>();
  let bytes = 0, pixels = 0;
  for (const asset of value.assets) {
    if (!object(asset) || typeof asset.id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(asset.id) ||
      ids.has(asset.id) || !(mediaTypes as readonly unknown[]).includes(asset.mediaType)) return invalid();
    const mediaType = asset.mediaType as ArchiveMediaType;
    if (!integer(asset.byteLength, assetByteLimit(mediaType))) return invalid();
    bytes += asset.byteLength;
    if (mediaType === 'font/woff2') {
      if (!exact(asset, 'id', 'mediaType', 'byteLength')) return invalid();
    } else {
      if (!exact(asset, 'id', 'mediaType', 'byteLength', 'width', 'height') ||
        !integer(asset.width, MAX_IMAGE_PIXELS) || !integer(asset.height, MAX_IMAGE_PIXELS) || asset.width * asset.height > MAX_IMAGE_PIXELS) return invalid();
      pixels += asset.width * asset.height;
    }
    ids.add(asset.id);
  }
  if (bytes > MAX_ARCHIVE_BYTES || pixels > MAX_ARCHIVE_PIXELS) return invalid();
  const used = new Set<string>();
  for (const entry of value.refs) {
    if (!object(entry) || typeof entry.ref !== 'string' || !/^a\d{1,5}$/.test(entry.ref) || refs.has(entry.ref)) return invalid();
    if (exact(entry, 'ref', 'assetId') && typeof entry.assetId === 'string' && ids.has(entry.assetId)) used.add(entry.assetId);
    else if (!exact(entry, 'ref', 'omission') || !(omissionReasons as readonly unknown[]).includes(entry.omission)) return invalid();
    refs.add(entry.ref);
  }
  if (used.size !== ids.size) return invalid();
  return value as unknown as AssetArchive;
}

export async function assetId(bytes: Uint8Array<ArrayBuffer>) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return `sha256:${[...digest].map(byte => byte.toString(16).padStart(2, '0')).join('')}`;
}

// Inspect encoded dimensions before handing bytes to a decoder. Animated formats are outside v1.
export function assetDimensions(type: ArchiveMediaType, bytes: Uint8Array<ArrayBuffer>): { width?: undefined; height?: undefined } | { width: number; height: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (at: number, length: number) => String.fromCharCode(...bytes.subarray(at, at + length));
  if (type === 'font/woff2') {
    if (bytes.length >= 48 && ascii(0, 4) === 'wOF2' && view.getUint32(8) === bytes.length &&
      view.getUint16(12) > 0 && view.getUint32(16) <= 2 * 1024 * 1024 && view.getUint32(16) > 0) return {};
    return undefined;
  }
  if (type === 'image/png') {
    if (bytes.length < 33 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a ||
      view.getUint32(8) !== 13 || ascii(12, 4) !== 'IHDR') return undefined;
    for (let at = 8; at + 12 <= bytes.length;) {
      const size = view.getUint32(at);
      if (size > bytes.length - at - 12 || ascii(at + 4, 4) === 'acTL') return undefined;
      if (ascii(at + 4, 4) === 'IEND') return { width: view.getUint32(16), height: view.getUint32(20) };
      at += size + 12;
    }
  } else if (type === 'image/jpeg') {
    if (bytes.length < 4 || view.getUint16(0) !== 0xffd8) return undefined;
    for (let at = 2; at + 4 <= bytes.length;) {
      if (bytes[at++] !== 0xff) return undefined;
      while (bytes[at] === 0xff) at++;
      const marker = bytes[at++]!;
      if (marker === 0xda || marker === 0xd9 || at + 2 > bytes.length) return undefined;
      const length = view.getUint16(at);
      if (length < 2 || length > bytes.length - at) return undefined;
      if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 7) return { width: view.getUint16(at + 5), height: view.getUint16(at + 3) };
      at += length;
    }
  } else if (bytes.length >= 25 && ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') {
    if (view.getUint32(4, true) !== bytes.length - 8) return undefined;
    const chunk = ascii(12, 4);
    const size = view.getUint32(16, true);
    if (size > bytes.length - 20) return undefined;
    if (chunk === 'VP8X' && size === 10 && !(bytes[20]! & 2)) {
      return { width: 1 + bytes[24]! + bytes[25]! * 256 + bytes[26]! * 65_536,
        height: 1 + bytes[27]! + bytes[28]! * 256 + bytes[29]! * 65_536 };
    }
    if (chunk === 'VP8L' && size >= 5 && bytes[20] === 0x2f) {
      const packed = view.getUint32(21, true);
      return { width: 1 + (packed & 0x3fff), height: 1 + ((packed >>> 14) & 0x3fff) };
    }
    if (chunk === 'VP8 ' && size >= 10 && ascii(23, 3) === '\x9d\x01\x2a') {
      return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
    }
  }
  return undefined;
}

export interface AssetBinding {
  recordingHash: string;
  rootNodeId: number;
  at: number;
  observedAt: string;
}

export async function verifyAssetBlobs(archive: AssetArchive, blobs: ReadonlyMap<string, Blob>) {
  readAssetArchive(archive);
  if (blobs.size !== archive.assets.length) throw new Error('Invalid asset companion files.');
  for (const asset of archive.assets) {
    const blob = blobs.get(asset.id);
    if (!blob || blob.size !== asset.byteLength || blob.type !== asset.mediaType) throw new Error('Invalid asset companion file.');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const dimensions = assetDimensions(asset.mediaType, bytes);
    if (!dimensions || (dimensions.width !== asset.width || dimensions.height !== asset.height) ||
      await assetId(bytes) !== asset.id) throw new Error('Asset companion file failed validation.');
  }
}

const validateBinding = (value: unknown): value is AssetBinding => object(value) && exact(value, 'recordingHash', 'rootNodeId', 'at', 'observedAt') &&
  typeof value.recordingHash === 'string' && /^[a-f0-9]{64}$/.test(value.recordingHash) &&
  typeof value.rootNodeId === 'number' && Number.isSafeInteger(value.rootNodeId) && value.rootNodeId >= 0 &&
  typeof value.at === 'number' && value.at >= 0 && value.at <= 3_601_000 &&
  typeof value.observedAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.observedAt);

const companionKind = 'walkthrough-asset-companion';
const maxHeader = 32 * 1024;

// A four-byte header length precedes the JSON manifest, then the raw bytes in asset order.
function companionFile(value: object, assets: ArchivedAsset[], blobs: ReadonlyMap<string, Blob>, headerLimit: number) {
  const header = new TextEncoder().encode(JSON.stringify(value));
  if (header.byteLength > headerLimit) throw new Error('Asset companion metadata is too large.');
  const prefix = new DataView(new ArrayBuffer(4));
  prefix.setUint32(0, header.byteLength);
  return new Blob([prefix.buffer, header, ...assets.map(item => blobs.get(item.id)!)], { type: 'application/octet-stream' });
}

async function companionHeader(file: Blob, headerLimit: number) {
  if (file.size < 4 || file.size > 4 + headerLimit + MAX_ARCHIVE_BYTES) throw new Error('Invalid asset companion size.');
  const size = new DataView(await file.slice(0, 4).arrayBuffer()).getUint32(0);
  if (!size || size > headerLimit || size + 4 > file.size) throw new Error('Invalid asset companion header.');
  const header: unknown = JSON.parse(await file.slice(4, 4 + size).text());
  return { header, offset: size + 4 };
}

async function companionBlobs(file: Blob, archive: AssetArchive, offset: number) {
  const blobs = new Map<string, Blob>();
  for (const asset of archive.assets) {
    blobs.set(asset.id, file.slice(offset, offset + asset.byteLength, asset.mediaType));
    offset += asset.byteLength;
  }
  if (offset !== file.size) throw new Error('Invalid asset companion length.');
  await verifyAssetBlobs(archive, blobs);
  return blobs;
}

export async function packAssetCompanion(binding: AssetBinding, archive: AssetArchive, blobs: ReadonlyMap<string, Blob>) {
  if (!validateBinding(binding)) throw new Error('Invalid asset companion binding.');
  await verifyAssetBlobs(archive, blobs);
  return companionFile({ kind: companionKind, version: 1, binding, archive }, archive.assets, blobs, maxHeader);
}

export async function readAssetCompanion(file: Blob) {
  const { header, offset } = await companionHeader(file, maxHeader);
  if (!object(header) || !exact(header, 'kind', 'version', 'binding', 'archive') || header.kind !== companionKind ||
    header.version !== 1 || !validateBinding(header.binding)) throw new Error('Invalid asset companion binding.');
  const archive = readAssetArchive(header.archive);
  return { binding: header.binding, archive, blobs: await companionBlobs(file, archive, offset) };
}

export interface SnapshotAssetArchive {
  at: number;
  observedAt: string;
  rootNodeId: number;
  archive: AssetArchive;
}

export interface LinkedAssetBucketKey {
  captureAt: number;
  rootNodeId: number;
  key: `${'aria-controls' | 'aria-owns'}:${string}`;
}

export interface LinkedAssetBucket {
  bucket: LinkedAssetBucketKey;
  assets: ArchivedAsset[];
  snapshots: (Omit<SnapshotAssetArchive, 'archive'> & { refs: AssetArchive['refs'] })[];
}

const validTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 3_601_000;
const validNode = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function readLinkedAssetBucket(value: unknown): LinkedAssetBucket {
  const invalid = () => { throw new Error('Invalid linked asset archive metadata.'); };
  if (!object(value) || !exact(value, 'bucket', 'assets', 'snapshots') || !object(value.bucket) ||
    !exact(value.bucket, 'captureAt', 'rootNodeId', 'key') || !validTime(value.bucket.captureAt) ||
    !validNode(value.bucket.rootNodeId) || typeof value.bucket.key !== 'string' ||
    !/^aria-(controls|owns):\S{1,256}$/u.test(value.bucket.key) ||
    !Array.isArray(value.assets) || value.assets.length > MAX_ARCHIVE_ASSETS ||
    !Array.isArray(value.snapshots) || !value.snapshots.length || value.snapshots.length > MAX_LINKED_ARCHIVE_SNAPSHOTS) return invalid();

  const assets = readAssetArchive(archiveAssets(value.assets)).assets;
  const byId = new Map(assets.map(asset => [asset.id, asset]));
  const used = new Set<string>();
  const seen = new Set<string>();
  for (const row of value.snapshots) {
    if (!object(row) || !exact(row, 'at', 'observedAt', 'rootNodeId', 'refs') || !validTime(row.at) ||
      row.at < value.bucket.captureAt || !validNode(row.rootNodeId) || typeof row.observedAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(row.observedAt) ||
      !Number.isFinite(Date.parse(row.observedAt)) || !Array.isArray(row.refs) || row.refs.length > MAX_ASSET_REFS) return invalid();
    const identity = JSON.stringify([row.at, row.observedAt, row.rootNodeId]);
    if (seen.has(identity)) return invalid();
    seen.add(identity);
    const ids = new Set(row.refs.flatMap(ref => object(ref) && typeof ref.assetId === 'string' ? [ref.assetId] : []));
    readAssetArchive({ version: 1, assets: [...ids].map(id => byId.get(id)), refs: row.refs });
    for (const id of ids) used.add(id);
  }
  if (used.size !== assets.length) return invalid();
  return value as unknown as LinkedAssetBucket;
}

function archiveAssets(assets: unknown[]) {
  return { version: 1 as const, assets: assets as ArchivedAsset[], refs: assets.map((asset, index) =>
    ({ ref: `a${index + 1}`, assetId: object(asset) ? asset.id as string : '' })) };
}

const maxBucketHeader = 64 * 1024;
const validRecordingHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

export async function packLinkedAssetCompanion(recordingHash: string, value: LinkedAssetBucket, blobs: ReadonlyMap<string, Blob>) {
  if (!validRecordingHash(recordingHash)) throw new Error('Invalid asset companion binding.');
  const bucket = readLinkedAssetBucket(value);
  await verifyAssetBlobs(archiveAssets(bucket.assets), blobs);
  return companionFile({ kind: companionKind, version: 2, recordingHash, bucket }, bucket.assets, blobs, maxBucketHeader);
}

export async function readLinkedAssetCompanion(file: Blob) {
  const { header, offset } = await companionHeader(file, maxBucketHeader);
  if (!object(header) || !exact(header, 'kind', 'version', 'recordingHash', 'bucket') ||
    header.kind !== companionKind || header.version !== 2 || !validRecordingHash(header.recordingHash)) {
    throw new Error('Invalid linked asset companion binding.');
  }
  const bucket = readLinkedAssetBucket(header.bucket);
  return { recordingHash: header.recordingHash, bucket, blobs: await companionBlobs(file, archiveAssets(bucket.assets), offset) };
}

export function recordingLinkedAssetBucket(recording: object, link: LinkedAssetBucketKey) {
  const entries = (recording as { assetArchives?: unknown }).assetArchives;
  if (!Array.isArray(entries) || entries.length > 4) return undefined;
  const matching = entries.filter(entry => object(entry) && object(entry.bucket) && entry.bucket.captureAt === link.captureAt &&
    entry.bucket.rootNodeId === link.rootNodeId && entry.bucket.key === link.key);
  if (matching.length !== 1) return undefined;
  try { return readLinkedAssetBucket(matching[0]); }
  catch { return undefined; }
}

export function snapshotAssetOmission(recording: object, snapshot: {
  at: number; observedAt: string; rootNodeId: number; linked?: LinkedAssetBucketKey;
}) {
  const values = (recording as { assetOmissions?: unknown }).assetOmissions;
  if (!Array.isArray(values) || values.length > 64) return undefined;
  const link = snapshot.linked;
  const match = values.some(item => object(item) && item.reason === 'slot-limit' && item.at === snapshot.at &&
    item.observedAt === snapshot.observedAt && item.rootNodeId === snapshot.rootNodeId &&
    (link ? object(item.linked) && item.linked.key === link.key && item.linked.captureAt === link.captureAt &&
      item.linked.rootNodeId === link.rootNodeId : item.linked === undefined));
  return match ? 'slot-limit' as const : undefined;
}

export function snapshotAssetArchive(recording: object, snapshot: {
  at: number; observedAt: string; rootNodeId: number; css: { refs: { ref: string }[] }; linked?: LinkedAssetBucketKey;
}) {
  const entries = (recording as { assetArchives?: unknown }).assetArchives;
  if (!Array.isArray(entries) || entries.length > 4) return undefined;
  const known = new Set(snapshot.css.refs.map(ref => ref.ref));
  if (snapshot.linked) {
    const bucket = recordingLinkedAssetBucket(recording, snapshot.linked);
    const row = bucket?.snapshots.find(item => item.at === snapshot.at && item.observedAt === snapshot.observedAt &&
      item.rootNodeId === snapshot.rootNodeId);
    if (!bucket || !row || !row.refs.every(ref => known.has(ref.ref))) return undefined;
    const referenced = new Set(row.refs.flatMap(ref => 'assetId' in ref ? [ref.assetId] : []));
    return { version: 1 as const, assets: bucket.assets.filter(asset => referenced.has(asset.id)), refs: row.refs };
  }
  for (const entry of entries) {
    if (!object(entry) || !exact(entry, 'at', 'observedAt', 'rootNodeId', 'archive') ||
      entry.at !== snapshot.at || entry.observedAt !== snapshot.observedAt || entry.rootNodeId !== snapshot.rootNodeId) continue;
    try {
      const archive = readAssetArchive(entry.archive);
      if (archive.refs.every(ref => known.has(ref.ref))) return archive;
    } catch { /* A malformed optional archive must not hide the original snapshot. */ }
  }
  return undefined;
}
