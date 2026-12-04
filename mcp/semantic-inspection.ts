import { createHash } from 'node:crypto';
import { applyPanelState, type PanelStateDelta } from '../src/interaction';
import { deepEvidenceAt, linkedEvidence } from '../src/recording';
import type { RecordedSvg } from '../src/svg';
import type { MotionSample } from '../src/motion';
import { snapshotAssetArchive, snapshotAssetOmission, type AssetArchive } from '../src/asset-archive';
import type { DeepEvidence } from '../src/component-css';
import type { CapturedStructure, Recording, StructureNode } from '../src/index';
import type { FollowEnd, FollowState } from '../src/follow';
import { result, ToolError } from './results';

type Node = StructureNode & { motionStyles?: Record<string, string> };
type PanelDelta = Omit<PanelStateDelta, 'added' | 'changed'> & {
  added: Node[];
  changed: (PanelStateDelta['changed'][number] & { motionStyles?: Record<string, string> })[];
};
type Part = { at: number; provenance: string; element: { nodeId: number; label?: string; tag?: string }; styles?: Node['styles']; motionStyles?: Node['styles'] };
export type SemanticEvidence = {
  source?: { at?: number; provenance?: string };
  element?: Part['element'];
  structure?: CapturedStructure;
  styles?: Node['styles'];
  motionStyles?: Node['styles'];
  deepEvidence?: DeepEvidence & { assetArchive?: AssetArchive; assetArchiveOmission?: string };
  followedStates?: { states: FollowState[]; end?: FollowEnd; broken?: { at: number; reason: string } };
  motionTimeline?: { samples: MotionSample[] };
  interaction?: {
    relation?: unknown;
    interval?: { start: number; end: number };
    trigger?: Part;
    panel?: Part;
    checkpoints?: { at: number; state: 'closed' | 'open' | 'unknown' }[];
    structure?: CapturedStructure & { at: number; provenance: string };
    panelStates?: { baseAt: number; states: PanelDelta[]; omitted: unknown[] };
    svg?: RecordedSvg;
    events?: unknown;
    gaps?: string[];
  };
  gaps?: string[];
};
type StateSource = 'followed' | 'panel';
type Request = {
  view: string; stateSource?: StateSource; stateIndex?: number; stateTarget?: string;
  focusNodeId?: number; offset: number; nodeLimit: number; revision?: string;
};
type Target = { key: string; structure: CapturedStructure };

const budget = 32 * 1024;
const next = 'Use view=overview to find exact node IDs, times and state indexes. Use view=page for the original unabridged JSON.';
const clipped = (text: string, limit = 100) => text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '');
const identity = (part?: Part) => part && { nodeId: part.element.nodeId, label: part.element.label, at: part.at, provenance: part.provenance };
const targets = (state: FollowState): Target[] => [
  { key: 'root', structure: state.structure },
  ...state.panels.map(panel => ({ key: `${panel.relation}:${panel.targetId}`, structure: panel.structure })),
];
const texts = (nodes: readonly Pick<StructureNode, 'nodeId' | 'text'>[]) => nodes
  .filter(node => node.text.trim()).slice(0, 3).map(node => ({ nodeId: node.nodeId, text: clipped(node.text) }));
const mergeStyles = (node: Node) => ({ ...node, styles: { ...node.styles, ...node.motionStyles } });

function panelStructure(interaction: NonNullable<SemanticEvidence['interaction']>, index: number) {
  const base = interaction.structure;
  const states = interaction.panelStates?.states;
  if (!base || !states?.[index]) throw new ToolError('STATE_UNAVAILABLE', 'No observed panel state at that index.', next);
  let nodes = base.nodes.map(mergeStyles);
  for (const delta of states.slice(0, index + 1)) nodes = applyPanelState(nodes, {
    removed: delta.removed, added: delta.added.map(mergeStyles),
    changed: delta.changed.map(({ motionStyles, styles, ...fields }) => ({ ...fields, ...((styles || motionStyles) ? { styles: { ...styles, ...motionStyles } } : {}) })),
  });
  const state = states[index]!;
  return { at: state.at, observedBefore: state.observedBefore, structure: { truncated: state.truncated, styleSet: base.styleSet, nodes } };
}

