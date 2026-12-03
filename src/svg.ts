import type { Recording } from './index';
import { fragment, replaceCssUrls } from './replay';

export const MAX_SVG_NODES = 512;
export const MAX_SVG_BYTES = 48_000;
export const MAX_SVG_VALUE = 8192;

export interface SvgNode { nodeId: number; parentId: number | null; tag: string; attributes: Record<string, string> }
/** One svg (or an element it references by #id) as the recorded DOM held it at `at`. */
export interface SvgSubtree { at: number; rootId: number; referencedFrom?: number; nodes: SvgNode[] }
export interface RecordedSvg {
  provenance: 'recorded-dom';
  subtrees: SvgSubtree[];
  omitted: { from: number; to: number; count: number; reason: 'node-limit' | 'byte-budget' | 'value-limit' }[];
  /** Left out of the exported subtrees: SMIL animation elements, other elements (text, image, foreignObject, script…), and attribute values that could reach outside the document. */
  dropped: { animations: number; elements: number; values: number };
}

// Static geometry and paint only. Animation elements are dropped whole: their attributeName can retarget any attribute.
const ELEMENTS = new Set(['svg', 'g', 'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon', 'use', 'defs', 'symbol', 'lineargradient', 'radialgradient', 'stop', 'clippath', 'mask', 'pattern']);
const ANIMATIONS = new Set(['animate', 'set', 'animatetransform', 'animatemotion', 'animatecolor', 'mpath', 'discard']);
const REFERRERS = new Set(['use', 'lineargradient', 'radialgradient', 'pattern']);
export const SVG_GEOMETRY = ['id', 'd', 'viewBox', 'preserveAspectRatio', 'x', 'y', 'width', 'height', 'cx', 'cy', 'r', 'rx', 'ry', 'fx', 'fy', 'x1', 'y1', 'x2', 'y2', 'points', 'transform', 'pathLength', 'offset', 'gradientUnits', 'gradientTransform', 'spreadMethod', 'clipPathUnits', 'maskUnits', 'maskContentUnits', 'patternUnits', 'patternContentUnits', 'patternTransform', 'href', 'xlink:href'];
export const SVG_PAINT = ['fill', 'fill-rule', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-miterlimit', 'stroke-opacity', 'opacity', 'stop-color', 'stop-opacity', 'clip-path', 'clip-rule', 'mask', 'color', 'display', 'visibility', 'vector-effect'];
const ALLOWED = new Set([...SVG_GEOMETRY, ...SVG_PAINT]);
const PRIVATE = /(?:^|\s)rr-(?:block|mask)(?:\s|$)/;

interface DomNode { tag?: string; attributes: Record<string, unknown>; parent: number | null; children: number[] }
interface Serialized { id: number; type: number; tagName?: string; attributes?: Record<string, unknown>; childNodes?: Serialized[] }

/** Rebuilds svg subtrees from the recorded rrweb DOM at each requested time; a subtree is listed again only when it changed. */
export function recordedSvg(recording: Recording, requests: { at: number; rootIds: number[] }[]): RecordedSvg {
  const result: RecordedSvg = { provenance: 'recorded-dom', subtrees: [], omitted: [], dropped: { animations: 0, elements: 0, values: 0 } };
  const dom = new Map<number, DomNode>();
  const epoch = recording.events[0]?.timestamp ?? 0;
  const detach = (id: number) => {
    const node = dom.get(id);
    if (!node) return;
    const parent = node.parent === null ? undefined : dom.get(node.parent);
    if (parent) parent.children = parent.children.filter(child => child !== id);
    const stack = [id];
    while (stack.length) { const next = stack.pop()!; stack.push(...dom.get(next)?.children ?? []); dom.delete(next); }
  };
  const insert = (serialized: Serialized, parent: number | null, before?: number | null) => {
    detach(serialized.id);
    dom.set(serialized.id, { tag: serialized.type === 2 ? serialized.tagName?.toLowerCase() : undefined, attributes: { ...serialized.attributes }, parent, children: [] });
    const siblings = parent === null ? undefined : dom.get(parent)?.children;
    const index = before == null ? -1 : siblings?.indexOf(before) ?? -1;
    if (siblings) index < 0 ? siblings.push(serialized.id) : siblings.splice(index, 0, serialized.id);
    for (const child of serialized.childNodes ?? []) insert(child, serialized.id);
  };
  // rrweb writes a same-document href as the document URL plus #id; it is matched against the recorded document.
  let documentUrl = '';
  const apply = (event: Recording['events'][number]) => {
    if (event.type === 4) { documentUrl = String(event.data.href).split('#')[0]!; return; }
    if (event.type === 2) { dom.clear(); insert(event.data.node as Serialized, null); return; }
    if (event.type !== 3 || event.data.source !== 0) return;
    for (const { id } of event.data.removes) detach(id);
    // As rrweb's replayer: an add waits for its parent and next sibling, which may come later in the same list.
    let pending = [...event.data.adds];
    for (let progress = true; pending.length && progress;) {
      progress = false;
      pending = pending.filter(add => {
        if (!dom.has(add.parentId) || (add.nextId != null && !dom.has(add.nextId))) return true;
        insert(add.node as Serialized, add.parentId, add.nextId);
        progress = true;
        return false;
      });
    }
    for (const add of pending) if (dom.has(add.parentId)) insert(add.node as Serialized, add.parentId);
    for (const change of event.data.attributes) {
      const node = dom.get(change.id);
      if (node) for (const [name, value] of Object.entries(change.attributes)) value === null ? delete node.attributes[name] : node.attributes[name] = value;
    }
  };
  const hidden = (id: number) => {
    for (let at: number | null = id, depth = 0; at !== null && depth < 1000; depth++) {
      const node = dom.get(at);
      if (!node) return true;
      const attributes = node.attributes;
      if (PRIVATE.test(String(attributes.class ?? '')) || 'data-private' in attributes || 'data-walkthrough-block' in attributes) return true;
      at = node.parent;
    }
    return false;
  };
  const cleanValue = (tag: string, name: string, value: string): string | undefined => {
    // Whitespace aside, no control characters or escapes: CSS escapes could spell a function name the parser cannot see.
    if (/[\\\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)) return;
    if (name === 'href' || name === 'xlink:href') {
      const hash = value.indexOf('#');
      const local = hash > 0 && documentUrl && value.slice(0, hash) === documentUrl ? value.slice(hash) : value;
      return REFERRERS.has(tag) && fragment(local) ? local : undefined;
    }
    return replaceCssUrls(value, fragment, '\u0000') === value ? value : undefined;
  };
  const serialize = (rootId: number, referenced: Set<string>) => {
    const nodes: SvgNode[] = [];
    let animations = 0, elements = 0, values = 0, tooLong = false;
    const visit = (id: number, parentId: number | null) => {
      const node = dom.get(id);
      if (!node?.tag) return;
      if (ANIMATIONS.has(node.tag)) { animations++; return; }
      if (!ELEMENTS.has(node.tag)) { elements++; return; }
      const attributes: Record<string, string> = {};
      for (const [name, value] of Object.entries(node.attributes)) {
        if (!ALLOWED.has(name) || typeof value !== 'string') continue;
        if (value.length > MAX_SVG_VALUE) tooLong = true;
        const clean = cleanValue(node.tag, name, value);
        if (clean === undefined) { values++; continue; }
        attributes[name] = clean;
        for (const match of clean.matchAll(/^#([\w.:-]+)$|url\(\s*["']?#([\w.:-]+)/g)) referenced.add(match[1] ?? match[2]!);
      }
      nodes.push({ nodeId: id, parentId, tag: node.tag, attributes });
      for (const child of node.children) visit(child, id);
    };
    visit(rootId, null);
    return { nodes, animations, elements, values, tooLong };
  };
  const last = new Map<number, string>();
  let nodeTotal = 0, byteTotal = 0;
  const omit = (at: number, reason: RecordedSvg['omitted'][number]['reason']) => {
    const previous = result.omitted.at(-1);
    if (previous?.reason === reason) { previous.to = at; previous.count++; } else result.omitted.push({ from: at, to: at, count: 1, reason });
  };
  /** Adds the subtree unless it is unchanged or over a bound; returns the #ids it references (also when unchanged). */
  const emit = (at: number, rootId: number, referencedFrom?: number): string[] => {
    const found = new Set<string>();
    const { nodes, animations, elements, values, tooLong } = serialize(rootId, found);
    if (!nodes.length) return [];
    const key = JSON.stringify(nodes);
    if (last.get(rootId) === key) return [...found];
    const subtree: SvgSubtree = { at, rootId, ...(referencedFrom === undefined ? {} : { referencedFrom }), nodes };
    const bytes = JSON.stringify(subtree).length;
    if (tooLong) { omit(at, 'value-limit'); return []; }
    if (nodeTotal + nodes.length > MAX_SVG_NODES) { omit(at, 'node-limit'); return []; }
    if (byteTotal + bytes > MAX_SVG_BYTES) { omit(at, 'byte-budget'); return []; }
    last.set(rootId, key);
    nodeTotal += nodes.length; byteTotal += bytes;
    result.subtrees.push(subtree);
    result.dropped.animations += animations; result.dropped.elements += elements; result.dropped.values += values;
    return [...found];
  };
  const descendants = (id: number, into: Set<number>) => {
    for (const stack = [id]; stack.length;) { const next = stack.pop()!; into.add(next); stack.push(...dom.get(next)?.children ?? []); }
  };
  const events = recording.events;
  let next = 0;
  for (const request of [...requests].sort((a, b) => a.at - b.at)) {
    while (next < events.length && events[next]!.timestamp - epoch <= request.at) apply(events[next++]!);
    const queue: [string, number][] = [];
    const inside = new Set<number>();
    for (const rootId of request.rootIds) {
      if (dom.get(rootId)?.tag !== 'svg' || hidden(rootId)) continue;
      queue.push(...emit(request.at, rootId).map(name => [name, rootId] as [string, number]));
      descendants(rootId, inside);
    }
    // Same-document references (sprites, gradients, masks) defined outside the panel's svg, followed transitively.
    const byId = new Map<string, number>();
    for (const [id, node] of dom) if (node.tag && typeof node.attributes.id === 'string' && !byId.has(node.attributes.id)) byId.set(node.attributes.id, id);
    const seen = new Set<string>();
    while (queue.length) {
      const [name, from] = queue.shift()!;
      const id = byId.get(name);
      if (seen.has(name) || id === undefined || inside.has(id) || hidden(id)) continue;
      seen.add(name);
      queue.push(...emit(request.at, id, from).map(next => [next, from] as [string, number]));
      descendants(id, inside);
    }
  }
  return result;
}
