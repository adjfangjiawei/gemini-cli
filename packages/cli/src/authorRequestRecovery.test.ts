/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  loadInterruptedAuthorRequest,
  recoverAuthorPhase,
} from './authorRequestRecovery.js';

describe('interrupted author request recovery', () => {
  let dumpDir: string;
  beforeEach(async () => {
    dumpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'author-recovery-'));
  });
  afterEach(async () => {
    await fs.rm(dumpDir, { recursive: true, force: true });
  });
  const contents = [
    { role: 'user', parts: [{ text: 'Immutable first prompt.' }] },
    {
      role: 'model',
      parts: [
        { text: 'Plan complete.' },
        {
          text: '',
          providerMetadata: {
            provider: 'openai',
            model: 'gpt-6.3-astra',
            responseId: 'resp_old',
            items: [
              {
                index: 0,
                item: {
                  type: 'reasoning',
                  id: 'rs_old',
                  encrypted_content: 'opaque-reasoning-state',
                },
              },
            ],
          },
        },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'call_1',
            name: 'read_file',
            response: { output: 'Current file.' },
          },
        },
        { text: 'Continue execution.' },
      ],
    },
  ];
  const request = {
    provider: 'openai',
    model: 'gpt-6.3-astra',
    thinkingLevel: 'persistent',
    promptId: 'session-milestone-M22',
    contents,
  };
  const options = () => ({
    dumpDir,
    provider: 'openai',
    model: 'gpt-6.3-astra',
    thinkingLevel: 'persistent',
    passId: 'milestone-M22',
  });
  const write = (name: string, data: unknown) =>
    fs.writeFile(path.join(dumpDir, name), JSON.stringify(data), 'utf8');

  it('restores the exact history and pending tool responses without executing them', async () => {
    await write('call-085-main-stream-request.json', request);
    const recovered = await loadInterruptedAuthorRequest(options());
    expect(recovered?.history).toEqual(contents.slice(0, -1));
    expect(recovered?.pendingParts).toEqual(contents.at(-1)?.parts);
    expect(recovered?.callSeq).toBe(85);
  });

  it('restores phase 2 as planning and retains the exact pending prompt', async () => {
    const pending = {
      role: 'user',
      parts: [
        {
          text: '[DEEP-THINK CONTINUATION PHASE 2/2 — REVIEW]\nDo not write files.',
        },
      ],
    };
    await write('call-096-main-stream-request.json', {
      ...request,
      contents: [...contents, pending],
    });
    const recovered = await loadInterruptedAuthorRequest(options());
    expect(recovered).toMatchObject({
      deepThinkPhases: 2,
      deepThinkPhase: 2,
      pendingParts: pending.parts,
    });
  });

  it('keeps execution mode after tool responses and ignores markers quoted by the model', () => {
    expect(
      recoverAuthorPhase([
        { role: 'user', parts: [{ text: '[DEEP-THINK PHASE 1/2]' }] },
        { role: 'user', parts: [{ text: '[EXECUTION PHASE — LOCKED]' }] },
        { role: 'model', parts: [{ text: '[DEEP-THINK PHASE 1/2]' }] },
        contents[2],
      ]),
    ).toEqual({ deepThinkPhases: 0, deepThinkPhase: 0 });
  });

  it('can resume a cache guard that rejected the request before network transmission', async () => {
    await write('call-085-main-stream-request.json', request);
    await write('call-085-main-stream-response.json', {
      finishReason: null,
      functionCalls: [],
      error: {
        message: 'OPENAI_CACHE_GUARD: paused before another paid request',
      },
    });
    expect(
      (await loadInterruptedAuthorRequest(options()))?.pendingParts,
    ).toEqual(contents.at(-1)?.parts);
  });

  it('does not replay completed requests whose tools may already have run', async () => {
    await write('call-085-main-stream-request.json', request);
    await write('call-085-main-stream-response.json', { finishReason: 'STOP' });
    expect(await loadInterruptedAuthorRequest(options())).toBeUndefined();
  });

  it.each(['provider', 'model', 'thinkingLevel'])(
    'rejects a mismatched %s without changing the selected configuration',
    async (field) => {
      await write('call-085-main-stream-request.json', {
        ...request,
        [field]: 'different',
      });
      expect(await loadInterruptedAuthorRequest(options())).toBeUndefined();
    },
  );

  it('selects the latest matching pass and never resumes an independent role', async () => {
    await write('call-084-main-stream-request.json', request);
    await write('call-085-main-stream-request.json', {
      ...request,
      promptId: 'session-review-fix-r1',
    });
    await write('call-086-subagent-stream-request.json', request);
    expect((await loadInterruptedAuthorRequest(options()))?.callSeq).toBe(84);
  });

  it('does not fall back to an older interrupted request after the latest one completed', async () => {
    await write('call-084-main-stream-request.json', request);
    await write('call-085-main-stream-request.json', request);
    await write('call-085-main-stream-response.json', { finishReason: 'STOP' });
    expect(await loadInterruptedAuthorRequest(options())).toBeUndefined();
  });

  it('rejects malformed data and returns no history for a missing directory', async () => {
    await write('call-085-main-stream-request.json', {
      ...request,
      contents: [{ role: 'user', parts: [null] }],
    });
    expect(await loadInterruptedAuthorRequest(options())).toBeUndefined();
    expect(
      await loadInterruptedAuthorRequest({
        ...options(),
        dumpDir: path.join(dumpDir, 'absent'),
      }),
    ).toBeUndefined();
  });
});
