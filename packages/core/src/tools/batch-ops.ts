/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import type { MessageBus } from '../confirmation-bus/message-bus.js';
import type { Config } from '../config/config.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  type ToolInvocation,
  type ToolLocation,
  type ToolResult,
  type ExecuteOptions,
} from './tools.js';
import { resolveDefensiveToolPath, resolveToRealPath } from '../utils/paths.js';
import { resolveActiveWorkspaceDir } from '../utils/pathCorrector.js';
import { processSingleFileContent } from '../utils/fileUtils.js';
import { getErrorMessage } from '../utils/errors.js';
import { filterCommandOutputForContext } from '../utils/contextDensityFilter.js';
import { BATCH_OPS_TOOL_NAME, BATCH_OPS_DISPLAY_NAME } from './tool-names.js';
import { ToolErrorType } from './tool-error.js';

export interface BatchReadSpec {
  file_path: string;
  start_line?: number;
  end_line?: number;
}

export interface BatchWriteSpec {
  file_path: string;
  content: string;
}

export interface BatchCommandSpec {
  command: string;
  dir_path?: string;
  continue_on_error?: boolean;
  timeout_ms?: number;
}

export interface BatchReplacementSpec {
  file_path: string;
  old_string: string;
  new_string: string;
  expected_replacements?: number;
}

export interface BatchOpsParams {
  reads?: BatchReadSpec[];
  writes?: BatchWriteSpec[];
  commands?: BatchCommandSpec[];
  replacements?: BatchReplacementSpec[];
  parallel_commands?: boolean;
}

const MAX_BATCH_CMD_OUTPUT_CHARS = 2_000_000;
const DEFAULT_CMD_TIMEOUT_MS = 300_000;

function resolveWorkspacePath(
  config: Config,
  rawPath: string,
): {
  resolved: string;
  targetDir: string;
} {
  const targetDir = resolveActiveWorkspaceDir(config, rawPath);
  const sanitized = resolveDefensiveToolPath(rawPath, targetDir);
  const abs = path.resolve(targetDir, sanitized);
  try {
    return { resolved: resolveToRealPath(abs), targetDir };
  } catch {
    return { resolved: abs, targetDir };
  }
}

async function runSingleShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}> {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const shellExe = isWin ? 'powershell.exe' : 'bash';
    const shellArgs = isWin
      ? ['-NoProfile', '-NonInteractive', '-Command', command]
      : ['-c', command];

    const child = spawn(shellExe, shellArgs, {
      cwd,
      env: process.env,
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve({ exitCode, stdout, stderr, timedOut });
    };

    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      finish(-1);
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      // Guarantee timed-out subprocesses (especially on Windows/WSL) never hang forever
      setTimeout(() => {
        if (!settled) {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          finish(-1);
        }
      }, 3000).unref();
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_BATCH_CMD_OUTPUT_CHARS) {
        stdout += chunk.toString('utf8');
        if (stdout.length > MAX_BATCH_CMD_OUTPUT_CHARS) {
          stdout =
            stdout.slice(0, MAX_BATCH_CMD_OUTPUT_CHARS) +
            `\n... [stdout truncated at ${Math.round(MAX_BATCH_CMD_OUTPUT_CHARS / 1000)}KB]`;
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_BATCH_CMD_OUTPUT_CHARS) {
        stderr += chunk.toString('utf8');
        if (stderr.length > MAX_BATCH_CMD_OUTPUT_CHARS) {
          stderr =
            stderr.slice(0, MAX_BATCH_CMD_OUTPUT_CHARS) +
            `\n... [stderr truncated at ${Math.round(MAX_BATCH_CMD_OUTPUT_CHARS / 1000)}KB]`;
        }
      }
    });

    child.on('error', (err) => {
      stderr += `\nSpawn error: ${getErrorMessage(err)}`;
      finish(1);
    });

    child.on('close', (code) => {
      finish(code);
    });
  });
}

