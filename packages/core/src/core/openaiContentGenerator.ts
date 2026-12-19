/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  FinishReason,
  GenerateContentResponse,
  type CountTokensParameters,
  type CountTokensResponse,
  type EmbedContentParameters,
  type EmbedContentResponse,
  type GenerateContentParameters,
  type GenerateContentResponseUsageMetadata,
  type Part,
} from '@google/genai';
import { Agent, Headers, ProxyAgent, fetch, type Dispatcher } from 'undici';
import type {
  ContentGenerator,
  ContentGenerationMetadata,
} from './contentGenerator.js';
import type { LlmRole } from '../telemetry/llmRole.js';
import { toContents } from '../code_assist/converter.js';
import { estimateTokenCountSync } from '../utils/tokenCalculation.js';
import {
  normalizeOpenAIBaseUrl,
  resolveOpenAIModel,
  validateOpenAIReasoningEffort,
  type OpenAIProviderOptions,
} from './openaiConfig.js';
import { toOpenAIRequest } from './openaiConverter.js';
import {
  createProviderReplayPart,
  type OpenAIOutputItem,
} from './providerContent.js';
import { readOpenAISse } from './openaiSse.js';
import { OpenAICacheState } from './openaiCacheState.js';
import {
  openAIRecord as asRecord,
  isOpenAIRecord,
  isOpenAIString,
  isOpenAIOutputItem,
} from './openaiTypes.js';

interface OpenAIResponse {
  id?: string;
  model?: string;
  status?: string;
  output?: OpenAIOutputItem[];
  usage?: {
    input_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
    output_tokens?: number;
    output_tokens_details?: { reasoning_tokens?: number };
    total_tokens?: number;
  };
  error?: { code?: string; message?: string; type?: string };
  incomplete_details?: { reason?: string };
  [key: string]: unknown;
}

export class OpenAIProviderError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'OpenAIProviderError';
  }
}

export function openAIUsage(
  usage: OpenAIResponse['usage'],
): GenerateContentResponseUsageMetadata | undefined {
  if (!usage) return undefined;
  const output = usage.output_tokens ?? 0;
  const reasoning = usage.output_tokens_details?.reasoning_tokens ?? 0;
  return {
    promptTokenCount: usage.input_tokens ?? 0,
    cachedContentTokenCount: usage.input_tokens_details?.cached_tokens ?? 0,
    candidatesTokenCount: Math.max(0, output - reasoning),
    thoughtsTokenCount: reasoning,
    totalTokenCount: usage.total_tokens ?? (usage.input_tokens ?? 0) + output,
  };
}

function chunk(
  model: string,
  parts: Part[] = [],
  finishReason?: FinishReason,
  usage?: OpenAIResponse['usage'],
): GenerateContentResponse {
  const response = new GenerateContentResponse();
  response.modelVersion = model;
  response.candidates = [
    {
      index: 0,
      content: { role: 'model', parts },
      ...(finishReason ? { finishReason } : {}),
    },
  ];
  response.usageMetadata = openAIUsage(usage);
  return response;
}

/** Converts Responses events into the shared content API without changing the requested model or effort. */
export class OpenAIContentGenerator implements ContentGenerator {
  private readonly options: OpenAIProviderOptions;
  private readonly endpoint: string;
  private readonly dispatcher: Dispatcher;
  private readonly cacheState = new OpenAICacheState();

  constructor(options: OpenAIProviderOptions) {
    if (!options.apiKey)
      throw new Error('OPENAI_API_KEY is required for the OpenAI provider.');
    this.options = {
      ...options,
      reasoningEffort: validateOpenAIReasoningEffort(
        options.reasoningEffort || 'high',
      ),
    };
    this.endpoint = `${normalizeOpenAIBaseUrl(options.baseUrl || 'https://api.openai.com/v1')}/responses`;
    this.dispatcher = options.proxy
      ? new ProxyAgent({
          uri: options.proxy,
          headersTimeout: 0,
          bodyTimeout: 0,
        })
      : new Agent({ headersTimeout: 0, bodyTimeout: 0 });
  }

  getRequestMetadata(
    request?: GenerateContentParameters,
  ): ContentGenerationMetadata {
    return {
      provider: 'openai',
      model: resolveOpenAIModel(request?.model ?? '', this.options.model),
      thinkingLevel: this.options.reasoningEffort,
      endpoint: this.endpoint,
      serviceTier: this.options.serviceTier,
      cacheTtlSeconds:
        this.options.promptCacheTtl === '30m'
          ? 1800
          : this.options.promptCacheTtl === '12h'
            ? 43200
            : undefined,
      wireReasoningEffort:
        this.options.reasoningEffort === 'persistent' &&
        (!this.options.persistentMode ||
          this.options.persistentMode === 'codex')
          ? 'disabled'
          : this.options.reasoningEffort,
      persistentMode:
        this.options.reasoningEffort === 'persistent'
          ? this.options.persistentMode || 'codex'
          : undefined,
    };
  }

