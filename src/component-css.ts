import type { CapturedStructure, ElementEvidence } from './index';
import { captureElement, captureStructure, structureStyleProperties } from './capture';
import { fragment, replaceCssUrls } from './replay';

export const MAX_COMPONENT_RULES = 400;
export const MAX_COMPONENT_CSS_BYTES = 96_000;
export const MAX_COMPONENT_KEYFRAMES = 32;
export const MAX_COMPONENT_PSEUDO = 64;
export const MAX_COMPONENT_ANIMATIONS = 64;
export const MAX_COMPONENT_PROPERTIES = 128;
export const MAX_COMPONENT_SHEETS = 200;
export const MAX_COMPONENT_REFS = 64;
// Room kept for the sheet list, image refs and omissions, so the whole envelope stays within MAX_COMPONENT_CSS_BYTES.
const ENVELOPE_RESERVE = 24_000;
const utf8 = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

const PRIVATE = '.rr-mask,.rr-block,[data-private],[data-walkthrough-block]';
const FIELDS = 'input,textarea,select,[contenteditable]';
// Interaction states a rule can depend on. They are removed before matching and listed, so hover and focus rules are found without hovering.
const STATES = /:(?:hover|focus-visible|focus-within|focus|active|checked|disabled|enabled|open|popover-open|target|visited|placeholder-shown)(?![\w-])/g;
const PSEUDO = /::?(before|after|marker|placeholder|selection|backdrop|first-line|first-letter)(?![\w-])/i;

export type CssCondition = string;
export interface ComponentRule { ruleId: number; selector: string; conditions: CssCondition[]; nodeIds: number[]; pseudo?: string; states: string[]; declarations: Record<string, string> }
export interface ComponentKeyframes { name: string; conditions: CssCondition[]; frames: { key: string; declarations: Record<string, string> }[] }
export interface ComponentAssetRef { ref: string; kind: 'image' | 'font' | 'other'; source: { nodeId?: number; property?: string; pseudo?: string; ruleId?: number }; urlClass: 'same-origin' | 'cross-origin' | 'data' | 'blob' | 'other' }
export interface ComponentCss {
  provenance: 'captured' | 'recomputed';
  /** Matched style rules in cascade (document) order. */
  rules: ComponentRule[];
  keyframes: ComponentKeyframes[];
  fontFaces: { family: string; ruleId: number; declarations: Record<string, string> }[];
  properties: { name: string; declarations: Record<string, string> }[];
  pseudo: { nodeId: number; pseudo: '::before' | '::after'; content: string; styles: Record<string, string> }[];
  customProperties: { nodeId: number; name: string; value: string }[];
  animations: { nodeId: number; name: string; keyframes: Record<string, string | number | null>[]; duration: number; delay: number; easing: string; iterations: number; infinite?: true; playState: string }[];
  sheets: { index: number; kind: 'inline' | 'linked' | 'adopted' | 'shadow'; readable: boolean; rules: number }[];
  refs: ComponentAssetRef[];
  omitted: { kind: 'rules' | 'keyframes' | 'pseudo' | 'animations' | 'properties' | 'nested' | 'sheet' | 'value' | 'refs'; count: number; reason: string }[];
}

/**
 * Reads the CSS that applies to a component from a live or replayed document: matched rules (with their @media,
 * @supports, @layer and @container chain and the states they need), the @keyframes they name, ::before/::after,
 * custom properties and running animations. It reads the DOM and CSSOM only: no network, no page script.
 * Resource addresses become inert url(asset:aN) tokens; the URLs go to `candidates`, which is never exported.
 */
