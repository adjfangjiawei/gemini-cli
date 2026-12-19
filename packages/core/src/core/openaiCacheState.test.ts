/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { OpenAICacheState } from './openaiCacheState.js';
import { toOpenAIRequest } from './openaiConverter.js';

const body = () =>
  toOpenAIRequest(
    {
      model: 'gpt-6.3-astra',
      contents: [
        { role: 'user', parts: [{ text: 'Immutable requirements.' }] },
      ],
    },
    {
      apiKey: 'test',
      reasoningEffort: 'persistent',
      serviceTier: 'priority',
      promptCacheTtl: '30m',
    },
    true,
  );
const usage = (input: number, cached: number) => ({
  input_tokens: input,
  input_tokens_details: { cached_tokens: cached },
});

describe('OpenAI cache state', () => {
  it('compares every prior native input item and detects an append', () => {
    const state = new OpenAICacheState();
    const first = body();
    const audit = state.inspect(first);
    expect(audit.exactAppend).toBe(false);
    state.observe(first, audit, usage(100000, 0), 'priority');
    const next = structuredClone(first);
    next.input.push({
      type: 'function_call_output',
      call_id: 'call_1',
      output: 'Done.',
    });
    expect(state.inspect(next)).toMatchObject({
      exactAppend: true,
      commonPrefixItems: first.input.length,
      previousInputTokens: 100000,
      requestedServiceTier: 'priority',
    });
    next.input[1] = { role: 'user', content: 'Mutated requirements.' };
    expect(state.inspect(next)).toMatchObject({
      exactAppend: false,
      commonPrefixItems: 1,
    });
  });

  it('blocks the next paid call after a large unchanged prefix returns zero cache', () => {
    const state = new OpenAICacheState();
    const request = body();
    state.observe(
      request,
      state.inspect(request),
      usage(100000, 0),
      'priority',
    );
    const second = state.inspect(request);
    expect(state.observe(request, second, usage(100010, 0), 'default')).toEqual(
      { cacheMiss: true, tierChanged: true },
    );
    expect(state.inspect(request).blocked).toMatch(/^OPENAI_CACHE_GUARD:/);
  });

  it('does not flag cold requests, small requests, prefix resets, or missing usage as zero-cache failures', () => {
    const state = new OpenAICacheState();
    const request = body();
    expect(
      state.observe(
        request,
        state.inspect(request),
        usage(100000, 0),
        'priority',
      ).cacheMiss,
    ).toBe(false);
    expect(
      state.observe(request, state.inspect(request), undefined, 'priority')
        .cacheMiss,
    ).toBe(false);
    expect(
      state.observe(request, state.inspect(request), usage(100, 0), 'priority')
        .cacheMiss,
    ).toBe(false);
    const changed = structuredClone(request);
    changed.prompt_cache_key = 'fresh-epoch';
    expect(
      state.observe(
        changed,
        state.inspect(changed),
        usage(100000, 0),
        'priority',
      ).cacheMiss,
    ).toBe(false);
  });

  it('preserves the first server routing token within one prompt and isolates other turns', () => {
    const state = new OpenAICacheState();
    state.rememberTurnState('key', 'author-turn', 'opaque-affinity');
    state.rememberTurnState('key', 'author-turn', 'replacement-affinity');
    expect(state.getTurnState('key', 'author-turn')).toBe('opaque-affinity');
    expect(state.getTurnState('key', 'review-turn')).toBeUndefined();
    expect(state.getTurnState('other-key', 'author-turn')).toBeUndefined();
  });
});
