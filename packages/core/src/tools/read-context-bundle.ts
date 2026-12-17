/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { glob } from 'glob';
import type { MessageBus } from '../confirmation-bus/message-bus.js';
import type { Config } from '../config/config.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolResult,
  type ExecuteOptions,
} from './tools.js';
import {
  resolveDefensiveToolPath,
  resolveToRealPath,
} from '../utils/paths.js';
import { resolveActiveWorkspaceDir } from '../utils/pathCorrector.js';
import {
  READ_CONTEXT_BUNDLE_TOOL_NAME,
  READ_CONTEXT_BUNDLE_DISPLAY_NAME,
} from './tool-names.js';

export interface ReadContextBundleParams {
  entry_files?: string[];
  globs?: string[];
  follow_deps_depth?: number;
  max_files?: number;
  max_total_bytes?: number;
}

const DEFAULT_MAX_FILES = 400;
const DEFAULT_MAX_TOTAL_BYTES = 4_000_000; // 4 MB full-context bundle

function extractLocalDeps(filePath: string, content: string, workspaceRoot: string): string[] {
  const dir = path.dirname(filePath);
  const candidates: string[] = [];

  // C/C++ #include "..." (check relative to file dir, workspace root, include/, and src/)
  for (const m of content.matchAll(/^#\s*include\s+"([^"]+)"/gm)) {
    const inc = m[1];
    candidates.push(path.resolve(dir, inc));
    candidates.push(path.resolve(workspaceRoot, inc));
    candidates.push(path.resolve(workspaceRoot, 'include', inc));
    candidates.push(path.resolve(workspaceRoot, 'src', inc));
  }
  // Lua require("...")
  for (const m of content.matchAll(/require\s*\(\s*["']([a-zA-Z0-9_./-]+)["']\s*\)/g)) {
    const modPath = m[1].replaceAll('.', '/') + '.lua';
    candidates.push(path.resolve(workspaceRoot, 'lua', modPath));
    candidates.push(path.resolve(workspaceRoot, modPath));
    candidates.push(path.resolve(dir, modPath));
  }
  // TS/JS relative imports
  for (const m of content.matchAll(/from\s+['"](\.\.?\/[^'"]+)['"]/g)) {
    const base = path.resolve(dir, m[1].replace(/\.js$/, ''));
    candidates.push(base + '.ts', base + '.tsx', base + '.js', path.resolve(dir, m[1]));
  }
  return candidates;
}

class ReadContextBundleToolInvocation extends BaseToolInvocation<
  ReadContextBundleParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: ReadContextBundleParams,
    messageBus: MessageBus,
    _toolName?: string,
    _toolDisplayName?: string,
  ) {
    super(params, messageBus, _toolName, _toolDisplayName);
  }

  getDescription(): string {
    const f = this.params.entry_files?.length ?? 0;
    const g = this.params.globs?.length ?? 0;
    return `read_context_bundle(entries=${f}, globs=${g}, depth=${this.params.follow_deps_depth ?? 1})`;
  }

  async execute(_options: ExecuteOptions): Promise<ToolResult> {
    const rootDir = this.config.getTargetDir();
    const depth = Math.min(Math.max(this.params.follow_deps_depth ?? 1, 0), 3);
    const maxFiles = Math.min(this.params.max_files ?? DEFAULT_MAX_FILES, 1000);
    const maxBytes = Math.min(
      this.params.max_total_bytes ?? DEFAULT_MAX_TOTAL_BYTES,
      10_000_000,
    );

    const resolveOne = (raw: string): string => {
      const activeDir = resolveActiveWorkspaceDir(this.config, raw);
      const sanitized = resolveDefensiveToolPath(raw, activeDir);
      const abs = path.resolve(activeDir, sanitized);
      try {
        return resolveToRealPath(abs);
      } catch {
        return abs;
      }
    };

    const queue: Array<{ abs: string; d: number }> = [];
    const queued = new Set<string>();
    const enqueue = (absPath: string, d: number) => {
      const norm = absPath.toLowerCase();
      if (queued.has(norm) || queued.size >= maxFiles) return;
      queued.add(norm);
      queue.push({ abs: absPath, d });
    };

    for (const raw of this.params.entry_files ?? []) {
      enqueue(resolveOne(raw), 0);
    }

    for (const pattern of this.params.globs ?? []) {
      try {
        const normalizedPattern = pattern.replaceAll('\\', '/');
        const matches = await glob(normalizedPattern, {
          cwd: rootDir,
          nodir: true,
          absolute: true,
          windowsPathsNoEscape: true,
          ignore: [
            '**/node_modules/**',
            '**/.git/**',
            '**/.gemini/**',
            '**/build/**',
            '**/dist/**',
            '**/out/**',
            '**/target/**',
          ],
        });
        matches.sort();
        for (const m of matches) {
          enqueue(m, 0);
        }
      } catch {
        // skip invalid glob
      }
    }

    const blocks: string[] = [];
    const loadedRelPaths: string[] = [];
    let totalBytes = 0;
    let skippedCap = 0;

    let idx = 0;
    while (idx < queue.length) {
      const { abs, d } = queue[idx++];
      const accessErr = this.config.validatePathAccess(abs, 'read');
      if (accessErr) continue;

      let content: string;
      try {
        const st = await fs.stat(abs);
        if (!st.isFile()) continue;
        content = await fs.readFile(abs, 'utf8');
      } catch {
        continue;
      }

      const rel = path.relative(rootDir, abs).replaceAll('\\', '/');
      const lineCount = content.split(/\r?\n/).length;
      const block = `=== FILE: ${rel} (${lineCount} lines) ===\n${content}\n=== END FILE: ${rel} ===`;
      const blockBytes = Buffer.byteLength(block, 'utf8');

      if (totalBytes + blockBytes > maxBytes) {
        skippedCap++;
        continue;
      }

      blocks.push(block);
      loadedRelPaths.push(rel);
      totalBytes += blockBytes;

      if (d < depth && queued.size < maxFiles) {
        const depCandidates = extractLocalDeps(abs, content, rootDir);
        for (const cand of depCandidates) {
          if (queued.size >= maxFiles) break;
          try {
            const st = await fs.stat(cand);
            if (st.isFile()) {
              enqueue(cand, d + 1);
            }
          } catch {
            // candidate doesn't exist
          }
        }
      }
    }

    const header = [
      `=== CONTEXT BUNDLE: ${loadedRelPaths.length} complete files (${(totalBytes / 1024).toFixed(1)} KB)${skippedCap ? `, ${skippedCap} skipped by byte cap` : ''} ===`,
      `Files: ${loadedRelPaths.join(', ')}`,
      '',
    ].join('\n');

    return {
      llmContent: header + blocks.join('\n\n'),
      returnDisplay: `Bundled ${loadedRelPaths.length} files (${(totalBytes / 1024).toFixed(1)} KB)`,
    };
  }
}

const READ_CONTEXT_BUNDLE_DESCRIPTION =
  'Reads multiple complete source files in ONE shot from explicit entry_files and/or glob patterns, optionally auto-following local #include / require / import dependencies up to follow_deps_depth (default 1). Returns all complete files merged with clear === FILE === boundaries so you swallow full module context in 1 turn instead of fragmented single-file reads.';

const READ_CONTEXT_BUNDLE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    entry_files: {
      type: 'array',
      description:
        'Entry file paths to load completely (and follow local dependencies from).',
      items: { type: 'string' },
    },
    globs: {
      type: 'array',
      description:
        'Glob patterns relative to workspace root (e.g. ["src/**/*", "docs/*.md"]).',
      items: { type: 'string' },
    },
    follow_deps_depth: {
      type: 'integer',
      description:
        'Depth to auto-resolve local #include/require/import edges (0-3, default 1).',
    },
    max_files: {
      type: 'integer',
      description: 'Maximum files to bundle (default 400, max 1000).',
    },
    max_total_bytes: {
      type: 'integer',
      description:
        'Maximum total UTF-8 bytes to bundle (default 4000000, max 10000000).',
    },
  },
};