function stateTarget(evidence: SemanticEvidence, request: Request) {
  const { stateIndex, stateSource, stateTarget } = request;
  if (stateIndex === undefined || !stateSource) throw new ToolError('STATE_REQUIRED', 'Pass stateSource and stateIndex from the overview.', next);
  const reaction = evidence.interaction;
  if (stateSource === 'panel' && reaction) return { ...panelStructure(reaction, stateIndex), target: 'panel' };
  const state = evidence.followedStates?.states[stateIndex];
  if (stateSource === 'followed' && state) {
    const choices = targets(state);
    const target = stateTarget ? choices.find(item => item.key === stateTarget) : choices.find(item => item.key !== 'root') ?? choices[0];
    if (!target) throw new ToolError('TARGET_UNAVAILABLE', 'That panel is absent or was omitted in this state.', next);
    return { at: state.at, target: target.key, structure: target.structure, after: state.after,
      settled: state.settled, omittedPanels: state.omittedPanels };
  }
  throw new ToolError('STATE_UNAVAILABLE', 'No followed state at that index.', next);
}

function captureAssets(deep: DeepEvidence, archive: AssetArchive | undefined, recording?: Recording) {
  const snapshotOmission = recording && snapshotAssetOmission(recording, deep);
  const rows = new Map(archive?.refs.map(row => [row.ref, row]));
  const assets = new Map(archive?.assets.map(asset => [asset.id, asset]));
  const refs = deep.css.refs.map(ref => {
    const row = rows.get(ref.ref);
    const asset = row && 'assetId' in row ? assets.get(row.assetId) : undefined;
    return { ...ref, outcome: row && 'omission' in row ? row.omission : asset ? 'archived' : snapshotOmission ?? 'no-archive-row',
      ...(asset ? { asset } : {}) };
  });
  return { refs, captured: refs.length, archived: refs.filter(ref => ref.outcome === 'archived').length,
    unavailable: refs.filter(ref => ref.outcome !== 'archived').length,
    status: !refs.length ? 'no-captured-refs' : archive ? 'archive-metadata-present' : 'archive-unavailable' };
}

function assetRefs(deep: SemanticEvidence['deepEvidence'], nodeId: number, recording?: Recording) {
  if (!deep) return { status: 'no-snapshot-in-selection' };
  const assets = captureAssets(deep, deep.assetArchive, recording);
  const capture = { nodeId: deep.rootNodeId, at: deep.at };
  const refs = assets.refs.filter(ref => deep.rootNodeId === nodeId || ref.source.nodeId === nodeId ||
    deep.css.rules.some(rule => rule.ruleId === ref.source.ruleId && rule.nodeIds.includes(nodeId)) || ref.kind === 'font');
  return {
    ...assets, refs: refs.slice(0, 6), remainingRefs: Math.max(0, refs.length - 6),
    status: assets.captured && !refs.length ? 'captured-refs-outside-node-scope' : assets.status,
    snapshot: capture, next: { view: 'assets', ...capture },
    bytes: 'Local exports can use view=asset with the exact snapshot and assetRef. Hosted MCP returns metadata only.',
  };
}

