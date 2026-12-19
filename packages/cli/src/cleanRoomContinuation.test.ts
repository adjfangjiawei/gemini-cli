/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import type { Content } from '@google/genai';
import { buildCleanRoomContinuation } from './cleanRoomContinuation.js';

describe('clean-room stream recovery', () => {
  it.each(['', 'Partially emitted output'])(
    'keeps all sent turns immutable with output %j',
    (text) => {
      const turns: Content[] = [
        { role: 'user', parts: [{ text: 'Original exact requirements.' }] },
        {
          role: 'model',
          parts: [{ text: 'Prior output.', thoughtSignature: 'signature' }],
        },
      ];
      const before = JSON.stringify(turns);
      const result = buildCleanRoomContinuation({
        userPrompt: 'Original exact requirements.',
        committedTurns: turns,
        text,
        thought: 'Available summary.',
        finishReason: null,
      });
      expect(JSON.stringify(turns)).toBe(before);
      expect(result.slice(0, turns.length)).toEqual(turns);
      expect(result.at(-1)?.parts?.[0].text).toContain(
        '[STREAM DROP CONTINUATION]',
      );
    },
  );
  it('does not rewrite the initial prompt after a thinking-only interruption', () => {
    const result = buildCleanRoomContinuation({
      userPrompt: 'Fixed initial prompt.',
      committedTurns: [],
      text: '',
      thought: 'Reasoning summary.',
      finishReason: 'STREAM_DROP',
    });
    expect(result[0]).toEqual({
      role: 'user',
      parts: [{ text: 'Fixed initial prompt.' }],
    });
    expect(result[1].parts?.[0].text).toContain('Reasoning summary.');
  });
});