class BatchOpsToolInvocation extends BaseToolInvocation<
  BatchOpsParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: BatchOpsParams,
    messageBus: MessageBus,
    _toolName?: string,
    _toolDisplayName?: string,
  ) {
    super(params, messageBus, _toolName, _toolDisplayName);
  }

  getDescription(): string {
    const r = this.params.reads?.length ?? 0;
    const w = this.params.writes?.length ?? 0;
    const c = this.params.commands?.length ?? 0;
    const e = this.params.replacements?.length ?? 0;
    return `batch_ops(reads=${r}, writes=${w}, replacements=${e}, commands=${c})`;
  }

  override toolLocations(): ToolLocation[] {
    const locs: ToolLocation[] = [];
    for (const r of this.params.reads ?? []) {
      const { resolved } = resolveWorkspacePath(this.config, r.file_path);
      locs.push({ path: resolved, line: r.start_line });
    }
    for (const w of this.params.writes ?? []) {
      const { resolved } = resolveWorkspacePath(this.config, w.file_path);
      locs.push({ path: resolved });
    }
    for (const edit of this.params.replacements ?? []) {
      locs.push({
        path: resolveWorkspacePath(this.config, edit.file_path).resolved,
      });
    }
    return locs;
  }

  async execute(options: ExecuteOptions): Promise<ToolResult> {
    const sections: string[] = [];
    const reads = this.params.reads ?? [];
    const writes = this.params.writes ?? [];
    const commands = this.params.commands ?? [];
    let errorCount = 0;
    const result = (): ToolResult => ({
      llmContent:
        sections.join('\n\n') || 'batch_ops completed with no operations.',
      returnDisplay: `${this.getDescription()} -> ${errorCount === 0 ? 'OK' : `${errorCount} error(s)`}`,
      ...(errorCount
        ? {
            error: {
              type: ToolErrorType.EXECUTION_FAILED,
              message: `batch_ops encountered ${errorCount} error(s). Inspect the preserved operation results.`,
            },
          }
        : {}),
    });

    // 1. Concurrent reads
    if (reads.length > 0) {
      const readResults = await Promise.all(
        reads.map(async (spec) => {
          const { resolved, targetDir } = resolveWorkspacePath(
            this.config,
            spec.file_path,
          );
          const accessErr = this.config.validatePathAccess(resolved, 'read');
          if (accessErr) {
            errorCount++;
            return `=== READ ERROR: ${spec.file_path} ===\n${accessErr}`;
          }
          const res = await processSingleFileContent(
            resolved,
            targetDir,
            this.config.getFileSystemService(),
            spec.start_line,
            spec.end_line,
          );
          if (res.error) {
            errorCount++;
            return `=== READ ERROR: ${spec.file_path} ===\n${res.error}`;
          }
          const body =
            typeof res.llmContent === 'string'
              ? res.llmContent
              : JSON.stringify(res.llmContent);
          const rangeTag =
            res.isTruncated && res.linesShown
              ? ` (lines ${res.linesShown[0]}-${res.linesShown[1]} of ${res.originalLineCount})`
              : '';
          return `=== FILE: ${spec.file_path}${rangeTag} ===\n${body}`;
        }),
      );
      sections.push(readResults.join('\n\n'));
    }
    if (errorCount) {
      sections.push(
        'Batch stopped after read errors. No file mutations or commands ran.',
      );
      return result();
    }

    // 2. Writes (parallel for distinct paths, sequential if duplicate path)
    if (writes.length > 0) {
      const seenPaths = new Set<string>();
      const hasDup = writes.some((w) => {
        const { resolved } = resolveWorkspacePath(this.config, w.file_path);
        const key = resolved.toLowerCase();
        if (seenPaths.has(key)) return true;
        seenPaths.add(key);
        return false;
      });

      const doWrite = async (spec: BatchWriteSpec): Promise<string> => {
        const { resolved } = resolveWorkspacePath(this.config, spec.file_path);
        const accessErr = this.config.validatePathAccess(resolved, 'write');
        if (accessErr) {
          errorCount++;
          return `WRITE ERROR ${spec.file_path}: ${accessErr}`;
        }
        if (
          process.env['GEMINI_AUTHOR_NO_TESTS'] === '1' &&
          /(?:^|[\\/])(?:tests?|__tests__|__specs__|formal[_-]?verify)(?:[\\/]|$)|(?:\.test\.|\.spec\.|_test\.|_verify\.|(?:^|[\\/])test_[^\\/]+\.)/i.test(
            resolved,
          )
        ) {
          errorCount++;
          return `WRITE ERROR ${spec.file_path}: E_AUTHOR_TEST_FORBIDDEN: Task execution AI is strictly forbidden from authoring or modifying tests/verification files (independent clean-room Verifier AI owns all formal verification).`;
        }
        try {
          await fs.mkdir(path.dirname(resolved), { recursive: true });
          const tmp = `${resolved}.tmp.${process.pid}.${Date.now()}`;
          await fs.writeFile(tmp, spec.content, 'utf8');
          await fs.rename(tmp, resolved);
          const lines = spec.content.split('\n').length;
          return `WROTE ${spec.file_path} (${lines} lines, ${Buffer.byteLength(spec.content, 'utf8')} bytes)`;
        } catch (err) {
          errorCount++;
          return `WRITE ERROR ${spec.file_path}: ${getErrorMessage(err)}`;
        }
      };

      const writeResults = hasDup
        ? await (async () => {
            const out: string[] = [];
            for (const w of writes) out.push(await doWrite(w));
            return out;
          })()
        : await Promise.all(writes.map(doWrite));
      sections.push(
        `=== BATCH WRITES (${writes.length}) ===\n${writeResults.join('\n')}`,
      );
    }
    if (errorCount) {
      sections.push(
        'Batch stopped after write errors. Remaining replacements and commands did not run.',
      );
      return result();
    }

    // Exact replacements run in declaration order, including repeated paths.
    // Each replacement is an atomic file publication. A failed precondition
    // leaves that file unchanged and prevents a build against stale content.
    for (const edit of this.params.replacements ?? []) {
      let temporary: string | undefined;
      try {
        if (options.abortSignal.aborted)
          throw new Error('Operation cancelled.');
        const { resolved } = resolveWorkspacePath(this.config, edit.file_path);
        const accessError = this.config.validatePathAccess(resolved, 'write');
        if (accessError) throw new Error(accessError);
        if (
          process.env['GEMINI_AUTHOR_NO_TESTS'] === '1' &&
          /(?:^|[\\/])(?:tests?|__tests__|__specs__|formal[_-]?verify)(?:[\\/]|$)|(?:\.test\.|\.spec\.|_test\.|_verify\.|(?:^|[\\/])test_[^\\/]+\.)/i.test(
            resolved,
          )
        ) {
          throw new Error(
            'E_AUTHOR_TEST_FORBIDDEN: Author cannot modify test or verification files.',
          );
        }
        const original = await fs.readFile(resolved, 'utf8');
        const pieces = original.split(edit.old_string);
        const count = pieces.length - 1;
        const expected = edit.expected_replacements ?? 1;
        if (count !== expected)
          throw new Error(
            `Expected ${expected} exact occurrence(s), found ${count}. File unchanged.`,
          );
        const mode = (await fs.stat(resolved)).mode;
        temporary = `${resolved}.tmp.${process.pid}.${crypto.randomUUID()}`;
        await fs.writeFile(temporary, pieces.join(edit.new_string), {
          encoding: 'utf8',
          mode,
        });
        if ((await fs.readFile(resolved, 'utf8')) !== original)
          throw new Error(
            'File changed while preparing replacement. File unchanged by this operation.',
          );
        if (options.abortSignal.aborted)
          throw new Error('Operation cancelled.');
        await fs.rename(temporary, resolved);
        temporary = undefined;
        sections.push(
          `REPLACED ${edit.file_path} (${count} exact occurrence(s))`,
        );
      } catch (error) {
        errorCount++;
        sections.push(
          `REPLACE ERROR ${edit.file_path}: ${getErrorMessage(error)}`,
        );
        sections.push(
          'Remaining replacements and commands did not run. Earlier successful operations remain applied.',
        );
        return result();
      } finally {
        if (temporary) await fs.rm(temporary, { force: true }).catch(() => {});
      }
    }

    // 3. Shell commands (sequential pipeline by default, or concurrent when parallel_commands=true)
    if (commands.length > 0) {
      const runCmd = async (
        spec: BatchCommandSpec,
        idx: number,
      ): Promise<{ ok: boolean; text: string }> => {
        const cwd = spec.dir_path
          ? resolveWorkspacePath(this.config, spec.dir_path).resolved
          : this.config.getTargetDir();
        const t0 = Date.now();
        const res = await runSingleShellCommand(
          spec.command,
          cwd,
          spec.timeout_ms ?? DEFAULT_CMD_TIMEOUT_MS,
          options.abortSignal,
        );
        const ms = Date.now() - t0;
        const ok = res.exitCode === 0 && !res.timedOut;
        if (!ok) errorCount++;
        const parts = [
          `=== CMD [${idx + 1}/${commands.length}] (exit=${res.exitCode ?? 'null'}, ${ms}ms${res.timedOut ? ', TIMED_OUT' : ''}): ${spec.command} ===`,
        ];
        const filteredOut = filterCommandOutputForContext(
          res.stdout.trimEnd(),
          res.exitCode,
        );
        const filteredErr = filterCommandOutputForContext(
          res.stderr.trimEnd(),
          res.exitCode,
        );
        if (filteredOut) parts.push(filteredOut);
        if (filteredErr) parts.push(`[stderr]\n${filteredErr}`);
        return { ok, text: parts.join('\n') };
      };

      if (this.params.parallel_commands) {
        const results = await Promise.all(commands.map((c, i) => runCmd(c, i)));
        sections.push(results.map((r) => r.text).join('\n\n'));
      } else {
        const cmdTexts: string[] = [];
        for (let i = 0; i < commands.length; i++) {
          const r = await runCmd(commands[i], i);
          cmdTexts.push(r.text);
          if (!r.ok && !commands[i].continue_on_error) {
            if (i + 1 < commands.length) {
              cmdTexts.push(
                `[Pipeline halted at command ${i + 1}/${commands.length}; remaining ${commands.length - i - 1} command(s) skipped]`,
              );
            }
            break;
          }
        }
        sections.push(cmdTexts.join('\n\n'));
      }
    }

    return result();
  }
}