  private redact(value: string): string {
    return value.split(this.options.apiKey).join('[REDACTED]');
  }

  private dumpPrefix(userPromptId: string): string | undefined {
    const directory = process.env['GEMINI_DUMP_API_DIR']?.trim();
    if (!directory) return undefined;
    try {
      fs.mkdirSync(directory, { recursive: true });
      const stage = userPromptId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(-100);
      return path.join(
        directory,
        `openai-wire-${Date.now()}-${crypto.randomUUID()}-${stage}`,
      );
    } catch {
      return undefined;
    }
  }

  private dump(
    prefix: string | undefined,
    suffix: string,
    data: unknown,
  ): void {
    if (!prefix) return;
    try {
      fs.writeFileSync(
        `${prefix}-${suffix}.json`,
        this.redact(JSON.stringify(data, null, 2)),
        'utf8',
      );
    } catch {
      /* Diagnostics must not interrupt generation. */
    }
  }

  async generateContent(
    request: GenerateContentParameters,
    userPromptId: string,
    role: LlmRole,
  ): Promise<GenerateContentResponse> {
    const parts: Part[] = [];
    let final: GenerateContentResponse | undefined;
    for await (const response of await this.generateContentStream(
      request,
      userPromptId,
      role,
    )) {
      parts.push(...(response.candidates?.[0]?.content?.parts ?? []));
      final = response;
    }
    const response = chunk(
      final?.modelVersion ||
        resolveOpenAIModel(request.model, this.options.model),
      parts,
      final?.candidates?.[0]?.finishReason,
    );
    response.usageMetadata = final?.usageMetadata;
    return response;
  }

  async generateContentStream(
    request: GenerateContentParameters,
    userPromptId: string,
    _role: LlmRole,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    const controller = new AbortController();
    const stream = this.stream(request, userPromptId, controller);
    const finish = stream.return.bind(stream);
    stream.return = async (value) => {
      controller.abort();
      return finish(value);
    };
    return stream;
  }

