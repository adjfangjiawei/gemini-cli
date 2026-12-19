/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FinishReason, type GenerateContentParameters } from '@google/genai';
import {
  OpenAIContentGenerator,
  openAIUsage,
} from './openaiContentGenerator.js';
import { LlmRole } from '../telemetry/llmRole.js';

const { mockFetch } = vi.hoisted(() => ({ mockFetch: vi.fn() }));
vi.mock('undici', () => ({
  fetch: mockFetch,
  Headers: globalThis.Headers,
  Agent: class {},
  ProxyAgent: class {},
}));

const request: GenerateContentParameters = {
  model: 'gpt-6.3-astra',
  contents: [{ role: 'user', parts: [{ text: 'Implement the task.' }] }],
};
const finalMessage = {
  type: 'message',
  id: 'msg_1',
  role: 'assistant',
  phase: 'final_answer',
  content: [{ type: 'output_text', text: '完成🙂' }],
};
const terminal = (output: unknown[], usage?: unknown) => ({
  type: 'response.completed',
  response: {
    id: 'resp_1',
    model: request.model,
    status: 'completed',
    output,
    usage,
    reasoning: { experimental: { persistent: { deadline: '24h' } } },
  },
});

function serverStream(events: unknown[]) {
  return new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  );
}

const generator = () =>
  new OpenAIContentGenerator({
    apiKey: 'secret-test-key',
    baseUrl: 'https://gateway.example/v1',
    model: request.model,
    reasoningEffort: 'persistent',
  });
async function collect(instance = generator()) {
  const result = [];
  for await (const response of await instance.generateContentStream(
    request,
    'unit-test',
    LlmRole.MAIN,
  ))
    result.push(response);
  return result;
}

