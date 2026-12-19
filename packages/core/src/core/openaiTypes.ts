/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { OpenAIOutputItem } from './providerContent.js';

export function isOpenAIRecord(
  value: unknown,
): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function openAIRecord(
  value: unknown,
): Record<string, unknown> | undefined {
  return isOpenAIRecord(value) ? value : undefined;
}

export function isOpenAIString(value: unknown): value is string {
  return typeof value === 'string';
}

export function isOpenAIOutputItem(value: unknown): value is OpenAIOutputItem {
  return isOpenAIRecord(value) && isOpenAIString(value['type']);
}
