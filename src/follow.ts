import type { CapturedStructure, StructureNode } from './index';
import { STRUCTURE_STYLE_SET } from './index';
import { captureStructure, findControlledPanel } from './capture';

export const DEEP_STATE_TAG = 'walkthrough:deep-state';
export const MAX_FOLLOW_STATES = 64;
export const MAX_FOLLOW_BYTES = 1_000_000;
export const MAX_FOLLOW_STATE_BYTES = 160_000;
export const MAX_FOLLOW_PANELS = 4;
export const MAX_FOLLOW_STYLES = 8192;
/** A state is taken once the followed DOM has been quiet this long and no finite animation runs in it… */
export const FOLLOW_QUIET_MS = 150;
/** …or this long after the first change, whichever comes first; then it is marked `settled: false`. */
export const FOLLOW_SETTLE_MAX_MS = 1000;
/** New content visible this long before the user acts again is recorded as its own state, settled or not. */
export const FOLLOW_SEEN_MS = 50;
const PRIVATE = '[data-private],[data-walkthrough-block],[data-recorder-controls],.rr-block,.rr-mask';
export const FOLLOW_EVENTS = ['pointerover', 'pointerout', 'click', 'focusin', 'focusout', 'change', 'keydown', 'transitionend', 'animationend'] as const;

/** The user event closest before a state, inside the followed root or its panels. It is an association in time, not a cause. */
export interface FollowEvent { type: typeof FOLLOW_EVENTS[number]; nodeId: number; at: number }
export interface FollowPanel { relation: 'aria-controls' | 'aria-owns'; targetId: string; structure: CapturedStructure }

/** A structure node on the wire: `styles` are indexes into the follow's style dictionary, sorted ascending. */
export interface FollowNode extends Omit<StructureNode, 'styles'> { styles: number[] }
/**
 * One followed target in one state. Exactly one of: `full` (first mount, or a remount: a different element now holds
 * the target), a node delta from this target's previous state (`removed` ids, `upsert` whole nodes; child order is in
 * each parent's `content`), `absent` (it was present and is gone), or `omitted` (its full structure alone exceeds the
 * per-state bound; nothing of it is in this state and its next appearance is full again). Unchanged targets are left out.
 */
export interface FollowTarget {
  key: 'root' | `${'aria-controls' | 'aria-owns'}:${string}`;
  full?: FollowNode[];
  removed?: number[];
  upsert?: FollowNode[];
  truncated?: boolean;
  absent?: true;
  omitted?: { reason: 'state-bytes'; bytes: number };
}
/**
 * One observed state of a picked component, as sent: changes of its subtree (`root`) and of the panels it controls.
 * `styles` appends to the follow's style dictionary ([property, value], indexed from `stylesFrom`).
 * `settled` is true only if the DOM was quiet and no finite animation ran in a target when it was taken;
 * `waitedMs` is the time from the first change to the snapshot, `coalesced` the changes and events folded into it.
 */
export interface FollowWireState {
  version: 2; kind: 'observed-state'; captureAt: number; rootNodeId: number; at: number; after?: FollowEvent;
  settled: boolean; waitedMs: number; coalesced: number;
  stylesFrom: number; styles: [string, string][];
  targets: FollowTarget[];
}
/** Version 1 (until 0.1.1): full structures in every state. Still read. */
export interface FollowStateV1 { version: 1; kind: 'observed-state'; captureAt: number; rootNodeId: number; at: number; after?: FollowEvent; structure: CapturedStructure; panels: FollowPanel[] }
/** `linkedOmitted`: panel revisions not captured as linked evidence, per panel and reason (version 2). */
export interface FollowEnd { version: 1 | 2; kind: 'end'; captureAt: number; rootNodeId: number; at: number; reason: 'stopped' | 'cancelled' | 'replaced' | 'detached' | 'limit'; states: number; omitted: number; linkedOmitted?: LinkedOmission[] }
export interface LinkedOmission { key: Exclude<FollowTarget['key'], 'root'>; reason: 'revision-limit' | 'bucket-limit' | 'capture-failed'; count: number }
/** A panel present in an emitted state: `mountAt` is the state that sent it in full. */
export interface FollowedPanel { key: Exclude<FollowTarget['key'], 'root'>; element: Element; mountAt: number }
export type FollowPayload = FollowStateV1 | FollowWireState | FollowEnd;
/**
 * A reconstructed observed state: the full subtree and panels as rendered at `at`. `captureAt` and `rootNodeId` bind
 * it to the deep evidence of the pick. `settled` and the rest are absent for version 1, which did not wait.
 * `omittedPanels` names panels present but not recorded in this state.
 */
