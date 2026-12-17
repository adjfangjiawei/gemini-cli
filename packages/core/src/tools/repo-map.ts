/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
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
import { REPO_MAP_TOOL_NAME, REPO_MAP_DISPLAY_NAME } from './tool-names.js';

export interface RepoMapParams {
  paths?: string[];
  max_depth?: number;
  max_files?: number;
  include_symbols?: boolean;
  include_deps?: boolean;
  extensions?: string[];
}

const IGNORED_DIRS = new Set([
  '.git',
  '.gemini',
  'node_modules',
  'dist',
  'build',
  '.cache',
  '.venv',
  '__pycache__',
  'target',
  'out',
]);

const DEFAULT_SYMBOL_EXTS = new Set([
  '.h',
  '.hpp',
  '.hh',
  '.hxx',
  '.c',
  '.cc',
  '.cpp',
  '.cxx',
  '.ixx',
  '.mm',
  '.lua',
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.py',
  '.rs',
  '.go',
  '.yaml',
  '.yml',
  '.toml',
  '.cmake',
  '.sh',
  '.gn',
  '.gni',
]);

const MAX_MAP_CHARS = 2_000_000;

interface FileSkeleton {
  relPath: string;
  lines: number;
  symbols: string[];
  deps: string[];
}

function extractSkeleton(ext: string, content: string, includeDeps: boolean): {
  symbols: string[];
  deps: string[];
} {
  const symbols: string[] = [];
  const deps: string[] = [];
  const lines = content.split(/\r?\n/);

  if (
    ext === '.h' ||
    ext === '.hpp' ||
    ext === '.hh' ||
    ext === '.hxx' ||
    ext === '.c' ||
    ext === '.cc' ||
    ext === '.cpp' ||
    ext === '.cxx' ||
    ext === '.mm'
  ) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) {
        continue;
      }
      if (includeDeps) {
        const inc = trimmed.match(/^#\s*include\s+[<"]([^>"]+)[>"]/);
        if (inc) {
          deps.push(inc[1]);
          continue;
        }
      }
      if (
        /^(?:template\s*<[^>]*>\s*)?(?:class|struct|enum(?:\s+class)?|namespace|union)\s+[A-Za-z_]\w*/.test(
          trimmed,
        ) &&
        !trimmed.endsWith(';')
      ) {
        symbols.push(`L${i + 1}: ${trimmed.slice(0, 140)}`);
      } else if (/^#\s*define\s+[A-Z][A-Z0-9_]{2,}/.test(trimmed)) {
        symbols.push(`L${i + 1}: ${trimmed.slice(0, 120)}`);
      } else if (
        !/^(?:if|for|while|switch|catch|return|else|case|default)\b/.test(
          trimmed,
        ) &&
        /^[A-Za-z_][\w:*&<>\s,~]*\b([A-Za-z_~][\w:]*)\s*\([^;]*\)\s*(?:const|noexcept|override|final|\s)*(?:\{|;|$)/.test(
          trimmed,
        ) &&
        line.length - line.trimStart().length <= 4
      ) {
        symbols.push(`L${i + 1}: ${trimmed.replace(/\s*\{.*$/, '').slice(0, 140)}`);
      }
    }
  } else if (ext === '.lua') {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('--')) continue;
      if (includeDeps) {
        const req = trimmed.match(/require\s*\(\s*["']([^"']+)["']\s*\)/);
        if (req) deps.push(req[1]);
      }
      if (/^(?:local\s+)?function\s+[A-Za-z_][\w.:]*\s*\(/.test(trimmed)) {
        symbols.push(`L${i + 1}: ${trimmed.slice(0, 140)}`);
      } else if (/^[A-Za-z_][\w.]*\s*=\s*function\s*\(/.test(trimmed)) {
        symbols.push(`L${i + 1}: ${trimmed.slice(0, 140)}`);
      }
    }
  } else if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.mjs') {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      if (includeDeps) {
        const imp = trimmed.match(/from\s+['"]([^'"]+)['"]/);
        if (imp) deps.push(imp[1]);
      }
      if (
        /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:async\s+)?(?:class|interface|type|enum|function)\s+[A-Za-z_]\w*/.test(
          trimmed,
        )
      ) {
        symbols.push(`L${i + 1}: ${trimmed.replace(/\s*\{.*$/, '').slice(0, 140)}`);
      } else if (
        /^export\s+const\s+[A-Za-z_]\w*/.test(trimmed) &&
        !trimmed.startsWith('export const _')
      ) {
        symbols.push(`L${i + 1}: ${trimmed.slice(0, 140)}`);
      }
    }
  } else if (ext === '.py') {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (includeDeps) {
        const imp = trimmed.match(/^(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/);
        if (imp) deps.push(imp[1] || imp[2]);
      }
      if (/^(?:async\s+)?(?:def|class)\s+[A-Za-z_]\w*/.test(trimmed)) {
        const indent = line.length - line.trimStart().length;
        if (indent <= 4) {
          symbols.push(`L${i + 1}: ${' '.repeat(indent)}${trimmed.slice(0, 140)}`);
        }
      }
    }
  } else if (ext === '.rs' || ext === '.go') {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith('//')) continue;
      if (
        /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|impl|type|func)\b/.test(
          trimmed,
        )
      ) {
        symbols.push(`L${i + 1}: ${trimmed.replace(/\s*\{.*$/, '').slice(0, 140)}`);
      }
    }
  } else if (ext === '.yaml' || ext === '.yml') {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^[A-Za-z0-9_.-]+:/.test(line)) {
        symbols.push(`L${i + 1}: ${line.slice(0, 120)}`);
      }
    }
  }

  return {
    symbols: symbols.slice(0, 80),
    deps: Array.from(new Set(deps)).slice(0, 30),
  };
}

