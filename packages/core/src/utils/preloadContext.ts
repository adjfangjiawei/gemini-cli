/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Config } from '../config/config.js';
import {
  REPO_MAP_TOOL_NAME,
  READ_CONTEXT_BUNDLE_TOOL_NAME,
  CODE_LOGIC_IR_TOOL_NAME,
} from '../tools/tool-names.js';
import { debugLogger } from './debugLogger.js';

function parseList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function stringifyLlmContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (
          item &&
          typeof item === 'object' &&
          'text' in item &&
          typeof (item as { text?: unknown }).text === 'string'
        ) {
          return (item as { text: string }).text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (
    content &&
    typeof content === 'object' &&
    'text' in content &&
    typeof (content as { text?: unknown }).text === 'string'
  ) {
    return (content as { text: string }).text;
  }
  return '';
}

/**
 * Locally executes `repo_map` and/or `read_context_bundle` before Turn 1
 * when `GEMINI_PRELOAD_REPO_MAP` or `GEMINI_PRELOAD_PATHS` is configured.
 * This eliminates short discovery API turns and immediately feeds massive
 * structured context (100K-600K+ tokens) into Turn 1.
 */
export async function buildPreloadedContext(
  config: Config,
  abortSignal: AbortSignal,
): Promise<string | null> {
  const repoMapDirs = parseList(process.env['GEMINI_PRELOAD_REPO_MAP']);
  const logicIrPaths = parseList(process.env['GEMINI_PRELOAD_LOGIC_IR_PATHS']);
  const preloadPaths = parseList(process.env['GEMINI_PRELOAD_PATHS']);

  if (
    repoMapDirs.length === 0 &&
    logicIrPaths.length === 0 &&
    preloadPaths.length === 0
  ) {
    return null;
  }

  const registry = config.getToolRegistry();
  const sections: string[] = [];

  if (repoMapDirs.length > 0) {
    const repoMapTool = registry.getTool(REPO_MAP_TOOL_NAME);
    if (repoMapTool) {
      try {
        const inv = repoMapTool.build({
          paths: repoMapDirs,
          include_deps: true,
          max_files: Number(process.env['GEMINI_PRELOAD_MAX_FILES'] || '2500'),
        });
        const res = await inv.execute({ abortSignal });
        const text = stringifyLlmContent(res.llmContent);
        if (text) {
          sections.push(`=== PRELOADED REPO SKELETON ===\n${text}`);
        }
      } catch (e) {
        debugLogger.warn('[PreloadContext] repo_map failed:', e);
      }
    }
  }

  if (logicIrPaths.length > 0) {
    const logicIrTool = registry.getTool(CODE_LOGIC_IR_TOOL_NAME);
    if (logicIrTool) {
      const paths: string[] = [];
      const globs: string[] = [];
      for (const p of logicIrPaths) {
        if (p.includes('*') || p.includes('?') || p.includes('{')) {
          globs.push(p);
        } else {
          paths.push(p);
        }
      }
      const maxTotalBytes = Number(
        process.env['GEMINI_PRELOAD_LOGIC_IR_MAX_BYTES'] || '2000000',
      );
      const maxFiles = Number(process.env['GEMINI_PRELOAD_MAX_FILES'] || '2500');
      try {
        const inv = logicIrTool.build({
          paths: paths.length > 0 ? paths : undefined,
          globs: globs.length > 0 ? globs : undefined,
          detail: 'compact',
          fold_sibling_manifests: true,
          max_files: maxFiles,
          max_total_bytes: maxTotalBytes,
        });
        const res = await inv.execute({ abortSignal });
        const text = stringifyLlmContent(res.llmContent);
        if (text) {
          sections.push(`=== PRELOADED FORMALIZED LOGIC IR (ANALYSIS CONTEXT) ===\n${text}`);
        }
      } catch (e) {
        debugLogger.warn('[PreloadContext] code_logic_ir failed:', e);
      }
    }
  }

  if (preloadPaths.length > 0) {
    const bundleTool = registry.getTool(READ_CONTEXT_BUNDLE_TOOL_NAME);
    if (bundleTool) {
      const entryFiles: string[] = [];
      const globs: string[] = [];
      for (const p of preloadPaths) {
        if (p.includes('*') || p.includes('?') || p.includes('{')) {
          globs.push(p);
        } else {
          entryFiles.push(p);
        }
      }
      const maxTotalBytes = Number(
        process.env['GEMINI_PRELOAD_MAX_BYTES'] || '4000000',
      );
      const maxFiles = Number(process.env['GEMINI_PRELOAD_MAX_FILES'] || '1000');
      const followDepsDepth = Number(
        process.env['GEMINI_PRELOAD_DEPS_DEPTH'] || '1',
      );
      try {
        const inv = bundleTool.build({
          entry_files: entryFiles.length > 0 ? entryFiles : undefined,
          globs: globs.length > 0 ? globs : undefined,
          follow_deps_depth: followDepsDepth,
          max_files: maxFiles,
          max_total_bytes: maxTotalBytes,
        });
        const res = await inv.execute({ abortSignal });
        const text = stringifyLlmContent(res.llmContent);
        if (text) {
          sections.push(`=== PRELOADED FULL FILES BUNDLE ===\n${text}`);
        }
      } catch (e) {
        debugLogger.warn('[PreloadContext] read_context_bundle failed:', e);
      }
    }
  }

  if (sections.length === 0) {
    return null;
  }

  const combined = `<preloaded_context>\nThe following repository skeleton and full primary source files were preloaded locally before Turn 1. Do NOT waste a turn re-reading these files—use them directly for deep thinking and full-scale generation.\n\n${sections.join('\n\n')}\n</preloaded_context>`;
  if (process.env['GEMINI_BENCHMARK_TRACE_FILE']?.trim()) {
    const bytes = Buffer.byteLength(combined, 'utf8');
    process.stderr.write(
      `[PreloadContext] Injected ${sections.length} section(s), ${(bytes / 1024).toFixed(1)} KB (~${Math.round(bytes / 3.5).toLocaleString()} est. tokens)\n`,
    );
  }
  return combined;
}
