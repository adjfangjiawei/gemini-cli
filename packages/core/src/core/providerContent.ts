/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Part, Content, ContentListUnion } from '@google/genai';
import { toContents } from '../code_assist/converter.js';

export interface OpenAIOutputItem {
  type: string;
  id?: string;
  [key: string]: unknown;
}

export interface ProviderReplayMetadata {
  provider: 'openai';
  model: string;
  responseId?: string;
  items: Array<{ index: number; item: OpenAIOutputItem }>;
}

export type ProviderReplayPart = Part & {
  providerMetadata: ProviderReplayMetadata;
};

export function getProviderReplay(
  part: Part,
): ProviderReplayMetadata | undefined {
  const metadata = (part as Partial<ProviderReplayPart>).providerMetadata;
  return metadata?.provider === 'openai' && Array.isArray(metadata.items)
    ? metadata
    : undefined;
}

export function createProviderReplayPart(
  metadata: ProviderReplayMetadata,
): ProviderReplayPart {
  return { text: '', providerMetadata: metadata };
}

/** Provider state is retained on disk and in history, and removed before Google requests. */
export function stripProviderReplay<T extends { contents: ContentListUnion }>(
  request: T,
): T {
  const contents = toContents(request.contents);
  if (
    !contents.some((content) =>
      content.parts?.some((part) => getProviderReplay(part)),
    )
  ) {
    return request;
  }
  const cleaned: Content[] = contents
    .map((content) => ({
      ...content,
      parts: content.parts?.filter((part) => !getProviderReplay(part)),
    }))
    .filter((content) => content.parts?.length);
  return { ...request, contents: cleaned };
}
