import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import { captureComponent } from './component';

const source = {
  recordingId: 'source', recordingName: 'Reference', url: 'https://example.com',
  at: 50, nodeId: 1, selector: 'div', provenance: 'recomputed' as const,
};

const previous = { CSS: globalThis.CSS, NodeFilter: globalThis.NodeFilter };
beforeAll(() => {
  const window = new Window({ url: 'https://example.com/' });
  Object.assign(globalThis, { CSS: window.CSS, NodeFilter: window.NodeFilter });
});
afterAll(() => Object.assign(globalThis, previous));

function panel(markup: string): Element {
  const window = new Window({ url: 'https://example.com/' });
  const { document } = window;
  document.body.innerHTML = markup;
  const root = document.body.firstElementChild;
  if (!root) throw new Error('Expected a panel root.');
  // happy-dom does not lay out; captureComponent requires a visible box.
  root.getBoundingClientRect = () => ({ x: 0, y: 0, width: 320, height: 180, top: 0, left: 0, right: 320, bottom: 180, toJSON() { return this; } });
  const computed = window.getComputedStyle.bind(window);
  window.getComputedStyle = ((element: Element, pseudo?: string) => {
    const css = computed(element, pseudo);
    return new Proxy(css, {
      get(target, prop, receiver) {
        if (prop === Symbol.iterator) return function* () { for (let i = 0; i < target.length; i++) yield target.item(i)!; };
        if (prop === 'backgroundColor') return target.getPropertyValue('background-color') || 'rgba(0, 0, 0, 0)';
        if (prop === 'content') return target.getPropertyValue('content') || 'none';
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }) as typeof window.getComputedStyle;
  return root;
}

test('names a captured component from nested heading text', () => {
  const root = panel('<div><h2><span>Notifications</span></h2></div>');
  const component = captureComponent(root, source);
  expect(component.name).toBe('Notifications');
  expect(component.nodes.some(node => node.content.some(part => 'text' in part && part.text.includes('Notifications')))).toBe(true);
});

test('keeps the tag fallback when nested heading text is wholly masked', () => {
  const root = panel('<div class="rr-mask"><h2><span>Secret</span></h2></div>');
  const component = captureComponent(root, source);
  expect(component.name).toBe('div component');
  expect(component.name).not.toContain('Secret');
  expect(JSON.stringify(component.nodes)).not.toContain('Secret');
});

test('prefers an explicit root aria-label over nested heading text', () => {
  const root = panel('<div aria-label="Inbox"><h2><span>Notifications</span></h2></div>');
  expect(captureComponent(root, source).name).toBe('Inbox');
});
