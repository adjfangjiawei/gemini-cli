/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import type { Content, GenerateContentParameters, Part } from '@google/genai';
import { toContents } from '../code_assist/converter.js';
import {
  resolveOpenAIModel,
  validateOpenAIReasoningEffort,
  type OpenAIProviderOptions,
  type OpenAIPromptCacheTtl,
} from './openaiConfig.js';
import { getProviderReplay, type OpenAIOutputItem } from './providerContent.js';
import { openAIRecord as record, isOpenAIString } from './openaiTypes.js';

export interface OpenAIResponsesRequest {
  model: string;
  input: Array<Record<string, unknown>>;
  instructions?: string;
  reasoning: Record<string, unknown>;
  tools?: Array<Record<string, unknown>>;
  include: string[];
  store: false;
  stream: boolean;
  parallel_tool_calls: boolean;
  max_output_tokens?: number;
  text?: Record<string, unknown>;
  tool_choice?: string | Record<string, unknown>;
  client_metadata?: Record<string, string>;
  prompt_cache_key?: string;
  service_tier?: string;
  prompt_cache_options?: { ttl: OpenAIPromptCacheTtl };
}

/** Retains optional parameters. Gemini nullable schemas become JSON Schema type unions. */
export function toOpenAIJsonSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toOpenAIJsonSchema);
  const object = record(value);
  if (!object) return value;
  const result: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(object)) {
    if (key === 'propertyOrdering' || key === 'nullable') continue;
    if (key === 'type' && typeof field === 'string') {
      if (field !== 'TYPE_UNSPECIFIED') result[key] = field.toLowerCase();
    } else if (
      [
        'properties',
        '$defs',
        'definitions',
        'patternProperties',
        'dependentSchemas',
      ].includes(key) &&
      record(field)
    ) {
      result[key] = Object.fromEntries(
        Object.entries(record(field) ?? {}).map(([name, schema]) => [
          name,
          toOpenAIJsonSchema(schema),
        ]),
      );
    } else if (
      [
        'items',
        'additionalProperties',
        'unevaluatedProperties',
        'not',
        'if',
        'then',
        'else',
        'contains',
        'propertyNames',
        'allOf',
        'anyOf',
        'oneOf',
        'prefixItems',
      ].includes(key)
    ) {
      result[key] = toOpenAIJsonSchema(field);
    } else result[key] = field;
  }
  if (object['nullable'] === true && result['type']) {
    const type: unknown = result['type'];
    const types: unknown[] = Array.isArray(type) ? type : [type];
    result['type'] = [...new Set([...types, 'null'])];
  }
  return result;
}

function functionId(
  id: string | undefined,
  name: string | undefined,
  position: number,
): string {
  const prefix = `${name ?? ''}__`;
  if (id) {
    while (name && id.startsWith(prefix)) id = id.slice(prefix.length);
    return id;
  }
  return `call_${crypto
    .createHash('sha256')
    .update(`${name ?? 'tool'}:${position}`)
    .digest('hex')
    .slice(0, 24)}`;
}

function textOfNativeItem(item: OpenAIOutputItem): string {
  if (item.type !== 'message' || !Array.isArray(item['content'])) return '';
  return item['content']
    .map((content) => {
      const value = record(content);
      return typeof value?.['text'] === 'string' ? value['text'] : '';
    })
    .join('');
}

function nativeItems(content: Content, model: string): OpenAIOutputItem[] {
  const responses = new Map<
    string,
    Map<string, { order: number; item: OpenAIOutputItem }>
  >();
  for (const part of content.parts ?? []) {
    const replay = getProviderReplay(part);
    if (!replay || replay.model !== model) continue;
    const responseKey = replay.responseId ?? '';
    let items = responses.get(responseKey);
    if (!items) {
      items = new Map();
      responses.set(responseKey, items);
    }
    for (const entry of replay.items) {
      const key = `${entry.item.id ?? entry.index}`;
      items.set(key, { order: entry.index, item: entry.item });
    }
  }
  return [...responses.values()].flatMap((items) =>
    [...items.values()]
      .sort((a, b) => a.order - b.order)
      .map((entry) => entry.item),
  );
}

