import { chromium, type Browser } from '@playwright/test';
import type { Recording } from '../src/index';
import { ToolError, checkCancelled } from './results';

let bundle: Promise<string> | undefined;
function replayBundle() {
  return bundle ??= Bun.build({ entrypoints: [new URL('./replay.ts', import.meta.url).pathname], target: 'browser', format: 'iife', minify: true })
    .then(async result => {
      if (!result.success) throw new Error(`Replay bundle failed: ${result.logs.join('\n')}`);
      return result.outputs[0].text();
    }).catch(error => { bundle = undefined; throw error; });
}

// One browser per request, always closed. The server serializes screenshots to bound memory.
export async function screenshot(recording: Recording, at: number, nodeId?: number, requestSignal?: AbortSignal, timeoutMs = 20_000) {
  checkCancelled(requestSignal);
  if (!Number.isFinite(at) || at < 0 || at > recording.duration) throw new ToolError('TIME_OUT_OF_RANGE', 'Time is outside this recording.', `Use at between 0 and ${recording.duration} milliseconds.`);
  const { width, height } = recording.source.viewport;
  if (width > 4096 || height > 4096 || width * height > 8_000_000) throw new ToolError('VIEWPORT_TOO_LARGE', 'Screenshot viewport exceeds 4096px / 8 megapixels.', 'Use inspect_interaction for this recording.');
  const deadline = new AbortController();
  const signal = AbortSignal.any([...(requestSignal ? [requestSignal] : []), deadline.signal]);
  const timer = setTimeout(() => deadline.abort(new ToolError('TIMEOUT', 'Screenshot exceeded its total time limit.', 'Retry with a shorter recording or use inspect_interaction.', true)), timeoutMs);
  let browser: Browser | undefined;
  let rejectAbort: (reason: unknown) => void;
  const aborted = new Promise<never>((_, reject) => { rejectAbort = reject; });
  const onAbort = () => {
    void browser?.close().catch(() => {});
    try { checkCancelled(signal); } catch (error) { rejectAbort(error); }
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([aborted, (async () => {
    const script = await replayBundle();
    checkCancelled(signal);
    browser = await chromium.launch({ headless: true, timeout: timeoutMs }).catch(() => { checkCancelled(signal); throw new ToolError('BROWSER_UNAVAILABLE', 'Chromium could not start.', 'Run bunx playwright install chromium in the Walkthrough project.'); });
    // A launch already in progress cannot be aborted; close its eventual browser too.
    if (signal.aborted) { await browser.close(); checkCancelled(signal); }
    const context = await browser.newContext({ viewport: { width: Math.ceil(width), height: Math.ceil(height) }, deviceScaleFactor: 1, serviceWorkers: 'block', offline: true });
    await context.route('**/*', route => route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    // Trusted bundle is injected separately; recorded scripts remain disabled in rrweb's sandbox.
    await page.setContent('<!doctype html><html><head><style>html,body{margin:0;padding:0}.replayer-wrapper{position:relative}iframe{display:block;border:0}.replayer-mouse,.replayer-mouse-tail{display:none!important}</style></head><body></body></html>');
    await page.addScriptTag({ content: script });
      const result = await page.evaluate(async (payload: string) => {
        const { recording, at, nodeId } = JSON.parse(payload);
        const renderer = (window as unknown as { WalkthroughReplay: typeof import('./replay') }).WalkthroughReplay;
        return renderer.render(recording, at, nodeId);
      }, JSON.stringify({ recording, at, nodeId }));
      if (result.error) throw new ToolError(result.error.code, result.error.message, 'Choose a visible node at this time, or omit nodeId for the full viewport.');
      if (result.clip.width > 4096 || result.clip.height > 4096 || result.clip.width * result.clip.height > 8_000_000) throw new ToolError('VIEWPORT_TOO_LARGE', 'Replayed viewport exceeds the screenshot size limit.', 'Use inspect_interaction for this recording.');
      const image = await page.screenshot({ type: 'png', clip: result.clip, timeout: 15_000 });
      return { image, requestedAt: at, replayAt: result.replayAt, warnings: result.warnings };
    })()]);
  } catch (error) {
    checkCancelled(signal);
    if (error instanceof ToolError) throw error;
    throw new ToolError('REPLAY_FAILED', 'The recording could not be rendered.', 'Try another recorded moment or inspect the evidence with inspect_interaction.');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    await browser?.close().catch(() => {});
  }
}
