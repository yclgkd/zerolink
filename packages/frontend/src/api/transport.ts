import { ErrorResponseSchema } from '@zerolink/shared';
import { z } from 'zod';

// Go includes a diagnostic string. Only the stable code is consumed by callers.
export const ApiErrorSchema = ErrorResponseSchema.extend({
  message: z.string().optional(),
}).strict();

// Check the streamed body too. Content-Length can be absent or describe compressed bytes.
export async function readBoundedBytes(response: Response, limit: number): Promise<Uint8Array> {
  if (
    !Number.isSafeInteger(limit) ||
    limit <= 0 ||
    Number(response.headers.get('Content-Length')) > limit
  ) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('Invalid response size');
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => undefined);
        throw new Error('Response too large');
      }
      if (value.byteLength) chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

export async function readBoundedText(response: Response, maxBytes = 64 * 1024): Promise<string> {
  return new TextDecoder('utf-8', { fatal: true }).decode(
    await readBoundedBytes(response, maxBytes)
  );
}
