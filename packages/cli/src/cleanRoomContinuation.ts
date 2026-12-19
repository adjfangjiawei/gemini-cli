/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content } from '@google/genai';

/** Appends recovery instructions while leaving every previously sent turn unchanged. */
export function buildCleanRoomContinuation(options: {
  userPrompt: string;
  committedTurns: Content[];
  text: string;
  thought: string;
  finishReason: string | null;
}): Content[] {
  const history = options.committedTurns.length
    ? options.committedTurns
    : [{ role: 'user', parts: [{ text: options.userPrompt }] }];
  const instruction = options.text
    ? `Your previous output was interrupted (${options.finishReason ?? 'STREAM_TIMEOUT'}). Continue from the exact next character after:\n<<<TAIL_ANCHOR>>>\n${options.text.slice(-1500)}\n<<<END_TAIL_ANCHOR>>>\nDo not repeat emitted text. Finish the document and all closing fences.`
    : `Your previous response was interrupted before visible output. Preserve the completed work and provide the full requested document. Available reasoning summaries follow.\n${options.thought.slice(-36000)}`;
  return [
    ...history,
    {
      role: 'user',
      parts: [{ text: `[STREAM DROP CONTINUATION]\n${instruction}` }],
    },
  ];
}
