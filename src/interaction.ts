import { STRUCTURE_STYLE_SET } from './index';
import { MAX_SVG_BYTES, MAX_SVG_NODES, MAX_SVG_VALUE, recordedSvg } from './svg';
import type { CapturedStructure, ElementEvidence, InteractionContext, Observation, Recording, Selection, StructureNode } from './index';

export const MAX_PANEL_STATES = 32;
export const MAX_PANEL_STATE_BYTES = 160_000;
export interface PanelStateChange { nodeId: number; tag?: string; parentId?: number | null; text?: string; content?: StructureNode['content']; attributes?: Record<string, string>; styles?: Record<string, string>; unsetStyles?: string[] }
export interface PanelStateDelta {
  at: number;
  provenance: 'captured';
  /** Node count and truncation of the observed structure this delta reconstructs. */
  nodes: number;
  truncated: boolean;
  removed: number[];
  added: StructureNode[];
  changed: PanelStateChange[];
  /** The last hover, focus or key observed on the panel since the previous state: a time association, not a recovered handler. */
  observedBefore?: { at: number; eventAt?: number; trigger: string; nodeId: number; states: string[]; key?: string };
}
export interface PanelStates { baseAt: number; states: PanelStateDelta[]; omitted: { from: number; to: number; count: number; reason: 'state-limit' | 'byte-budget' | 'before-base' }[] }

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const FIELDS = ['tag', 'parentId', 'text', 'content', 'attributes'] as const;

/** What changed from one captured panel structure to the next. Changed fields carry their full new value; styles only the changed properties. */
export function diffStructure(previous: CapturedStructure, next: CapturedStructure): Pick<PanelStateDelta, 'removed' | 'added' | 'changed'> {
  const before = new Map(previous.nodes.map(node => [node.nodeId, node]));
  const after = new Set(next.nodes.map(node => node.nodeId));
  const changed: PanelStateChange[] = [];
  for (const node of next.nodes) {
    const old = before.get(node.nodeId);
    if (!old) continue;
    const change: PanelStateChange = { nodeId: node.nodeId };
    for (const field of FIELDS) if (!same(old[field], node[field])) Object.assign(change, { [field]: node[field] });
    const styles = Object.fromEntries(Object.entries(node.styles).filter(([property, value]) => old.styles[property] !== value));
    const unset = Object.keys(old.styles).filter(property => !(property in node.styles));
    if (Object.keys(styles).length) change.styles = styles;
    if (unset.length) change.unsetStyles = unset;
    if (Object.keys(change).length > 1) changed.push(change);
  }
  return {
    removed: previous.nodes.filter(node => !after.has(node.nodeId)).map(node => node.nodeId).sort((a, b) => a - b),
    added: next.nodes.filter(node => !before.has(node.nodeId)),
    changed: changed.sort((a, b) => a.nodeId - b.nodeId),
  };
}

/** Rebuilds the next panel structure from the previous one and a delta, in capture order (depth first from the root, following content). */
export function applyPanelState(nodes: StructureNode[], delta: Pick<PanelStateDelta, 'removed' | 'added' | 'changed'>): StructureNode[] {
  const map = new Map(nodes.map(node => [node.nodeId, { ...node, styles: { ...node.styles } }]));
  for (const id of delta.removed) map.delete(id);
  for (const { nodeId, styles, unsetStyles, ...fields } of delta.changed) {
    const node = map.get(nodeId);
    if (!node) throw new Error(`Panel state changes unknown node ${nodeId}.`);
    Object.assign(node, fields, { styles: { ...node.styles, ...styles } });
    for (const property of unsetStyles ?? []) delete node.styles[property];
  }
  for (const node of delta.added) map.set(node.nodeId, { ...node, styles: { ...node.styles } });
  const ordered: StructureNode[] = [];
  const visit = (node: StructureNode) => {
    ordered.push(node);
    for (const part of node.content ?? []) if ('nodeId' in part) { const child = map.get(part.nodeId); if (child?.parentId === node.nodeId) visit(child); }
  };
  for (const node of map.values()) if (node.parentId === null) visit(node);
  if (ordered.length !== map.size) throw new Error('Panel state nodes do not form one tree.');
  return ordered;
}