async function walkFiles(
  rootDir: string,
  maxDepth: number,
  maxFiles: number,
  allowedExts: Set<string>,
  out: string[],
  depth = 0,
): Promise<void> {
  if (depth > maxDepth || out.length >= maxFiles) return;
  let entries;
  try {
    entries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    if (out.length >= maxFiles) break;
    if (ent.isDirectory()) {
      if (IGNORED_DIRS.has(ent.name)) continue;
      await walkFiles(
        path.join(rootDir, ent.name),
        maxDepth,
        maxFiles,
        allowedExts,
        out,
        depth + 1,
      );
    } else if (ent.isFile()) {
      const ext = path.extname(ent.name).toLowerCase();
      if (
        allowedExts.size === 0 ||
        allowedExts.has(ext) ||
        ent.name === 'CMakeLists.txt' ||
        ent.name === 'BUILD.gn'
      ) {
        out.push(path.join(rootDir, ent.name));
      }
    }
  }
}

class RepoMapToolInvocation extends BaseToolInvocation<
  RepoMapParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: RepoMapParams,
    messageBus: MessageBus,
    _toolName?: string,
    _toolDisplayName?: string,
  ) {
    super(params, messageBus, _toolName, _toolDisplayName);
  }

  getDescription(): string {
    const targets = this.params.paths?.length
      ? this.params.paths.join(', ')
      : '.';
    return `repo_map(${targets})`;
  }

  async execute(_options: ExecuteOptions): Promise<ToolResult> {
    const baseDir = this.config.getTargetDir();
    const targets =
      this.params.paths && this.params.paths.length > 0
        ? this.params.paths
        : ['.'];
    const maxDepth = this.params.max_depth ?? 5;
    const maxFiles = Math.min(this.params.max_files ?? 1000, 5000);
    const includeSymbols = this.params.include_symbols ?? true;
    const includeDeps = this.params.include_deps ?? true;
    const allowedExts =
      this.params.extensions && this.params.extensions.length > 0
        ? new Set(
            this.params.extensions.map((e) =>
              e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`,
            ),
          )
        : DEFAULT_SYMBOL_EXTS;

    const collected: string[] = [];
    for (const raw of targets) {
      const activeDir = resolveActiveWorkspaceDir(this.config, raw);
      const sanitized = resolveDefensiveToolPath(raw, activeDir);
      let resolved = path.resolve(activeDir, sanitized);
      try {
        resolved = resolveToRealPath(resolved);
      } catch {
        // keep resolved
      }
      const stat = await fs.stat(resolved).catch(() => null);
      if (!stat) continue;
      if (stat.isFile()) {
        collected.push(resolved);
      } else if (stat.isDirectory()) {
        await walkFiles(resolved, maxDepth, maxFiles, allowedExts, collected, 0);
      }
    }

    const uniqueFiles = Array.from(new Set(collected)).slice(0, maxFiles);

    const skeletons: FileSkeleton[] = await Promise.all(
      uniqueFiles.map(async (absPath) => {
        const relPath = path.relative(baseDir, absPath).replaceAll('\\', '/');
        try {
          const content = await fs.readFile(absPath, 'utf8');
          const lineCount = content.split(/\r?\n/).length;
          if (!includeSymbols) {
            return { relPath, lines: lineCount, symbols: [], deps: [] };
          }
          const ext = path.extname(absPath).toLowerCase();
          const { symbols, deps } = extractSkeleton(ext, content, includeDeps);
          return { relPath, lines: lineCount, symbols, deps };
        } catch {
          return { relPath, lines: 0, symbols: [], deps: [] };
        }
      }),
    );

    const outLines: string[] = [
      `=== REPO MAP & SYMBOL SKELETON (${skeletons.length} files) ===`,
    ];
    let totalChars = outLines[0].length;
    for (const sk of skeletons) {
      const blockLines = [`\n[${sk.relPath}] (${sk.lines} lines)`];
      if (includeDeps && sk.deps.length > 0) {
        blockLines.push(`  deps: ${sk.deps.join(', ')}`);
      }
      for (const s of sk.symbols) {
        blockLines.push(`  ${s}`);
      }
      const block = blockLines.join('\n');
      if (totalChars + block.length > MAX_MAP_CHARS) {
        outLines.push(
          `\n... [repo_map output reached ${MAX_MAP_CHARS} chars cap; narrow paths[] for deeper detail]`,
        );
        break;
      }
      outLines.push(block);
      totalChars += block.length;
    }

    const llmContent = outLines.join('\n');
    return {
      llmContent,
      returnDisplay: `Mapped ${skeletons.length} files (${totalChars} chars)`,
    };
  }
}

const REPO_MAP_DESCRIPTION =
  "Generates an instant structural Repo Map + Class/Function/Interface/Dependency Skeleton across directories or files (C/C++, Lua, TypeScript/JS, Python, Rust, Go, YAML, GN). Strips function bodies so you get a God's-Eye View of the entire architecture, symbol list, and #include/require/import topology in ONE call—eliminating blind grep loops.";

const REPO_MAP_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    paths: {
      type: 'array',
      description:
        'Directories or files to map (relative to workspace root or absolute). Defaults to ["."].',
      items: { type: 'string' },
    },
    max_depth: {
      type: 'integer',
      description: 'Maximum directory traversal depth (default 5).',
    },
    max_files: {
      type: 'integer',
      description: 'Maximum number of files to inspect (default 1000, max 5000).',
    },
    include_symbols: {
      type: 'boolean',
      description:
        'Extract class/struct/enum/function/YAML top-level symbols (default true).',
    },
    include_deps: {
      type: 'boolean',
      description:
        'Extract #include / require / import dependency edges (default true).',
    },
    extensions: {
      type: 'array',
      description:
        'Optional file extensions filter (e.g. [".h", ".cpp", ".lua", ".yaml"]).',
      items: { type: 'string' },
    },
  },
};

export class RepoMapTool extends BaseDeclarativeTool<
  RepoMapParams,
  ToolResult
> {
  static readonly Name = REPO_MAP_TOOL_NAME;

  constructor(
    private readonly config: Config,
    messageBus: MessageBus,
  ) {
    super(
      RepoMapTool.Name,
      REPO_MAP_DISPLAY_NAME,
      REPO_MAP_DESCRIPTION,
      Kind.Read,
      REPO_MAP_SCHEMA,
      messageBus,
      true,
      false,
    );
  }

  protected createInvocation(
    params: RepoMapParams,
    messageBus: MessageBus,
    _toolName?: string,
    _toolDisplayName?: string,
  ): ToolInvocation<RepoMapParams, ToolResult> {
    return new RepoMapToolInvocation(
      this.config,
      params,
      messageBus,
      _toolName,
      _toolDisplayName,
    );
  }
}
