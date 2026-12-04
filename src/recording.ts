import { CONTROL_KEYS, MAX_STRUCTURE_NODES, SEMANTIC_ATTRIBUTES, STRUCTURE_STYLE_SET, STYLE_PROPERTIES, type CaptureBatch, type CapturedStructure, type Recording, type ElementEvidence, type Observation, type Remix, type eventWithTime } from './index';
import { validTextEdits, validTextParts } from './text';
import { structureStyleProperties } from './capture';
import { MOTION_TAG, isMotionSample, type MotionSample } from './motion';
import { DEEP_EVIDENCE_TAG, MAX_DEEP_EVIDENCE_BYTES, MAX_LINKED_BUCKETS, MAX_LINKED_REVISIONS, type DeepEvidence } from './component-css';
import { DEEP_STATE_TAG, FOLLOW_EVENTS, MAX_FOLLOW_PANELS, MAX_FOLLOW_STATE_BYTES, MAX_FOLLOW_STYLES, decodeFollowPrefix, type FollowNode, type FollowPayload, type FollowState, type FollowStateV1, type FollowWireState } from './follow';

export const MAX_RECORDING_BYTES = 128 * 1024 * 1024;
export const MAX_EVENTS = 250_000;
export const MAX_OBSERVATIONS = 50_000;

function object(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
function finite(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value); }
function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(`Invalid recording: ${message}`); }
function strings(value: unknown): value is string[] { return Array.isArray(value) && value.every(item => typeof item === 'string'); }
function attributes(value: unknown): boolean {
  return object(value) && Object.entries(value).every(([key, item]) => (SEMANTIC_ATTRIBUTES as readonly string[]).includes(key) && typeof item === 'string' && item.length <= 256);
}
function structure(value: unknown): value is CapturedStructure {
  if (!object(value) || typeof value.truncated !== 'boolean' || !Array.isArray(value.nodes) || value.nodes.length > MAX_STRUCTURE_NODES || ![undefined, STRUCTURE_STYLE_SET].includes(value.styleSet as number)) return false;
  const ids = new Set<number>();
  for (const [index, node] of value.nodes.entries()) {
    if (!object(node) || !finite(node.nodeId) || !Number.isInteger(node.nodeId) || node.nodeId < 0 || ids.has(node.nodeId) || typeof node.tag !== 'string' || !/^[a-z][a-z0-9-]*$/.test(node.tag) || ['script', 'style', 'iframe', 'object', 'embed', 'base', 'meta', 'link'].includes(node.tag) || typeof node.text !== 'string' || node.text.length > 160 || !attributes(node.attributes) || !object(node.styles) || Object.keys(node.styles).length > 64 || !Object.values(node.styles).every(item => typeof item === 'string' && item.length <= 2048)) return false;
    if (index === 0 ? node.parentId !== null : !finite(node.parentId) || !ids.has(node.parentId)) return false;
    ids.add(node.nodeId);
  }
  const nodes = new Map(value.nodes.map(node => [node.nodeId, node]));
  const childCounts = new Map<number, number>();
  for (const node of value.nodes) if (node.parentId !== null) childCounts.set(node.parentId, (childCounts.get(node.parentId) ?? 0) + 1);
  let totalText = 0;
  for (const node of value.nodes) {
    if (node.content === undefined) { totalText += node.text.length; continue; }
    if (!Array.isArray(node.content) || node.content.length > 256) return false;
    const refs = new Set<number>();
    let text = '';
    for (const part of node.content) {
      if (!object(part) || Object.keys(part).length !== 1) return false;
      if (typeof part.text === 'string') text += part.text;
      else if (finite(part.nodeId) && nodes.get(part.nodeId)?.parentId === node.nodeId && !refs.has(part.nodeId)) refs.add(part.nodeId);
      else return false;
    }
    if (text.length > 160 || text.trim().replace(/\s+/g, ' ') !== node.text || refs.size !== (childCounts.get(node.nodeId) ?? 0)) return false;
    totalText += text.length;
  }
  if (totalText > 8000) return false;
  return true;
}

function element(value: unknown): value is ElementEvidence {
  if (!object(value) || !finite(value.nodeId) || typeof value.tag !== 'string' || typeof value.selector !== 'string' || typeof value.label !== 'string' || !object(value.styles) || !strings(value.states) || !object(value.rect) || !Array.isArray(value.animations)) return false;
  if (!Object.values(value.styles).every(item => typeof item === 'string') || !['x', 'y', 'width', 'height'].every(key => finite((value.rect as Record<string, unknown>)[key]))) return false;
  if (value.attributes !== undefined && !attributes(value.attributes)) return false;
  return value.animations.every(item => object(item) && typeof item.name === 'string' && finite(item.duration) && finite(item.delay) && finite(item.iterations) && (item.infinite === undefined || typeof item.infinite === 'boolean') && typeof item.easing === 'string' && Array.isArray(item.keyframes) && item.keyframes.every(frame => object(frame) && Object.values(frame).every(v => v === null || typeof v === 'string' || finite(v))));
}