export class ReadContextBundleTool extends BaseDeclarativeTool<
  ReadContextBundleParams,
  ToolResult
> {
  static readonly Name = READ_CONTEXT_BUNDLE_TOOL_NAME;

  constructor(
    private readonly config: Config,
    messageBus: MessageBus,
  ) {
    super(
      ReadContextBundleTool.Name,
      READ_CONTEXT_BUNDLE_DISPLAY_NAME,
      READ_CONTEXT_BUNDLE_DESCRIPTION,
      Kind.Read,
      READ_CONTEXT_BUNDLE_SCHEMA,
      messageBus,
      true,
      false,
    );
  }

  protected override validateToolParamValues(
    params: ReadContextBundleParams,
  ): string | null {
    if (
      (!params.entry_files || params.entry_files.length === 0) &&
      (!params.globs || params.globs.length === 0)
    ) {
      return 'read_context_bundle requires at least one entry in entry_files or globs.';
    }
    return null;
  }

  protected createInvocation(
    params: ReadContextBundleParams,
    messageBus: MessageBus,
    _toolName?: string,
    _toolDisplayName?: string,
  ): ToolInvocation<ReadContextBundleParams, ToolResult> {
    return new ReadContextBundleToolInvocation(
      this.config,
      params,
      messageBus,
      _toolName,
      _toolDisplayName,
    );
  }
}
