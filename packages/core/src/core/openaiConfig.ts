/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export type OpenAIPersistentMode = 'codex' | 'native' | 'effort';
export type OpenAIPromptCacheTtl = '30m' | '12h';

export interface OpenAIProviderOptions {
  apiKey: string;
  baseUrl?: string;
  model?: string;
  reasoningEffort?: string;
  persistentMode?: OpenAIPersistentMode;
  maxOutputTokens?: number;
  proxy?: string;
  headers?: Record<string, string>;
  serviceTier?: string;
  promptCacheTtl?: OpenAIPromptCacheTtl;
  cacheGuard?: 'warn' | 'pause';
}

export function parseOpenAICacheGuard(value?: string): 'warn' | 'pause' {
  if (!value || value === 'warn') return 'warn';
  if (value === 'pause') return 'pause';
  throw new Error('OPENAI_CACHE_GUARD must be warn or pause.');
}

export function parseOpenAIServiceTier(value?: string): string | undefined {
  if (!value) return undefined;
  if (['auto', 'default', 'flex', 'priority'].includes(value)) return value;
  throw new Error(
    'OPENAI_SERVICE_TIER must be auto, default, flex, or priority.',
  );
}

export function parseOpenAICacheTtl(
  value?: string,
): OpenAIPromptCacheTtl | undefined {
  if (!value) return undefined;
  if (value === '30m' || value === '12h') return value;
  throw new Error('OPENAI_PROMPT_CACHE_TTL must be 30m or 12h.');
}

export function normalizeOpenAIBaseUrl(value: string): string {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('OPENAI_BASE_URL must use HTTP or HTTPS.');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(
      'OPENAI_BASE_URL must not contain credentials, a query, or a fragment.',
    );
  }
  url.pathname =
    url.pathname.replace(/\/+$/, '').replace(/\/responses$/, '') || '/v1';
  return url.toString().replace(/\/$/, '');
}

export function resolveOpenAIModel(
  requested: string,
  primary?: string,
): string {
  const model = requested.replace(/^models\//, '');
  if (!model || /^(gemini-|gemma-|auto$|pro$|flash$|flash-lite$)/.test(model)) {
    return primary || 'gpt-6.3-astra';
  }
  return model;
}

export function validateOpenAIReasoningEffort(value: string): string {
  const effort = value.trim().toLowerCase();
  if (
    ![
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'ultra',
      'persistent',
    ].includes(effort)
  ) {
    throw new Error(
      `Unsupported OPENAI_REASONING_EFFORT "${value}". The requested reasoning level was not changed.`,
    );
  }
  return effort;
}

export function getOpenAIPersistentMode(value?: string): OpenAIPersistentMode {
  if (!value || value === 'codex') return 'codex';
  if (value === 'native') return 'native';
  if (value === 'effort') return 'effort';
  throw new Error('OPENAI_PERSISTENT_MODE must be codex, native, or effort.');
}

export function parseOpenAIOutputLimit(value?: string): number | undefined {
  if (!value) return undefined;
  const limit = Number(value);
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new Error('OPENAI_MAX_OUTPUT_TOKENS must be a positive integer.');
  }
  return limit;
}
