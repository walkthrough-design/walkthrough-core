import { Replayer } from 'rrweb';
import { createMotionReplay, initialReplayTime, sanitizeReplayEvents, type Recording } from '../src/index';

// Bundled into an isolated, offline browser page by screenshot.ts, never run in Node.
export async function render(recording: Pick<Recording, 'events' | 'duration'>, at: number, nodeId?: number) {
  const player = new Replayer(sanitizeReplayEvents(recording.events), {
    root: document.body, mouseTail: false, showWarning: false, showDebug: false,
    UNSAFE_replayCanvas: false, skipInactive: false,
  });
  const warnings: string[] = [];
  const motion = createMotionReplay(recording.events, id => player.getMirror().getNode(id), () => warnings.push('Some captured motion could not be replayed.'));
  const replayAt = Math.max(initialReplayTime(recording), at + 1);
  player.pause(replayAt);
  motion.sync(replayAt);
  // Let iframe layout and paused animation styles settle before measuring/capturing.
  await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  const frame = player.iframe.getBoundingClientRect();
  let clip = { x: frame.x, y: frame.y, width: frame.width, height: frame.height };
  if (nodeId !== undefined) {
    const node = player.getMirror().getNode(nodeId);
    if (!node || node.nodeType !== 1) return { error: { code: 'NODE_NOT_FOUND', message: 'Node is not present at this replay time.' } };
    const rect = (node as Element).getBoundingClientRect();
    const left = Math.max(0, rect.left), top = Math.max(0, rect.top);
    const right = Math.min(frame.width, rect.right), bottom = Math.min(frame.height, rect.bottom);
    if (right <= left || bottom <= top) return { error: { code: 'NODE_NOT_VISIBLE', message: 'Node is hidden or outside the recorded viewport.' } };
    clip = { x: frame.x + left, y: frame.y + top, width: right - left, height: bottom - top };
  }
  const canvases = player.iframe.contentDocument?.querySelectorAll('canvas, rrweb-canvas');
  if (canvases && [...canvases].some(el => {
    const r = el.getBoundingClientRect();
    const x = frame.x + r.left, y = frame.y + r.top;
    return r.width > 0 && r.height > 0 && x < clip.x + clip.width && x + r.width > clip.x && y < clip.y + clip.height && y + r.height > clip.y;
  })) warnings.push('This region contains a canvas. Its painted pixels were not recorded; fallback text or layout may differ from the source.');
  return { replayAt, clip, warnings };
}

(window as unknown as { WalkthroughReplay: { render: typeof render } }).WalkthroughReplay = { render };
