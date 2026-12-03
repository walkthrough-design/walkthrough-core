import type { CapturedStructure } from './index';
import { captureStructure, findControlledPanel } from './capture';

export const DEEP_STATE_TAG = 'walkthrough:deep-state';
export const MAX_FOLLOW_STATES = 64;
export const MAX_FOLLOW_BYTES = 1_000_000;
export const MAX_FOLLOW_STATE_BYTES = 160_000;
export const MAX_FOLLOW_PANELS = 4;
const PRIVATE = '[data-private],[data-walkthrough-block],[data-recorder-controls],.rr-block,.rr-mask';
const EVENTS = ['pointerover', 'pointerout', 'click', 'focusin', 'focusout', 'change', 'keydown', 'transitionend', 'animationend'] as const;

/** The user event closest before a state, inside the followed root or its panels. It is an association in time, not a cause. */
export interface FollowEvent { type: typeof EVENTS[number]; nodeId: number; at: number }
export interface FollowPanel { relation: 'aria-controls' | 'aria-owns'; targetId: string; structure: CapturedStructure }
/**
 * One observed state of a picked component: its subtree and the panels it controls, as rendered at `at`.
 * `captureAt` and `rootNodeId` bind it to the deep evidence captured at the pick. The CSS of that evidence
 * is one moment; these states are the sequence the user actually went through.
 */
export interface FollowState { version: 1; kind: 'observed-state'; captureAt: number; rootNodeId: number; at: number; after?: FollowEvent; structure: CapturedStructure; panels: FollowPanel[] }
export interface FollowEnd { version: 1; kind: 'end'; captureAt: number; rootNodeId: number; at: number; reason: 'stopped' | 'cancelled' | 'replaced' | 'detached' | 'limit'; states: number; omitted: number }
export type FollowPayload = FollowState | FollowEnd;

/**
 * Follows a picked root until stopped: a state is emitted after each user event inside it (or its panels) and
 * after each DOM change there, coalesced to one per frame, and only when it differs from the last one.
 * It never clicks or hovers. Without an end payload (the page unloaded), states run until the document ends.
 */
export function startRootFollow(root: Element, getNodeId: (element: Element) => number, now: () => number, captureAt: number, emit: (payload: FollowPayload) => void): (reason: FollowEnd['reason']) => void {
  const rootNodeId = getNodeId(root);
  const doc = root.ownerDocument;
  let states = 0, omitted = 0, bytes = 0, frame = 0, ended = false, last = '', lastEvent: FollowEvent | undefined;
  const panels = () => {
    const found: { relation: FollowPanel['relation']; targetId: string; panel: Element }[] = [];
    for (const control of [root, ...root.querySelectorAll('[aria-controls],[aria-owns]')]) {
      const linked = findControlledPanel(control);
      if (linked && !root.contains(linked.panel) && !found.some(item => item.panel === linked.panel)) found.push(linked);
      if (found.length >= MAX_FOLLOW_PANELS) break;
    }
    return found;
  };
  const inside = (node: Node) => root.contains(node) || panels().some(({ panel }) => panel.contains(node));
  const end = (reason: FollowEnd['reason']) => {
    if (ended) return;
    ended = true;
    cancelAnimationFrame(frame);
    mutations.disconnect();
    for (const type of EVENTS) doc.removeEventListener(type, listener, true);
    emit({ version: 1, kind: 'end', captureAt, rootNodeId, at: now(), reason, states, omitted });
  };
  const snapshot = () => {
    frame = 0;
    if (ended) return;
    if (!root.isConnected) { end('detached'); return; }
    const structure = captureStructure(root, getNodeId);
    const linked = panels().flatMap(({ relation, targetId, panel }) => panel.closest(PRIVATE) ? [] : [{ relation, targetId, structure: captureStructure(panel, getNodeId) }]);
    const key = JSON.stringify([structure, linked]);
    if (key === last) return;
    last = key;
    const at = now();
    const state: FollowState = { version: 1, kind: 'observed-state', captureAt, rootNodeId, at, ...(lastEvent && at - lastEvent.at <= 1000 ? { after: lastEvent } : {}), structure, panels: linked };
    const size = new TextEncoder().encode(JSON.stringify(state)).length;
    if (size > MAX_FOLLOW_STATE_BYTES) { omitted++; return; }
    if (states >= MAX_FOLLOW_STATES || bytes + size > MAX_FOLLOW_BYTES) { omitted++; end('limit'); return; }
    states++; bytes += size;
    emit(state);
  };
  const schedule = () => { if (!ended) frame ||= requestAnimationFrame(snapshot); };
  const listener = (event: Event) => {
    const target = event.composedPath()[0];
    if (!(target instanceof Element) || target.closest(PRIVATE) || !inside(target)) return;
    const nodeId = getNodeId(target);
    if (nodeId >= 0) lastEvent = { type: event.type as FollowEvent['type'], nodeId, at: now() };
    schedule();
  };
  // ponytail: the whole document is observed and filtered, since panels can sit anywhere; scope it if profiling says so.
  const mutations = new MutationObserver(records => { if (records.some(record => inside(record.target))) schedule(); });
  mutations.observe(doc, { subtree: true, childList: true, characterData: true, attributes: true });
  for (const type of EVENTS) doc.addEventListener(type, listener, true);
  return end;
}
