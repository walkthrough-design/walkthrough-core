import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

// Bound the whole serialized tool result, including duplicated text/structured data and base64.
export const MAX_TEXT_RESULT_BYTES = 512 * 1024;
export const MAX_IMAGE_RESULT_BYTES = 2 * 1024 * 1024;

export class ToolError extends Error {
  constructor(public code: string, message: string, public nextAction: string, public retryable = false) { super(message); }
}

export function checkCancelled(signal?: AbortSignal) {
  if (signal?.aborted) throw signal.reason instanceof ToolError ? signal.reason : new ToolError('CANCELLED', 'The request was cancelled.', 'Start a new request if still needed.');
}

export function errorDetails(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const known = error instanceof ToolError ? error
    : code === 'ENOENT' ? new ToolError('FILE_NOT_FOUND', 'The requested export is missing.', 'List exports again and use an existing filename.')
    : code === 'EACCES' || code === 'EPERM' ? new ToolError('ACCESS_DENIED', 'The export cannot be read.', 'Check permissions on the configured exports folder.')
    : new ToolError('INTERNAL_ERROR', 'The operation could not complete.', 'Check the local server installation and retry.');
  return { code: known.code, message: known.message, nextAction: known.nextAction, retryable: known.retryable };
}

export function errorResult(error: unknown): CallToolResult {
  // Some clients validate structuredContent against the success schema even on isError.
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: errorDetails(error) }) }] };
}

export function result(data: Record<string, unknown>, recovery: string, image?: Buffer, limit = image ? MAX_IMAGE_RESULT_BYTES : MAX_TEXT_RESULT_BYTES): CallToolResult {
  const response: CallToolResult = { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
  if (image) response.content.push({ type: 'image', mimeType: 'image/png', data: image.toString('base64') });
  if (Buffer.byteLength(JSON.stringify(response)) > limit) throw new ToolError('RESPONSE_TOO_LARGE', `The result exceeds the ${limit} byte response limit. No partial data was returned.`, recovery);
  return response;
}

export async function safely(signal: AbortSignal, action: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try { checkCancelled(signal); const response = await action(); checkCancelled(signal); return response; }
  catch (error) {
    try { checkCancelled(signal); } catch (cancelled) { return errorResult(cancelled); }
    return errorResult(error);
  }
}