const nodeId = (value: unknown) => finite(value) && Number.isInteger(value) && value >= 0;
const record = (value: unknown) => object(value) && Object.values(value).every(item => typeof item === 'string');
/** Exactly these fields: every required one present, nothing unknown. */
const only = (value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> =>
  object(value) && required.every(key => key in value) && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
const frames = (value: unknown) => Array.isArray(value) && value.every(frame => object(frame) && Object.values(frame).every(v => v === null || typeof v === 'string' || finite(v)));
const timing = ['name', 'keyframes', 'duration', 'delay', 'easing', 'iterations'];
const timed = (item: Record<string, unknown>) => typeof item.name === 'string' && frames(item.keyframes) && finite(item.duration) && finite(item.delay) && finite(item.iterations) && typeof item.easing === 'string' && (item.infinite === undefined || typeof item.infinite === 'boolean');
/**
 * Checks a deep evidence payload exactly: a closed shape at every level, one UTF-8 bound,
 * and no resource address other than an inert token. Unknown fields anywhere are rejected, not dropped.
 */
export function readDeepEvidence(value: unknown): DeepEvidence {
  const fail = (what: string) => { throw new Error(`Invalid recording: malformed deep evidence ${what}.`); };
  if (!only(value, ['version', 'provenance', 'observedAt', 'at', 'viewport', 'rootNodeId', 'element', 'structure', 'css'], ['linked'])) fail('envelope');
  const evidence = value as Record<string, unknown>;
  assert(new TextEncoder().encode(JSON.stringify(evidence)).length <= MAX_DEEP_EVIDENCE_BYTES, 'deep evidence over its size bound.');
  if (evidence.version !== 1 || evidence.provenance !== 'live-selection' || typeof evidence.observedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(evidence.observedAt) || !finite(evidence.at) || evidence.at < 0 || !nodeId(evidence.rootNodeId)) fail('envelope');
  const link = evidence.linked;
  if (link !== undefined && (!only(link, ['captureAt', 'rootNodeId', 'key', 'mountAt', 'revision']) || !finite(link.captureAt) || link.captureAt < 0 || !nodeId(link.rootNodeId)
    || link.rootNodeId === evidence.rootNodeId || !followTargetKey(link.key) || link.key === 'root' || !finite(link.mountAt) || link.mountAt < link.captureAt
    || link.mountAt > (evidence.at as number) || !Number.isInteger(link.revision) || (link.revision as number) < 1 || (link.revision as number) > MAX_LINKED_REVISIONS)) fail('link');
  if (!only(evidence.viewport, ['width', 'height']) || !finite(evidence.viewport.width) || !finite(evidence.viewport.height)) fail('viewport');
  const picked = evidence.element;
  if (!only(picked, ['nodeId', 'tag', 'selector', 'label', 'styles', 'rect', 'states', 'animations'], ['attributes']) || !element(picked) || picked.nodeId !== evidence.rootNodeId
    || !only(picked.rect, ['x', 'y', 'width', 'height']) || !picked.animations.every(item => only(item, timing, ['infinite']))) fail('element');
  const tree = evidence.structure;
  if (!closedStructure(tree) || tree.nodes[0]?.nodeId !== evidence.rootNodeId) fail('structure');
  const css = evidence.css as Record<string, unknown>;
  if (!only(css, ['provenance', 'rules', 'keyframes', 'fontFaces', 'properties', 'pseudo', 'customProperties', 'animations', 'sheets', 'refs', 'omitted']) || !['captured', 'recomputed'].includes(css.provenance as string)) fail('css');
  const list = (key: string, required: string[], optional: string[], check: (item: Record<string, unknown>) => boolean) => {
    if (!Array.isArray(css[key]) || !(css[key] as unknown[]).every(item => only(item, required, optional) && check(item))) fail(`css ${key}`);
  };
  list('rules', ['ruleId', 'selector', 'conditions', 'nodeIds', 'states', 'declarations'], ['pseudo'], item => finite(item.ruleId) && typeof item.selector === 'string' && strings(item.conditions) && Array.isArray(item.nodeIds) && item.nodeIds.every(nodeId) && strings(item.states) && record(item.declarations) && (item.pseudo === undefined || typeof item.pseudo === 'string'));
  list('keyframes', ['name', 'conditions', 'frames'], [], item => typeof item.name === 'string' && strings(item.conditions) && Array.isArray(item.frames) && item.frames.every(frame => only(frame, ['key', 'declarations']) && typeof frame.key === 'string' && record(frame.declarations)));
  list('fontFaces', ['family', 'ruleId', 'declarations'], [], item => typeof item.family === 'string' && finite(item.ruleId) && record(item.declarations));
  list('properties', ['name', 'declarations'], [], item => typeof item.name === 'string' && record(item.declarations));
  list('pseudo', ['nodeId', 'pseudo', 'content', 'styles'], [], item => nodeId(item.nodeId) && ['::before', '::after'].includes(item.pseudo as string) && typeof item.content === 'string' && record(item.styles));
  list('customProperties', ['nodeId', 'name', 'value'], [], item => nodeId(item.nodeId) && typeof item.name === 'string' && typeof item.value === 'string');
  list('animations', ['nodeId', ...timing, 'playState'], ['infinite'], item => nodeId(item.nodeId) && timed(item) && typeof item.playState === 'string');
  list('sheets', ['index', 'kind', 'readable', 'rules'], [], item => finite(item.index) && ['inline', 'linked', 'adopted', 'shadow'].includes(item.kind as string) && typeof item.readable === 'boolean' && finite(item.rules));
  list('refs', ['ref', 'kind', 'source', 'urlClass'], [], item => typeof item.ref === 'string' && /^a\d+$/.test(item.ref) && ['image', 'font', 'other'].includes(item.kind as string) && ['same-origin', 'cross-origin', 'data', 'blob', 'other'].includes(item.urlClass as string)
    && only(item.source, [], ['nodeId', 'property', 'pseudo', 'ruleId']) && (item.source.nodeId === undefined || nodeId(item.source.nodeId)) && (item.source.ruleId === undefined || finite(item.source.ruleId))
    && (item.source.property === undefined || typeof item.source.property === 'string') && (item.source.pseudo === undefined || typeof item.source.pseudo === 'string'));
  list('omitted', ['kind', 'count', 'reason'], [], item => ['rules', 'keyframes', 'pseudo', 'animations', 'properties', 'nested', 'sheet', 'value', 'refs'].includes(item.kind as string) && finite(item.count) && typeof item.reason === 'string');
  // No URL, candidate map or bytes travel with the evidence: every url() is a ref token, omitted, or a same-document fragment.
  assert(!/url\(\s*["']?(?!asset:a\d+\)|omitted\)|#)/i.test(JSON.stringify(css)), 'component css holds a resource address.');
  return evidence as unknown as DeepEvidence;
}

const structureNode = (node: unknown) => only(node, ['nodeId', 'parentId', 'tag', 'text', 'attributes', 'styles'], ['content']);
const closedStructure = (value: unknown): value is CapturedStructure => only(value, ['nodes', 'truncated'], ['styleSet']) && structure(value) && value.nodes.every(structureNode);
let followStyleProperties: Set<string> | undefined;
const followTargetKey = (value: unknown) => typeof value === 'string' && (value === 'root' || /^aria-(controls|owns):\S{1,256}$/.test(value));
const indexes = (value: unknown) => Array.isArray(value) && value.length <= 512 && value.every((item, index) => nodeId(item) && item < MAX_FOLLOW_STYLES && (index === 0 || item > value[index - 1]));
const followNode = (node: unknown) => only(node, ['nodeId', 'parentId', 'tag', 'text', 'attributes', 'styles'], ['content']) && indexes(node.styles)
  // The node checks of a captured structure, with its styles left to the dictionary.
  && Array.isArray(node.content ?? []) && ((node.content ?? []) as unknown[]).every(part => !object(part) || !('nodeId' in part) || (only(part, ['nodeId']) && nodeId(part.nodeId)))
  && structure({ nodes: [{ ...node, parentId: null, styles: {}, ...(node.content ? { content: (node.content as object[]).filter(part => !('nodeId' in part)) } : {}) }], truncated: false });
const followTarget = (value: unknown) => {
  if (!object(value) || !followTargetKey(value.key)) return false;
  if ('full' in value) return only(value, ['key', 'full'], ['truncated']) && (value.truncated ?? false) !== undefined && [true, false, undefined].includes(value.truncated as boolean)
    && Array.isArray(value.full) && value.full.every(followNode) && structure({ nodes: (value.full as FollowNode[]).map(node => ({ ...node, styles: {} })), truncated: false });
  if ('absent' in value) return only(value, ['key', 'absent']) && value.absent === true;
  if ('omitted' in value) return only(value, ['key', 'omitted']) && only(value.omitted, ['reason', 'bytes']) && (value.omitted as Record<string, unknown>).reason === 'state-bytes' && nodeId((value.omitted as Record<string, unknown>).bytes);
  return only(value, ['key', 'truncated'], ['removed', 'upsert']) && typeof value.truncated === 'boolean'
    && (value.removed === undefined || (Array.isArray(value.removed) && value.removed.every(nodeId)))
    && (value.upsert === undefined || (Array.isArray(value.upsert) && value.upsert.length <= MAX_STRUCTURE_NODES && value.upsert.every(followNode)));
};
const followEvent = (after: unknown, at: number) => only(after, ['type', 'nodeId', 'at']) && (FOLLOW_EVENTS as readonly string[]).includes(after.type as string) && nodeId(after.nodeId) && finite(after.at) && after.at <= at;
/** Checks an observed state or end of a followed component exactly (version 1 or 2). */
export function readFollowPayload(value: unknown): FollowPayload {
  const fail = (what: string) => { throw new Error(`Invalid recording: malformed followed component ${what}.`); };
  if (!object(value) || (value.version !== 1 && value.version !== 2) || !nodeId(value.rootNodeId) || !finite(value.captureAt) || value.captureAt < 0 || !finite(value.at) || value.at < value.captureAt) fail('payload');
  const item = value as Record<string, unknown>;
  if (item.kind === 'end') {
    if (!only(item, ['version', 'kind', 'captureAt', 'rootNodeId', 'at', 'reason', 'states', 'omitted'], item.version === 2 ? ['linkedOmitted'] : []) || !['stopped', 'cancelled', 'replaced', 'detached', 'limit'].includes(item.reason as string) || !nodeId(item.states) || !nodeId(item.omitted)) fail('end');
    const linkedOmitted = item.linkedOmitted;
    if (linkedOmitted !== undefined && (!Array.isArray(linkedOmitted) || !linkedOmitted.length || linkedOmitted.length > 16 || !linkedOmitted.every(entry => only(entry, ['key', 'reason', 'count'])
      && followTargetKey(entry.key) && entry.key !== 'root' && ['revision-limit', 'bucket-limit', 'capture-failed'].includes(entry.reason as string) && nodeId(entry.count) && (entry.count as number) > 0))) fail('end');
    return item as unknown as FollowPayload;
  }
  assert(new TextEncoder().encode(JSON.stringify(item)).length <= MAX_FOLLOW_STATE_BYTES, 'followed component state over its size bound.');
  if (item.kind !== 'observed-state') fail('state');
  if (item.after !== undefined && !followEvent(item.after, item.at as number)) fail('event');
  if (item.version === 2) {
    if (!only(item, ['version', 'kind', 'captureAt', 'rootNodeId', 'at', 'settled', 'waitedMs', 'coalesced', 'stylesFrom', 'styles', 'targets'], ['after'])
      || typeof item.settled !== 'boolean' || !nodeId(item.waitedMs) || !nodeId(item.coalesced) || !nodeId(item.stylesFrom)
      || !Array.isArray(item.styles) || (item.stylesFrom as number) + item.styles.length > MAX_FOLLOW_STYLES
      || !item.styles.every(entry => Array.isArray(entry) && entry.length === 2 && (followStyleProperties ??= new Set(structureStyleProperties())).has(entry[0]) && typeof entry[1] === 'string' && entry[1].length <= 512 && !/url\(\s*["']?(?!omitted\))/i.test(entry[1]))) fail('state');
    const targets = item.targets;
    if (!Array.isArray(targets) || !targets.length || targets.length > MAX_FOLLOW_PANELS + 1 || !targets.every(followTarget) || new Set(targets.map(target => target.key)).size !== targets.length) fail('targets');
    const root = (targets as Record<string, unknown>[]).find(target => target.key === 'root');
    if (root?.full && (root.full as FollowNode[])[0]?.nodeId !== item.rootNodeId) fail('structure');
    if (root && ('absent' in root || 'omitted' in root)) fail('structure');
    return item as unknown as FollowPayload;
  }
  if (!only(item, ['version', 'kind', 'captureAt', 'rootNodeId', 'at', 'structure', 'panels'], ['after'])) fail('state');
  if (!closedStructure(item.structure) || item.structure.nodes[0]?.nodeId !== item.rootNodeId) fail('structure');
  if (!Array.isArray(item.panels) || item.panels.length > MAX_FOLLOW_PANELS || !item.panels.every(panel => only(panel, ['relation', 'targetId', 'structure']) && ['aria-controls', 'aria-owns'].includes(panel.relation as string) && typeof panel.targetId === 'string' && panel.targetId.length <= 256 && closedStructure(panel.structure))) fail('panels');
  return item as unknown as FollowPayload;
}

/**
 * The observed states of the component picked by `evidence`, reconstructed in time order, and how following ended
 * (absent: the document ended). If a version 2 sequence stops rebuilding, the states before the break are returned
 * with `broken` saying where and why; nothing after it is guessed.
 */
export function followedStates(recording: Pick<Recording, 'events'>, evidence: Pick<DeepEvidence, 'at' | 'rootNodeId'>): { states: FollowState[]; end?: Extract<FollowPayload, { kind: 'end' }>; broken?: { at: number; reason: string } } {
  const payloads = recording.events.flatMap(event => event.type === 5 && event.data.tag === DEEP_STATE_TAG ? [event.data.payload as FollowPayload] : [])
    .filter(item => item.captureAt === evidence.at && item.rootNodeId === evidence.rootNodeId).sort((a, b) => a.at - b.at);
  const decoded = decodeFollowPrefix(payloads.filter((item): item is FollowStateV1 | FollowWireState => item.kind === 'observed-state'),
    state => state.version === 1 || (closedStructure(state.structure) && state.structure.nodes[0]?.nodeId === state.rootNodeId && state.panels.every(panel => closedStructure(panel.structure))));
  return { ...decoded, end: payloads.find(item => item.kind === 'end') as Extract<FollowPayload, { kind: 'end' }> | undefined };
}

/** Deep evidence captured during the recording, in time order. */
export function listDeepEvidence(recording: Pick<Recording, 'events'>): DeepEvidence[] {
  const all = recording.events.flatMap(event => event.type === 5 && event.data.tag === DEEP_EVIDENCE_TAG ? [event.data.payload as DeepEvidence] : []).sort((a, b) => a.at - b.at);
  const linked = new Set(all.filter(item => item.linked).flatMap(item => linkedEvidence(recording, item.linked!)));
  return all.filter(item => !item.linked || linked.has(item));
}

/**
 * The linked-panel revisions of a pick that hold: each must name a followed state of that pick at `mountAt` that sent
 * its panel in full with this evidence's root, revisions of a bucket count 1, 2, … in time, at most
 * MAX_LINKED_REVISIONS per bucket and MAX_LINKED_BUCKETS per pick. Anything else is left out, never re-bound.
 */
export function linkedEvidence(recording: Pick<Recording, 'events'>, pick: Pick<DeepEvidence, 'at' | 'rootNodeId'> | { captureAt: number; rootNodeId: number }): DeepEvidence[] {
  const captureAt = 'captureAt' in pick ? pick.captureAt : pick.at;
  // The pick itself must be in the recording, and only mounts in the part of its follow that rebuilds count.
  const picked = recording.events.some(event => event.type === 5 && event.data.tag === DEEP_EVIDENCE_TAG
    && !(event.data.payload as DeepEvidence).linked && (event.data.payload as DeepEvidence).at === captureAt && (event.data.payload as DeepEvidence).rootNodeId === pick.rootNodeId);
  if (!picked) return [];
  const { states } = followedStates(recording, { at: captureAt, rootNodeId: pick.rootNodeId });
  const valid = new Set(states.map(state => state.at));
  const mounts = new Set<string>();
  const wire = recording.events.flatMap(event => event.type === 5 && event.data.tag === DEEP_STATE_TAG ? [event.data.payload as FollowPayload] : [])
    .filter((state): state is FollowWireState => state.kind === 'observed-state' && state.version === 2 && state.captureAt === captureAt && state.rootNodeId === pick.rootNodeId)
    .sort((a, b) => a.at - b.at).slice(0, states.length);
  for (const state of wire) {
    if (!valid.has(state.at)) continue;
    for (const target of state.targets) if (target.full && target.key !== 'root') mounts.add(JSON.stringify([target.key, state.at, target.full[0]!.nodeId]));
  }
  const revisions = recording.events.flatMap(event => event.type === 5 && event.data.tag === DEEP_EVIDENCE_TAG ? [event.data.payload as DeepEvidence] : [])
    .filter(item => item.linked?.captureAt === captureAt && item.linked.rootNodeId === pick.rootNodeId).sort((a, b) => a.at - b.at);
  const buckets = new Map<string, DeepEvidence[]>();
  for (const item of revisions) {
    const link = item.linked!;
    if (!mounts.has(JSON.stringify([link.key, link.mountAt, item.rootNodeId]))) continue;
    const bucket = buckets.get(link.key) ?? [];
    if (!buckets.has(link.key) && buckets.size >= MAX_LINKED_BUCKETS) continue;
    if (link.revision !== bucket.length + 1 || bucket.length >= MAX_LINKED_REVISIONS) continue;
    bucket.push(item);
    buckets.set(link.key, bucket);
  }
  return [...buckets.values()].flat().sort((a, b) => a.at - b.at);
}

/** The latest deep evidence for a node (its root or a node of its structure) captured at or before `at`; never a later one. */
export function deepEvidenceAt(recording: Pick<Recording, 'events'>, nodeId: number, at: number): DeepEvidence | undefined {
  return listDeepEvidence(recording).filter(item => item.at <= at && (item.rootNodeId === nodeId || item.structure.nodes.some(node => node.nodeId === nodeId))).at(-1);
}

export function readReplayEvent(event: unknown): eventWithTime {
  assert(object(event) && finite(event.timestamp) && Number.isInteger(event.type) && Number(event.type) >= 0 && Number(event.type) <= 6 && object(event.data), 'malformed replay event.');
  if (event.type === 2) assert(object(event.data.node) && finite(event.data.node.id), 'full snapshot is missing its document.');
  if (event.type === 5 && event.data.tag === MOTION_TAG) assert(isMotionSample(event.data.payload), 'malformed motion evidence.');
  if (event.type === 5 && event.data.tag === DEEP_EVIDENCE_TAG) readDeepEvidence(event.data.payload);
  if (event.type === 5 && event.data.tag === DEEP_STATE_TAG) readFollowPayload(event.data.payload);
  return event as unknown as eventWithTime;
}

export function readObservation(observation: unknown, duration: number): Observation {
  assert(object(observation) && finite(observation.at) && observation.at >= 0 && observation.at <= duration + 1000 && typeof observation.trigger === 'string' && element(observation.element), 'malformed element evidence.');
  if (observation.eventAt !== undefined) assert(finite(observation.eventAt) && observation.eventAt >= 0 && observation.eventAt <= observation.at, 'invalid input event time.');
  if (observation.key !== undefined) assert(observation.trigger === 'keydown' && (CONTROL_KEYS as readonly unknown[]).includes(observation.key), 'unsupported control key.');
  if (observation.panel !== undefined) {
    const panel = observation.panel;
    assert(object(panel) && ['aria-controls', 'aria-owns'].includes(String(panel.relation)) && typeof panel.targetId === 'string' && panel.targetId.length > 0 && panel.targetId.length <= 256 && element(panel.element), 'malformed panel evidence.');
    if (panel.structure !== undefined) assert(structure(panel.structure) && (!panel.structure.nodes.length || panel.structure.nodes[0].nodeId === panel.element.nodeId), 'malformed panel structure.');
  }
  return observation as unknown as Observation;
}

export function readRecording(value: unknown): Recording {
  assert(object(value) && value.format === 'walkthrough' && value.version === 1, 'unsupported format or version.');
  assert(typeof value.id === 'string' && value.id.length > 0 && typeof value.name === 'string' && typeof value.createdAt === 'string', 'missing recording identity.');
  assert(object(value.source) && typeof value.source.url === 'string' && typeof value.source.title === 'string' && object(value.source.viewport), 'missing source.');
  const viewport = value.source.viewport;
  assert(finite(viewport.width) && viewport.width > 0 && viewport.width <= 16_384 && finite(viewport.height) && viewport.height > 0 && viewport.height <= 16_384, 'unsupported viewport.');
  assert(finite(value.duration) && value.duration >= 0 && value.duration <= 3_600_000, 'duration must be under one hour.');
  assert(typeof value.complete === 'boolean' && strings(value.gaps), 'missing completeness flags.');
  assert(Array.isArray(value.events) && value.events.length >= 2 && value.events.length <= MAX_EVENTS, `expected 2–${MAX_EVENTS.toLocaleString('en-US')} replay events.`);
  let last = -Infinity;
  let fullSnapshots = 0;
  const motionTracks = new Set<number>();
  let motionSamples = 0;
  let motionAt = -1;
  for (const raw of value.events) {
    const event = readReplayEvent(raw);
    assert(event.timestamp >= last, 'events must be in time order.');
    if (event.type === 2) fullSnapshots++;
    if (event.type === 5 && event.data.tag === MOTION_TAG) {
      const sample = event.data.payload;
      assert(isMotionSample(sample) && sample.at >= motionAt && sample.at <= value.duration + 1000 && ++motionSamples <= 12_000, 'malformed or oversized motion evidence.');
      if (sample.definition) { assert(!motionTracks.has(sample.id), 'duplicate motion definition.'); motionTracks.add(sample.id); }
      assert(motionTracks.has(sample.id), 'motion state has no definition.');
      motionAt = sample.at;
    }
    if (event.type === 5 && (event.data.tag === DEEP_EVIDENCE_TAG || event.data.tag === DEEP_STATE_TAG)) assert((event.data.payload as { at: number }).at <= value.duration + 1000, 'deep evidence after the recording ends.');
    last = event.timestamp;
  }
  assert(fullSnapshots > 0, 'a full DOM snapshot is required.');
  assert(Array.isArray(value.observations) && value.observations.length <= MAX_OBSERVATIONS, 'unsupported inspection observations.');
  for (const observation of value.observations) readObservation(observation, value.duration);
  return value as unknown as Recording;
}

export function parseRecording(text: string): Recording {
  if (new TextEncoder().encode(text).byteLength > MAX_RECORDING_BYTES) throw new Error(`Recording exceeds the ${MAX_RECORDING_BYTES / 1024 / 1024} MB file limit.`);
  try { return readRecording(JSON.parse(text)); }
  catch (error) { if (error instanceof SyntaxError) throw new Error('This file is not valid JSON.'); throw error; }
}

export function readRemix(value: unknown): Remix {
  const fail = () => { throw new Error('Invalid remix: unsupported identity, selection, edits or source reference.'); };
  if (!object(value) || value.format !== 'walkthrough-remix' || value.version !== 1 || typeof value.id !== 'string' || !/^[\w-]{1,128}$/.test(value.id) || typeof value.name !== 'string' || !value.name.trim() || value.name.length > 100 || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt)) || typeof value.recordingId !== 'string' || !value.recordingId || typeof value.recordingHash !== 'string' || !/^[a-f0-9]{64}$/.test(value.recordingHash)) return fail();
  const selection = value.selection;
  const provenance = (part: Record<string, unknown>) => part.provenance === 'captured' || part.provenance === 'recomputed';
  const part = (item: unknown) => object(item) && finite(item.at) && item.at >= 0 && item.at <= 3_601_000 && element(item.element) && Number.isInteger(item.element.nodeId) && item.element.nodeId >= 0 && provenance(item);
  if (!object(selection) || !part(selection) || selection.capturedAt !== undefined && (!finite(selection.capturedAt) || selection.capturedAt < 0 || selection.capturedAt > 3_601_000) || !object(selection.overrides) || Object.keys(selection.overrides).length > STYLE_PROPERTIES.length) return fail();
  for (const [key, item] of Object.entries(selection.overrides)) if (!(STYLE_PROPERTIES as readonly string[]).includes(key) || typeof item !== 'string' || item.length > 2048 || /url\s*\(|[;{}<>]/i.test(item)) return fail();
  if (selection.text !== undefined && !validTextParts(selection.text) || selection.textOverrides !== undefined && !validTextEdits(selection.textOverrides)) return fail();
  if (selection.nodeOverrides !== undefined) {
    if (!object(selection.nodeOverrides) || Object.keys(selection.nodeOverrides).length > 1000) return fail();
    for (const [id, edits] of Object.entries(selection.nodeOverrides)) {
      if (!/^\d+$/.test(id) || !object(edits) || Object.keys(edits).length > STYLE_PROPERTIES.length) return fail();
      for (const [key, item] of Object.entries(edits)) if (!(STYLE_PROPERTIES as readonly string[]).includes(key) || typeof item !== 'string' || item.length > 2048 || /url\s*\(|[;{}<>]/i.test(item)) return fail();
    }
  }
  if (selection.linkedPanel !== undefined && (!object(selection.linkedPanel) || !part(selection.linkedPanel) || !structure(selection.linkedPanel.structure) || selection.linkedPanel.structure.nodes[0]?.nodeId !== (selection.linkedPanel.element as ElementEvidence).nodeId)) return fail();
  if (selection.structure !== undefined && (!structure(selection.structure) || selection.structure.nodes[0]?.nodeId !== (selection.element as ElementEvidence).nodeId)) return fail();
  if (selection.linkedTrigger !== undefined && !part(selection.linkedTrigger)) return fail();
  if (!object(value.options) || !['structure', 'styles', 'animations', 'states', 'interactions'].every(key => typeof (value.options as Record<string, unknown>)[key] === 'boolean') || typeof value.task !== 'string' || value.task.length > 2000 || typeof value.target !== 'string' || value.target.length > 300) return fail();
  return value as unknown as Remix;
}

export async function recordingHash(recording: Recording): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(recording)));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

// Each document starts rrweb's IDs again. Remap every reference before joining its evidence.
export function joinCaptureDocuments(startEpoch: number, duration: number, chunks: CaptureBatch[]): Pick<Recording, 'events' | 'observations' | 'duration'> {
  const nodes = new Map<string, number>();
  const styles = new Map<string, number>();
  const tracks = new Map<string, number>();
  const referenceKeys = new Set(['id', 'nodeId', 'rootId', 'parentId', 'nextId', 'previousId']);
  const id = (map: Map<string, number>, document: string, value: number) => {
    if (value < 0) return value;
    const key = `${document}:${value}`;
    if (!map.has(key)) map.set(key, map.size + 1);
    return map.get(key)!;
  };
  function remap(value: unknown, document: string, key = ''): unknown {
    if (typeof value === 'number' && referenceKeys.has(key)) return id(nodes, document, value);
    if (typeof value === 'number' && (key === 'styleId' || key === 'styleIds')) return id(styles, document, value);
    // The caller owns these decoded batches; remap in place to avoid duplicating the recording in memory.
    if (Array.isArray(value)) { for (let i = 0; i < value.length; i++) value[i] = remap(value[i], document, key); }
    else if (value && typeof value === 'object') { const object = value as Record<string, unknown>; for (const name of Object.keys(object)) object[name] = remap(object[name], document, name); }
    return value;
  }
  let firstTimestamp = Infinity;
  for (const chunk of chunks) if (chunk.events.length) firstTimestamp = Math.min(firstTimestamp, chunk.events[0]!.timestamp);
  if (!Number.isFinite(firstTimestamp)) throw new Error('No recording events were saved.');
  const offset = firstTimestamp - startEpoch;
  const events: Recording['events'] = [];
  const observations: Recording['observations'] = [];
  let motionSamples = 0;
  for (const chunk of chunks) {
    const document = chunk.documentId!;
    for (const event of chunk.events) {
      if (event.type === 5 && event.data.tag === MOTION_TAG) {
        const sample = event.data.payload as MotionSample;
        const key = `${document}:${sample.id}`;
        if (sample.definition && !tracks.has(key) && tracks.size < 256) tracks.set(key, tracks.size);
        if (!tracks.has(key) || motionSamples++ >= 12_000) continue;
        events.push({ ...event, data: { ...event.data, payload: {
          ...sample, id: tracks.get(key)!, at: Math.max(0, sample.at - offset),
          ...(sample.clockAt === undefined ? {} : { clockAt: sample.clockAt - offset }),
          ...(sample.definition ? { definition: { ...sample.definition, nodeId: id(nodes, document, sample.definition.nodeId) } } : {}),
        } } });
      } else if (event.type === 5 && event.data.tag === DEEP_EVIDENCE_TAG) {
        // Node references are remapped once, explicitly; rule and ref IDs, observedAt and viewport stay as captured.
        const evidence = readDeepEvidence(event.data.payload);
        const node = (value: number) => id(nodes, document, value);
        const link = evidence.linked ? { linked: { ...evidence.linked, rootNodeId: node(evidence.linked.rootNodeId), captureAt: Math.max(0, evidence.linked.captureAt - offset), mountAt: Math.max(0, evidence.linked.mountAt - offset) } } : {};
        const css = evidence.css;
        events.push({ ...event, data: { ...event.data, payload: {
          ...evidence, ...link, at: Math.max(0, evidence.at - offset), rootNodeId: node(evidence.rootNodeId),
          element: { ...evidence.element, nodeId: node(evidence.element.nodeId) },
          structure: remap(structuredClone(evidence.structure), document) as DeepEvidence['structure'],
          css: { ...css,
            rules: css.rules.map(rule => ({ ...rule, nodeIds: rule.nodeIds.map(node) })),
            pseudo: css.pseudo.map(item => ({ ...item, nodeId: node(item.nodeId) })),
            customProperties: css.customProperties.map(item => ({ ...item, nodeId: node(item.nodeId) })),
            animations: css.animations.map(item => ({ ...item, nodeId: node(item.nodeId) })),
            refs: css.refs.map(ref => ref.source.nodeId === undefined ? ref : { ...ref, source: { ...ref.source, nodeId: node(ref.source.nodeId) } }),
          },
        } satisfies DeepEvidence } });
      } else if (event.type === 5 && event.data.tag === DEEP_STATE_TAG) {
        // Bound to its pick by (captureAt, rootNodeId): both are rebased and remapped exactly as the evidence's.
        const item = readFollowPayload(event.data.payload);
        const node = (value: number) => id(nodes, document, value);
        const time = (value: number) => Math.max(0, value - offset);
        const after = item.kind === 'observed-state' && item.after ? { after: { ...item.after, nodeId: node(item.after.nodeId), at: time(item.after.at) } } : {};
        events.push({ ...event, data: { ...event.data, payload: item.kind === 'end'
          ? { ...item, rootNodeId: node(item.rootNodeId), captureAt: time(item.captureAt), at: time(item.at) }
          : item.version === 2 ? { ...item, rootNodeId: node(item.rootNodeId), captureAt: time(item.captureAt), at: time(item.at), ...after,
            targets: item.targets.map(target => ({ ...target,
              ...(target.full ? { full: remap(structuredClone(target.full), document) as FollowNode[] } : {}),
              ...(target.upsert ? { upsert: remap(structuredClone(target.upsert), document) as FollowNode[] } : {}),
              ...(target.removed ? { removed: target.removed.map(node) } : {}) })) }
          : { ...item, rootNodeId: node(item.rootNodeId), captureAt: time(item.captureAt), at: time(item.at),
            ...(item.after ? { after: { ...item.after, nodeId: node(item.after.nodeId), at: time(item.after.at) } } : {}),
            structure: remap(structuredClone(item.structure), document) as CapturedStructure,
            panels: item.panels.map(panel => ({ ...panel, structure: remap(structuredClone(panel.structure), document) as CapturedStructure })) } satisfies FollowPayload } });
      } else {
        const mapped = remap(event, document) as Recording['events'][number];
        if (mapped.type === 3 && mapped.data.source === 14) for (const range of mapped.data.ranges) {
          range.start = id(nodes, document, range.start); range.end = id(nodes, document, range.end);
        }
        events.push(mapped);
      }
    }
    for (const observation of chunk.observations) observations.push({
      ...remap(observation, document) as Recording['observations'][number], at: Math.max(0, observation.at - offset),
      ...(observation.eventAt === undefined ? {} : { eventAt: Math.max(0, observation.eventAt - offset) }),
    });
  }
  events.sort((a, b) => a.timestamp - b.timestamp);
  observations.sort((a, b) => a.at - b.at);
  return { events, observations, duration: Math.max(0, duration - offset) };
}

