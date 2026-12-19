/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { Type, type GenerateContentParameters } from '@google/genai';
import { toContents } from '../code_assist/converter.js';
import {
  toOpenAIInput,
  toOpenAIJsonSchema,
  toOpenAIRequest,
} from './openaiConverter.js';
import {
  createProviderReplayPart,
  stripProviderReplay,
} from './providerContent.js';

const options = {
  apiKey: 'test-key',
  model: 'gpt-6.3-astra',
  reasoningEffort: 'persistent',
};
const request: GenerateContentParameters = {
  model: 'gemini-4-carbon',
  contents: [
    { role: 'user', parts: [{ text: 'Implement the requested change.' }] },
  ],
  config: {
    maxOutputTokens: 1_048_576,
    systemInstruction: { parts: [{ text: 'Preserve the requirements.' }] },
  },
};

describe('OpenAI request conversion', () => {
  it('sends genuine persistent settings and the hosted clock on every call', () => {
    const body = toOpenAIRequest(
      request,
      { ...options, persistentMode: 'native' },
      true,
    );
    expect(body.model).toBe('gpt-6.3-astra');
    expect(body.reasoning).toEqual({
      experimental: { persistent: { deadline: '24h' } },
      summary: 'auto',
    });
    expect(body.reasoning).not.toHaveProperty('effort');
    expect(body.tools).toContainEqual({ type: 'clock' });
    expect(body.store).toBe(false);
    expect(body.include).toContain('reasoning.encrypted_content');
    expect(body.instructions).toBe('Preserve the requirements.');
    expect(body.max_output_tokens).toBeUndefined();
  });

  it('keeps an explicitly requested gateway effort profile', () => {
    const body = toOpenAIRequest(
      request,
      { ...options, persistentMode: 'effort' },
      true,
    );
    expect(body.reasoning).toEqual({ effort: 'persistent', summary: 'auto' });
    expect(body.tools).toBeUndefined();
  });

  it('preserves optional function parameters and converts Gemini schema types', () => {
    const body = toOpenAIRequest(
      {
        ...request,
        config: {
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'read_files',
                  parameters: {
                    type: Type.OBJECT,
                    properties: {
                      paths: { type: Type.ARRAY, items: { type: Type.STRING } },
                      limit: { type: Type.INTEGER },
                    },
                    required: ['paths'],
                  },
                },
              ],
            },
          ],
        },
      },
      options,
      true,
    );
    expect(body.tools?.[0]).toMatchObject({
      type: 'function',
      name: 'read_files',
      strict: false,
      parameters: {
        type: 'object',
        required: ['paths'],
        properties: {
          paths: { type: 'array', items: { type: 'string' } },
          limit: { type: 'integer' },
        },
      },
    });
  });

  it('matches the locally captured Codex persistent wire mapping without hiding it', () => {
    const body = toOpenAIRequest(request, options, true);
    expect(body.reasoning).toEqual({ effort: 'disabled' });
    expect(body.instructions).toBeUndefined();
    expect(body.input[0]).toMatchObject({
      role: 'developer',
      content: [
        {
          type: 'input_text',
          text: expect.stringContaining('Persistent mode is enabled'),
        },
      ],
    });
    expect(
      JSON.parse(body.client_metadata?.['x-codex-turn-metadata'] ?? '{}'),
    ).toMatchObject({ reasoning_effort: 'persistent', model: 'gpt-6.3-astra' });
    expect(body.tools).toBeUndefined();
  });
  it('serializes routing fields before large input without changing the selected tier or cache policy', () => {
    const body = toOpenAIRequest(
      request,
      { ...options, serviceTier: 'priority', promptCacheTtl: '12h' },
      true,
    );
    expect(body.service_tier).toBe('priority');
    expect(body.prompt_cache_options).toEqual({ ttl: '12h' });
    const encoded = JSON.stringify(body);
    expect(encoded.indexOf('"service_tier"')).toBeLessThan(
      encoded.indexOf('"input"'),
    );
    expect(encoded.indexOf('"prompt_cache_key"')).toBeLessThan(
      encoded.indexOf('"input"'),
    );
    expect(encoded.indexOf('"client_metadata"')).toBeLessThan(
      encoded.indexOf('"input"'),
    );
    const defaults = toOpenAIRequest(request, options, true);
    expect(defaults.service_tier).toBeUndefined();
    expect(defaults.prompt_cache_options).toBeUndefined();
  });

  it('preserves property names and literal schema data', () => {
    expect(
      toOpenAIJsonSchema({
        type: 'OBJECT',
        properties: {
          nullable: { type: 'BOOLEAN' },
          type: { type: 'STRING' },
          propertyOrdering: { type: 'STRING' },
        },
        propertyOrdering: ['type'],
        enum: [{ type: 'OBJECT', nullable: true }],
      }),
    ).toEqual({
      type: 'object',
      properties: {
        nullable: { type: 'boolean' },
        type: { type: 'string' },
        propertyOrdering: { type: 'string' },
      },
      enum: [{ type: 'OBJECT', nullable: true }],
    });
    expect(toOpenAIJsonSchema({ type: 'STRING', nullable: true })).toEqual({
      type: ['string', 'null'],
    });
  });

  it('replays native timing items, encrypted reasoning, phases, and call IDs in order', () => {
    const output = [
      {
        type: 'reasoning_deadline',
        id: 'rd_1',
        deadline: '2026-12-19T07:12:26Z',
        reason: 'activated',
      },
      {
        type: 'reasoning',
        id: 'rs_1',
        encrypted_content: 'encrypted-state',
        summary: [],
      },
      {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        phase: 'commentary',
        content: [{ type: 'output_text', text: 'Building.' }],
      },
      {
        type: 'function_call',
        id: 'fc_1',
        call_id: 'call_1',
        name: 'batch_ops',
        arguments: '{"commands":["build"]}',
      },
    ];
    const native = createProviderReplayPart({
      provider: 'openai',
      model: options.model,
      responseId: 'resp_1',
      items: output.map((item, index) => ({ item, index })),
    });
    const input = toOpenAIInput(
      [
        { role: 'user', parts: [{ text: 'Build it.' }] },
        {
          role: 'model',
          parts: [
            { text: 'Building.' },
            native,
            native,
            {
              functionCall: {
                id: 'batch_ops__call_1',
                name: 'batch_ops',
                args: { commands: ['build'] },
              },
            },
          ],
        },
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'batch_ops__call_1',
                name: 'batch_ops',
                response: { exitCode: 0 },
              },
            },
            { text: 'Continue.' },
          ],
        },
      ],
      options.model,
    );
    expect(input.slice(1, 5)).toEqual(output);
    expect(input[5]).toEqual({
      type: 'function_call_output',
      call_id: 'call_1',
      output: '{"exitCode":0}',
    });
    expect(input[6]).toEqual({
      role: 'user',
      content: [{ type: 'input_text', text: 'Continue.' }],
    });
    expect(input).toHaveLength(7);
  });

  it('retains the exact input prefix when a new turn is appended', () => {
    const first = toOpenAIInput(
      [{ role: 'user', parts: [{ text: 'Fixed root requirements.' }] }],
      options.model,
    );
    const second = toOpenAIInput(
      [
        { role: 'user', parts: [{ text: 'Fixed root requirements.' }] },
        { role: 'model', parts: [{ text: 'Plan.' }] },
        { role: 'user', parts: [{ text: 'Implement.' }] },
      ],
      options.model,
    );
    expect(JSON.stringify(second[0])).toBe(JSON.stringify(first[0]));
    const firstRequest = toOpenAIRequest(request, options, true);
    const continuedRequest = toOpenAIRequest(
      {
        ...request,
        contents: [
          ...toContents(request.contents),
          { role: 'model', parts: [{ text: 'Plan.' }] },
          { role: 'user', parts: [{ text: 'Implement.' }] },
        ],
      },
      options,
      true,
    );
    expect(continuedRequest.prompt_cache_key).toBe(
      firstRequest.prompt_cache_key,
    );
    expect(firstRequest.client_metadata).toMatchObject({
      session_id: firstRequest.prompt_cache_key,
      thread_id: firstRequest.prompt_cache_key,
      originator: 'Gemini CLI',
    });
    expect(
      JSON.parse(firstRequest.client_metadata!['x-codex-turn-metadata']),
    ).toMatchObject({
      session_id: firstRequest.prompt_cache_key,
      thread_id: firstRequest.prompt_cache_key,
      reasoning_effort: 'persistent',
    });
  });

  it('does not send provider metadata to Gemini or mutate stored history', () => {
    const native = createProviderReplayPart({
      provider: 'openai',
      model: options.model,
      items: [],
    });
    const content = {
      contents: [
        { role: 'model', parts: [{ text: 'Preserved text.' }, native] },
      ],
    };
    expect(stripProviderReplay(content).contents[0].parts).toEqual([
      { text: 'Preserved text.' },
    ]);
    expect(content.contents[0].parts).toHaveLength(2);
  });

  it('rejects ambiguous tool results without IDs', () => {
    expect(() =>
      toOpenAIInput(
        [
          {
            role: 'model',
            parts: [
              { functionCall: { id: 'a', name: 'read', args: {} } },
              { functionCall: { id: 'b', name: 'read', args: {} } },
            ],
          },
          {
            role: 'user',
            parts: [{ functionResponse: { name: 'read', response: {} } }],
          },
        ],
        options.model,
      ),
    ).toThrow('Cannot identify');
  });

  it('retains response group order when a content turn contains more than one native response', () => {
    const outputs = ['one', 'two'].map((name) => [
      {
        type: 'reasoning',
        id: `rs_${name}`,
        encrypted_content: `opaque-${name}`,
      },
      {
        type: 'message',
        id: `msg_${name}`,
        role: 'assistant',
        content: [{ type: 'output_text', text: name }],
      },
    ]);
    const parts = outputs.map((items, index) =>
      createProviderReplayPart({
        provider: 'openai',
        model: options.model,
        responseId: `resp_${index}`,
        items: items.map((item, index) => ({ index, item })),
      }),
    );
    const input = toOpenAIInput([{ role: 'model', parts }], options.model);
    expect(input.map((item) => item['id'])).toEqual([
      'rs_one',
      'msg_one',
      'rs_two',
      'msg_two',
    ]);
  });
});
