/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import type { MessageBus } from '../confirmation-bus/message-bus.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolResult,
} from './tools.js';
import {
  KV_MEMORY_TOOL_NAME,
  KV_MEMORY_DISPLAY_NAME,
} from './tool-names.js';
import {
  kvGetBatch,
  kvList,
  kvPutBatch,
  type KvEntryKind,
} from '../context/contextKvStore.js';

export interface KvMemoryParams {
  action: 'get' | 'list' | 'put';
  keys?: string[];
  mode?: 'raw' | 'ir';
  prefix?: string;
  kind?: KvEntryKind;
  keyword?: string;
  limit?: number;
  entries?: Array<{
    key: string;
    value: string;
    summary?: string;
    tags?: string[];
  }>;
}

class KvMemoryToolInvocation extends BaseToolInvocation<
  KvMemoryParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: KvMemoryParams,
    messageBus: MessageBus,
  ) {
    super(params, messageBus, KV_MEMORY_TOOL_NAME, KV_MEMORY_DISPLAY_NAME);
  }

  getDescription(): string {
    if (this.params.action === 'get') {
      return `kv_memory(get, keys=${this.params.keys?.length ?? 0}, mode=${this.params.mode ?? 'raw'})`;
    }
    if (this.params.action === 'put') {
      return `kv_memory(put, entries=${this.params.entries?.length ?? 0})`;
    }
    return `kv_memory(list, prefix=${this.params.prefix ?? '*'}, kind=${this.params.kind ?? '*'})`;
  }

  async execute(): Promise<ToolResult> {
    const rootDir = this.config.getTargetDir();
    const { action } = this.params;

    if (action === 'list') {
      const entries = kvList(rootDir, {
        prefix: this.params.prefix,
        kind: this.params.kind,
        keyword: this.params.keyword,
        limit: this.params.limit ?? 200,
      });
      // Deduplicate: hide superseded alias target keys when their `@latest` alias is already shown
      const aliasedTargets = new Set(
        entries.map((e) => e.aliasOf).filter((x): x is string => Boolean(x)),
      );
      const compactEntries = entries.filter((e) => !aliasedTargets.has(e.key));
      const lines = [
        `KV_INDEX(${compactEntries.length}): key|kind|t|L|KB|syms|note`,
        ...compactEntries.map((e) => {
          const kb = (e.bytes / 1024).toFixed(1);
          const syms = e.symbols.slice(0, 6).join(',');
          const sum = (e.summary || '').replace(/\s+/g, ' ').slice(0, 72);
          return `${e.key}|${e.kind}|t${e.turn}|${e.lines}L|${kb}K|${syms}|${sum}`;
        }),
      ];
      const out = lines.join('\n');
      return {
        llmContent: out,
        returnDisplay: `KV index: ${compactEntries.length} entries`,
      };
    }

    if (action === 'put') {
      const items = (this.params.entries || []).map((e) => ({
        key: e.key.trim(),
        value: e.value,
        kind: 'note' as const,
        summary: e.summary,
        tags: [...(e.tags || []), 'pinned'],
      }));
      const written = kvPutBatch(rootDir, items);
      const out = [
        `=== KV_MEMORY PUT (${written.length} stored) ===`,
        ...written.map((e) => `- ${e.key} (${e.bytes}B, sha=${e.sha256.slice(0, 12)})`),
      ].join('\n');
      return {
        llmContent: out,
        returnDisplay: `Stored ${written.length} KV entries`,
      };
    }

    // action === 'get'
    const mode = this.params.mode ?? 'raw';
    const keys = this.params.keys || [];
    const results = kvGetBatch(rootDir, keys, mode);
    const blocks: string[] = [];
    let foundCount = 0;

    for (const r of results) {
      if (!r.found || r.content === undefined || !r.entry) {
        blocks.push(`=== KV_ENTRY: ${r.key} [NOT_FOUND] ===`);
        continue;
      }
      foundCount++;
      const tag =
        r.mode === 'ir' ? `mode=ir(${r.irSource ?? 'ir'})` : 'mode=raw';
      blocks.push(
        `=== KV_ENTRY: ${r.key} (${r.entry.kind}, t${r.entry.turn}, ${r.entry.lines}L, ${tag}) ===\n${r.content}\n=== END KV_ENTRY: ${r.key} ===`,
      );
    }

    const out = blocks.join('\n\n');
    return {
      llmContent: out,
      returnDisplay: `Retrieved ${foundCount}/${keys.length} KV entries (${mode})`,
    };
  }
}

const KV_MEMORY_DESCRIPTION =
  'Lossless on-disk Context Key-Value Memory store (.gemini/context-kv/). Every conversation turn, spec, file read/write, command log, and plan is archived automatically as KV pairs so cold context can be evicted from RAM without lossy LLM summarization and retrieved losslessly in O(1) batches. Actions: "get" (batch fetch keys in raw or dense-IR mode), "list" (query KV index catalog by prefix/kind/keyword), "put" (pin high-value structured invariants/decisions/contracts across epochs). Always batch multiple keys in a single call.';

const KV_MEMORY_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ['get', 'list', 'put'],
      description:
        'get: batch retrieve KV entries; list: search KV index metadata; put: persist pinned structured KV notes/invariants.',
    },
    keys: {
      type: 'array',
      items: { type: 'string' },
      description: 'Batch of KV keys to retrieve (for action="get").',
    },
    mode: {
      type: 'string',
      enum: ['raw', 'ir'],
      description:
        'Retrieval mode for action="get": "raw" returns verbatim content; "ir" returns dense Logic IR for file/write keys (default: "raw").',
    },
    prefix: {
      type: 'string',
      description: 'Key prefix filter for action="list" (e.g. "file:", "write:", "cmd:", "plan:", "spec:", "note:").',
    },
    kind: {
      type: 'string',
      enum: ['spec', 'file', 'write', 'cmd', 'plan', 'tool', 'note', 'epoch'],
      description: 'Entry kind filter for action="list".',
    },
    keyword: {
      type: 'string',
      description: 'Case-insensitive keyword filter across key/summary/symbols/tags for action="list".',
    },
    limit: {
      type: 'number',
      description: 'Max index entries returned by action="list" (default 200).',
    },
    entries: {
      type: 'array',
      description: 'Batch of KV entries to persist (for action="put").',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          value: { type: 'string' },
          summary: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
        },
        required: ['key', 'value'],
      },
    },
  },
  required: ['action'],
};

export class KvMemoryTool extends BaseDeclarativeTool<
  KvMemoryParams,
  ToolResult
> {
  static readonly Name = KV_MEMORY_TOOL_NAME;

  constructor(
    private readonly config: Config,
    messageBus: MessageBus,
  ) {
    super(
      KvMemoryTool.Name,
      KV_MEMORY_DISPLAY_NAME,
      KV_MEMORY_DESCRIPTION,
      Kind.Read,
      KV_MEMORY_SCHEMA,
      messageBus,
      true,
      false,
    );
  }

  protected override validateToolParamValues(
    params: KvMemoryParams,
  ): string | null {
    if (params.action === 'get' && (!params.keys || params.keys.length === 0)) {
      return 'kv_memory action="get" requires a non-empty keys array.';
    }
    if (
      params.action === 'put' &&
      (!params.entries || params.entries.length === 0)
    ) {
      return 'kv_memory action="put" requires a non-empty entries array.';
    }
    return null;
  }

  protected createInvocation(
    params: KvMemoryParams,
    messageBus: MessageBus,
  ): KvMemoryToolInvocation {
    return new KvMemoryToolInvocation(this.config, params, messageBus);
  }
}