export function collectComponentCss(root: Element, getNodeId: (element: Element) => number, provenance: ComponentCss['provenance'] = 'captured'): { css: ComponentCss; candidates: Map<string, string> } {
  const css: ComponentCss = { provenance, rules: [], keyframes: [], fontFaces: [], properties: [], pseudo: [], customProperties: [], animations: [], sheets: [], refs: [], omitted: [] };
  const candidates = new Map<string, string>();
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  if (!win || root.closest(PRIVATE)) return { css, candidates };
  const omit = (kind: ComponentCss['omitted'][number]['kind'], reason: string) => {
    const item = css.omitted.find(entry => entry.kind === kind && entry.reason === reason);
    if (item) item.count++; else css.omitted.push({ kind, count: 1, reason });
  };
  const nodes: [Element, number][] = [];
  const shadowRoots: ShadowRoot[] = [];
  for (const stack = [root]; stack.length && nodes.length < 1000;) {
    const element = stack.shift()!;
    if (element.matches(PRIVATE)) continue;
    const nodeId = getNodeId(element);
    if (nodeId >= 0) nodes.push([element, nodeId]);
    if (element.shadowRoot) { shadowRoots.push(element.shadowRoot); stack.push(...element.shadowRoot.children); }
    stack.push(...element.children);
  }
  const masked = (element: Element) => !!element.closest(FIELDS);

  let nextRef = 1;
  const addRef = (url: URL, kind: ComponentAssetRef['kind'], source: ComponentAssetRef['source']) => {
    if (css.refs.length >= MAX_COMPONENT_REFS) { omit('refs', `over ${MAX_COMPONENT_REFS} asset refs`); return 'omitted'; }
    const ref = `a${nextRef++}`;
    const urlClass = url.protocol === 'data:' ? 'data' : url.protocol === 'blob:' ? 'blob' : url.origin === win.location.origin ? 'same-origin' : 'cross-origin';
    css.refs.push({ ref, kind, source, urlClass });
    candidates.set(ref, url.href);
    return ref;
  };
  const value = (raw: string, source: ComponentAssetRef['source'], kind: ComponentAssetRef['kind']) => {
    if (/[\\\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)) { omit('value', 'escape or control character'); return 'omitted'; }
    // Length is checked after URLs become tokens, so an inline image is a ref, not a dropped value.
    const tokenized = replaceCssUrls(raw, fragment, url => {
      let parsed: URL | undefined;
      try { parsed = new URL(url, doc.baseURI); } catch { /* not a URL */ }
      if (!parsed || !['http:', 'https:', 'data:', 'blob:'].includes(parsed.protocol)) { omit('value', 'url with an unsupported scheme'); return 'url(omitted)'; }
      // The URL stays exact, query included: the resolver decides which queries are public variants.
      const ref = addRef(parsed, kind, source);
      return ref === 'omitted' ? 'url(omitted)' : `url(asset:${ref})`;
    });
    if (tokenized.length > 2048) { omit('value', 'over 2048 characters'); return 'omitted'; }
    return tokenized;
  };
  // Refs made for an entry that a bound then rejects are removed again, with their candidate URLs.
  const rollback = (refCount: number) => { for (const { ref } of css.refs.splice(refCount)) candidates.delete(ref); };
  // Every entry and the refs it creates count, in UTF-8 bytes, against one budget for the whole envelope.
  let bytes = 0;
  const add = <T>(list: T[], kind: ComponentCss['omitted'][number]['kind'], build: () => T) => {
    const refCount = css.refs.length;
    const entry = build();
    const size = utf8(entry) + utf8(css.refs.slice(refCount));
    if (bytes + size > MAX_COMPONENT_CSS_BYTES - ENVELOPE_RESERVE) { rollback(refCount); omit(kind, `over the ${MAX_COMPONENT_CSS_BYTES}-byte budget`); return false; }
    bytes += size;
    list.push(entry);
    return true;
  };
  const declarations = (style: CSSStyleDeclaration, source: ComponentAssetRef['source'], kind: ComponentAssetRef['kind'] = 'image') => {
    const result: Record<string, string> = {};
    for (let index = 0; index < style.length; index++) {
      const name = style.item(index);
      result[name] = value(style.getPropertyValue(name), { ...source, property: name }, kind) + (style.getPropertyPriority(name) ? ' !important' : '');
    }
    return result;
  };

  // Every stylesheet that can style the component, in cascade order.
  const sheets: [CSSStyleSheet, ComponentCss['sheets'][number]['kind']][] = [];
  for (const sheet of doc.styleSheets) sheets.push([sheet, sheet.ownerNode instanceof win.HTMLStyleElement ? 'inline' : 'linked']);
  for (const sheet of doc.adoptedStyleSheets ?? []) sheets.push([sheet, 'adopted']);
  for (const shadow of shadowRoots) {
    for (const sheet of shadow.styleSheets) sheets.push([sheet, 'shadow']);
    for (const sheet of shadow.adoptedStyleSheets ?? []) sheets.push([sheet, 'shadow']);
  }
  const keyframes = new Map<string, [CSSKeyframesRule, CssCondition[]]>();
  const fontFaces: [string, CSSFontFaceRule, CssCondition[]][] = [];
  const propertyRules = new Map<string, CSSRule>();
  let ruleId = 0;
  const matchRule = (rule: CSSStyleRule, conditions: CssCondition[]) => {
    const id = ruleId++;
    for (const selector of splitSelectors(rule.selectorText)) {
      const pseudo = selector.match(PSEUDO)?.[1]?.toLowerCase();
      const states = [...new Set(selector.match(STATES) ?? [])];
      const bare = selector.replace(PSEUDO, '').replace(STATES, '').trim() || '*';
      let matched: number[] = [];
      try { matched = nodes.filter(([element]) => element.matches(bare)).map(([, nodeId]) => nodeId); } catch { continue; }
      if (!matched.length) continue;
      if (css.rules.length >= MAX_COMPONENT_RULES) { omit('rules', `over ${MAX_COMPONENT_RULES} matched rules`); continue; }
      add(css.rules, 'rules', (): ComponentRule => ({ ruleId: id, selector, conditions, nodeIds: matched, ...(pseudo ? { pseudo: `::${pseudo}` } : {}), states, declarations: declarations(rule.style, { ruleId: id, ...(pseudo ? { pseudo: `::${pseudo}` } : {}) }) }));
    }
    // Nested style rules need the parent selector resolved; they are counted, not guessed.
    if (rule.cssRules?.length) for (let index = 0; index < rule.cssRules.length; index++) omit('nested', 'nested style rules are not resolved');
  };
  const walk = (rules: CSSRuleList, conditions: CssCondition[]) => {
    for (const rule of rules) {
      if (rule instanceof win.CSSStyleRule) matchRule(rule, conditions);
      else if (rule instanceof win.CSSMediaRule) walk(rule.cssRules, [...conditions, `@media ${rule.conditionText}${win.matchMedia(rule.conditionText).matches ? '' : ' (inactive)'}`]);
      else if (rule instanceof win.CSSSupportsRule) walk(rule.cssRules, [...conditions, `@supports ${rule.conditionText}`]);
      else if ('CSSContainerRule' in win && rule instanceof (win as unknown as { CSSContainerRule: typeof CSSRule }).CSSContainerRule) walk((rule as CSSGroupingRule).cssRules, [...conditions, `@container ${(rule as unknown as { conditionText: string }).conditionText}`]);
      else if (rule instanceof win.CSSLayerBlockRule) walk(rule.cssRules, [...conditions, `@layer ${rule.name || '(anonymous)'}`]);
      else if (rule instanceof win.CSSImportRule) { if (rule.styleSheet) readSheet(rule.styleSheet, 'linked', [...conditions, '@import']); }
      else if (rule instanceof win.CSSKeyframesRule) { if (!keyframes.has(rule.name)) keyframes.set(rule.name, [rule, conditions]); }
      else if (rule instanceof win.CSSFontFaceRule) fontFaces.push([rule.style.getPropertyValue('font-family').replace(/^["']|["']$/g, ''), rule, conditions]);
      else if (rule.constructor.name === 'CSSPropertyRule') propertyRules.set((rule as unknown as { name: string }).name, rule);
    }
  };
  let sheetCount = 0;
  const readSheet = (sheet: CSSStyleSheet, kind: ComponentCss['sheets'][number]['kind'], conditions: CssCondition[]) => {
    const index = sheetCount++;
    const list = (entry: ComponentCss['sheets'][number]) => { if (css.sheets.length < MAX_COMPONENT_SHEETS) css.sheets.push(entry); else omit('sheet', `over ${MAX_COMPONENT_SHEETS} stylesheets listed`); };
    let rules: CSSRuleList;
    // A cross-origin sheet without CORS throws: it is listed as unreadable, never fetched.
    try { rules = sheet.cssRules; } catch { list({ index, kind, readable: false, rules: 0 }); omit('sheet', 'stylesheet not readable (cross-origin)'); return; }
    list({ index, kind, readable: true, rules: rules.length });
    walk(rules, conditions);
  };
  for (const [sheet, kind] of sheets) readSheet(sheet, kind, []);

  // @keyframes the component uses, @font-face for its families, @property for its custom properties.
  const used = new Set<string>();
  const families = new Set<string>();
  const variables = new Set<string>();
  for (const [element] of nodes) {
    const computed = win.getComputedStyle(element);
    for (const name of computed.animationName.split(',')) used.add(name.trim());
    for (const family of computed.fontFamily.split(',')) families.add(family.trim().replace(/^["']|["']$/g, ''));
  }
  for (const rule of css.rules) for (const [property, text] of Object.entries(rule.declarations)) {
    if (/^animation(-name)?$/.test(property)) for (const part of text.split(/[\s,]+/)) used.add(part);
    for (const match of text.matchAll(/var\(\s*(--[\w-]+)/g)) variables.add(match[1]!);
  }
  for (const [name, [rule, conditions]] of keyframes) {
    if (!used.has(name)) continue;
    if (css.keyframes.length >= MAX_COMPONENT_KEYFRAMES) { omit('keyframes', `over ${MAX_COMPONENT_KEYFRAMES} keyframes rules`); continue; }
    add(css.keyframes, 'keyframes', () => ({ name, conditions, frames: [...rule.cssRules].map(frame => ({ key: (frame as CSSKeyframeRule).keyText, declarations: declarations((frame as CSSKeyframeRule).style, {}) })) }));
  }
  for (const [family, rule] of fontFaces) {
    if (!families.has(family)) continue;
    const id = ruleId++;
    add(css.fontFaces, 'rules', () => ({ family, ruleId: id, declarations: declarations(rule.style, { ruleId: id }, 'font') }));
  }
  for (const name of variables) {
    const rule = propertyRules.get(name) as unknown as { syntax: string; inherits: boolean; initialValue: string | null } | undefined;
    if (rule) add(css.properties, 'properties', () => ({ name, declarations: { syntax: rule.syntax, inherits: String(rule.inherits), ...(rule.initialValue === null ? {} : { 'initial-value': value(rule.initialValue, {}, 'other') }) } }));
  }
  // Resolved custom properties where the component reads them, and ::before/::after as rendered.
  const pseudoStyles = [...structureStyleProperties(), 'content'];
  for (const [element, nodeId] of nodes) {
    const computed = win.getComputedStyle(element);
    for (const name of variables) {
      const resolved = computed.getPropertyValue(name).trim();
      if (!resolved || css.customProperties.some(item => item.name === name && item.value === resolved)) continue;
      if (css.customProperties.length >= MAX_COMPONENT_PROPERTIES) { omit('properties', `over ${MAX_COMPONENT_PROPERTIES} custom property values`); break; }
      add(css.customProperties, 'properties', () => ({ nodeId, name, value: value(resolved, { nodeId, property: name }, 'other') }));
    }
    if (masked(element)) continue;
    for (const pseudo of ['::before', '::after'] as const) {
      const style = win.getComputedStyle(element, pseudo);
      if (['none', 'normal'].includes(style.content)) continue;
      if (css.pseudo.length >= MAX_COMPONENT_PSEUDO) { omit('pseudo', `over ${MAX_COMPONENT_PSEUDO} pseudo-elements`); continue; }
      add(css.pseudo, 'pseudo', () => ({ nodeId, pseudo, content: value(style.content, { nodeId, pseudo, property: 'content' }, 'image').slice(0, 160), styles: Object.fromEntries(pseudoStyles.map(property => [property, value(style.getPropertyValue(property), { nodeId, pseudo, property }, 'image')])) }));
    }
  }
  // Images the subtree shows, as the browser chose them (currentSrc), as refs only: no element entry, no URL.
  for (const [element, nodeId] of nodes) {
    if (!(element instanceof win.HTMLImageElement) || !element.currentSrc || masked(element)) continue;
    let url: URL | undefined;
    try { url = new URL(element.currentSrc); } catch { /* not a URL */ }
    if (!url || !['http:', 'https:', 'data:', 'blob:'].includes(url.protocol)) { omit('value', 'url with an unsupported scheme'); continue; }
    addRef(url, 'image', { nodeId, property: 'src' });
  }
  // Animations running now, including those on descendants (WAAPI, CSS animations and transitions).
  const ids = new Map(nodes);
  for (const animation of root.getAnimations({ subtree: true })) {
    const effect = animation.effect as KeyframeEffect | null;
    const target = effect?.target;
    const nodeId = target instanceof win.Element ? ids.get(target) : undefined;
    if (nodeId === undefined) continue;
    if (css.animations.length >= MAX_COMPONENT_ANIMATIONS) { omit('animations', `over ${MAX_COMPONENT_ANIMATIONS} animations`); break; }
    const timing = effect!.getTiming();
    add(css.animations, 'animations', () => ({
      nodeId,
      name: ('animationName' in animation ? String(animation.animationName) : 'transitionProperty' in animation ? String(animation.transitionProperty) : animation.id) || 'animation',
      keyframes: effect!.getKeyframes().map(frame => Object.fromEntries(Object.entries(frame).filter(([key, item]) => key !== 'composite' && key !== 'computedOffset' && (typeof item === 'number' || typeof item === 'string' || item === null)).map(([key, item]) => [key, typeof item === 'string' ? value(item, { nodeId, property: key }, 'image') : item as number | null]))),
      duration: typeof timing.duration === 'number' ? timing.duration : 0,
      delay: timing.delay ?? 0,
      easing: timing.easing ?? 'linear',
      iterations: typeof timing.iterations === 'number' && Number.isFinite(timing.iterations) ? timing.iterations : 1,
      ...(timing.iterations === Infinity ? { infinite: true as const } : {}),
      playState: animation.playState,
    }));
  }
  return { css, candidates };
}

export const DEEP_EVIDENCE_TAG = 'walkthrough:deep-evidence';
export const MAX_DEEP_EVIDENCE_BYTES = 256_000;
/**
 * A component the user picked during a recording, read in the same document by the same recorder: node IDs are
 * that recording's, and `at` is recording time. observedAt is wall-clock UTC.
 */
export interface DeepEvidence {
  version: 1;
  provenance: 'live-selection';
  observedAt: string;
  at: number;
  viewport: { width: number; height: number };
  rootNodeId: number;
  element: ElementEvidence;
  structure: CapturedStructure;
  css: ComponentCss;
  /**
   * Set when this is a revision of a panel the picked component controls, captured while it was followed.
   * `captureAt`/`rootNodeId` name the pick, `key` the panel (one asset bucket), `mountAt` the followed state that
   * sent this panel in full (the mount it belongs to), `revision` its place in the bucket (1..8, remounts included).
   */
  linked?: DeepEvidenceLink;
}
export interface DeepEvidenceLink { captureAt: number; rootNodeId: number; key: `${'aria-controls' | 'aria-owns'}:${string}`; mountAt: number; revision: number }
export const MAX_LINKED_REVISIONS = 8;
export const MAX_LINKED_BUCKETS = 3;

/** Captures a picked component. The candidate URL map stays with the caller (the capture realm); it is never part of the evidence. */
export function captureDeepEvidence(root: Element, getNodeId: (element: Element) => number, at: number, linked?: DeepEvidenceLink): { evidence: DeepEvidence; candidates: Map<string, string> } {
  const rootNodeId = getNodeId(root);
  if (rootNodeId < 0) throw new Error('This element is not part of the recording.');
  const win = root.ownerDocument.defaultView!;
  const { css, candidates } = collectComponentCss(root, getNodeId, 'captured');
  return { evidence: { version: 1, provenance: 'live-selection', observedAt: new Date().toISOString(), at, viewport: { width: win.innerWidth, height: win.innerHeight }, rootNodeId, element: captureElement(root, rootNodeId), structure: captureStructure(root, getNodeId), css, ...(linked ? { linked } : {}) }, candidates };
}

/** Splits a selector list at top-level commas (not inside :is(), :not(), attribute values or strings). */
export function splitSelectors(text: string): string[] {
  const parts: string[] = [];
  let depth = 0, quote = '', start = 0;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (char === '\\') { index++; continue; }
    if (quote) { if (char === quote) quote = ''; continue; }
    if (char === '"' || char === "'") quote = char;
    else if (char === '(' || char === '[') depth++;
    else if (char === ')' || char === ']') depth--;
    else if (char === ',' && depth === 0) { parts.push(text.slice(start, index).trim()); start = index + 1; }
  }
  parts.push(text.slice(start).trim());
  return parts.filter(Boolean);
}
