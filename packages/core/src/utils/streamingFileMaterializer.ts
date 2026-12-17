/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';

/**
 * Native Streaming Fenced File Materializer.
 *
 * Solves Gemini SSE's server-side JSON `functionCall` buffering stall:
 *   - Packing 15-40 large source files into a single `batch_ops({ writes: [...] })`
 *     JSON `functionCall` forces the API server to buffer the entire 300KB+ JSON
 *     silently for 250-500s, causing gateway ~500s timeouts.
 *   - Streaming plain-text `<<<WRITE_FILE: rel/path >>> ... <<<END_WRITE_FILE: rel/path >>>`
 *     blocks streams token-by-token over SSE continuously (proven 800s+ / 90K+ tokens,
 *     0 stalls!) and seamlessly supports automatic `MAX_TOKENS` continuation.
 *
 * Physically enforces:
 *   1. Strict workspace root path confinement (blocks `..` traversal).
 *   2. `GEMINI_AUTHOR_NO_TESTS=1` (Author AI cannot bypass no-tests guard via text fences).
 */

const FORBIDDEN_AUTHOR_TEST_PATH_RE =
  /(?:^|[/\\])(?:tests?|__tests__|specs?|formal[-_]?verify)(?:[/\\]|$)|(?:^|[/\\])test_[^/\\]+$|\.(?:test|spec)\.[^/\\]+$|_test\.[^/\\]+$/i;

const WRITE_BLOCK_RE =
  /<<<WRITE_FILE:\s*([^\n>]+?)\s*>>>\r?\n([\s\S]*?)\r?\n<<<END_WRITE_FILE:\s*\1\s*>>>/g;

export interface MaterializedFileInfo {
  relPath: string;
  absPath: string;
  lines: number;
  bytes: number;
}

export interface StreamingMaterializeResult {
  written: MaterializedFileInfo[];
  rejected: Array<{ relPath: string; reason: string }>;
  hasUnclosedBlock: boolean;
  unclosedPath?: string;
}

export function materializeStreamingWriteBlocks(
  text: string,
  rootDir: string,
): StreamingMaterializeResult {
  const written: MaterializedFileInfo[] = [];
  const rejected: Array<{ relPath: string; reason: string }> = [];

  if (!text || !text.includes('<<<WRITE_FILE:')) {
    return { written, rejected, hasUnclosedBlock: false };
  }

  const absRoot = path.resolve(rootDir);
  const noTests = process.env['GEMINI_AUTHOR_NO_TESTS'] === '1';

  WRITE_BLOCK_RE.lastIndex = 0;
  let lastEndIndex = 0;
  let m: RegExpExecArray | null;

  while ((m = WRITE_BLOCK_RE.exec(text)) !== null) {
    lastEndIndex = WRITE_BLOCK_RE.lastIndex;
    const rawRel = m[1].trim().replaceAll('\\', '/').replace(/^\.\//, '');
    const body = m[2];

    if (!rawRel || rawRel.startsWith('/') || /^[A-Za-z]:/.test(rawRel)) {
      rejected.push({
        relPath: rawRel,
        reason: 'E_PATH_ABSOLUTE_FORBIDDEN: path must be workspace-relative',
      });
      continue;
    }

    const absTarget = path.resolve(absRoot, rawRel);
    if (
      absTarget !== absRoot &&
      !absTarget.startsWith(absRoot + path.sep)
    ) {
      rejected.push({
        relPath: rawRel,
        reason: 'E_PATH_ESCAPE_FORBIDDEN: path escapes workspace root',
      });
      continue;
    }

    if (noTests && FORBIDDEN_AUTHOR_TEST_PATH_RE.test(rawRel)) {
      rejected.push({
        relPath: rawRel,
        reason:
          'E_AUTHOR_TEST_FORBIDDEN: Author AI is physically forbidden from writing test/spec/verify files',
      });
      continue;
    }

    fs.mkdirSync(path.dirname(absTarget), { recursive: true });
    const content = body.endsWith('\n') ? body : `${body}\n`;
    fs.writeFileSync(absTarget, content, 'utf8');
    written.push({
      relPath: rawRel,
      absPath: absTarget,
      lines: content.split(/\r?\n/).length - 1,
      bytes: Buffer.byteLength(content, 'utf8'),
    });
  }

  // Detect truncated/unclosed trailing <<<WRITE_FILE: ... >>> block (e.g. MAX_TOKENS cut-off)
  const tail = text.slice(lastEndIndex);
  const unclosedMatch = tail.match(/<<<WRITE_FILE:\s*([^\n>]+?)\s*>>>/);

  return {
    written,
    rejected,
    hasUnclosedBlock: Boolean(unclosedMatch),
    unclosedPath: unclosedMatch ? unclosedMatch[1].trim() : undefined,
  };
}
