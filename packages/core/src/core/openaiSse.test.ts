/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { readOpenAISse } from './openaiSse.js';

async function parse(value: string, fragmentSize: number) {
  const bytes = new TextEncoder().encode(value);
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += fragmentSize)
        controller.enqueue(bytes.slice(i, i + fragmentSize));
      controller.close();
    },
  });
  const result = [];
  for await (const event of readOpenAISse(body)) result.push(event);
  return result;
}

describe('OpenAI SSE parser', () => {
  it.each([1, 2, 7, 1000])(
    'handles UTF-8 and CRLF fragmented into %i-byte chunks',
    async (size) => {
      expect(
        await parse(
          ': keepalive\r\n\r\nevent: response.output_text.delta\r\ndata: {"delta":"中文🙂"}\r\n\r\ndata: [DONE]\r\n\r\n',
          size,
        ),
      ).toEqual([
        { type: 'heartbeat' },
        { type: 'response.output_text.delta', delta: '中文🙂' },
        { type: 'done' },
      ]);
    },
  );
  it('supports multiline data and an unterminated final event', async () => {
    expect(
      await parse(
        'data: {"type":"response.created",\ndata: "id":"r1"}\n\ndata: {"type":"response.completed"}',
        3,
      ),
    ).toEqual([
      { type: 'response.created', id: 'r1' },
      { type: 'response.completed' },
    ]);
  });
  it('rejects malformed data instead of silently discarding it', async () => {
    await expect(parse('data: {broken}\n\n', 1)).rejects.toThrow(
      'malformed SSE JSON',
    );
    await expect(parse('data: []\n\n', 1)).rejects.toThrow('invalid SSE event');
  });
});
