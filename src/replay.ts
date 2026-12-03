import type { eventWithTime } from '@rrweb/types';

// Replay never fetches original assets. Archiving assets is a later fidelity step.
const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; script-src 'none'";
// Kept references never leave the document: a same-document fragment, or a small base64 raster image. Escaped
// text never matches, so CSS escapes cannot spell an external URL.
const MAX_EMBEDDED_IMAGE_BYTES = 256 * 1024;
export const fragment = (url: string) => /^#[A-Za-z_][\w.:-]{0,127}$/.test(url);
const rasterImage = (url: string) => url.length <= MAX_EMBEDDED_IMAGE_BYTES && /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(url);
const offline = (url: string) => fragment(url) || rasterImage(url);
// A CSS escape of an ASCII letter means that letter (\75 rl( and u\rl( are url(). Decoding those first lets the
// rules below see every spelling; other escapes stay as written.
const letters = (value: string) => value.replace(/\\(?:([0-9a-fA-F]{1,6})(?:\r\n|[ \t\r\n\f])?|([^0-9a-fA-F\r\n\f]))/g, (match, hex: string | undefined, char: string | undefined) => {
  const decoded = hex ? String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff)) : char!;
  return /^[A-Za-z]$/.test(decoded) ? decoded : match;
});
/** Replaces every CSS url() whose target fails `keep`. Replay and export read URLs with this one parser. */
export const replaceCssUrls = (value: string, keep: (url: string) => boolean, replacement: string | ((url: string) => string)) => letters(value)
  // image-set() and image() also load plain strings: the whole function becomes none, or an unknown (invalid) name.
  .replace(/(?<![\w-])(?:-webkit-)?image(?:-set)?\s*\((?:[^()"'\\]|\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\([^()]*\))*\)/gi, 'none')
  .replace(/(?<![\w-])(?:-webkit-)?image(?:-set)?\s*\(/gi, 'blocked-image(')
  .replace(/url\s*\((?:[^"'\\)]|\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')*\)/gi, match => {
    const url = match.slice(match.indexOf('(') + 1, -1).trim().replace(/^(["'])(.*)\1$/s, '$2');
    return keep(url) ? match : typeof replacement === 'string' ? replacement : replacement(url);
  });
const remoteCss = (value: string) => replaceCssUrls(letters(value)
  .replace(/@import\b(?:url\s*\((?:[^"'\\)]|\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')*\)|[^;"'\\]|\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')*(?:;|$)/gi, ''), offline, 'none');

export function sanitizeReplayEvents(events: eventWithTime[]): eventWithTime[] {
  const copy = structuredClone(events);
  // rrweb records a same-document SVG href as the page URL plus #id; it becomes the bare #id again.
  const documents = new Set(copy.filter(event => event.type === 4).map(event => String(event.data.href).split('#')[0]));
  const local = (url: string) => { const hash = url.indexOf('#'); return hash > 0 && documents.has(url.slice(0, hash)) ? url.slice(hash) : url; };
  for (const event of copy) {
    // A stripped iframe's document must not reopen and replace the top-level replay document.
    if (event.type === 3 && event.data.source === 0) event.data.adds = event.data.adds.filter(({ node }) => node.type !== 0);
  }
  let visited = 0;
  function visit(value: unknown, depth = 0): void {
    if (depth > 200 || ++visited > 5_000_000) throw new Error('Recording structure exceeds the replay limit.');
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(item => visit(item, depth + 1)); return; }
    const node = value as Record<string, any>;
    if (typeof node.tagName === 'string') {
      if (['script', 'iframe', 'object', 'embed', 'base', 'meta'].includes(node.tagName.toLowerCase())) { node.tagName = 'div'; node.attributes = {}; node.childNodes = []; }
    }
    for (const key of Object.keys(node)) {
      if (key === 'attributes' && node[key] && typeof node[key] === 'object') {
        for (const attr of Object.keys(node[key])) {
          if (/^(?:xlink:)?href$/i.test(attr) && node.isSVG === true && typeof node[key][attr] === 'string') node[key][attr] = local(node[key][attr]);
          const url = node[key][attr];
          // Only in their own context: an SVG reference to an element of this document, or an img showing an embedded raster image.
          if (/^(?:xlink:)?href$/i.test(attr) && node.isSVG === true && typeof url === 'string' && fragment(url)) continue;
          if (/^src$/i.test(attr) && typeof node.tagName === 'string' && node.tagName.toLowerCase() === 'img' && typeof url === 'string' && rasterImage(url)) continue;
          if (/^(on|src$|srcset$|srcdoc$|href$|xlink:href$|action$|formaction$|data$|poster$|ping$|background$|imagesrcset$)/i.test(attr)) delete node[key][attr];
          else if (typeof node[key][attr] === 'string') node[key][attr] = remoteCss(node[key][attr]);
        }
      }
      if (typeof node[key] === 'string' && ['textContent', 'cssText', '_cssText', 'rule', 'value'].includes(key)) node[key] = remoteCss(node[key]);
      if (key === 'styleDiff' && node[key] && typeof node[key] === 'object') for (const prop of Object.keys(node[key])) {
        if (typeof node[key][prop] === 'string') node[key][prop] = remoteCss(node[key][prop]);
        else if (Array.isArray(node[key][prop])) node[key][prop] = node[key][prop].map((part: unknown) => typeof part === 'string' ? remoteCss(part) : part);
      }
      visit(node[key], depth + 1);
    }
    if (node.tagName === 'head' && Array.isArray(node.childNodes)) node.childNodes.unshift({ type: 2, tagName: 'meta', attributes: { 'http-equiv': 'Content-Security-Policy', content: CSP }, childNodes: [], id: -999_999 });
  }
  visit(copy);
  return copy;
}