function inputPart(part: Part): Record<string, unknown> | undefined {
  if (part.thought || getProviderReplay(part)) return undefined;
  if (typeof part.text === 'string' && part.text)
    return { type: 'input_text', text: part.text };
  if (part.inlineData) {
    const { mimeType, data } = part.inlineData;
    if (mimeType?.startsWith('image/'))
      return {
        type: 'input_image',
        image_url: `data:${mimeType};base64,${data ?? ''}`,
      };
    if (mimeType === 'application/pdf')
      return {
        type: 'input_file',
        filename: 'input.pdf',
        file_data: `data:${mimeType};base64,${data ?? ''}`,
      };
    throw new Error(
      `The OpenAI provider does not support inline ${mimeType ?? 'unknown'} data.`,
    );
  }
  if (part.fileData) {
    const { mimeType, fileUri } = part.fileData;
    if (!fileUri || !/^https?:\/\//.test(fileUri))
      throw new Error(
        'The OpenAI provider requires an HTTP(S) file URL or inline file data.',
      );
    if (mimeType?.startsWith('image/'))
      return { type: 'input_image', image_url: fileUri };
    return { type: 'input_file', file_url: fileUri };
  }
  return undefined;
}

export function toOpenAIInput(
  contents: Content[],
  model: string,
): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [];
  const outstandingCalls = new Map<string, string>();
  for (const content of contents) {
    const parts = content.parts ?? [];
    if (content.role === 'model') {
      const replay = nativeItems(content, model);
      input.push(...replay);
      const replayCalls = new Set<string>();
      for (const item of replay) {
        if (item.type === 'function_call' && isOpenAIString(item['call_id'])) {
          replayCalls.add(item['call_id']);
          outstandingCalls.set(item['call_id'], String(item['name'] ?? ''));
        }
      }
      const text = parts
        .filter((part) => !part.thought && typeof part.text === 'string')
        .map((part) => part.text)
        .join('');
      const replayText = replay.map(textOfNativeItem).join('');
      const remainingText =
        replayText && text.startsWith(replayText)
          ? text.slice(replayText.length)
          : replayText === text
            ? ''
            : text;
      if (remainingText)
        input.push({
          role: 'assistant',
          content: [{ type: 'output_text', text: remainingText }],
        });
      for (const part of parts) {
        if (!part.functionCall) continue;
        const call = part.functionCall;
        const id = functionId(call.id, call.name, input.length);
        if (!replayCalls.has(id))
          input.push({
            type: 'function_call',
            call_id: id,
            name: call.name,
            arguments: JSON.stringify(call.args ?? {}),
          });
        outstandingCalls.set(id, call.name ?? '');
      }
    } else {
      let textParts: Array<Record<string, unknown>> = [];
      const flush = () => {
        if (textParts.length) input.push({ role: 'user', content: textParts });
        textParts = [];
      };
      for (const part of parts) {
        if (part.functionResponse) {
          flush();
          const response = part.functionResponse;
          let id = response.id
            ? functionId(response.id, response.name, input.length)
            : undefined;
          if (!id) {
            const matches = [...outstandingCalls].filter(
              ([, name]) => name === response.name,
            );
            if (matches.length !== 1)
              throw new Error(
                `Cannot identify the OpenAI tool response for ${response.name ?? 'unknown tool'}.`,
              );
            id = matches[0][0];
          }
          input.push({
            type: 'function_call_output',
            call_id: id,
            output:
              typeof response.response === 'string'
                ? response.response
                : JSON.stringify(response.response ?? {}),
          });
          outstandingCalls.delete(id);
        } else {
          const converted = inputPart(part);
          if (converted) textParts.push(converted);
        }
      }
      flush();
    }
  }
  return input;
}