function panelStates(base: Observation, observed: Observation[], observations: Observation[]): PanelStates {
  const result: PanelStates = { baseAt: base.at, states: [], omitted: [] };
  const sorted = observed.filter(item => item !== base).sort((a, b) => a.at - b.at);
  const early = sorted.filter(item => item.at < base.at);
  if (early.length) result.omitted.push({ from: early[0]!.at, to: early.at(-1)!.at, count: early.length, reason: 'before-base' });
  let previous = base;
  let bytes = 0;
  const later = sorted.filter(item => item.at >= base.at);
  for (const [index, item] of later.entries()) {
    const delta = diffStructure(previous.panel!.structure!, item.panel!.structure!);
    if (!delta.removed.length && !delta.added.length && !delta.changed.length) continue;
    const ids = new Set([...previous.panel!.structure!.nodes, ...item.panel!.structure!.nodes].map(node => node.nodeId));
    const cue = observations.filter(event => event.at > previous.at && event.at <= item.at && ids.has(event.element.nodeId) && (event.key || event.element.states.some(state => state === ':hover' || state.startsWith(':focus')))).at(-1);
    const state: PanelStateDelta = {
      at: item.at, provenance: 'captured', nodes: item.panel!.structure!.nodes.length, truncated: item.panel!.structure!.truncated, ...delta,
      ...(cue ? { observedBefore: { at: cue.at, ...(cue.eventAt !== undefined ? { eventAt: cue.eventAt } : {}), trigger: cue.trigger, nodeId: cue.element.nodeId, states: cue.element.states, ...(cue.key ? { key: cue.key } : {}) } } : {}),
    };
    const size = JSON.stringify(state).length;
    const reason = result.states.length >= MAX_PANEL_STATES ? 'state-limit' : bytes + size > MAX_PANEL_STATE_BYTES ? 'byte-budget' : undefined;
    if (reason) {
      // Later deltas build on this one, so everything from here on is omitted, and said so.
      const rest = later.slice(index);
      result.omitted.push({ from: rest[0]!.at, to: rest.at(-1)!.at, count: rest.length, reason });
      break;
    }
    bytes += size;
    result.states.push(state);
    previous = item;
  }
  return result;
}

function state(element: ElementEvidence): 'open' | 'closed' | 'unknown' {
  const expanded = element.attributes?.['aria-expanded'];
  if (expanded === 'true' || element.states.includes('[aria-expanded="true"]')) return 'open';
  return expanded === 'false' ? 'closed' : 'unknown';
}