export interface FollowState {
  version: 1 | 2; kind: 'observed-state'; captureAt: number; rootNodeId: number; at: number; after?: FollowEvent;
  structure: CapturedStructure; panels: FollowPanel[];
  settled?: boolean; waitedMs?: number; coalesced?: number;
  omittedPanels?: { key: string; reason: 'state-bytes'; bytes: number }[];
}

const bytesOf = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const sameNode = (a: FollowNode, b: FollowNode) => JSON.stringify(a) === JSON.stringify(b);

/** Rebuilds a target's nodes from its previous nodes and a delta, in capture order (depth first, following content). */
export function applyFollowDelta(nodes: FollowNode[], removed: number[], upsert: FollowNode[]): FollowNode[] {
  const map = new Map(nodes.map(node => [node.nodeId, node]));
  for (const id of removed) map.delete(id);
  for (const node of upsert) map.set(node.nodeId, node);
  const ordered: FollowNode[] = [];
  const visit = (node: FollowNode) => {
    ordered.push(node);
    for (const part of node.content ?? []) if ('nodeId' in part) { const child = map.get(part.nodeId); if (child?.parentId === node.nodeId) visit(child); }
  };
  for (const node of map.values()) if (node.parentId === null) visit(node);
  if (ordered.length !== map.size || ordered.filter(node => node.parentId === null).length > 1) throw new Error('Followed nodes do not form one tree.');
  return ordered;
}

/**
 * Turns the wire states of one follow (time order) into full structures. Throws if a delta does not apply:
 * a missing state would make every later one wrong, so a broken sequence is an error, never a guess.
 * Use `decodeFollowPrefix` to keep the states before the break.
 */
export function decodeFollowStates(states: (FollowStateV1 | FollowWireState)[]): FollowState[] {
  const dictionary: [string, string][] = [];
  const current = new Map<string, { nodes: FollowNode[]; truncated: boolean }>();
  return states.map(state => {
    if (state.version === 1) return state;
    if (state.stylesFrom !== dictionary.length) throw new Error('Followed states skip a style dictionary entry.');
    dictionary.push(...state.styles);
    const omittedPanels: NonNullable<FollowState['omittedPanels']> = [];
    for (const target of state.targets) {
      if (target.absent || target.omitted) {
        current.delete(target.key);
        if (target.omitted) omittedPanels.push({ key: target.key, ...target.omitted });
      } else if (target.full) current.set(target.key, { nodes: target.full, truncated: target.truncated ?? false });
      else {
        const previous = current.get(target.key);
        if (!previous) throw new Error(`Followed state changes ${target.key} before its full structure.`);
        current.set(target.key, { nodes: applyFollowDelta(previous.nodes, target.removed ?? [], target.upsert ?? []), truncated: target.truncated ?? previous.truncated });
      }
    }
    const expand = ({ nodes, truncated }: { nodes: FollowNode[]; truncated: boolean }): CapturedStructure => ({
      nodes: nodes.map(node => ({ ...node, styles: Object.fromEntries(node.styles.map(index => {
        const entry = dictionary[index];
        if (!entry) throw new Error('Followed node uses an unknown style.');
        return entry;
      })) })),
      truncated, styleSet: STRUCTURE_STYLE_SET,
    });
    const root = current.get('root');
    if (!root) throw new Error('Followed state has no root structure.');
    const { version, kind, captureAt, rootNodeId, at, after, settled, waitedMs, coalesced } = state;
    return {
      version, kind, captureAt, rootNodeId, at, ...(after ? { after } : {}), settled, waitedMs, coalesced,
      structure: expand(root),
      panels: [...current].filter(([key]) => key !== 'root').map(([key, value]) => {
        const [relation, ...rest] = key.split(':');
        return { relation: relation as FollowPanel['relation'], targetId: rest.join(':'), structure: expand(value) };
      }),
      ...(omittedPanels.length ? { omittedPanels } : {}),
    };
  });
}

/**
 * Follows a picked root until stopped. After a user event inside it (or its panels) or a DOM change there, it waits
 * until the DOM is quiet and no finite animation runs, at most FOLLOW_SETTLE_MAX_MS, then records what changed.
 * It never clicks or hovers. Without an end payload (the page unloaded), states run until the document ends.
 * `linked.onState` is told, after each emitted state, which panels it holds, so the caller can capture their evidence;
 * `linked.omitted` is asked at the end for the revisions it left out.
 */