  private async *stream(
    request: GenerateContentParameters,
    userPromptId: string,
    controller: AbortController,
  ): AsyncGenerator<GenerateContentResponse> {
    const body = toOpenAIRequest(request, this.options, true);
    const cacheAudit = this.cacheState.inspect(body);
    const prefix = this.dumpPrefix(userPromptId);
    const headers = new Headers(this.options.headers);
    headers.set('authorization', `Bearer ${this.options.apiKey}`);
    headers.set('content-type', 'application/json');
    headers.set('accept', 'text/event-stream');
    if (!headers.has('user-agent')) headers.set('user-agent', 'GeminiCLI');
    if (!headers.has('originator')) headers.set('originator', 'Gemini CLI');
    if (body.prompt_cache_key) {
      headers.set('session-id', body.prompt_cache_key);
      headers.set('thread-id', body.prompt_cache_key);
      headers.set('x-client-request-id', body.prompt_cache_key);
    }
    const turnMetadata = body.client_metadata?.['x-codex-turn-metadata'];
    if (turnMetadata) headers.set('x-codex-turn-metadata', turnMetadata);
    const turnState = this.cacheState.getTurnState(
      cacheAudit.key,
      userPromptId,
    );
    if (turnState) headers.set('x-codex-turn-state', turnState);
    else headers.delete('x-codex-turn-state');
    const signal = request.config?.abortSignal
      ? AbortSignal.any([controller.signal, request.config.abortSignal])
      : controller.signal;
    this.dump(prefix, 'request', {
      endpoint: this.endpoint,
      selectedReasoningMode: this.options.reasoningEffort,
      wireReasoning: body.reasoning,
      routing: {
        promptCacheKey: body.prompt_cache_key,
        sessionId: headers.get('session-id'),
        threadId: headers.get('thread-id'),
        clientRequestId: headers.get('x-client-request-id'),
        userAgent: headers.get('user-agent'),
        proxyConfigured: Boolean(this.options.proxy),
      },
      prefixSha256: crypto
        .createHash('sha256')
        .update(JSON.stringify(body.input[0] ?? null))
        .digest('hex'),
      body,
      cacheAudit,
    });
    if (cacheAudit.blocked && this.options.cacheGuard === 'pause')
      throw new OpenAIProviderError(
        cacheAudit.blocked,
        409,
        'openai_cache_guard',
      );
    let terminal = false;
    let bodyDrained = false;
    let terminalParts: Part[] = [];
    let terminalReason: FinishReason | undefined;
    let terminalResponse: OpenAIResponse | undefined;
    let responseId: string | undefined;
    const completedItems = new Map<number, OpenAIOutputItem>();
    const emittedText = new Map<string, string>();
    const emittedCalls = new Set<string>();
    let lastResponse: OpenAIResponse | undefined;
    const itemParts = (item: OpenAIOutputItem, index: number): Part[] => {
      const result: Part[] = [];
      if (item.type === 'message' && Array.isArray(item['content'])) {
        const text = item['content']
          .map((value) => {
            const content = asRecord(value);
            return typeof content?.['text'] === 'string'
              ? content['text']
              : typeof content?.['refusal'] === 'string'
                ? content['refusal']
                : '';
          })
          .join('');
        const key = item.id ?? String(index);
        const previous = emittedText.get(key) ?? '';
        if (text && !text.startsWith(previous))
          throw new OpenAIProviderError(
            'OpenAI final output disagrees with its streamed text.',
            502,
            'inconsistent_stream',
          );
        if (text.length > previous.length)
          result.push({ text: text.slice(previous.length) });
        emittedText.set(key, text);
      } else if (item.type === 'function_call') {
        const id = String(item['call_id'] ?? item.id ?? '');
        if (
          !id ||
          !isOpenAIString(item['name']) ||
          !isOpenAIString(item['arguments'])
        )
          throw new OpenAIProviderError(
            'OpenAI returned an invalid function call.',
            502,
            'invalid_function_call',
          );
        if (!emittedCalls.has(id)) {
          let args: unknown;
          try {
            args = JSON.parse(item['arguments']);
          } catch {
            throw new OpenAIProviderError(
              `OpenAI returned malformed arguments for ${item['name']}.`,
              502,
              'malformed_function_call',
            );
          }
          if (!isOpenAIRecord(args))
            throw new OpenAIProviderError(
              `OpenAI arguments for ${item['name']} must be an object.`,
              502,
              'malformed_function_call',
            );
          result.push({
            functionCall: {
              id,
              name: item['name'],
              args,
            },
          });
          emittedCalls.add(id);
        }
      }
      completedItems.set(index, item);
      result.push(
        createProviderReplayPart({
          provider: 'openai',
          model: body.model,
          responseId,
          items: [{ index, item }],
        }),
      );
      return result;
    };
    try {
      const response = await fetch(this.endpoint, {
        method: 'POST',
        redirect: 'error',
        headers,
        body: JSON.stringify(body),
        dispatcher: this.dispatcher,
        signal,
      });
      this.dump(prefix, 'transport', {
        status: response.status,
        requestId: response.headers.get('x-request-id'),
        clientRequestId: response.headers.get('x-client-request-id'),
        receivedAt: new Date().toISOString(),
        hasTurnState: Boolean(response.headers.get('x-codex-turn-state')),
      });
      if (!response.ok) {
        const message = this.redact(await response.text());
        throw new OpenAIProviderError(
          `OpenAI HTTP ${response.status}: ${message}`,
          response.status,
        );
      }
      this.cacheState.rememberTurnState(
        cacheAudit.key,
        userPromptId,
        response.headers.get('x-codex-turn-state'),
      );
      if (!response.body)
        throw new OpenAIProviderError(
          'OpenAI response has no body.',
          502,
          'missing_response_body',
        );
      const contentType = response.headers.get('content-type') ?? '';
      if (!contentType.includes('text/event-stream'))
        throw new OpenAIProviderError(
          `OpenAI streaming request returned ${contentType || 'an unknown content type'}.`,
          502,
          'invalid_content_type',
        );
      for await (const event of readOpenAISse(response.body)) {
        if (prefix) {
          try {
            fs.appendFileSync(
              `${prefix}-events.jsonl`,
              this.redact(JSON.stringify(event)) + '\n',
              'utf8',
            );
          } catch {
            /* Keep generation running. */
          }
        }
        const nativeResponse = asRecord(event['response']) as
          | OpenAIResponse
          | undefined;
        if (nativeResponse) {
          lastResponse = nativeResponse;
          responseId = nativeResponse.id ?? responseId;
        }
        if (event.type === 'error' || event.type === 'response.failed') {
          const error =
            nativeResponse?.error ?? asRecord(event['error']) ?? event;
          const message = isOpenAIString(error['message'])
            ? error['message']
            : 'OpenAI response failed.';
          const code = isOpenAIString(error['code'])
            ? error['code']
            : 'response_failed';
          throw new OpenAIProviderError(
            this.redact(message),
            error['type'] === 'invalid_request_error' ? 400 : 502,
            code,
          );
        }
        if (
          event.type === 'response.output_text.delta' ||
          event.type === 'response.refusal.delta'
        ) {
          const delta = isOpenAIString(event['delta']) ? event['delta'] : '';
          const key = isOpenAIString(event['item_id'])
            ? event['item_id']
            : String(event['output_index'] ?? 0);
          emittedText.set(key, (emittedText.get(key) ?? '') + delta);
          if (delta) yield chunk(body.model, [{ text: delta }]);
        } else if (
          event.type === 'response.reasoning_summary_text.delta' ||
          event.type === 'response.reasoning_text.delta'
        ) {
          if (isOpenAIString(event['delta']))
            yield chunk(body.model, [{ text: event['delta'], thought: true }]);
        } else if (event.type === 'response.output_item.done') {
          const item = asRecord(event['item']);
          if (!isOpenAIOutputItem(item))
            throw new OpenAIProviderError(
              'OpenAI output item is invalid.',
              502,
              'invalid_output_item',
            );
          yield chunk(
            body.model,
            itemParts(
              item,
              Number(event['output_index'] ?? completedItems.size),
            ),
          );
        } else if (
          event.type === 'response.completed' ||
          event.type === 'response.incomplete'
        ) {
          if (!nativeResponse)
            throw new OpenAIProviderError(
              'OpenAI terminal event is missing its response.',
              502,
              'missing_terminal_response',
            );
          const parts: Part[] = [];
          for (const [index, item] of (nativeResponse.output ?? []).entries())
            parts.push(...itemParts(item, index));
          const reason =
            event.type === 'response.completed'
              ? FinishReason.STOP
              : nativeResponse.incomplete_details?.reason ===
                  'max_output_tokens'
                ? FinishReason.MAX_TOKENS
                : FinishReason.OTHER;
          terminal = true;
          terminalParts = parts;
          terminalReason = reason;
          terminalResponse = nativeResponse;
          this.dump(prefix, 'response', nativeResponse);
        } else if (event.type === 'heartbeat') {
          yield chunk(body.model);
        }
      }
      bodyDrained = true;
      if (!terminal)
        throw new OpenAIProviderError(
          'OpenAI stream ended without a completed or incomplete terminal event.',
          502,
          'upstream_stream_incomplete',
        );
      this.dump(prefix, 'stream-end', {
        responseId,
        bodyDrained,
        endedAt: new Date().toISOString(),
      });
      const tier = isOpenAIString(terminalResponse?.['service_tier'])
        ? terminalResponse['service_tier']
        : undefined;
      const observation = this.cacheState.observe(
        body,
        cacheAudit,
        terminalResponse?.usage,
        tier,
      );
      this.dump(prefix, 'cache-audit', {
        ...cacheAudit,
        ...observation,
        responseServiceTier: tier,
        usage: terminalResponse?.usage,
      });
      if (observation.cacheMiss)
        process.stderr.write(
          this.options.cacheGuard === 'pause'
            ? '[OpenAICacheGuard] A long append-only request returned zero cached tokens. Output is preserved. The next paid request will pause.\n'
            : '[OpenAICacheAudit] A long append-only request returned zero cached tokens. Output is preserved. Continuing with the configured model and reasoning mode.\n',
        );
      if (observation.tierChanged)
        process.stderr.write(
          `[OpenAICacheAudit] Response service tier changed from ${cacheAudit.previousServiceTier} to ${tier}.\n`,
        );
      yield chunk(
        body.model,
        terminalParts,
        terminalReason,
        terminalResponse?.usage,
      );
    } catch (error) {
      this.dump(prefix, 'error', {
        message: this.redact(
          error instanceof Error ? error.message : String(error),
        ),
        response: lastResponse,
        completedItems: [...completedItems],
      });
      throw error;
    } finally {
      if (!bodyDrained) controller.abort();
    }
  }

  async countTokens(
    request: CountTokensParameters,
  ): Promise<CountTokensResponse> {
    const contents = toContents(request.contents);
    return {
      totalTokens: Math.ceil(
        estimateTokenCountSync(
          contents.flatMap((content) => content.parts ?? []),
          0,
          3,
        ) +
          contents.length * 5,
      ),
    };
  }

  async embedContent(
    _request: EmbedContentParameters,
  ): Promise<EmbedContentResponse> {
    throw new Error(
      'Embedding requests require a separate embedding provider. The OpenAI Responses model was not changed.',
    );
  }
}