export function semanticInspection(evidence: SemanticEvidence, request: Request, revision: string, recording?: Recording) {
  const interaction = evidence.interaction;
  const followed = evidence.followedStates;
  const definitionSamples = evidence.motionTimeline?.samples.filter(sample => sample.definition) ?? [];
  const selection = { nodeId: evidence.element?.nodeId, at: evidence.source?.at, label: evidence.element?.label, provenance: evidence.source?.provenance };
  const deep = evidence.deepEvidence;
  if (request.view === 'overview') {
    const snapshot = recording && selection.nodeId !== undefined && selection.at !== undefined ? deepEvidenceAt(recording, selection.nodeId, selection.at) : undefined;
    const related = recording && snapshot && !snapshot.linked ? linkedEvidence(recording, snapshot) : [];
    const panel = interaction?.panelStates;
    if ((request.offset > 0 || request.revision) && request.revision !== revision) {
      throw new ToolError('STALE_INSPECTION', 'The selection changed or the next overview has no revision.', next);
    }
    const timelineEnd = request.offset + 12;
    const followedStates = followed?.states.slice(request.offset, timelineEnd).map((state, localIndex) => {
      const index = request.offset + localIndex;
      const previous = followed.states[index - 1];
      const choices = targets(state);
      const prior = previous ? targets(previous) : [];
      const changes = choices.filter(item => item.key !== 'root').flatMap(item => {
        const before = new Map(prior.find(target => target.key === item.key)?.structure.nodes.map(node => [node.nodeId, node.text]));
        return item.structure.nodes.filter(node => before.get(node.nodeId) !== node.text);
      });
      return { index, at: state.at, settled: state.settled, after: state.after,
        targets: choices.map(({ key, structure }) => ({ key, rootNodeId: structure.nodes[0]?.nodeId, truncated: structure.truncated })),
        previewText: texts(changes), omittedPanels: state.omittedPanels };
    }) ?? [];
    const overview = {
      revision, selection, timeUnit: 'ms from recording start',
      trigger: identity(interaction?.trigger), panel: identity(interaction?.panel), relation: interaction?.relation,
      interval: interaction?.interval, checkpoints: interaction?.checkpoints?.map(({ at, state }) => ({ at, state })) ?? [],
      followed: { states: followedStates, end: followed?.end, broken: followed?.broken,
        total: followed?.states.length ?? 0, nextOffset: timelineEnd < (followed?.states.length ?? 0) ? timelineEnd : null },
      panelChanges: { baseAt: panel?.baseAt, omitted: panel?.omitted ?? [], states: panel?.states.slice(request.offset, timelineEnd).map((state, index) => ({
        index: request.offset + index, at: state.at, observedBefore: state.observedBefore, truncated: state.truncated,
        previewText: texts([...state.changed.flatMap(node => node.text ? [{ nodeId: node.nodeId, text: node.text }] : []), ...state.added]),
      })) ?? [], total: panel?.states.length ?? 0, nextOffset: timelineEnd < (panel?.states.length ?? 0) ? timelineEnd : null },
      linkedCaptures: related.map(snapshot => {
        const { at, rootNodeId: nodeId, linked } = snapshot;
        const { refs, ...counts } = captureAssets(snapshot, recording ? snapshotAssetArchive(recording, snapshot) : undefined, recording);
        const firstRefs = [refs.find(ref => ref.kind === 'image' && ref.outcome === 'archived'),
          refs.find(ref => ref.kind === 'font'), refs.find(ref => ref.outcome !== 'archived')]
          .filter((ref): ref is typeof refs[number] => !!ref);
        const sample = [...new Map([...firstRefs, ...refs].map(ref => [ref.ref, ref])).values()].slice(0, 3);
        return { at, nodeId, linked, assets: { ...counts, refs: sample.map(ref => ({ ref: ref.ref, kind: ref.kind, outcome: ref.outcome,
          digest: ref.asset?.id, mediaType: ref.asset?.mediaType })), remainingRefs: refs.length - sample.length },
          next: { view: 'node', nodeId, at }, allAssets: { view: 'assets', nodeId, at } };
      }),
      css: deep ? { rules: deep.css.rules.length, keyframes: deep.css.keyframes.length, unreadableSheets: deep.css.sheets.filter(sheet => !sheet.readable).length,
        omissions: deep.css.omitted.length, assetRefs: deep.css.refs.length } : undefined,
      motion: { tracks: definitionSamples.slice(0, 8).map(sample => ({ trackId: sample.id, nodeId: sample.definition!.nodeId,
        sampledAt: sample.at, durationMs: sample.definition!.timing.duration, delayMs: sample.definition!.timing.delay, easing: sample.definition!.timing.easing === undefined ? undefined : clipped(sample.definition!.timing.easing) })),
        more: Math.max(0, definitionSamples.length - 8) },
      svg: interaction?.svg ? { roots: interaction.svg.subtrees.slice(0, 12).map(tree => ({ at: tree.at, nodeId: tree.rootId })),
        omitted: interaction.svg.omitted, more: Math.max(0, interaction.svg.subtrees.length - 12) } : undefined,
      gaps: [...(interaction?.gaps ?? []), ...(evidence.gaps ?? [])].slice(0, 8).map(gap => clipped(gap, 240)),
      next: {
        state: 'Keep this selection. Call view=state with stateSource=followed or panel and stateIndex. State responses are reconstructed JSON with real nodes.',
        node: 'Keep this selection and call view=node with focusNodeId for styles, SVG and motion. Use linkedCaptures.next as-is for snapshot root CSS, or allAssets for its archive list. Followed state nodes can differ from snapshot nodes.',
        more: 'If either timeline has nextOffset, call view=overview with that offset and this revision.',
        original: 'Use view=page, section=evidence for exact JSON if needed. Follow nextOffset and revision.',
      },
    };
    return result({ format: 'json', overview }, next, undefined, budget * 2);
  }

  if (request.view === 'assets') {
    if ((request.offset > 0 || request.revision) && request.revision !== revision) {
      throw new ToolError('STALE_INSPECTION', 'The asset selection changed or the next page has no revision.', next);
    }
    if (!deep || deep.rootNodeId !== selection.nodeId || deep.at !== selection.at) {
      throw new ToolError('ASSET_SELECTION_REQUIRED', 'Select the exact live snapshot root and timestamp to list its assets.',
        deep ? `Use nodeId=${deep.rootNodeId} and at=${deep.at} with view=assets.` : next);
    }
    const { refs, ...counts } = captureAssets(deep, deep.assetArchive, recording);
    if (request.offset > 0 && request.offset >= refs.length) throw new ToolError('INVALID_OFFSET', 'The asset offset is outside this snapshot.', next);
    const end = request.offset + 16;
    return result({ format: 'json', assets: {
      revision, selection, ...counts, refs: refs.slice(request.offset, end),
      offset: request.offset, nextOffset: end < refs.length ? end : null,
    } }, next, undefined, budget);
  }
  const state = request.view === 'state' || request.stateIndex !== undefined ? stateTarget(evidence, request) : undefined;
  const stateRevision = request.view === 'state' && state
    ? createHash('sha256').update(JSON.stringify([revision, request.stateSource, request.stateIndex, state.target])).digest('hex') : undefined;
  const validRevision = request.revision === (stateRevision ?? revision) || (!request.offset && request.revision === revision);
  if ((request.offset > 0 || request.revision) && !validRevision) {
    throw new ToolError('STALE_INSPECTION', 'The selection or state changed, or the next page has no revision.', next);
  }
  if (request.view === 'state' && state) {
    const { structure, ...meta } = state;
    if (request.offset >= structure.nodes.length && request.offset !== 0) throw new ToolError('INVALID_OFFSET', 'Node offset is outside this state.', next);
    const end = Math.min(request.offset + request.nodeLimit, structure.nodes.length);
    for (let cursor = end; cursor >= request.offset; cursor--) {
      const nodes = structure.nodes.slice(request.offset, cursor);
      const stateResult = { revision: stateRevision, selection, ...meta, source: request.stateSource, index: request.stateIndex,
        styleSet: structure.styleSet, truncated: structure.truncated, rootNodeId: structure.nodes[0]?.nodeId,
        totalNodes: structure.nodes.length, offset: request.offset, nextOffset: cursor < structure.nodes.length ? cursor : null, nodes };
      try {
        if (nodes.length || !structure.nodes.length) return result({ format: 'json', state: stateResult }, next, undefined, budget);
      } catch (error) {
        if (!(error instanceof ToolError) || error.code !== 'RESPONSE_TOO_LARGE') throw error;
      }
    }
    throw new ToolError('NODE_TOO_LARGE', 'One node exceeds the semantic result limit.', 'Use view=node for a specific node or view=page for exact raw evidence.');
  }

  const nodeId = request.focusNodeId ?? selection.nodeId;
  if (nodeId === undefined) throw new ToolError('NODE_NOT_FOUND', 'No node selected.', next);
  const sources = state ? [{ structure: state.structure, at: state.at, provenance: 'observed state' }] : [
    { structure: deep?.structure, at: deep?.at, provenance: 'live snapshot' },
    { structure: interaction?.structure, at: interaction?.structure?.at, provenance: interaction?.structure?.provenance },
    { structure: evidence.structure, at: selection.at, provenance: 'recomputed selection' },
  ];
  const located = sources.flatMap(source => source.structure?.nodes.map(node => ({ ...source, node })) ?? [])
    .find(source => source.node.nodeId === nodeId);
  const node = located?.node;
  const scopedPart = [interaction?.trigger, interaction?.panel].find(part => part?.element.nodeId === nodeId);
  const motion = definitionSamples.filter(sample => sample.definition!.nodeId === nodeId);
  const svg = interaction?.svg?.subtrees.filter(tree => tree.rootId === nodeId || tree.referencedFrom === nodeId || tree.nodes.some(item => item.nodeId === nodeId)) ?? [];
  const rules = deep?.css.rules.filter(rule => rule.nodeIds.includes(nodeId)) ?? [];
  if (!node && !scopedPart && nodeId !== selection.nodeId && !motion.length && !svg.length && !rules.length) {
    throw new ToolError('NODE_NOT_FOUND', 'That node is outside the selected evidence. This does not tell you whether the snapshot has assets.',
      deep?.linked ? `Inspect the linked snapshot root with nodeId=${deep.rootNodeId}, at=${deep.at}, and omit focusNodeId. Read view=assets at that same root. For followed nodes, start with the original pick nodeId=${deep.linked.rootNodeId}, at=${deep.linked.captureAt}, and use its state selector.` : next);
  }
  const focusStyles = node ? mergeStyles(node).styles
    : scopedPart ? { ...scopedPart.styles, ...scopedPart.motionStyles }
    : nodeId === selection.nodeId ? { ...evidence.styles, ...evidence.motionStyles } : {};
  const styleEntries = Object.entries(focusStyles);
  const boundedStyles = Object.fromEntries(styleEntries.filter(([, value]) => value.length <= 512).slice(0, 40));
  return result({ format: 'json', node: {
    selection, revision, nodeId, at: located?.at ?? scopedPart?.at ?? selection.at,
    tag: node?.tag ?? scopedPart?.element.tag ?? (nodeId === selection.nodeId ? evidence.element?.tag : undefined),
    text: node?.text, attributes: node?.attributes,
    styles: boundedStyles, omittedStyles: styleEntries.length - Object.keys(boundedStyles).length,
    rules: rules.slice(0, 4).map(({ declarations, ...rule }) => {
      const entries = Object.entries(declarations);
      const kept = entries.filter(([, value]) => value.length <= 384).slice(0, 16);
      return { ...rule, declarations: Object.fromEntries(kept), omittedDeclarations: entries.length - kept.length };
    }), omittedRules: Math.max(0, rules.length - 4),
    motion: motion.slice(0, 3).map(sample => ({ ...sample, sampleAtMs: sample.at, animationTimeMs: sample.currentTime, definition: { ...sample.definition,
      keyframes: sample.definition!.keyframes.slice(0, 8).map(frame => Object.fromEntries(
        Object.entries(frame).filter(([, value]) => typeof value !== 'string' || value.length <= 128).slice(0, 12))),
      keyframesLimited: sample.definition!.keyframes.length > 8 || sample.definition!.keyframes.some(frame =>
        Object.keys(frame).length > 12 || Object.values(frame).some(value => typeof value === 'string' && value.length > 128)),
    } })), omittedMotionTracks: Math.max(0, motion.length - 3),
    ...(motion.length ? { motionClock: {
      sampleAtMs: 'Elapsed recording time when this sample was observed.',
      animationTimeMs: 'Position on this animation’s own timeline, or null if unavailable.',
      nodeLifetime: 'A motion sample does not establish when the DOM node appeared or disappeared.',
    } } : {}),
    svg: svg.slice(0, 2).map(tree => ({ ...tree, nodes: tree.nodes.slice(0, 12), omittedNodes: Math.max(0, tree.nodes.length - 12) })),
    omittedSvgSubtrees: Math.max(0, svg.length - 2),
    assets: assetRefs(deep, nodeId, recording),
    provenance: { structure: located?.provenance ?? scopedPart?.provenance,
      motion: 'recorded samples', svg: 'recorded DOM', unit: 'ms from recording start' },
  } }, next, undefined, budget);
}