export function buildInteraction(recording: Recording, selection: Selection): InteractionContext | null {
  const selectedId = selection.element.nodeId;
  const paired = recording.observations.filter(item => item.panel && (item.element.nodeId === selectedId || item.panel.element.nodeId === selectedId || item.panel.structure?.nodes.some(node => node.nodeId === selectedId)));
  const nearest = paired.reduce<Observation | undefined>((best, item) => !best || Math.abs(item.at - selection.at) < Math.abs(best.at - selection.at) ? item : best, undefined);
  const manual = selection.linkedPanel;
  if (!manual && !nearest?.panel) return null;
  const trigger = manual ? selection.linkedTrigger ?? selection : { at: nearest!.at, element: nearest!.element, provenance: 'captured' as const };
  const history = recording.observations.filter(item => item.element.nodeId === trigger.element.nodeId).sort((a, b) => a.at - b.at);
  const openings = history.filter((item, index) => state(item.element) === 'open' && (index === 0 || state(history[index - 1]!.element) !== 'open'));
  const opening = openings.find(item => selection.at >= item.at && selection.at <= (history.find(next => next.at > item.at && state(next.element) === 'closed')?.at ?? recording.duration))
    ?? openings.reduce<Observation | undefined>((best, item) => !best || Math.abs(item.at - selection.at) < Math.abs(best.at - selection.at) ? item : best, undefined);
  const before = opening ? history.filter(item => item.at < opening.at && state(item.element) === 'closed').at(-1) : undefined;
  const after = opening ? history.find(item => item.at > opening.at && state(item.element) === 'closed') : undefined;
  const start = before?.at ?? opening?.at ?? history[0]?.at ?? selection.at;
  const end = after?.at ?? history.at(-1)?.at ?? selection.at;
  // The first open sample is usually taken as the entrance starts (panel opacity 0). Values come from the first sample where trigger and panel are at rest.
  const settled = opening && history.find(item => item.at >= opening.at && item.at <= end && state(item.element) === 'open' && item.panel && !item.element.animations.length && !item.panel.element.animations.length);
  const anchor = settled?.at ?? opening?.at ?? selection.at;
  const candidates = manual ? [] : history.filter(item => item.panel?.targetId === nearest!.panel!.targetId);
  const inInterval = candidates.filter(item => item.at >= start && item.at <= end);
  const openPanels = inInterval.filter(item => state(item.element) === 'open');
  const panelSource = (openPanels.length ? openPanels : inInterval.length ? inInterval : candidates).reduce<Observation | undefined>((best, item) => !best || Math.abs(item.at - anchor) < Math.abs(best.at - anchor) ? item : best, undefined) ?? nearest;
  const panelElement = manual?.element ?? panelSource!.panel!.element;
  const structures = candidates.filter(item => item.panel!.element.nodeId === panelElement.nodeId && item.panel!.structure);
  const openStructures = structures.filter(item => item.at >= start && item.at <= end && state(item.element) === 'open');
  const structureSource = (openStructures.length ? openStructures : structures).reduce<Observation | undefined>((best, item) => !best || Math.abs(item.at - (opening?.at ?? selection.at)) < Math.abs(best.at - (opening?.at ?? selection.at)) ? item : best, undefined);
  const structure = manual?.structure ?? structureSource?.panel!.structure;
  const panelAt = manual?.at ?? panelSource!.at;
  // Every distinct structure observed while open, as deltas from the exported base structure.
  const states = !manual && structureSource && openStructures.length > 1 ? panelStates(structureSource, openStructures, recording.observations) : undefined;
  // SVG children are not walked into the structure; the recorded DOM holds them at the same moment as each structure.
  let tree = structure?.nodes ?? [];
  const svgRequests = structure ? [{ at: manual?.at ?? structureSource!.at, rootIds: tree.filter(node => node.tag === 'svg').map(node => node.nodeId) }, ...(states?.states ?? []).map(state => {
    tree = applyPanelState(tree, state);
    return { at: state.at, rootIds: tree.filter(node => node.tag === 'svg').map(node => node.nodeId) };
  })] : [];
  const svg = svgRequests.some(request => request.rootIds.length) ? recordedSvg(recording, svgRequests) : undefined;
  const ids = new Set([trigger.element.nodeId, panelElement.nodeId, ...(structure?.nodes.map(node => node.nodeId) ?? []), ...(states?.states.flatMap(state => state.added.map(node => node.nodeId)) ?? [])]);
  const events = recording.observations.filter(item => ((item.at >= start && item.at <= end) || (item.eventAt !== undefined && item.eventAt >= start && item.eventAt <= end)) && (ids.has(item.element.nodeId) || item.key));
  const inputStart = Math.min(start, ...events.map(item => item.eventAt ?? item.at));
  const openPoint = settled ?? (opening && (history.find(item => item.at >= opening.at && item.at <= end && state(item.element) === 'open' && item.panel?.structure) ?? opening));
  const checkpoints = [before, openPoint, after].filter((item): item is Observation => !!item).map(item => ({ at: item.at, state: state(item.element), element: item.element, ...(item.panel ? { panel: item.panel.element } : {}) }));
  const gaps = ['Observed event order does not recover original event handlers or prove causality.', `External fonts/images${svg ? '' : ', SVG shapes'} and canvas are not included in the structure reference; child-node animation and unvisited states may be unknown.`];
  if (!before) gaps.push('A closed state before opening was not observed.');
  if (!opening) gaps.push('An expanded open state was not observed.');
  if (!after) gaps.push('A closed state after opening was not observed.');
  if (opening && !settled) gaps.push('The open state was only observed while an animation was running; its values may be mid-transition.');
  if (states?.states.length) gaps.push(`Panel content changed ${states.states.length} time(s) while open (${states.states[0]!.at}–${states.states.at(-1)!.at} ms). panelStates lists each captured change as a delta from the previous state; observedBefore is the last hover, focus or key seen on the panel before it, a time association, not a recovered handler.`);
  for (const state of states?.states ?? []) if (state.truncated) gaps.push(`The panel state at ${state.at} ms exceeds the bounded capture; omitted nodes/text are unknown.`);
  for (const item of states?.omitted ?? []) gaps.push(`${item.count} observed panel state(s) at ${item.from}–${item.to} ms are not exported: ${item.reason === 'state-limit' ? `over ${MAX_PANEL_STATES} states` : item.reason === 'byte-budget' ? `over the ${MAX_PANEL_STATE_BYTES}-byte delta budget` : 'observed before the exported base structure'}.`);
  if (structure && structure.styleSet !== STRUCTURE_STYLE_SET) gaps.push('This structure comes from an earlier recorder: opacity, transform, background-image, backdrop-filter, overflow-x/-y, z-index, top/right/bottom/left and object-fit were not recorded for its nodes; their values are unknown, not none.');
  if (svg) {
    gaps.push('SVG children are rebuilt from the recorded DOM at each structure time (svg, provenance recorded-dom): static geometry and paint attributes only.');
    if (svg.dropped.animations) gaps.push(`${svg.dropped.animations} SVG animation element(s) (animate, set, animateTransform, animateMotion) are not exported; shapes carry their recorded attributes, not animated values.`);
    if (svg.dropped.elements) gaps.push(`${svg.dropped.elements} other SVG element(s) (text, image, foreignObject, script and others) are not exported.`);
    if (svg.dropped.values) gaps.push(`${svg.dropped.values} SVG attribute value(s) were removed: they reference outside the document or contain escapes or control characters.`);
    for (const item of svg.omitted) gaps.push(`${item.count} SVG subtree(s) at ${item.from}–${item.to} ms are not exported: ${item.reason === 'node-limit' ? `over the ${MAX_SVG_NODES}-node limit` : item.reason === 'byte-budget' ? `over the ${MAX_SVG_BYTES}-byte budget` : `an attribute value exceeds ${MAX_SVG_VALUE} characters`}.`);
  }
  if (!structure) gaps.push('Panel structure was not captured.');
  else if (structure.truncated) gaps.push('Panel structure exceeds the bounded capture; omitted nodes/text are unknown.');
  if (!events.some(item => item.key)) gaps.push('No identified control key was captured for this interval.');
  if (!after?.element.states.includes(':focus') && !events.some(item => item.trigger === 'focusin' && item.element.nodeId === trigger.element.nodeId && item.at >= (after?.at ?? Infinity))) gaps.push('Focus on the trigger after closing was not observed.');
  return {
    trigger: selectedId === trigger.element.nodeId ? { at: selection.at, element: selection.element, provenance: selection.provenance } : { at: trigger.at, element: trigger.element, provenance: trigger.provenance },
    panel: { at: selectedId === panelElement.nodeId ? selection.at : panelAt, element: selectedId === panelElement.nodeId ? selection.element : panelElement, provenance: selectedId === panelElement.nodeId ? selection.provenance : manual?.provenance ?? 'captured', ...(structure ? { structure, structureAt: manual?.at ?? structureSource!.at, structureProvenance: manual?.provenance ?? 'captured' } : {}) },
    relation: manual ? { type: 'user-selected', provenance: 'user-selected' } : { type: panelSource!.panel!.relation, targetId: panelSource!.panel!.targetId, provenance: 'captured' },
    interval: { start: inputStart, end }, checkpoints, events, gaps,
    ...(states ? { panelStates: states } : {}),
    ...(svg ? { svg } : {}),
  };
}
