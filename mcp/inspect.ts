import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { FollowEnd, FollowState } from '../src/follow';
import type { DeepEvidence } from '../src/component-css';
import type { BehaviorSummary } from '../src/behavior-summary';
import { MAX_TEXT_RESULT_BYTES, result, ToolError } from './results';

const sections = z.enum(['evidence', 'structure', 'panelStructure', 'panelStates', 'panelState', 'deepEvidence', 'followedStates', 'svg', 'events', 'motion', 'gaps', 'text']);
const offset = z.number().int().nonnegative();
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const maxPageUnits = 32_768;
export const inspectPaging = {
  view: z.enum(['full', 'summary', 'page']).default('full'),
  section: sections.optional(),
  stateIndex: offset.optional().describe('Required with section=panelState; zero-based index from summary.panelStates.'),
  offset: offset.default(0).describe('Use page.nextOffset to resume. Offsets count UTF-16 code units.'),
  limit: z.number().int().min(2).max(maxPageUnits).default(16_384).describe('Maximum UTF-16 code units per page.'),
  revision: revision.optional().describe('Pass the revision from the summary or the previous page. Required on continuation.'),
};
export const inspectPagingHelp = 'Large evidence returns a summary of omitted sections and visited panel states, with a behaviorSummary when available. Use view=page with a listed section. Concatenate page.chunk in nextOffset order and parse JSON after all chunks arrive. Keep the selection, format and include options the same, and pass the revision. For text encoding, use the concatenated text as-is.';
const captureLink = z.object({
  captureAt: z.number(), rootNodeId: offset, key: z.string(), mountAt: z.number(), revision: z.number().int().min(1).max(8),
}).optional();
export const deepCaptureIndex = z.object({
  entries: z.array(z.object({ at: z.number(), observedAt: z.string(), rootNodeId: offset, linked: captureLink })),
  nextOffset: offset.nullable(),
}).optional().describe('Live component snapshots and bound panel revisions, separate from recorded interaction steps.');

export const inspectPagingOutput = {
  summary: z.object({
    revision, nodeId: z.number().optional(), at: z.number().optional(),
    triggerNodeId: z.number().optional(), panelNodeId: z.number().optional(),
    checkpoints: z.array(z.object({ at: z.number(), state: z.enum(['closed', 'open', 'unknown']) })),
    panelStateBaseAt: z.number().optional(),
    panelStates: z.array(z.object({ index: offset, at: z.number(), nodes: offset, added: offset, changed: offset, removed: offset, truncated: z.boolean(), text: z.array(z.string()).optional() })),
    omittedPanelStates: z.array(z.object({ from: z.number(), to: z.number(), count: offset, reason: z.string() })),
    omittedSections: z.array(sections),
    deepEvidence: z.object({
      at: z.number(), observedAt: z.string(), rootNodeId: offset, unreadableSheets: offset, omissionKinds: offset, linked: captureLink,
    }).optional(),
    followedStates: z.object({
      states: offset, omitted: offset.optional(), endAt: z.number().optional(), reason: z.string().optional(),
      linkedOmitted: z.array(z.object({ key: z.string(), reason: z.enum(['revision-limit', 'bucket-limit', 'capture-failed']), count: offset })).optional(),
      broken: z.object({ at: z.number(), reason: z.string() }).optional(),
    }).optional(),
    behaviorSummary: z.looseObject({ version: z.literal(1) }).optional().describe('Compact recorded state changes and references into panelStates, events and motion.'),
  }).optional(),
  page: z.object({
    section: sections, stateIndex: offset.optional(), revision, offset, nextOffset: offset.nullable(),
    totalUnits: offset, encoding: z.enum(['json', 'text']), chunk: z.string(),
  }).optional(),
};

type Paging = z.output<z.ZodObject<typeof inspectPaging>>;
type Section = z.infer<typeof sections>;
type TextChange = { text?: string; content?: Array<{ text?: string; nodeId?: number }> };
type Evidence = {
  source?: { at?: number };
  element?: { nodeId?: number };
  structure?: unknown;
  motionTimeline?: unknown;
  behaviorSummary?: BehaviorSummary;
  deepEvidence?: DeepEvidence;
  followedStates?: { states: FollowState[]; end?: FollowEnd; broken?: { at: number; reason: string } };
  gaps?: unknown;
  interaction?: {
    trigger?: { element?: { nodeId?: number } };
    panel?: { element?: { nodeId?: number } };
    gaps?: unknown;
    checkpoints?: Array<{ at: number; state: 'closed' | 'open' | 'unknown' }>;
    structure?: unknown;
    svg?: unknown;
    events?: unknown;
    panelStates?: {
      baseAt: number;
      states: Array<{ at: number; nodes: number; truncated: boolean; added: TextChange[]; changed: TextChange[]; removed: unknown[] }>;
      omitted: Array<{ from: number; to: number; count: number; reason: string }>;
    };
  };
};

