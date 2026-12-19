/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import type { OpenAIResponsesRequest } from './openaiConverter.js';

interface CacheEntry {
  itemHashes: string[];
  inputTokens: number;
  serviceTier?: string;
  blocked?: string;
}

export interface OpenAICacheAudit {
  key: string;
  inputItems: number;
  commonPrefixItems: number;
  previousInputItems: number;
  previousInputTokens: number;
  exactAppend: boolean;
  previousServiceTier?: string;
  requestedServiceTier?: string;
  blocked?: string;
}

const hash = (value: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Keeps cache observations and server affinity isolated to the current provider instance. */
export class OpenAICacheState {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly turnStates = new Map<string, string>();

  inspect(body: OpenAIResponsesRequest): OpenAICacheAudit {
    const key = body.prompt_cache_key ?? hash(body.input[0] ?? null);
    const previous = this.entries.get(key);
    let commonPrefixItems = 0;
    if (previous) {
      while (
        commonPrefixItems <
          Math.min(previous.itemHashes.length, body.input.length) &&
        previous.itemHashes[commonPrefixItems] ===
          hash(body.input[commonPrefixItems])
      )
        commonPrefixItems++;
    }
    return {
      key,
      inputItems: body.input.length,
      commonPrefixItems,
      previousInputItems: previous?.itemHashes.length ?? 0,
      previousInputTokens: previous?.inputTokens ?? 0,
      exactAppend: Boolean(
        previous &&
          commonPrefixItems === previous.itemHashes.length &&
          body.input.length >= previous.itemHashes.length,
      ),
      previousServiceTier: previous?.serviceTier,
      requestedServiceTier: body.service_tier,
      blocked: previous?.blocked,
    };
  }

  observe(
    body: OpenAIResponsesRequest,
    audit: OpenAICacheAudit,
    usage:
      | {
          input_tokens?: number;
          input_tokens_details?: { cached_tokens?: number };
        }
      | undefined,
    serviceTier?: string,
  ): { cacheMiss: boolean; tierChanged: boolean } {
    const cached = usage?.input_tokens_details?.cached_tokens;
    const cacheMiss =
      audit.exactAppend &&
      audit.previousInputTokens >= 50_000 &&
      (usage?.input_tokens ?? 0) >= 50_000 &&
      cached === 0;
    const tierChanged = Boolean(
      audit.previousServiceTier &&
        serviceTier &&
        audit.previousServiceTier !== serviceTier,
    );
    this.entries.delete(audit.key);
    this.entries.set(audit.key, {
      itemHashes: body.input.map(hash),
      inputTokens: usage?.input_tokens ?? 0,
      serviceTier,
      ...(cacheMiss
        ? {
            blocked:
              'OPENAI_CACHE_GUARD: A long append-only request returned zero cached tokens. The completed output is preserved. Further paid requests are paused for cache diagnosis.',
          }
        : {}),
    });
    while (this.entries.size > 32)
      this.entries.delete(this.entries.keys().next().value!);
    return { cacheMiss, tierChanged };
  }

  getTurnState(key: string, promptId: string): string | undefined {
    return this.turnStates.get(`${key}:${promptId}`);
  }

  rememberTurnState(key: string, promptId: string, value: string | null): void {
    if (!value) return;
    const scope = `${key}:${promptId}`;
    if (!this.turnStates.has(scope)) this.turnStates.set(scope, value);
    while (this.turnStates.size > 32)
      this.turnStates.delete(this.turnStates.keys().next().value!);
  }
}