const BATCH_OPS_DESCRIPTION =
  'Composite batch tool for reads, file writes, exact surgical replacements, and build or inspection commands in one API round-trip. Execution order is reads, writes, replacements, then commands. Use replacements with old_string/new_string to combine localized edits and their build verification. A failed file operation stops later operations. Stream large source files with WRITE_FILE fences.';

const BATCH_OPS_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    reads: {
      type: 'array',
      description:
        'Files to read concurrently in parallel. Executed before writes and commands.',
      items: {
        type: 'object',
        properties: {
          file_path: {
            type: 'string',
            description:
              'Path to the file to read (absolute or workspace-relative).',
          },
          start_line: {
            type: 'integer',
            description: 'Optional 1-based starting line number.',
          },
          end_line: {
            type: 'integer',
            description: 'Optional 1-based inclusive ending line number.',
          },
        },
        required: ['file_path'],
      },
    },
    writes: {
      type: 'array',
      description:
        'Files to create or overwrite completely (parent directories created automatically). Distinct file paths are written concurrently. Executed after reads and before commands.',
      items: {
        type: 'object',
        properties: {
          file_path: {
            type: 'string',
            description: 'Path to the file to write.',
          },
          content: {
            type: 'string',
            description: 'Complete file content (never truncate or omit code).',
          },
        },
        required: ['file_path', 'content'],
      },
    },
    commands: {
      type: 'array',
      description:
        'Shell commands to execute (after reads and writes). Sequential by default (stops on first non-zero exit unless continue_on_error=true); set parallel_commands=true for independent read-only/check commands.',
      items: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: 'Shell command string to execute.',
          },
          dir_path: {
            type: 'string',
            description: 'Optional working directory for this command.',
          },
          continue_on_error: {
            type: 'boolean',
            description:
              'If true, continue subsequent commands even if this command exits non-zero.',
          },
          timeout_ms: {
            type: 'integer',
            description: 'Optional timeout in milliseconds (default 300000).',
          },
        },
        required: ['command'],
      },
    },
    replacements: {
      type: 'array',
      description:
        'Exact surgical edits applied sequentially after writes and before commands. An occurrence mismatch leaves that file unchanged and stops the remaining batch.',
      items: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Existing file to edit.' },
          old_string: {
            type: 'string',
            minLength: 1,
            description: 'Exact original text, including whitespace.',
          },
          new_string: { type: 'string', description: 'Replacement text.' },
          expected_replacements: {
            type: 'integer',
            minimum: 1,
            description: 'Required exact occurrence count, defaults to 1.',
          },
        },
        required: ['file_path', 'old_string', 'new_string'],
      },
    },
    parallel_commands: {
      type: 'boolean',
      description:
        'If true, execute all entries in commands[] concurrently via Promise.all instead of sequentially.',
    },
  },
};

