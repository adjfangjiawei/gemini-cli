/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  getOpenAIPersistentMode,
  normalizeOpenAIBaseUrl,
  parseOpenAIOutputLimit,
  resolveOpenAIModel,
  validateOpenAIReasoningEffort,
  parseOpenAICacheTtl,
  parseOpenAIServiceTier,
  parseOpenAICacheGuard,
} from './openaiConfig.js';

describe('OpenAI provider configuration', () => {
  it.each([
    ['https://gateway.example', 'https://gateway.example/v1'],
    ['https://gateway.example/v1/', 'https://gateway.example/v1'],
    ['http://localhost:8123/custom/responses', 'http://localhost:8123/custom'],
  ])('normalizes %s', (input, expected) =>
    expect(normalizeOpenAIBaseUrl(input)).toBe(expected),
  );

  it.each([
    'ftp://example.com',
    'https://user:password@example.com',
    'https://example.com?key=secret',
    'https://example.com#fragment',
  ])('rejects unsafe base URL %s', (input) =>
    expect(() => normalizeOpenAIBaseUrl(input)).toThrow(),
  );
  it('maps internal Gemini models to the selected GPT model', () => {
    expect(resolveOpenAIModel('gemini-3-flash-preview', 'gpt-6.3-astra')).toBe(
      'gpt-6.3-astra',
    );
    expect(resolveOpenAIModel('models/gpt-6.3-astra', 'different-model')).toBe(
      'gpt-6.3-astra',
    );
  });
  it('preserves persistent and rejects invalid effort values', () => {
    expect(validateOpenAIReasoningEffort(' PERSISTENT ')).toBe('persistent');
    expect(() => validateOpenAIReasoningEffort('automatic-downgrade')).toThrow(
      'not changed',
    );
  });
  it('uses the captured Codex profile unless another protocol is selected', () => {
    expect(getOpenAIPersistentMode()).toBe('codex');
    expect(getOpenAIPersistentMode('native')).toBe('native');
    expect(getOpenAIPersistentMode('effort')).toBe('effort');
    expect(() => getOpenAIPersistentMode('fallback')).toThrow();
  });
  it('validates optional output limits', () => {
    expect(parseOpenAIOutputLimit()).toBeUndefined();
    expect(parseOpenAIOutputLimit('128000')).toBe(128000);
    for (const invalid of ['0', '-1', 'Infinity', '1.5', 'broken'])
      expect(() => parseOpenAIOutputLimit(invalid)).toThrow();
  });
  it('validates explicit service tiers and cache TTL without selecting a paid tier by default', () => {
    expect(parseOpenAIServiceTier()).toBeUndefined();
    expect(parseOpenAIServiceTier('priority')).toBe('priority');
    expect(() => parseOpenAIServiceTier('silent-fallback')).toThrow();
    expect(parseOpenAICacheTtl()).toBeUndefined();
    expect(parseOpenAICacheTtl('30m')).toBe('30m');
    expect(parseOpenAICacheTtl('12h')).toBe('12h');
    for (const value of ['0', '-1', '3600', '1.5', 'NaN'])
      expect(() => parseOpenAICacheTtl(value)).toThrow();
  });
  it('warns about occasional cache misses unless pausing is explicitly configured', () => {
    expect(parseOpenAICacheGuard()).toBe('warn');
    expect(parseOpenAICacheGuard('pause')).toBe('pause');
    expect(() => parseOpenAICacheGuard('ignore')).toThrow();
  });
});