export function startRootFollow(root: Element, getNodeId: (element: Element) => number, now: () => number, captureAt: number, emit: (payload: FollowPayload) => void,
  linked?: { onState: (at: number, panels: FollowedPanel[]) => void; omitted: () => LinkedOmission[] }): (reason: FollowEnd['reason']) => void {
  const rootNodeId = getNodeId(root);
  const doc = root.ownerDocument;
  let states = 0, omitted = 0, bytes = 0, ended = false, lastEvent: FollowEvent | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined, firstChange = 0, lastChange = 0, coalesced = 0, contentChanged = false, contentAt = 0;
  const dictionary = new Map<string, number>();
  let dictionarySize = 0;
  /** What the reader holds for each target after the last emitted state, and which element produced it. */
  const known = new Map<FollowTarget['key'], { element: Element; nodes: FollowNode[]; truncated: boolean; mountAt: number }>();
  const panels = () => {
    const found: { relation: FollowPanel['relation']; targetId: string; panel: Element }[] = [];
    for (const control of [root, ...root.querySelectorAll('[aria-controls],[aria-owns]')]) {
      const linked = findControlledPanel(control);
      if (linked && !root.contains(linked.panel) && !linked.panel.closest(PRIVATE) && !found.some(item => item.panel === linked.panel)) found.push(linked);
      if (found.length >= MAX_FOLLOW_PANELS) break;
    }
    return found;
  };
  let watched: Element[] = [root];
  const inside = (node: Node) => watched.some(element => element.contains(node));
  const end = (reason: FollowEnd['reason']) => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    mutations.disconnect();
    for (const type of FOLLOW_EVENTS) doc.removeEventListener(type, listener, true);
    const linkedOmitted = linked?.omitted().filter(item => item.count > 0) ?? [];
    emit({ version: 2, kind: 'end', captureAt, rootNodeId, at: now(), reason, states, omitted, ...(linkedOmitted.length ? { linkedOmitted } : {}) });
  };
  /** A finite animation or transition still running in a followed element: its end is a state the user will see. */
  const pendingMotion = () => watched.some(element => element.getAnimations({ subtree: true }).some(animation =>
    animation.playState === 'running' && Number.isFinite(Number(animation.effect?.getComputedTiming().endTime))));
  /** `beforeInput`: the user acts while new content is still settling; the content they saw is taken now, as it is. */
  const snapshot = (beforeInput = false) => {
    clearTimeout(timer);
    timer = undefined;
    if (ended) return;
    if (!root.isConnected) { end('detached'); return; }
    const at = now();
    const quiet = at - lastChange >= FOLLOW_QUIET_MS;
    const moving = pendingMotion();
    if (!beforeInput && (!quiet || moving) && at - firstChange < FOLLOW_SETTLE_MAX_MS) {
      timer = setTimeout(() => snapshot(), Math.min(FOLLOW_QUIET_MS, FOLLOW_SETTLE_MAX_MS - (at - firstChange)));
      return;
    }
    const newStyles: [string, string][] = [];
    const encode = (structure: CapturedStructure): FollowNode[] => structure.nodes.map(node => ({ ...node, styles: Object.entries(node.styles).map(([property, value]) => {
      const key = `${property}\n${value}`;
      let index = dictionary.get(key);
      if (index === undefined) { index = dictionarySize + newStyles.length; dictionary.set(key, index); newStyles.push([property, value]); }
      return index;
    }).sort((a, b) => a - b) }));
    const current = [
      { key: 'root' as const, element: root },
      ...panels().map(({ relation, targetId, panel }) => ({ key: `${relation}:${targetId}` as const, element: panel, relation, targetId })),
    ];
    watched = current.map(item => item.element);
    const targets: FollowTarget[] = [];
    const next = new Map(known);
    for (const item of current) {
      const structure = captureStructure(item.element, getNodeId);
      const nodes = encode(structure);
      const previous = known.get(item.key);
      if (!previous || previous.element !== item.element) {
        targets.push({ key: item.key, full: nodes, ...(structure.truncated ? { truncated: true } : {}) });
        next.set(item.key, { element: item.element, nodes, truncated: structure.truncated, mountAt: at });
        continue;
      } else {
        const before = new Map(previous.nodes.map(node => [node.nodeId, node]));
        const ids = new Set(nodes.map(node => node.nodeId));
        const removed = previous.nodes.filter(node => !ids.has(node.nodeId)).map(node => node.nodeId);
        const upsert = nodes.filter(node => { const old = before.get(node.nodeId); return !old || !sameNode(old, node); });
        if (!removed.length && !upsert.length && previous.truncated === structure.truncated) continue;
        targets.push({ key: item.key, ...(removed.length ? { removed } : {}), ...(upsert.length ? { upsert } : {}), truncated: structure.truncated });
      }
      next.set(item.key, { element: item.element, nodes, truncated: structure.truncated, mountAt: previous.mountAt });
    }
    for (const key of known.keys()) if (!current.some(item => item.key === key)) { targets.push({ key, absent: true }); next.delete(key); }
    const folded = coalesced;
    coalesced = 0;
    contentChanged = false;
    if (!targets.length) { rollback(newStyles); return; }
    const state: FollowWireState = {
      version: 2, kind: 'observed-state', captureAt, rootNodeId, at, ...(lastEvent && at - lastEvent.at <= FOLLOW_SETTLE_MAX_MS + 1000 ? { after: lastEvent } : {}),
      settled: quiet && !moving, waitedMs: Math.round(at - firstChange), coalesced: folded, stylesFrom: dictionarySize, styles: newStyles, targets,
    };
    // A panel too large for one state is left out, said so, and sent full when it next fits.
    let size = bytesOf(state);
    for (const target of [...targets].sort((a, b) => bytesOf(b) - bytesOf(a))) {
      if (size <= MAX_FOLLOW_STATE_BYTES || target.key === 'root') break;
      const index = targets.indexOf(target), weight = bytesOf(target);
      targets[index] = { key: target.key, omitted: { reason: 'state-bytes', bytes: weight } };
      next.delete(target.key);
      size = bytesOf(state);
    }
    if (size > MAX_FOLLOW_STATE_BYTES) { omitted++; rollback(newStyles); return; }
    if (states >= MAX_FOLLOW_STATES || bytes + size > MAX_FOLLOW_BYTES) { omitted++; rollback(newStyles); end('limit'); return; }
    // Dictionary entries are kept only once a state that carries them is emitted.
    dictionarySize += newStyles.length;
    if (dictionarySize > MAX_FOLLOW_STYLES) { omitted++; end('limit'); return; }
    known.clear();
    for (const [key, value] of next) known.set(key, value);
    states++; bytes += size;
    emit(state);
    linked?.onState(at, [...known].flatMap(([key, value]) => key === 'root' ? [] : [{ key, element: value.element, mountAt: value.mountAt }]));
  };
  const rollback = (newStyles: [string, string][]) => {
    for (const [property, value] of newStyles) dictionary.delete(`${property}\n${value}`);
  };
  const change = () => {
    if (ended) return;
    const at = now();
    if (!timer) firstChange = at;
    lastChange = at;
    coalesced++;
    timer ??= setTimeout(() => snapshot(), FOLLOW_QUIET_MS);
  };
  const listener = (event: Event) => {
    const target = event.composedPath()[0];
    if (!(target instanceof Element) || target.closest(PRIVATE) || !inside(target)) return;
    const input = event.type !== 'transitionend' && event.type !== 'animationend';
    // Capture phase: this runs before the page reacts, so a pending change is recorded as the user saw it.
    // Content shown at least FOLLOW_SEEN_MS: steps of one pointer gesture do not split a state.
    if (input && timer && contentChanged && now() - contentAt >= FOLLOW_SEEN_MS) snapshot(true);
    const nodeId = getNodeId(target);
    if (nodeId >= 0 && input) lastEvent = { type: event.type as FollowEvent['type'], nodeId, at: now() };
    change();
  };
  // ponytail: the whole document is observed and filtered, since a panel can mount anywhere; scope it if profiling says so.
  const mutations = new MutationObserver(records => {
    // A change inside a followed element, or a panel mounting or unmounting anywhere.
    const linked = panels().map(item => item.panel);
    const touched = records.filter(record => inside(record.target));
    if (touched.some(record => record.type !== 'attributes')) { contentChanged = true; contentAt = now(); }
    if (touched.length || linked.length !== watched.length - 1 || linked.some((panel, index) => watched[index + 1] !== panel)) change();
  });
  mutations.observe(doc, { subtree: true, childList: true, characterData: true, attributes: true });
  for (const type of FOLLOW_EVENTS) doc.addEventListener(type, listener, true);
  // The first state is the component as picked.
  firstChange = lastChange = now() - FOLLOW_QUIET_MS;
  timer = setTimeout(() => snapshot(), 0);
  return end;
}

/** The states that rebuild, and where and why the sequence broke: later states are not shown, since they would be wrong. */
export function decodeFollowPrefix(states: (FollowStateV1 | FollowWireState)[], valid: (state: FollowState) => boolean = () => true): { states: FollowState[]; broken?: { at: number; reason: string } } {
  const decoded: FollowState[] = [];
  for (let count = 1; count <= states.length; count++) {
    try {
      const state = decodeFollowStates(states.slice(0, count)).at(-1)!;
      if (!valid(state)) throw new Error('Followed state does not rebuild into a valid structure.');
      decoded.push(state);
    } catch (error) {
      return { states: decoded, broken: { at: states[count - 1]!.at, reason: error instanceof Error ? error.message : String(error) } };
    }
  }
  return { states: decoded };
}
