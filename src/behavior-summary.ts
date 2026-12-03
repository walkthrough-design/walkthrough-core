import type { PanelStateDelta, PanelStates } from './interaction';
import type { MotionSample } from './motion';

type Node = { nodeId: number; parentId: number | null; tag: string; text: string };
type Event = { at: number; eventAt?: number; trigger: string; nodeId: number; key?: string };
type Checkpoint = { at: number; state: 'closed' | 'open' | 'unknown' };
type Delta = Pick<PanelStateDelta, 'at' | 'removed' | 'truncated' | 'observedBefore'> & {
  added: Node[];

  changed: { nodeId: number; parentId?: number | null; tag?: string; text?: string }[];
};

function excerpt(text: string) {
  return text.slice(0, 72).replace(/[\uD800-\uDBFF]$/, '');
}

function reconstruction(base: readonly Node[], delta: Delta) {
  // The example uses delta zero, whose input is the exported base, and projects only identity and text.
  const change = delta.changed.find(node => node.text !== undefined);
  const added = delta.added.find(node => node.text) ?? delta.added[0];
  const removed = delta.removed[0];
  const nodeId = change?.nodeId ?? added?.nodeId ?? removed ?? delta.changed[0]?.nodeId;
  if (nodeId === undefined) return undefined;
  const before = base.find(node => node.nodeId === nodeId);
  const patch = delta.changed.find(node => node.nodeId === nodeId);
  const after = delta.added.find(node => node.nodeId === nodeId)
    ?? (before && !delta.removed.includes(nodeId) ? { ...before, ...patch } : undefined);
  const project = (node: Node | undefined) => node ? { tag: node.tag, parentId: node.parentId, text: excerpt(node.text) } : null;
  return {
    deltaIndex: 0, nodeId,
    operation: before ? (after ? 'change' : 'remove') : 'add',
    before: project(before), after: project(after),
  };
}

export function buildBehaviorSummary(interaction: {
  relation: { provenance: string };
  trigger: { element: { nodeId: number } };
  panel: { element: { nodeId: number } };
  interval?: { start: number; end: number };
  checkpoints?: Checkpoint[];
  structure?: { truncated: boolean; nodes: Node[] };
  panelStates?: { baseAt: number; states: Delta[]; omitted: PanelStates['omitted'] };
  events?: Event[];
}, samples: readonly MotionSample[]) {
  const { panelStates, events, structure } = interaction;
  const motionNodes = new Map<number, number>();
  for (const sample of samples) if (sample.definition) motionNodes.set(sample.id, sample.definition.nodeId);

  const transitions = (panelStates?.states ?? []).map((delta, deltaIndex, states) => {
    const observed = events ? delta.observedBefore : undefined;
    const eventIndex = observed ? events!.findIndex(event => event.at === observed.at && event.eventAt === observed.eventAt
      && event.nodeId === observed.nodeId && event.trigger === observed.trigger && event.key === observed.key) : -1;
    const nextAt = states[deltaIndex + 1]?.at;
    const end = interaction.interval?.end ?? interaction.checkpoints?.at(-1)?.at ?? delta.at;
    const tracks = new Set<number>();
    const touched = new Set([...delta.added.map(node => node.nodeId), ...delta.changed.map(node => node.nodeId), ...delta.removed]);
    const motion: { sampleIndex: number; trackId: number; nodeId: number }[] = [];
    const contextMotion: typeof motion = [];
    for (const [sampleIndex, sample] of samples.entries()) {
      if (sample.at < delta.at || (nextAt === undefined ? sample.at > end : sample.at >= nextAt) || tracks.has(sample.id)) continue;
      const nodeId = motionNodes.get(sample.id);
      if (nodeId === undefined) continue;
      tracks.add(sample.id);
      const refs = touched.has(nodeId) ? motion : contextMotion;
      if (refs.length < 3) refs.push({ sampleIndex, trackId: sample.id, nodeId });
    }
    const text = [...delta.changed, ...delta.added].flatMap(node => node.text ? [excerpt(node.text)] : []).slice(0, 2);
    return {
      at: delta.at, deltaIndex, added: delta.added.length, removed: delta.removed.length, changed: delta.changed.length,
      truncated: delta.truncated, ...(text.length ? { text } : {}),
      ...(observed ? { observedBefore: {
        at: observed.at, ...(observed.eventAt === undefined ? {} : { eventAt: observed.eventAt }),
        trigger: excerpt(observed.trigger), nodeId: observed.nodeId, ...(observed.key ? { key: excerpt(observed.key) } : {}),
      } } : {}),
      ...(eventIndex >= 0 ? { eventIndex } : {}),
      motion: [...motion, ...contextMotion].slice(0, 3), motionTrackCount: tracks.size,
    };
  });
  const checkpointTimes = interaction.checkpoints ?? [];
  const start = interaction.interval?.start ?? checkpointTimes[0]?.at ?? Infinity;
  const end = interaction.interval?.end ?? checkpointTimes.at(-1)?.at ?? -Infinity;
  const triggerNodeId = interaction.trigger.element.nodeId;
  const panelNodeId = interaction.panel.element.nodeId;
  const triggerPanelTracks = new Set<number>();
  const triggerPanelMotion: { sampleIndex: number; trackId: number; nodeId: number; at: number }[] = [];
  for (const [sampleIndex, sample] of samples.entries()) {
    const nodeId = motionNodes.get(sample.id);
    if ((nodeId !== triggerNodeId && nodeId !== panelNodeId) || sample.at < start || sample.at > end || triggerPanelTracks.has(sample.id)) continue;
    triggerPanelTracks.add(sample.id);
    if (triggerPanelMotion.length < 4) triggerPanelMotion.push({ sampleIndex, trackId: sample.id, nodeId, at: sample.at });
  }

  const first = panelStates?.states[0];
  return {
    version: 1,
    relationProvenance: interaction.relation.provenance,
    triggerNodeId, panelNodeId, triggerPanelMotion, triggerPanelTrackCount: triggerPanelTracks.size,
    checkpoints: interaction.checkpoints?.map(({ at, state }) => ({ at, state })) ?? [],
    baseAt: panelStates?.baseAt, baseTruncated: structure?.truncated,
    transitions, omitted: panelStates?.omitted ?? [],
    ...(first && structure ? { reconstruction: reconstruction(structure.nodes, first) } : {}),
  };
}

export type BehaviorSummary = ReturnType<typeof buildBehaviorSummary>;
