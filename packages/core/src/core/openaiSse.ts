/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { isOpenAIRecord, isOpenAIString } from './openaiTypes.js';

export interface OpenAIStreamEvent {
  type: string;
  [key: string]: unknown;
}

function parseEvent(block: string): OpenAIStreamEvent | undefined {
  const data: string[] = [];
  let eventName = '';
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    else if (line.startsWith('event:')) eventName = line.slice(6).trim();
  }
  if (!data.length) return block.trim() ? { type: 'heartbeat' } : undefined;
  const payload = data.join('\n');
  if (payload.trim() === '[DONE]') return { type: 'done' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new Error('OpenAI response contained malformed SSE JSON.');
  }
  if (!isOpenAIRecord(parsed)) {
    throw new Error('OpenAI response contained an invalid SSE event.');
  }
  const record = parsed;
  const type = isOpenAIString(record['type']) ? record['type'] : eventName;
  if (!type) throw new Error('OpenAI SSE event is missing its type.');
  return { ...record, type };
}

/** Handles UTF-8 boundaries, CRLF, comments, multiline data, and an unterminated final event. */
export async function* readOpenAISse(
  body: Pick<ReadableStream<Uint8Array>, 'getReader'>,
): AsyncGenerator<OpenAIStreamEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const result = await reader.read();
      buffer += result.done
        ? decoder.decode()
        : decoder.decode(result.value, { stream: true });
      let match: RegExpExecArray | null;
      while ((match = /\r?\n\r?\n/.exec(buffer))) {
        const block = buffer.slice(0, match.index);
        buffer = buffer.slice(match.index + match[0].length);
        const event = parseEvent(block);
        if (event) yield event;
      }
      if (result.done) break;
    }
    if (buffer.trim()) {
      const event = parseEvent(buffer);
      if (event) yield event;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