export class BatchOpsTool extends BaseDeclarativeTool<
  BatchOpsParams,
  ToolResult
> {
  static readonly Name = BATCH_OPS_TOOL_NAME;

  constructor(
    private readonly config: Config,
    messageBus: MessageBus,
  ) {
    super(
      BatchOpsTool.Name,
      BATCH_OPS_DISPLAY_NAME,
      BATCH_OPS_DESCRIPTION,
      Kind.Execute,
      BATCH_OPS_SCHEMA,
      messageBus,
      true,
      false,
    );
  }

  protected override validateToolParamValues(
    params: BatchOpsParams,
  ): string | null {
    const total =
      (params.reads?.length ?? 0) +
      (params.writes?.length ?? 0) +
      (params.replacements?.length ?? 0) +
      (params.commands?.length ?? 0);
    if (total === 0) {
      return 'batch_ops requires at least one entry in reads, writes, replacements, or commands.';
    }
    if (
      process.env['GEMINI_AUTHOR_BATCH_MODE'] === '1' &&
      !params.reads?.length &&
      !params.writes?.length &&
      !params.replacements?.length &&
      params.commands?.every((spec) =>
        /^(?:Write-(?:Output|Host)|echo)\s+(?:'[^']*'|"[^"$`]*")\s*;?\s*$/i.test(
          spec.command.trim(),
        ),
      )
    ) {
      return 'Status-only shell commands do not advance an Author task. Report status as ordinary text and batch the actual implementation or verification work.';
    }
    if (
      params.replacements?.some(
        (edit) =>
          !edit.old_string.length ||
          !Number.isSafeInteger(edit.expected_replacements ?? 1) ||
          (edit.expected_replacements ?? 1) < 1,
      )
    )
      return 'Every replacement needs nonempty old_string and a positive integer expected_replacements.';
    return null;
  }

  protected createInvocation(
    params: BatchOpsParams,
    messageBus: MessageBus,
    _toolName?: string,
    _toolDisplayName?: string,
  ): ToolInvocation<BatchOpsParams, ToolResult> {
    return new BatchOpsToolInvocation(
      this.config,
      params,
      messageBus,
      _toolName,
      _toolDisplayName,
    );
  }
}
