/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';

/**
 * Native Real-Time Streaming Fenced File Materializer.
 *
 * Solves TWO critical Gemini SSE failure modes for massive multi-file codegen:
 *   1. Server-side JSON `functionCall` buffering stalls (~500s gateway timeout when
 *      stuffing 15-40 large files into a single `batch_ops.writes` JSON object).
 *   2. Mid-stream transient `502 INTERNAL` drops: by flushing EACH completed
 *      `<<<WRITE_FILE: rel/path >>> ... <<<END_WRITE_FILE: rel/path >>>` block to
 *      disk the INSTANT its closing fence arrives during SSE streaming, every
 *      completed file is already safely persisted on disk before any network drop,
 *      allowing seamless recovery from the exact unclosed file!
 *
 * Physically enforces:
 *   - Strict workspace root path confinement (blocks `..` traversal & absolute paths).
 *   - `GEMINI_AUTHOR_NO_TESTS=1` (Author AI cannot bypass no-tests guard via text fences).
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

function writeValidatedBlock(
  rawRelInput: string,
  body: string,
  absRoot: string,
  noTests: boolean,
): { written?: MaterializedFileInfo; rejected?: { relPath: string; reason: string } } {
  const rawRel = rawRelInput.trim().replaceAll('\\', '/').replace(/^\.\//, '');

  if (!rawRel || rawRel.startsWith('/') || /^[A-Za-z]:/.test(rawRel)) {
    return {
      rejected: {
        relPath: rawRel,
        reason: 'E_PATH_ABSOLUTE_FORBIDDEN: path must be workspace-relative',
      },
    };
  }

  const absTarget = path.resolve(absRoot, rawRel);
  if (absTarget !== absRoot && !absTarget.startsWith(absRoot + path.sep)) {
    return {
      rejected: {
        relPath: rawRel,
        reason: 'E_PATH_ESCAPE_FORBIDDEN: path escapes workspace root',
      },
    };
  }

  if (noTests && FORBIDDEN_AUTHOR_TEST_PATH_RE.test(rawRel)) {
    return {
      rejected: {
        relPath: rawRel,
        reason:
          'E_AUTHOR_TEST_FORBIDDEN: Author AI is physically forbidden from writing test/spec/verify files',
      },
    };
  }

  fs.mkdirSync(path.dirname(absTarget), { recursive: true });
  const content = body.endsWith('\n') ? body : `${body}\n`;
  fs.writeFileSync(absTarget, content, 'utf8');
  return {
    written: {
      relPath: rawRel,
      absPath: absTarget,
      lines: content.split(/\r?\n/).length - 1,
      bytes: Buffer.byteLength(content, 'utf8'),
    },
  };
}

/**
 * Incremental real-time materializer fed chunks directly inside the SSE stream loop.
 * Writes each completed `<<<WRITE_FILE>>>` block to disk immediately on closing fence!
 */
export class StreamingIncrementalMaterializer {
  private readonly absRoot: string;
  private buffer = '';
  private readonly writtenList: MaterializedFileInfo[] = [];
  private readonly rejectedList: Array<{ relPath: string; reason: string }> = [];

  constructor(rootDir: string) {
    this.absRoot = path.resolve(rootDir);
  }

  feed(chunk: string): MaterializedFileInfo[] {
    if (!chunk) return [];
    this.buffer += chunk;
    if (!this.buffer.includes('<<<END_WRITE_FILE:')) {
      return [];
    }

    const noTests = process.env['GEMINI_AUTHOR_NO_TESTS'] === '1';
    const newlyWritten: MaterializedFileInfo[] = [];
    WRITE_BLOCK_RE.lastIndex = 0;
    let lastEnd = 0;
    let m: RegExpExecArray | null;

    while ((m = WRITE_BLOCK_RE.exec(this.buffer)) !== null) {
      lastEnd = WRITE_BLOCK_RE.lastIndex;
      const res = writeValidatedBlock(m[1], m[2], this.absRoot, noTests);
      if (res.written) {
        this.writtenList.push(res.written);
        newlyWritten.push(res.written);
      } else if (res.rejected) {
        this.rejectedList.push(res.rejected);
      }
    }

    if (lastEnd > 0) {
      this.buffer = this.buffer.slice(lastEnd);
    }
    return newlyWritten;
  }

  finalize(): StreamingMaterializeResult {
    // One final sweep in case the closing fence had no trailing newline
    this.feed('\n');
    const unclosedMatch = this.buffer.match(/<<<WRITE_FILE:\s*([^\n>]+?)\s*>>>/);
    return {
      written: [...this.writtenList],
      rejected: [...this.rejectedList],
      hasUnclosedBlock: Boolean(unclosedMatch),
      unclosedPath: unclosedMatch ? unclosedMatch[1].trim() : undefined,
    };
  }
}

export function materializeStreamingWriteBlocks(
  text: string,
  rootDir: string,
): StreamingMaterializeResult {
  const mat = new StreamingIncrementalMaterializer(rootDir);
  mat.feed(text);
  return mat.finalize();
}