export function toOpenAIRequest(
  request: GenerateContentParameters,
  options: OpenAIProviderOptions,
  stream: boolean,
): OpenAIResponsesRequest {
  const model = resolveOpenAIModel(request.model, options.model);
  const effort = validateOpenAIReasoningEffort(
    options.reasoningEffort || 'high',
  );
  const codexPersistent =
    effort === 'persistent' &&
    (!options.persistentMode || options.persistentMode === 'codex');
  const persistent =
    effort === 'persistent' && options.persistentMode === 'native';
  const tools: Array<Record<string, unknown>> = persistent
    ? [{ type: 'clock' }]
    : [];
  for (const tool of request.config?.tools ?? []) {
    if (
      !tool ||
      typeof tool !== 'object' ||
      !('functionDeclarations' in tool)
    ) {
      if (tool && typeof tool === 'object' && 'googleSearch' in tool)
        tools.push({ type: 'web_search' });
      else
        throw new Error(
          'The requested Gemini hosted tool is unavailable through the OpenAI provider.',
        );
      continue;
    }
    for (const declaration of tool.functionDeclarations ?? []) {
      if (!declaration.name)
        throw new Error('OpenAI function tools require a name.');
      tools.push({
        type: 'function',
        name: declaration.name,
        description: declaration.description,
        parameters: toOpenAIJsonSchema(
          declaration.parametersJsonSchema ??
            declaration.parameters ?? { type: 'object', properties: {} },
        ),
        strict: false,
      });
    }
  }
  const config = request.config;
  const instruction = config?.systemInstruction;
  const instructionParts =
    typeof instruction === 'string'
      ? [instruction]
      : Array.isArray(instruction)
        ? instruction.map((part) =>
            typeof part === 'string' ? part : (part.text ?? ''),
          )
        : instruction && 'parts' in instruction
          ? instruction.parts?.map((part) => part.text ?? '')
          : instruction && 'text' in instruction
            ? [instruction.text ?? '']
            : [];
  const instructions = instructionParts?.join('\n') ?? '';
  const persistentInstructions =
    'Persistent mode is enabled. Continue the authorized task through implementation, verification, and recovery. Preserve completed work and report genuine blockers. Finish this requested stage when its deliverable is complete. Keep provider history append-only and use the available tools as needed.';
  const requestedLimit = options.maxOutputTokens ?? config?.maxOutputTokens;
  const maxOutputTokens =
    options.maxOutputTokens !== undefined
      ? options.maxOutputTokens
      : requestedLimit !== undefined && requestedLimit !== 1_048_576
        ? requestedLimit
        : undefined;
  const body: OpenAIResponsesRequest = {
    model,
    input: toOpenAIInput(toContents(request.contents), model),
    ...(instructions || codexPersistent
      ? {
          instructions: codexPersistent
            ? `${instructions}${instructions ? '\n\n' : ''}${persistentInstructions}`
            : instructions,
        }
      : {}),
    reasoning: persistent
      ? { experimental: { persistent: { deadline: '24h' } }, summary: 'auto' }
      : codexPersistent
        ? { effort: 'disabled' }
        : { effort, summary: 'auto' },
    ...(tools.length ? { tools } : {}),
    include: ['reasoning.encrypted_content'],
    store: false,
    stream,
    parallel_tool_calls: true,
    ...(options.serviceTier ? { service_tier: options.serviceTier } : {}),
    ...(options.promptCacheTtl
      ? {
          prompt_cache_options: {
            ttl: options.promptCacheTtl,
          },
        }
      : {}),
    ...(maxOutputTokens !== undefined
      ? { max_output_tokens: maxOutputTokens }
      : {}),
  };
  const callingMode = config?.toolConfig?.functionCallingConfig?.mode;
  if (callingMode === 'NONE') body.tool_choice = 'none';
  else if (callingMode === 'ANY') {
    const allowed =
      config?.toolConfig?.functionCallingConfig?.allowedFunctionNames;
    body.tool_choice =
      allowed?.length === 1
        ? { type: 'function', name: allowed[0] }
        : 'required';
  }
  const schema = config?.responseJsonSchema ?? config?.responseSchema;
  if (schema)
    body.text = {
      format: {
        type: 'json_schema',
        name: 'gemini_cli_output',
        strict: false,
        schema: toOpenAIJsonSchema(schema),
      },
    };
  else if (config?.responseMimeType === 'application/json')
    body.text = { format: { type: 'json_object' } };
  body.prompt_cache_key = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        model: body.model,
        instructions: body.instructions,
        tools: body.tools,
        firstInput: body.input[0],
      }),
    )
    .digest('hex');
  // The captured Codex request carries persistent developer instructions in
  // the immutable input history. Keep them in that same cacheable prefix.
  if (codexPersistent && body.instructions) {
    body.input.unshift({
      role: 'developer',
      content: [{ type: 'input_text', text: body.instructions }],
    });
    delete body.instructions;
  }
  if (codexPersistent) {
    body.client_metadata = {
      session_id: body.prompt_cache_key,
      thread_id: body.prompt_cache_key,
      originator: 'Gemini CLI',
      'x-codex-turn-metadata': JSON.stringify({
        model,
        reasoning_effort: 'persistent',
        request_kind: 'turn',
        client: 'Gemini CLI',
        session_id: body.prompt_cache_key,
        thread_id: body.prompt_cache_key,
      }),
    };
  }
  // Keep routing fields ahead of the potentially multi-megabyte input body.
  const {
    model: selectedModel,
    stream: streaming,
    service_tier,
    prompt_cache_key,
    client_metadata,
    ...remaining
  } = body;
  return {
    model: selectedModel,
    stream: streaming,
    ...(service_tier ? { service_tier } : {}),
    prompt_cache_key,
    ...(client_metadata ? { client_metadata } : {}),
    ...remaining,
  };
}
