/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { BatchOpsTool } from './batch-ops.js';
import { createMockMessageBus } from '../test-utils/mock-message-bus.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import { ToolErrorType } from './tool-error.js';

describe('batch operations and exact replacements', () => {
  let root: string;
  let tool: BatchOpsTool;
  let validatePathAccess: ReturnType<typeof vi.fn>;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'batch-ops-'));
    validatePathAccess = vi.fn().mockReturnValue(null);
    const config = {
      getTargetDir: () => root,
      getIdeMode: () => false,
      validatePathAccess,
      getFileSystemService: () => new StandardFileSystemService(),
    } as unknown as Config;
    tool = new BatchOpsTool(config, createMockMessageBus());
    vi.stubEnv('GEMINI_AUTHOR_NO_TESTS', '');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });
  const signal = () => new AbortController().signal;

  it('applies ordered exact edits to the same file and then builds or inspects it in one call', async () => {
    const file = path.join(root, 'source.txt');
    await fs.writeFile(file, 'before\n');
    const command =
      process.platform === 'win32'
        ? 'Get-Content -LiteralPath source.txt'
        : 'cat source.txt';
    const result = await tool.buildAndExecute(
      {
        replacements: [
          { file_path: file, old_string: 'before', new_string: 'middle' },
          { file_path: file, old_string: 'middle', new_string: 'after' },
        ],
        commands: [{ command }],
      },
      signal(),
    );
    expect(result.error).toBeUndefined();
    expect(await fs.readFile(file, 'utf8')).toBe('after\n');
    expect(result.llmContent).toContain('REPLACED');
    expect(result.llmContent).toContain('(exit=0,');
    expect(result.llmContent).toContain('after');
    expect(
      (await fs.readdir(root)).filter((name) => name.includes('.tmp.')),
    ).toEqual([]);
  });

  it('leaves a mismatched file unchanged and skips following edits and commands', async () => {
    const file = path.join(root, 'source.txt');
    await fs.writeFile(file, 'same same');
    const result = await tool.buildAndExecute(
      {
        replacements: [
          { file_path: file, old_string: 'same', new_string: 'changed' },
          {
            file_path: file,
            old_string: 'same same',
            new_string: 'should not run',
          },
        ],
        commands: [{ command: 'must-not-execute-this-command' }],
      },
      signal(),
    );
    expect(result.error?.type).toBe(ToolErrorType.EXECUTION_FAILED);
    expect(result.llmContent).toContain(
      'Expected 1 exact occurrence(s), found 2',
    );
    expect(result.llmContent).not.toContain('=== CMD');
    expect(await fs.readFile(file, 'utf8')).toBe('same same');
  });

  it('supports an explicit occurrence count and preserves a UTF-8 BOM and CRLF', async () => {
    const file = path.join(root, 'source.txt');
    await fs.writeFile(file, '\uFEFFvalue\r\nvalue\r\n');
    const result = await tool.buildAndExecute(
      {
        replacements: [
          {
            file_path: file,
            old_string: 'value',
            new_string: 'new',
            expected_replacements: 2,
          },
        ],
      },
      signal(),
    );
    expect(result.error).toBeUndefined();
    expect(await fs.readFile(file, 'utf8')).toBe('\uFEFFnew\r\nnew\r\n');
  });

  it('preserves author test-file restrictions for batched replacements', async () => {
    vi.stubEnv('GEMINI_AUTHOR_NO_TESTS', '1');
    const file = path.join(root, 'component.test.ts');
    await fs.writeFile(file, 'original');
    const result = await tool.buildAndExecute(
      {
        replacements: [
          { file_path: file, old_string: 'original', new_string: 'changed' },
        ],
      },
      signal(),
    );
    expect(result.llmContent).toContain('E_AUTHOR_TEST_FORBIDDEN');
    expect(await fs.readFile(file, 'utf8')).toBe('original');
  });

  it('validates replacement counts and does not turn a denied file into an allowed batch edit', async () => {
    expect(() =>
      tool.build({
        replacements: [
          { file_path: 'source.txt', old_string: '', new_string: 'new' },
        ],
      }),
    ).toThrow();
    expect(() =>
      tool.build({
        replacements: [
          {
            file_path: 'source.txt',
            old_string: 'old',
            new_string: 'new',
            expected_replacements: 0,
          },
        ],
      }),
    ).toThrow();
    validatePathAccess.mockReturnValue('Path access denied.');
    const result = await tool.buildAndExecute(
      {
        replacements: [
          { file_path: 'source.txt', old_string: 'old', new_string: 'new' },
        ],
      },
      signal(),
    );
    expect(result.error).toBeDefined();
    expect(result.llmContent).toContain('Path access denied.');
  });

  it('reports read errors as tool errors and prevents subsequent writes', async () => {
    const result = await tool.buildAndExecute(
      {
        reads: [{ file_path: 'missing.txt' }],
        writes: [{ file_path: 'should-not-exist.txt', content: 'bad' }],
      },
      signal(),
    );
    expect(result.error).toBeDefined();
    await expect(
      fs.stat(path.join(root, 'should-not-exist.txt')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('rejects an isolated status-printing command in Author batch mode', () => {
    vi.stubEnv('GEMINI_AUTHOR_BATCH_MODE', '1');
    expect(() =>
      tool.build({
        commands: [{ command: "Write-Output 'Streaming implementation now'" }],
      }),
    ).toThrow('Status-only');
    expect(() =>
      tool.build({ commands: [{ command: "echo 'starting'" }] }),
    ).toThrow('Status-only');
    expect(() =>
      tool.build({ commands: [{ command: 'cmake --build build' }] }),
    ).not.toThrow();
  });
});