describe('OpenAI Responses content generator', () => {
  beforeEach(() => {
    vi.stubEnv('GEMINI_DUMP_API_DIR', '');
    mockFetch.mockReset();
  });
  afterEach(() => vi.unstubAllEnvs());

  it('streams text once and maps cache and reasoning usage without double counting', async () => {
    mockFetch.mockResolvedValue(
      serverStream([
        { type: 'response.created', response: { id: 'resp_1' } },
        { type: 'response.reasoning_summary_text.delta', delta: 'Planning.' },
        { type: 'response.output_text.delta', item_id: 'msg_1', delta: '完成' },
        { type: 'response.output_text.delta', item_id: 'msg_1', delta: '🙂' },
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: finalMessage,
        },
        terminal([finalMessage], {
          input_tokens: 10000,
          input_tokens_details: { cached_tokens: 8192 },
          output_tokens: 500,
          output_tokens_details: { reasoning_tokens: 400 },
          total_tokens: 10500,
        }),
      ]),
    );
    const responses = await collect();
    const visible = responses
      .flatMap((response) => response.candidates?.[0]?.content?.parts ?? [])
      .filter((part) => !part.thought)
      .map((part) => part.text ?? '')
      .join('');
    expect(visible).toBe('完成🙂');
    expect(responses.at(-1)?.candidates?.[0].finishReason).toBe(
      FinishReason.STOP,
    );
    expect(responses.at(-1)?.usageMetadata).toEqual({
      promptTokenCount: 10000,
      cachedContentTokenCount: 8192,
      candidatesTokenCount: 100,
      thoughtsTokenCount: 400,
      totalTokenCount: 10500,
    });
    const [, init] = mockFetch.mock.calls[0];
    expect(JSON.parse(init.body).reasoning).toEqual({ effort: 'disabled' });
    expect(generator().getRequestMetadata()).toMatchObject({
      thinkingLevel: 'persistent',
      wireReasoningEffort: 'disabled',
      persistentMode: 'codex',
    });
    expect(init.redirect).toBe('error');
    expect(init.headers.get('authorization')).toBe('Bearer secret-test-key');
    const body = JSON.parse(init.body);
    expect(init.headers.get('user-agent')).toBe('GeminiCLI');
    expect(init.headers.get('session-id')).toBe(body.prompt_cache_key);
    expect(init.headers.get('thread-id')).toBe(body.prompt_cache_key);
    expect(init.headers.get('x-client-request-id')).toBe(body.prompt_cache_key);
    expect(init.headers.get('x-codex-turn-metadata')).toBe(
      body.client_metadata['x-codex-turn-metadata'],
    );
  });

  it('keeps cache routing stable when native assistant and user turns are appended', async () => {
    mockFetch.mockImplementation(() =>
      serverStream([terminal([finalMessage])]),
    );
    const instance = generator();
    await collect(instance);
    await instance.generateContent(
      {
        ...request,
        contents: [
          { role: 'user', parts: [{ text: 'Implement the task.' }] },
          { role: 'model', parts: [{ text: 'Plan complete.' }] },
          { role: 'user', parts: [{ text: 'Continue.' }] },
        ],
      },
      'next-user-prompt-id',
      LlmRole.MAIN,
    );
    const first = mockFetch.mock.calls[0][1];
    const second = mockFetch.mock.calls[1][1];
    expect(JSON.parse(second.body).prompt_cache_key).toBe(
      JSON.parse(first.body).prompt_cache_key,
    );
    for (const header of ['session-id', 'thread-id', 'x-client-request-id']) {
      expect(second.headers.get(header)).toBe(first.headers.get(header));
    }
  });

  it('replaces conflicting custom authentication and routing headers case-insensitively', async () => {
    mockFetch.mockResolvedValue(serverStream([terminal([finalMessage])]));
    await collect(
      new OpenAIContentGenerator({
        apiKey: 'secret-test-key',
        model: request.model,
        reasoningEffort: 'persistent',
        headers: {
          authorization: 'Bearer stale-key',
          'Session-Id': 'stale-session',
          'User-Agent': 'GeminiCLI/custom',
        },
      }),
    );
    const init = mockFetch.mock.calls[0][1];
    expect(init.headers.get('authorization')).toBe('Bearer secret-test-key');
    expect(init.headers.get('session-id')).toBe(
      JSON.parse(init.body).prompt_cache_key,
    );
    expect(init.headers.get('user-agent')).toBe('GeminiCLI/custom');
  });

  it('rejects a failure event delivered with HTTP 200', async () => {
    mockFetch.mockResolvedValue(
      serverStream([
        {
          type: 'response.failed',
          response: {
            status: 'failed',
            error: {
              code: 'upstream_stream_incomplete',
              type: 'server_error',
              message: 'Upstream ended without a terminal event.',
            },
          },
        },
      ]),
    );
    await expect(collect()).rejects.toMatchObject({
      status: 502,
      code: 'upstream_stream_incomplete',
    });
  });

  it('preserves completed output and blocks a third paid request after a large cache miss', async () => {
    mockFetch.mockImplementation(() =>
      serverStream([
        terminal([finalMessage], {
          input_tokens: 100000,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 10,
        }),
      ]),
    );
    const instance = new OpenAIContentGenerator({
      apiKey: 'secret-test-key',
      model: request.model,
      reasoningEffort: 'persistent',
      cacheGuard: 'pause',
    });
    await collect(instance);
    const second = await collect(instance);
    expect(second.at(-1)?.candidates?.[0].finishReason).toBe(FinishReason.STOP);
    await expect(collect(instance)).rejects.toMatchObject({
      code: 'openai_cache_guard',
      status: 409,
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('continues through an occasional zero-cache response in the default warning mode', async () => {
    mockFetch.mockImplementation(() =>
      serverStream([
        terminal([finalMessage], {
          input_tokens: 100000,
          input_tokens_details: { cached_tokens: 0 },
          output_tokens: 10,
        }),
      ]),
    );
    const instance = generator();
    await collect(instance);
    await collect(instance);
    await collect(instance);
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });

  it('replays the first server affinity token within one prompt without leaking it to another prompt', async () => {
    mockFetch.mockImplementation(() => {
      const response = serverStream([terminal([finalMessage])]);
      response.headers.set('x-codex-turn-state', 'server-affinity');
      return response;
    });
    const instance = generator();
    await collect(instance);
    await collect(instance);
    expect(mockFetch.mock.calls[1][1].headers.get('x-codex-turn-state')).toBe(
      'server-affinity',
    );
    await instance.generateContent(
      request,
      'independent-review-prompt',
      LlmRole.MAIN,
    );
    expect(
      mockFetch.mock.calls[2][1].headers.get('x-codex-turn-state'),
    ).toBeNull();
  });

  it('drains the response body before emitting completion and leaves a successful connection un-aborted', async () => {
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify(terminal([finalMessage], { input_tokens: 10, output_tokens: 5 }))}\n\n`,
          ),
        );
      },
      cancel,
    });
    mockFetch.mockResolvedValue(
      new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
    );
    const finished = vi.fn();
    const pending = collect().then((result) => {
      finished();
      return result;
    });
    await vi.waitFor(() => expect(mockFetch).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(finished).not.toHaveBeenCalled();
    expect(mockFetch.mock.calls[0][1].signal.aborted).toBe(false);
    source.enqueue(encoder.encode(': final transport bookkeeping\n\n'));
    source.close();
    const responses = await pending;
    expect(responses.at(-1)?.candidates?.[0].finishReason).toBe(
      FinishReason.STOP,
    );
    expect(mockFetch.mock.calls[0][1].signal.aborted).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('rejects a disconnected stream after preserving the emitted prefix', async () => {
    mockFetch.mockResolvedValue(
      serverStream([
        {
          type: 'response.output_text.delta',
          item_id: 'msg_1',
          delta: 'partial',
        },
      ]),
    );
    const stream = await generator().generateContentStream(
      request,
      'unit-test',
      LlmRole.MAIN,
    );
    expect(
      (await stream.next()).value?.candidates?.[0]?.content?.parts?.[0].text,
    ).toBe('partial');
    await expect(stream.next()).rejects.toMatchObject({
      code: 'upstream_stream_incomplete',
    });
  });

  it('still aborts the transport when the consumer cancels an unfinished stream', async () => {
    const cancel = vi.fn();
    mockFetch.mockResolvedValue(
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                'data: {"type":"response.output_text.delta","item_id":"msg_1","delta":"partial"}\n\n',
              ),
            );
          },
          cancel,
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
    );
    const stream = await generator().generateContentStream(
      request,
      'cancel-test',
      LlmRole.MAIN,
    );
    expect((await stream.next()).value?.text).toBe('partial');
    await stream.return(undefined);
    expect(mockFetch.mock.calls[0][1].signal.aborted).toBe(true);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(Object.values(LlmRole))(
    'keeps the configured GPT and persistent settings for the %s role',
    async (role) => {
      mockFetch.mockResolvedValue(serverStream([terminal([finalMessage])]));
      await generator().generateContent(
        { ...request, model: 'gemini-helper-model' },
        `role-${role}`,
        role,
      );
      const init = mockFetch.mock.calls[0][1];
      const body = JSON.parse(init.body);
      expect(body.model).toBe('gpt-6.3-astra');
      expect(body.reasoning).toEqual({ effort: 'disabled' });
      expect(body.include).toContain('reasoning.encrypted_content');
      expect(body.client_metadata.session_id).toBe(body.prompt_cache_key);
      expect(init.headers.get('session-id')).toBe(body.prompt_cache_key);
      expect(init.headers.get('x-codex-turn-metadata')).toContain(
        '"reasoning_effort":"persistent"',
      );
    },
  );

  it('does not dispatch partial or duplicate function calls', async () => {
    const call = {
      type: 'function_call',
      id: 'fc_1',
      call_id: 'call_1',
      name: 'batch_ops',
      arguments: '{"commands":["build"]}',
    };
    mockFetch.mockResolvedValue(
      serverStream([
        {
          type: 'response.function_call_arguments.delta',
          delta: '{"commands":',
        },
        { type: 'response.function_call_arguments.delta', delta: '["build"]}' },
        { type: 'response.output_item.done', output_index: 0, item: call },
        terminal([call]),
      ]),
    );
    const responses = await collect();
    expect(
      responses.flatMap((response) => response.functionCalls ?? []),
    ).toEqual([
      { id: 'call_1', name: 'batch_ops', args: { commands: ['build'] } },
    ]);
  });

  it('rejects malformed function arguments before tool execution', async () => {
    mockFetch.mockResolvedValue(
      serverStream([
        {
          type: 'response.output_item.done',
          item: {
            type: 'function_call',
            call_id: 'bad',
            name: 'batch_ops',
            arguments: '{broken',
          },
        },
      ]),
    );
    await expect(collect()).rejects.toMatchObject({
      code: 'malformed_function_call',
    });
  });

  it('recovers final text when a gateway omits text delta events', async () => {
    mockFetch.mockResolvedValue(serverStream([terminal([finalMessage])]));
    expect(
      (await generator().generateContent(request, 'unit-test', LlmRole.MAIN))
        .text,
    ).toBe('完成🙂');
  });

  it('reports MAX_TOKENS as incomplete instead of successful completion', async () => {
    mockFetch.mockResolvedValue(
      serverStream([
        {
          type: 'response.incomplete',
          response: {
            output: [finalMessage],
            incomplete_details: { reason: 'max_output_tokens' },
          },
        },
      ]),
    );
    expect((await collect()).at(-1)?.candidates?.[0].finishReason).toBe(
      FinishReason.MAX_TOKENS,
    );
  });

  it('redacts credentials if an upstream error echoes the key', async () => {
    mockFetch.mockResolvedValue(
      new Response('Invalid key secret-test-key', { status: 401 }),
    );
    await expect(collect()).rejects.toThrow('Invalid key [REDACTED]');
  });

  it('counts text tokens locally without a paid API request', async () => {
    expect(
      (
        await generator().countTokens({
          model: request.model,
          contents: [
            { role: 'user', parts: [{ text: '中文英文 token count' }] },
          ],
        })
      ).totalTokens,
    ).toBeGreaterThan(5);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('fails explicitly for embeddings without changing the GPT model', async () => {
    await expect(
      generator().embedContent({ model: request.model, contents: 'embed' }),
    ).rejects.toThrow('not changed');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('handles absent usage and never produces negative visible output tokens', () => {
    expect(openAIUsage(undefined)).toBeUndefined();
    expect(
      openAIUsage({
        input_tokens: 10,
        output_tokens: 5,
        output_tokens_details: { reasoning_tokens: 9 },
      }),
    ).toMatchObject({ candidatesTokenCount: 0, totalTokenCount: 15 });
  });
});