const recovery = 'Use inspect_interaction with view=summary, then view=page for a listed section.';
// Reserve room for the standard JSON-RPC response envelope around the checked tool result.
const inspectBudget = MAX_TEXT_RESULT_BYTES - 1024;

export function inspectResult(exported: string, format: 'json' | 'prompt' | 'css', paging: Paging, hosted = false) {
  const evidence = format === 'json' ? JSON.parse(exported) as Evidence : undefined;
  if (paging.view === 'full') {
    const full = evidence ? { ...(hosted ? {} : { format }), evidence } : { format, text: exported };
    try {
      return result(full, recovery, undefined, inspectBudget);
    } catch (error) {
      if (!(error instanceof ToolError) || error.code !== 'RESPONSE_TOO_LARGE') throw error;
    }
  }

  const interaction = evidence?.interaction;
  const deepEvidence = evidence?.deepEvidence;
  const followed = evidence?.followedStates;
  const panelStates = interaction?.panelStates;
  const available: Partial<Record<Section, unknown>> = evidence ? {
    evidence, structure: evidence.structure, panelStructure: interaction?.structure,
    panelStates, panelState: panelStates?.states[paging.stateIndex ?? -1],
    deepEvidence, followedStates: followed, svg: interaction?.svg, events: interaction?.events, motion: evidence.motionTimeline,
    gaps: { recording: evidence.gaps, interaction: interaction?.gaps },
  } : { text: exported };
  const version = createHash('sha256').update(format).update(exported).digest('hex');

  if (paging.view !== 'page') {
    return result({ format, summary: {
      revision: version, nodeId: evidence?.element?.nodeId, at: evidence?.source?.at,
      triggerNodeId: interaction?.trigger?.element?.nodeId, panelNodeId: interaction?.panel?.element?.nodeId,
      checkpoints: interaction?.checkpoints?.map(({ at, state }) => ({ at, state })) ?? [], panelStateBaseAt: panelStates?.baseAt,
      panelStates: panelStates?.states.map((state, index) => {
        const text = [...state.changed, ...state.added].flatMap(node => node.text
          ? [node.text] : (node.content ?? []).flatMap(part => part.text ? [part.text] : []))
          .slice(0, 3).map(value => value.slice(0, 80).replace(/[\uD800-\uDBFF]$/, ''));
        return {
          index, at: state.at, nodes: state.nodes, truncated: state.truncated,
          added: state.added.length, changed: state.changed.length, removed: state.removed.length,
          ...(text.length ? { text } : {}),
        };
      }) ?? [],
      ...(deepEvidence ? { deepEvidence: {
        at: deepEvidence.at, observedAt: deepEvidence.observedAt, rootNodeId: deepEvidence.rootNodeId,
        unreadableSheets: deepEvidence.css.sheets.filter(sheet => !sheet.readable).length,
        omissionKinds: deepEvidence.css.omitted.length, ...(deepEvidence.linked ? { linked: deepEvidence.linked } : {}),
      } } : {}),
      ...(followed ? { followedStates: {
        states: followed.states.length, omitted: followed.end?.omitted, endAt: followed.end?.at, reason: followed.end?.reason,
        ...(followed.end?.linkedOmitted ? { linkedOmitted: followed.end.linkedOmitted } : {}),
        ...(followed.broken ? { broken: followed.broken } : {}),
      } } : {}),
      omittedPanelStates: panelStates?.omitted ?? [], behaviorSummary: evidence?.behaviorSummary,
      omittedSections: sections.options.filter(section => section === 'panelState' ? !!panelStates?.states.length : available[section] !== undefined),
    } }, recovery, undefined, inspectBudget);
  }

  const { section, stateIndex, offset, limit } = paging;
  if ((offset > 0 && !paging.revision) || (paging.revision && paging.revision !== version)) {
    throw new ToolError('STALE_INSPECTION', 'The inspection changed or the continuation has no revision.', 'Start with a fresh summary or page at offset 0.');
  }
  if (!section || available[section] === undefined) throw new ToolError('SECTION_UNAVAILABLE', 'This section or state is not available for the selection.', recovery);
  const encoding = section === 'text' ? 'text' : 'json';
  const value = encoding === 'text' ? exported : JSON.stringify(available[section]);
  const insidePair = (index: number) => /[\uD800-\uDBFF]/.test(value.charAt(index - 1)) && /[\uDC00-\uDFFF]/.test(value.charAt(index));
  if (offset > value.length || insidePair(offset)) throw new ToolError('INVALID_OFFSET', 'The offset is outside the section or splits a character.', 'Use page.nextOffset from the previous page.');

  let end = Math.min(offset + limit, value.length);
  if (insidePair(end)) end--;
  return result({ format, page: {
    section, ...(section === 'panelState' ? { stateIndex } : {}), revision: version, offset,
    nextOffset: end < value.length ? end : null, totalUnits: value.length, encoding, chunk: value.slice(offset, end),
  } }, recovery, undefined, inspectBudget);
}
