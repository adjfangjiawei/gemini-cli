/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { glob } from 'glob';
import { ThinkingLevel, type Content, type Part } from '@google/genai';
import {
  LlmRole,
  kvPutBatch,
  resetKvSyncWatermark,
  getProviderReplay,
  type Config,
  type ResumedSessionData,
} from '@google/gemini-cli-core';
import {
  savePipelineState,
  withPipelineLock,
  type Milestone,
  type PipelineCheckpointState,
} from './pipelineRecords.js';
export {
  getLatestPipelineStatePath,
  loadLatestPipelineState,
  type PipelineCheckpointState,
  type Milestone,
} from './pipelineRecords.js';
import type { LoadedSettings } from './config/settings.js';
import { runNonInteractive } from './nonInteractiveCli.js';
import { buildCleanRoomContinuation } from './cleanRoomContinuation.js';
import {
  loadInterruptedAuthorRequest,
  type InterruptedAuthorRequest,
} from './authorRequestRecovery.js';
import { isRecord } from './utils/settingsUtils.js';

/**
 * Fully Autonomous, Interactive-Steerable & Resumable 5-Stage Clean-Room Orchestrator
 * embedded directly in `gemini-cli`.
 *
 * Capabilities:
 *   - Stage 0: Auto incremental Dense Logic IR compilation (`.gemini/dense-nl-cache/`).
 *   - Stage 1: Clean-Room Formal Specification & Multi-Milestone Contract (ZERO code).
 *   - Stage 2: Autonomous Multi-Milestone Author AI (`GEMINI_AUTHOR_NO_TESTS=1`,
 *              Deep-Think Blueprint, Parallel Long Calls, KV Virtual Memory Engine).
 *   - Stage 3: Clean-Room Adversarial BEFORE/AFTER Diff Review + bounded Auto-Fix.
 *   - Stage 4: Clean-Room Compressed Formal Verification IR (auto-probed CLI/env facts).
 *   - Stage 5: Clean-Room Materialize (auto MAX_TOKENS continuation) + Live Execution.
 *   - Interactive Live Steering:
 *       * `Enter` while running -> pushes correction to Steering Queue (injected cleanly
 *         at the next milestone/stage boundary without breaking the current call).
 *       * `Alt+M` while running -> IMMEDIATELY aborts current in-flight call/stage and
 *         re-steers the active stage with the user's correction right away!
 *   - Full Checkpointing & `/resume` Support:
 *       * Persists `<workspace>/.gemini/pipeline/latest-state.json` after every stage
 *         and milestone so you can close the terminal at any time and resume later via
 *         `gemini --resume-pipeline` or `/resume pipeline` in interactive TUI!
 */

const SOURCE_EXTS = new Set([
  '.h',
  '.hpp',
  '.hh',
  '.hxx',
  '.c',
  '.cc',
  '.cpp',
  '.cxx',
  '.ixx',
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.py',
  '.rs',
  '.go',
  '.lua',
  '.yaml',
  '.yml',
  '.cmake',
  '.toml',
  '.json',
  '.sh',
]);

const IGNORE_GLOBS = [
  '**/node_modules/**',
  '**/.git/**',
  '**/.gemini/**',
  '**/build/**',
  '**/out/**',
  '**/dist/**',
  '**/target/**',
  '**/__pycache__/**',
  '**/formal-verify/**',
];

const ENGINEERING_INTENT_RE =
  /(开发|实现|构建|编写|重构|原子化|设计并实现|搭建|打造|从零|工程|项目|系统|引擎|数据库|编译器|服务器|框架|库|implement|develop|build|create|architect|refactor|atomize|rewrite|port)/i;

const PURE_QA_PREFIX_RE =
  /^(what|who|why|how|when|where|explain|summarize|translate|什么是|解释|总结|翻译|请问|帮我看看)/i;

export class ImmediateSteerInterrupt extends Error {
  constructor(readonly steerMessage: string) {
    super(`Immediate steer interrupt: ${steerMessage}`);
    this.name = 'ImmediateSteerInterrupt';
  }
}

export class AutonomousSteerController {
  private queued: string[] = [];
  private immediateMsg: string | null = null;
  private activeAbort: AbortController | null = null;
  private userCancelled = false;
  isRunning = false;
  onEvent?: (
    kind: 'info' | 'stage' | 'steer' | 'error' | 'done',
    msg: string,
  ) => void;

  enqueue(message: string): void {
    const t = message.trim();
    if (!t) return;
    this.queued.push(t);
    this.emit('steer', `[排队中 #${this.queued.length}] ${t}`);
  }

  getQueuedCount(): number {
    return this.queued.length;
  }

  drainQueued(): string[] {
    if (this.queued.length === 0) return [];
    const copy = [...this.queued];
    this.queued = [];
    return copy;
  }

  triggerImmediate(message: string): void {
    const t = message.trim();
    if (!t) return;
    this.immediateMsg = t;
    this.emit('steer', `[⚡ Alt+M 立即纠偏] ${t}`);
    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      this.activeAbort.abort(new ImmediateSteerInterrupt(t));
    }
  }

  consumeImmediate(): string | null {
    const msg = this.immediateMsg;
    this.immediateMsg = null;
    return msg;
  }

  cancelAll(): void {
    this.userCancelled = true;
    if (this.activeAbort && !this.activeAbort.signal.aborted) {
      this.activeAbort.abort(new Error('User cancelled autonomous pipeline'));
    }
  }

  isUserCancelled(): boolean {
    return this.userCancelled;
  }

  createStepAbortController(): AbortController {
    this.activeAbort = new AbortController();
    return this.activeAbort;
  }

  emit(kind: 'info' | 'stage' | 'steer' | 'error' | 'done', msg: string): void {
    if (this.onEvent) {
      this.onEvent(kind, msg);
    } else {
      process.stderr.write(`${msg}\n`);
    }
  }
}

export function shouldUseAutonomousPipeline(
  input: string,
  explicitAutonomous: boolean,
  explicitSimple: boolean,
): boolean {
  if (explicitSimple || process.env['GEMINI_SIMPLE_MODE'] === '1') {
    return false;
  }
  if (explicitAutonomous || process.env['GEMINI_AUTONOMOUS_PIPELINE'] === '1') {
    return true;
  }
  if (process.env['GEMINI_AUTONOMOUS_PIPELINE'] === '0') {
    return false;
  }
  const trimmed = input.trim();
  if (trimmed.length < 40) return false;
  if (PURE_QA_PREFIX_RE.test(trimmed) && trimmed.length < 180) return false;
  return ENGINEERING_INTENT_RE.test(trimmed) && trimmed.length >= 60;
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

interface CleanRoomResult {
  text: string;
  thought: string;
  modelParts: Part[];
  /**
   * Exact append-only user/model turns actually executed and cached by the server
   * during this call (including any mid-stream continuation turns, with each
   * thoughtSignature strictly bound to the exact model turn that produced it).
   * Callers maintaining multi-turn KV-cached sessions MUST append `...committedTurns`
   * instead of synthesizing a collapsed single turn, or Gemini's implicit KV cache
   * prefix and thoughtSignature chain will break on the next turn.
   */
  committedTurns: Content[];
  durationMs: number;
  finishReason: string | null;
  promptTokens: number;
  cachedTokens: number;
  candidatesTokens: number;
}

function toThinkingLevelEnum(level: string): ThinkingLevel {
  const norm = level.trim().toUpperCase();
  if (norm === 'LOW') return ThinkingLevel.LOW;
  return ThinkingLevel.HIGH;
}

async function cleanRoomStreamCall(opts: {
  config: Config;
  stageName: string;
  model: string;
  thinkingLevel: string;
  systemPrompt: string;
  userPrompt: string;
  priorTurns?: Content[];
  outDir: string;
  traceFile: string;
  steer?: AutonomousSteerController;
  maxContinuations?: number;
  readablePath?: string;
}): Promise<CleanRoomResult> {
  const contentGenerator = opts.config.getContentGenerator();
  const maxCont = opts.maxContinuations ?? 3;
  const effectiveThinking =
    contentGenerator.getRequestMetadata?.({ model: opts.model, contents: [] })
      .thinkingLevel ?? opts.thinkingLevel;

  let fullText = '';
  let fullThought = '';
  let lastThoughtSig: string | undefined;
  let totalDurationMs = 0;
  let lastPromptTokens = 0;
  let lastCachedTokens = 0;
  let totalCandidatesTokens = 0;
  let finishReason: string | null = null;
  let contTurns: Content[] = [];
  let committedTurns: Content[] = [];

  for (let attempt = 0; attempt <= maxCont; attempt++) {
    const isCont = attempt > 0;
    const subStage = isCont
      ? `${opts.stageName}-cont${attempt}`
      : opts.stageName;
    const activeThinking = effectiveThinking;
    const t0 = Date.now();
    const ac = opts.steer
      ? opts.steer.createStepAbortController()
      : new AbortController();

    const prefixTurns: Content[] = opts.priorTurns ?? [];
    const sentSuffixTurns: Content[] = isCont
      ? buildCleanRoomContinuation({
          userPrompt: opts.userPrompt,
          committedTurns: contTurns,
          text: fullText,
          thought: fullThought,
          finishReason,
        })
      : [{ role: 'user', parts: [{ text: opts.userPrompt }] }];
    const contents: Content[] = [...prefixTurns, ...sentSuffixTurns];

    const reqKB = (
      Buffer.byteLength(
        JSON.stringify({ systemInstruction: opts.systemPrompt, contents }),
        'utf8',
      ) / 1024
    ).toFixed(1);
    opts.steer?.emit(
      'stage',
      `[AutoPipeline:${subStage}] -> model=${opts.model} thinking=${activeThinking} reqKB=${reqKB} (via configured content generator)`,
    );
    if (!opts.steer) {
      process.stderr.write(
        `[AutoPipeline:${subStage}] -> model=${opts.model} thinking=${activeThinking} reqKB=${reqKB} (via configured content generator)\n`,
      );
    }

    const prevPassId = process.env['GEMINI_ACTIVE_PASS_ID'];
    process.env['GEMINI_ACTIVE_PASS_ID'] = subStage;

    let text = '';
    let thought = '';
    let attemptThoughtSig: string | undefined;
    const providerParts: Part[] = [];
    const usage: Record<string, number> = {};
    finishReason = null;
    let chunks = 0;
    let lastLog = t0;

    let streamError: unknown = null;
    try {
      const stream = await contentGenerator.generateContentStream(
        {
          model: opts.model,
          contents,
          config: {
            systemInstruction: { parts: [{ text: opts.systemPrompt }] },
            maxOutputTokens: 1_048_576,
            thinkingConfig: {
              includeThoughts: true,
              thinkingLevel: toThinkingLevelEnum(activeThinking),
            },
            abortSignal: ac.signal,
          },
        },
        subStage,
        LlmRole.MAIN,
      );

      for await (const chunk of stream) {
        chunks++;
        if (chunk.usageMetadata) {
          for (const [k, v] of Object.entries(chunk.usageMetadata)) {
            if (typeof v === 'number' && v > 0) {
              usage[k] = v;
            }
          }
        }
        for (const c of chunk.candidates || []) {
          if (c.finishReason) finishReason = String(c.finishReason);
          for (const p of c.content?.parts || []) {
            if (getProviderReplay(p)) providerParts.push(p);
            const sig = (p as { thoughtSignature?: string }).thoughtSignature;
            if (typeof sig === 'string' && sig.length > 0) {
              attemptThoughtSig = sig;
              lastThoughtSig = sig;
            }
            if (typeof p.text === 'string') {
              if (p.thought) thought += p.text;
              else text += p.text;
            }
          }
        }
        const now = Date.now();
        if (now - lastLog >= 20000) {
          lastLog = now;
          const progressMsg = `[AutoPipeline:${subStage}] streaming chunks=${chunks} thoughtChars=${thought.length} textChars=${text.length} elapsed=${Math.round((now - t0) / 1000)}s`;
          if (opts.steer) opts.steer.emit('info', progressMsg);
          else process.stderr.write(`${progressMsg}\n`);
        }
      }
    } catch (err) {
      if (
        ac.signal.aborted &&
        ac.signal.reason instanceof ImmediateSteerInterrupt
      ) {
        throw ac.signal.reason;
      }
      if (opts.steer?.isUserCancelled()) {
        throw err;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      const isTransientStreamDrop =
        text.length > 0 ||
        thought.length > 0 ||
        /incomplete json|terminated|body timeout|headers timeout|und_err_body_timeout|und_err_headers_timeout|econnreset|etimedout|epipe|socket|premature close|fetch failed|network|429|500|502|503|504|520|522|524|unavailable|deadline|internal/i.test(
          errMsg,
        );
      if (attempt < maxCont && isTransientStreamDrop) {
        streamError = err;
        finishReason = `STREAM_DROP(${errMsg.slice(0, 80)})`;
      } else {
        throw err;
      }
    } finally {
      if (prevPassId === undefined) delete process.env['GEMINI_ACTIVE_PASS_ID'];
      else process.env['GEMINI_ACTIVE_PASS_ID'] = prevPassId;
    }

    const durationMs = Date.now() - t0;
    totalDurationMs += durationMs;
    lastPromptTokens = usage['promptTokenCount'] ?? 0;
    lastCachedTokens = usage['cachedContentTokenCount'] ?? 0;
    const candTok = usage['candidatesTokenCount'] ?? 0;
    totalCandidatesTokens += candTok;
    fullText += text;
    fullThought += thought;

    const dumpPrefix = path.join(opts.outDir, subStage);
    await fs.writeFile(
      `${dumpPrefix}-response.json`,
      JSON.stringify(
        {
          timestamp: new Date().toISOString(),
          stageName: subStage,
          model: opts.model,
          thinkingLevel: activeThinking,
          durationMs,
          finishReason,
          usageMetadata: usage,
          hasThoughtSignature: Boolean(lastThoughtSig),
          thoughtChars: thought.length,
          textChars: text.length,
          thought,
          text,
        },
        null,
        2,
      ),
      'utf8',
    );

    const hitPct =
      lastPromptTokens > 0
        ? `${Math.round((lastCachedTokens / lastPromptTokens) * 100)}%`
        : '0%';
    const responseMd = [
      `# ${subStage}`,
      '',
      `- **Timestamp**: ${new Date().toISOString()}`,
      `- **Model**: \`${opts.model}\` | **ThinkingLevel**: \`${activeThinking}\` | **Duration**: ${Math.round(durationMs / 1000)}s | **Finish**: \`${finishReason ?? 'UNKNOWN'}\``,
      `- **Tokens**: in=${lastPromptTokens} (cached=${lastCachedTokens} / ${hitPct}), out=${candTok}`,
      '',
      ...(thought.trim().length > 0
        ? ['## Thinking', '', thought.trim(), '', '---', '']
        : []),
      '## Output',
      '',
      text.trim(),
      '',
    ].join('\n');
    await fs.writeFile(`${dumpPrefix}-response.md`, responseMd, 'utf8');

    const doneMsg = `[AutoPipeline:${subStage}] DONE dur=${Math.round(durationMs / 1000)}s in=${lastPromptTokens} (cached=${lastCachedTokens} / ${hitPct}) out=${candTok} finish=${finishReason}`;
    if (opts.steer) opts.steer.emit('stage', doneMsg);
    else process.stderr.write(`${doneMsg}\n`);

    const attemptModelParts: Part[] = [...providerParts];
    if (text.length > 0) {
      const attemptModelPart: Part = attemptThoughtSig
        ? ({ text, thoughtSignature: attemptThoughtSig } as Part)
        : { text };
      attemptModelParts.unshift(attemptModelPart);
    } else if (thought && providerParts.length === 0) {
      attemptModelParts.push({
        text: thought,
        thought: true,
        ...(attemptThoughtSig ? { thoughtSignature: attemptThoughtSig } : {}),
      });
    }
    contTurns = [
      ...sentSuffixTurns,
      ...(attemptModelParts.length
        ? [{ role: 'model', parts: attemptModelParts }]
        : []),
    ];

    if (!streamError && finishReason === 'STOP' && fullText.trim().length > 0) {
      committedTurns = contTurns;
      break;
    }
    const backoffMs = streamError ? Math.min(15_000, 3_000 * (attempt + 1)) : 0;
    const contMsg = `[AutoPipeline:${subStage}] Incomplete stream (finish=${finishReason}, textChars=${fullText.length}, thoughtChars=${fullThought.length}) -> launching seamless continuation (${attempt + 1}/${maxCont})${backoffMs > 0 ? ` after ${backoffMs / 1000}s backoff` : ''}...`;
    if (opts.steer) opts.steer.emit('info', contMsg);
    else process.stderr.write(`${contMsg}\n`);
    if (backoffMs > 0) {
      await new Promise((r) => setTimeout(r, backoffMs));
    }
  }

  if (fullText.trim().length === 0) {
    throw new Error(
      `[AutoPipeline:${opts.stageName}] Failed: produced 0 output characters across ${maxCont + 1} attempts (last finishReason=${finishReason}).`,
    );
  }
  if (finishReason !== 'STOP') {
    throw new Error(
      `[AutoPipeline:${opts.stageName}] Continuations exhausted without a complete response (${finishReason ?? 'NO_FINISH_REASON'}). Partial output remains in the response dumps.`,
    );
  }

  await fs.writeFile(
    path.join(opts.outDir, `${opts.stageName}.md`),
    fullText,
    'utf8',
  );
  if (opts.readablePath) {
    await fs.mkdir(path.dirname(opts.readablePath), { recursive: true });
    const hitPct =
      lastPromptTokens > 0
        ? `${Math.round((lastCachedTokens / lastPromptTokens) * 100)}%`
        : '0%';
    const readableDoc = [
      `# ${opts.stageName}`,
      '',
      `- **Model**: \`${opts.model}\` | **ThinkingLevel**: \`${effectiveThinking}\` | **Duration**: ${Math.round(totalDurationMs / 1000)}s | **Finish**: \`${finishReason ?? 'UNKNOWN'}\``,
      `- **Tokens**: in=${lastPromptTokens} (cached=${lastCachedTokens} / ${hitPct}), out=${totalCandidatesTokens} | **Text**: ${fullText.length} chars | **Thought**: ${fullThought.length} chars`,
      '',
      ...(fullThought.trim().length > 0
        ? [
            '<details>',
            '<summary>Deep Thinking Process (click to expand)</summary>',
            '',
            fullThought.trim(),
            '',
            '</details>',
            '',
            '---',
            '',
          ]
        : []),
      fullText.trim(),
      '',
    ].join('\n');
    await fs.writeFile(opts.readablePath, readableDoc, 'utf8');
  }
  const modelParts: Part[] = [
    lastThoughtSig
      ? ({ text: fullText, thoughtSignature: lastThoughtSig } as Part)
      : { text: fullText },
  ];
  return {
    text: fullText,
    thought: fullThought,
    modelParts,
    committedTurns:
      committedTurns.length > 0
        ? committedTurns
        : [
            { role: 'user', parts: [{ text: opts.userPrompt }] },
            { role: 'model', parts: modelParts },
          ],
    durationMs: totalDurationMs,
    finishReason,
    promptTokens: lastPromptTokens,
    cachedTokens: lastCachedTokens,
    candidatesTokens: totalCandidatesTokens,
  };
}

async function listWorkspaceSourceFiles(rootDir: string): Promise<string[]> {
  const all = await glob('**/*', {
    cwd: rootDir,
    nodir: true,
    windowsPathsNoEscape: true,
    ignore: IGNORE_GLOBS,
  });
  return all
    .map((p) => p.replaceAll('\\', '/'))
    .filter((rel) => {
      const ext = path.extname(rel).toLowerCase();
      const base = path.basename(rel);
      return (
        SOURCE_EXTS.has(ext) ||
        base === 'CMakeLists.txt' ||
        base === 'Makefile' ||
        base === 'Cargo.toml'
      );
    })
    .sort();
}

function deterministicCompressFile(relPath: string, raw: string): string {
  const ext = path.extname(relPath).toLowerCase();
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];
  let hexRun = 0;
  for (const line of lines) {
    let t = line.trim();
    if (!t || t === '{' || t === '}') continue;
    if (
      (ext === '.yaml' || ext === '.yml' || ext === '.py') &&
      t.startsWith('#')
    ) {
      continue;
    }
    if (ext === '.lua' && t.startsWith('--')) continue;
    if (t.startsWith('//')) continue;
    if (/^(?:0x[0-9a-fA-F]+[uUlL]*\s*,\s*){4,}/.test(t)) {
      hexRun++;
      if (hexRun <= 3) out.push(t.replace(/\s+/g, ' '));
      continue;
    }
    if (hexRun > 3) {
      out.push(`[DATA_TABLE:${hexRun}L]`);
      hexRun = 0;
    }
    t = t.replace(/\s+/g, ' ');
    out.push(t);
  }
  if (hexRun > 3) out.push(`[DATA_TABLE:${hexRun}L]`);
  return `@${relPath}(${lines.length}L)\n${out.join('\n')}`;
}

async function syncDenseLogicCache(opts: {
  config: Config;
  rootDir: string;
  model: string;
  outDir: string;
  traceFile: string;
  stageTag: string;
  steer?: AutonomousSteerController;
  minBytesToInvokeLlm?: number;
  minFilesToInvokeLlm?: number;
}): Promise<{ totalFiles: number; compiledNow: number; cacheHits: number }> {
  const cacheDir = path.join(opts.rootDir, '.gemini', 'dense-nl-cache');
  await fs.mkdir(cacheDir, { recursive: true });
  const files = await listWorkspaceSourceFiles(opts.rootDir);

  const uncached: Array<{
    rel: string;
    raw: string;
    sha: string;
    bytes: number;
  }> = [];
  let cacheHits = 0;
  let uncachedBytes = 0;

  for (const rel of files) {
    const abs = path.join(opts.rootDir, rel);
    let raw: string;
    try {
      raw = await fs.readFile(abs, 'utf8');
    } catch {
      continue;
    }
    if (raw.includes('\0') || raw.length === 0) continue;
    const sha = sha256(raw);
    const cacheFile = path.join(cacheDir, `${sha}.md`);
    if (fsSync.existsSync(cacheFile)) {
      cacheHits++;
      continue;
    }
    const bytes = Buffer.byteLength(raw, 'utf8');
    if (bytes > 350_000) continue;
    uncached.push({ rel, raw, sha, bytes });
    uncachedBytes += bytes;
  }

  const threshold = opts.minBytesToInvokeLlm ?? 18_000;
  const minFiles = opts.minFilesToInvokeLlm ?? 1;
  if (uncached.length < minFiles || uncachedBytes < threshold) {
    return { totalFiles: files.length, compiledNow: 0, cacheHits };
  }

  const MAX_BATCH_BYTES = 260_000;
  const batches: Array<typeof uncached> = [];
  let cur: typeof uncached = [];
  let curBytes = 0;
  for (const item of uncached) {
    if (cur.length > 0 && curBytes + item.bytes > MAX_BATCH_BYTES) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(item);
    curBytes += item.bytes;
  }
  if (cur.length > 0) batches.push(cur);

  const denseSysPrompt = [
    'You are an AI-Native Ultra-Dense Lossless Logic Compiler.',
    'Convert each input source file into an ULTRA-COMPACT, MINIMAL-BPE-TOKEN, 100% LOSSLESS logic representation for AI-only consumption.',
    '**HARD DENSITY TARGET**: Target **5x–8x compression** (~12%–22% of raw bytes for implementation files; ~20%–32% for header/interface files). NEVER echo raw code, comments, whitespace, trivial getters/setters/one-line accessors, parameter names where types suffice, or redundant per-line `@L` tags!',
    'Format each file in ultra-terse telegraphic notation:',
    '- `DEPS:` single compact line of non-trivial project dependencies (omit standard library unless critical).',
    '- `TYPES:` `Name{field:T,...}` and collapse all trivial accessors/delegators into one line (`ACCESS: a,b,c`).',
    '- `API:` compact public signatures (`fn(T1,T2)->R`) omitting boilerplate qualifiers unless semantically critical (`noexcept`, `virtual`, `consteval`).',
    '- `LOGIC:` core algorithms, state machines, memory/layout invariants, lock ordering/atomics, overflow/bounds/error codes, and adversarial edge cases—folded into terse rules and compact tables (only anchor major blocks with `@Lstart-Lend`, NOT every field/method!).',
    'Wrap EACH file strictly in:\n<<<DENSE_FILE: <relPath> >>>\n...\n<<<END_DENSE_FILE: <relPath> >>>',
  ].join('\n');

  let compiledNow = 0;
  for (let b = 0; b < batches.length; b++) {
    const batch = batches[b];
    const userPrompt = batch
      .map(
        (it) =>
          `=== RAW_FILE: ${it.rel} (${it.raw.split(/\r?\n/).length}L) ===\n${it.raw}\n=== END_RAW_FILE: ${it.rel} ===`,
      )
      .join('\n\n');
    try {
      const res = await cleanRoomStreamCall({
        config: opts.config,
        stageName: `${opts.stageTag}-dense-ir-b${b + 1}`,
        model: opts.model,
        thinkingLevel: 'HIGH',
        systemPrompt: denseSysPrompt,
        userPrompt,
        outDir: opts.outDir,
        traceFile: opts.traceFile,
        steer: opts.steer,
        maxContinuations: 1,
      });

      const byRel = new Map(batch.map((x) => [x.rel, x]));
      const re =
        /<<<DENSE_FILE:\s*([^\n>]+?)\s*>>>\r?\n([\s\S]*?)\r?\n<<<END_DENSE_FILE:\s*\1\s*>>>/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(res.text)) !== null) {
        const rel = m[1].trim().replaceAll('\\', '/');
        const body = m[2].trim();
        const meta = byRel.get(rel);
        if (meta && body.length > 0) {
          const irBytes = Buffer.byteLength(body, 'utf8');
          // Density bloat guard: if LLM produced >65% of raw bytes on a >=2KB file,
          // prefer whichever of LLM-IR vs deterministic-IR is more compact.
          let finalBody = body;
          if (meta.bytes >= 2048 && irBytes > Math.floor(meta.bytes * 0.65)) {
            const det = deterministicCompressFile(meta.rel, meta.raw);
            if (Buffer.byteLength(det, 'utf8') < irBytes) {
              finalBody = det;
            }
          }
          await fs.writeFile(
            path.join(cacheDir, `${meta.sha}.md`),
            finalBody,
            'utf8',
          );
          compiledNow++;
        }
      }
    } catch (e) {
      if (e instanceof ImmediateSteerInterrupt) throw e;
      opts.steer?.emit(
        'info',
        `[AutoPipeline:dense-ir] batch ${b + 1} fallback to deterministic IR`,
      );
    }
  }

  return { totalFiles: files.length, compiledNow, cacheHits };
}

interface CompressedIrStats {
  totalFiles: number;
  totalLines: number;
  totalRawBytes: number;
  totalIrBytes: number;
  llmDenseCount: number;
  deterministicCount: number;
}

/**
 * Materialize a 100% transparent, human-inspectable mirror of the workspace's
 * compressed logic representation under:
 *   - `<root>/.gemini/compressed-ir/<relPath>.ir.md` (per-file mirror)
 *   - `<root>/.gemini/compressed-ir/ALL_COMPRESSED_REPO.md` (all-in-one view)
 *   - `<outDir>/LIVE_COMPRESSED_REPO.md` (run-scoped snapshot)
 */
async function materializeCompressedIrMirror(
  rootDir: string,
  outDir: string,
): Promise<CompressedIrStats> {
  const files = await listWorkspaceSourceFiles(rootDir);
  const cacheDir = path.join(rootDir, '.gemini', 'dense-nl-cache');
  const mirrorRoot = path.join(rootDir, '.gemini', 'compressed-ir');
  await fs.mkdir(mirrorRoot, { recursive: true });

  const tableRows: string[] = [];
  const allBlocks: string[] = [];
  let totalLines = 0;
  let totalRawBytes = 0;
  let totalIrBytes = 0;
  let llmDenseCount = 0;
  let deterministicCount = 0;

  for (const rel of files) {
    const abs = path.join(rootDir, rel);
    let raw: string;
    try {
      raw = await fs.readFile(abs, 'utf8');
    } catch {
      continue;
    }
    if (raw.includes('\0') || raw.length === 0) continue;
    const lines = raw.split(/\r?\n/).length;
    const rawBytes = Buffer.byteLength(raw, 'utf8');
    const sha = sha256(raw);
    const cachedPath = path.join(cacheDir, `${sha}.md`);

    let mode: 'LLM-DENSE-IR' | 'DETERMINISTIC-IR';
    let irBody: string;
    if (fsSync.existsSync(cachedPath)) {
      mode = 'LLM-DENSE-IR';
      irBody = (await fs.readFile(cachedPath, 'utf8')).trim();
      llmDenseCount++;
    } else {
      mode = 'DETERMINISTIC-IR';
      irBody = deterministicCompressFile(rel, raw);
      deterministicCount++;
    }

    const irBytes = Buffer.byteLength(irBody, 'utf8');
    const ratio = irBytes > 0 ? (rawBytes / irBytes).toFixed(2) : '1.00';
    totalLines += lines;
    totalRawBytes += rawBytes;
    totalIrBytes += irBytes;

    const perFileDoc = [
      `<!-- source: ${rel} | lines: ${lines} | raw: ${(rawBytes / 1024).toFixed(2)} KB | ir: ${(irBytes / 1024).toFixed(2)} KB | ratio: ${ratio}x | mode: ${mode} | sha256: ${sha.slice(0, 12)} -->`,
      irBody,
      '',
    ].join('\n');

    const dest = path.join(mirrorRoot, `${rel}.ir.md`);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, perFileDoc, 'utf8');

    tableRows.push(
      `| \`${rel}\` | ${lines} | ${(rawBytes / 1024).toFixed(1)} KB | ${(irBytes / 1024).toFixed(1)} KB | **${ratio}x** | ${mode} |`,
    );
    allBlocks.push(
      `## \`${rel}\` (${lines}L, ${(rawBytes / 1024).toFixed(1)}KB -> ${(irBytes / 1024).toFixed(1)}KB, ${ratio}x, ${mode})\n\n${irBody}`,
    );
  }

  const totalRatio =
    totalIrBytes > 0 ? (totalRawBytes / totalIrBytes).toFixed(2) : '1.00';
  const summaryDoc = [
    `# Live Compressed Logic Representation (${files.length} files, ${totalLines} LOC)`,
    ``,
    `- **Updated**: ${new Date().toISOString()}`,
    `- **Compression**: ${(totalRawBytes / 1024).toFixed(1)} KB -> ${(totalIrBytes / 1024).toFixed(1)} KB (**${totalRatio}x**)`,
    `- **Modes**: LLM-DENSE-IR = ${llmDenseCount}, DETERMINISTIC-IR = ${deterministicCount}`,
    `- **Per-File Mirror Directory**: \`.gemini/compressed-ir/<relative-source-path>.ir.md\``,
    ``,
    `| Source File | Raw LOC | Raw Size | Compressed IR | Ratio | Mode |`,
    `|---|---:|---:|---:|---:|---|`,
    ...(tableRows.length > 0
      ? tableRows
      : ['| *(no source files yet)* | 0 | 0 KB | 0 KB | - | - |']),
    ``,
    `---`,
    ``,
    ...allBlocks,
    '',
  ].join('\n');

  await fs.writeFile(
    path.join(mirrorRoot, 'ALL_COMPRESSED_REPO.md'),
    summaryDoc,
    'utf8',
  );
  await fs.writeFile(
    path.join(outDir, 'LIVE_COMPRESSED_REPO.md'),
    summaryDoc,
    'utf8',
  );

  return {
    totalFiles: files.length,
    totalLines,
    totalRawBytes,
    totalIrBytes,
    llmDenseCount,
    deterministicCount,
  };
}

/**
 * Write a real-time, human-readable transparency dashboard at `<root>/.gemini/LIVE_STATUS.md`
 * so the user can inspect exact stage, milestone progress, readable plans/critiques,
 * live compressed IR stats, and every API call's token/cache telemetry at any moment.
 */
async function writeLiveStatusDashboard(
  rootDir: string,
  state: PipelineCheckpointState,
  activeStep: string,
  irStats?: CompressedIrStats,
): Promise<void> {
  const traceRows: string[] = [];
  if (fsSync.existsSync(state.traceFile)) {
    try {
      const raw = await fs.readFile(state.traceFile, 'utf8');
      const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
      lines.forEach((line, i) => {
        try {
          const raw: unknown = JSON.parse(line);
          if (!isRecord(raw)) return;
          const r = raw;
          const pTok = Number(r['promptTokens'] ?? 0);
          const cTok = Number(r['cachedTokens'] ?? 0);
          const oTok = Number(r['candidatesTokens'] ?? 0);
          const durS = Math.round(Number(r['durationMs'] ?? 0) / 1000);
          const hitPct =
            pTok > 0 ? `${Math.round((cTok / pTok) * 100)}%` : '0%';
          const stage = String(r['stage'] ?? r['role'] ?? 'main');
          const model = String(r['model'] ?? '');
          const lvl = String(r['thinkingLevel'] ?? 'UNSET');
          const fin = String(r['finishReason'] ?? '-');
          traceRows.push(
            `| ${i + 1} | \`${stage}\` | ${model} | ${lvl} | ${pTok.toLocaleString()} | ${cTok.toLocaleString()} (${hitPct}) | ${oTok.toLocaleString()} | ${durS}s | ${fin} |`,
          );
        } catch {
          // ignore malformed line
        }
      });
    } catch {
      // ignore
    }
  }

  const completedSet = new Set(state.completedMilestones);
  const msRows =
    state.milestones.length > 0
      ? state.milestones.map((m) => {
          const st = completedSet.has(m.id)
            ? 'DONE'
            : activeStep.includes(m.id)
              ? 'IN_PROGRESS'
              : 'PENDING';
          return `| \`${m.id}\` | ${m.title} | **${st}** |`;
        })
      : ['| *(Stage-1 formal spec running...)* | - | IN_PROGRESS |'];

  const ratio =
    irStats && irStats.totalIrBytes > 0
      ? (irStats.totalRawBytes / irStats.totalIrBytes).toFixed(2)
      : '1.00';

  const md = [
    `# Gemini-CLI Autonomous Pipeline — Live Status Dashboard`,
    ``,
    `- **Run ID**: \`${state.runId}\``,
    `- **Pipeline Status**: \`${state.status}\``,
    `- **Current Active Step**: **${activeStep}**`,
    `- **Last Updated**: ${new Date().toISOString()}`,
    `- **Milestones Completed**: ${state.completedMilestones.length} / ${state.milestones.length}`,
    ``,
    `## Where To Inspect Everything (100% Transparent Artifacts)`,
    `- **Live Status Dashboard**: \`.gemini/LIVE_STATUS.md\``,
    `- **Stage-1 Formal Spec & Milestones**: \`.gemini/pipeline/${state.runId}/stage1-formal-spec.md\``,
    `- **Readable Per-File Plans / Anti-Demo Critiques / Execution Logs**: \`.gemini/pipeline/${state.runId}/readable/\``,
    `- **Compressed Logic Representation (All-in-One)**: \`.gemini/compressed-ir/ALL_COMPRESSED_REPO.md\``,
    `- **Compressed Logic Representation (Per-File Mirror)**: \`.gemini/compressed-ir/<relpath>.ir.md\``,
    `- **KV Virtual Memory Archive**: \`.gemini/context-kv/index.json\``,
    `- **Raw API Request/Response Dumps**: \`.gemini/pipeline/${state.runId}/api-dumps/\``,
    `- **API Trace JSONL**: \`.gemini/pipeline/${state.runId}/pipeline_trace.jsonl\``,
    ``,
    `## Live Compressed Representation Summary`,
    irStats
      ? `- **Files**: ${irStats.totalFiles} (${irStats.totalLines} raw LOC) | **Size**: ${(irStats.totalRawBytes / 1024).toFixed(1)} KB -> ${(irStats.totalIrBytes / 1024).toFixed(1)} KB (**${ratio}x**) | **LLM-DENSE-IR**: ${irStats.llmDenseCount}, **DETERMINISTIC-IR**: ${irStats.deterministicCount}`
      : `- *(No source files materialized yet)*`,
    ``,
    `## Milestone Progress (${state.completedMilestones.length}/${state.milestones.length})`,
    `| ID | Component | Status |`,
    `|---|---|---|`,
    ...msRows,
    ``,
    `## API Calls Telemetry (${traceRows.length} calls)`,
    `| # | Stage | Model | Thinking | Input | Cached (%) | Output | Dur | Finish |`,
    `|---:|---|---|---|---:|---:|---:|---:|---|`,
    ...(traceRows.length > 0
      ? traceRows
      : [
          '| - | *(Waiting for first call completion...)* | - | - | - | - | - | - | - |',
        ]),
    ``,
  ].join('\n');

  const dashPath = path.join(rootDir, '.gemini', 'LIVE_STATUS.md');
  await fs.mkdir(path.dirname(dashPath), { recursive: true });
  const tmp = `${dashPath}.tmp.${process.pid}`;
  await fs.writeFile(tmp, md, 'utf8');
  await fs.rename(tmp, dashPath);
}

async function buildCompressedWorkspaceSnapshot(
  rootDir: string,
  label: string,
  maxBytes = 1_600_000,
  priorityHints?: string[],
): Promise<{ text: string; fileCount: number; totalLines: number }> {
  const files = await listWorkspaceSourceFiles(rootDir);
  const cacheDir = path.join(rootDir, '.gemini', 'dense-nl-cache');

  interface LoadedIrFile {
    rel: string;
    lines: number;
    rawBytes: number;
    mtimeMs: number;
    ir: string;
    irBytes: number;
    l0Line: string;
    l0Bytes: number;
    priority: number;
  }

  const normalizedHints = (priorityHints ?? [])
    .map((h) => h.trim().toLowerCase().replaceAll('\\', '/'))
    .filter((h) => h.length >= 2);
  const hintDirs = new Set(
    normalizedHints
      .filter((h) => h.includes('/'))
      .map((h) => path.posix.dirname(h)),
  );

  const loaded: LoadedIrFile[] = [];
  let totalRawBytes = 0;
  let totalLines = 0;

  for (const rel of files) {
    const abs = path.join(rootDir, rel);
    let raw: string;
    let mtimeMs = 0;
    try {
      raw = await fs.readFile(abs, 'utf8');
      mtimeMs = fsSync.statSync(abs).mtimeMs;
    } catch {
      continue;
    }
    if (raw.includes('\0')) continue;
    const rawBytes = Buffer.byteLength(raw, 'utf8');
    const lines = raw.split(/\r?\n/).length;
    totalRawBytes += rawBytes;
    totalLines += lines;

    const sha = sha256(raw);
    const cachedPath = path.join(cacheDir, `${sha}.md`);
    let ir: string;
    if (fsSync.existsSync(cachedPath)) {
      ir = `@${rel}(L1-ir)\n${(await fs.readFile(cachedPath, 'utf8')).trim()}`;
    } else {
      ir = deterministicCompressFile(rel, raw);
    }

    const syms = raw
      .split(/\r?\n/)
      .filter((l) =>
        /^\s*(?:class|struct|enum(?:\s+class)?|namespace|fn|func|def|export|interface|type)\s+/.test(
          l,
        ),
      )
      .slice(0, 10)
      .map((l) =>
        l
          .trim()
          .replace(/\s*\{.*$/, '')
          .slice(0, 72),
      );
    const l0Line = `@${rel}(${lines}L, L0-idx, KV:write:${rel}@latest): ${syms.join(' ; ') || '(build/config)'}`;

    const relLow = rel.toLowerCase();
    const baseLow = path.posix.basename(relLow);
    const dirLow = path.posix.dirname(relLow);
    let priority = 0;
    if (
      baseLow === 'cmakelists.txt' ||
      baseLow === 'cargo.toml' ||
      baseLow === 'package.json' ||
      baseLow === 'go.mod' ||
      baseLow === 'makefile'
    ) {
      priority += 1000;
    }
    if (
      normalizedHints.some(
        (h) => relLow.includes(h) || baseLow === h || h.endsWith(`/${baseLow}`),
      )
    ) {
      priority += 2000;
    } else if (hintDirs.has(dirLow)) {
      priority += 600;
    }
    if (
      relLow.endsWith('.h') ||
      relLow.endsWith('.hpp') ||
      relLow.endsWith('.d.ts') ||
      relLow.endsWith('.pyi')
    ) {
      priority += 250;
    }

    loaded.push({
      rel,
      lines,
      rawBytes,
      mtimeMs,
      ir,
      irBytes: Buffer.byteLength(ir, 'utf8'),
      l0Line,
      l0Bytes: Buffer.byteLength(l0Line, 'utf8'),
      priority,
    });
  }

  // Decide which files receive full L1 IR vs 1-line L0 symbol index:
  // Always reserve budget for every file's L0 line first, then allocate remaining
  // maxBytes to highest-priority (direct deps, build manifests, headers, most recent) files.
  const totalL0Reserve = loaded.reduce((s, f) => s + f.l0Bytes + 2, 0);
  const l1Budget = Math.max(0, maxBytes - totalL0Reserve);
  const ranked = [...loaded].sort(
    (a, b) =>
      b.priority - a.priority ||
      b.mtimeMs - a.mtimeMs ||
      a.rel.localeCompare(b.rel),
  );
  const fullL1Set = new Set<string>();
  let usedL1 = 0;
  for (const f of ranked) {
    const delta = Math.max(0, f.irBytes - f.l0Bytes);
    if (usedL1 + delta <= l1Budget) {
      fullL1Set.add(f.rel);
      usedL1 += delta;
    }
  }

  // Emit in deterministic lexicographical path order so Turn-1 prefix is clean and stable
  const l1Blocks: string[] = [];
  const l0Blocks: string[] = [];
  let totalIrBytes = 0;
  for (const f of loaded) {
    if (fullL1Set.has(f.rel)) {
      l1Blocks.push(f.ir);
      totalIrBytes += f.irBytes;
    } else {
      l0Blocks.push(f.l0Line);
      totalIrBytes += f.l0Bytes;
    }
  }

  const sections: string[] = [];
  if (l0Blocks.length > 0) {
    sections.push(
      `### L0 Global Symbol Index (${l0Blocks.length} background files — recall full L1/L2 anytime via \`kv_memory\` or \`batch_ops.reads\`)\n` +
        l0Blocks.join('\n'),
    );
  }
  if (l1Blocks.length > 0) {
    sections.push(
      `### L1 High-Density Logic IR (${l1Blocks.length} active/dependency files)\n\n` +
        l1Blocks.join('\n\n'),
    );
  }

  const header = `# ${label} COMPRESSED LOGIC SNAPSHOT (${loaded.length} files: ${l1Blocks.length} L1 + ${l0Blocks.length} L0, ${totalLines} raw LOC, ${(totalRawBytes / 1024).toFixed(1)}KB -> ${(totalIrBytes / 1024).toFixed(1)}KB)\n\n`;
  return {
    text: header + sections.join('\n\n'),
    fileCount: loaded.length,
    totalLines,
  };
}

function probeEnvironmentFacts(rootDir: string): string {
  const lines: string[] = [
    `Workspace (Windows): ${rootDir.replaceAll('\\', '/')}`,
    `Platform: ${process.platform} (${process.arch})`,
    `Node: ${process.version}`,
  ];

  if (process.platform === 'win32') {
    const wslRoot = rootDir
      .replaceAll('\\', '/')
      .replace(/^([A-Za-z]):\//, (_m, d: string) => `/mnt/${d.toLowerCase()}/`);
    lines.push(`Workspace (WSL): ${wslRoot}`);
    try {
      const wslProbe = execFileSync(
        'wsl',
        [
          'bash',
          '-c',
          'export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"; echo "clang++: $(/usr/lib/llvm-23/bin/clang++ --version 2>/dev/null | head -n1 || clang++ --version 2>/dev/null | head -n1)"; echo "cmake: $(cmake --version 2>/dev/null | head -n1)"; echo "ninja: $(ninja --version 2>/dev/null | head -n1)"; echo "python3: $(python3 --version 2>/dev/null)"',
        ],
        {
          encoding: 'utf8',
          timeout: 8000,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      ).trim();
      if (wslProbe) {
        lines.push('WSL2 Toolchains:\n' + wslProbe);
        lines.push(
          `WSL2 Shell Rule (Windows Host): Your shell tool runs on win32 PowerShell. To invoke WSL2 clang++/cmake/ninja/python3, ALWAYS wrap commands as: wsl -e bash -lc "cd ${wslRoot} && <command>"`,
        );
      }
    } catch {
      // ignore
    }
  }

  const buildDir = path.join(rootDir, 'build');
  if (fsSync.existsSync(buildDir)) {
    try {
      const bins = glob.sync('**/*', {
        cwd: buildDir,
        nodir: true,
        maxDepth: 3,
      });
      const exeList = bins.filter(
        (b) =>
          !b.endsWith('.o') &&
          !b.endsWith('.a') &&
          !b.endsWith('.cmake') &&
          !b.endsWith('.ninja') &&
          !b.endsWith('.log') &&
          !b.includes('CMakeFiles'),
      );
      if (exeList.length > 0) {
        lines.push(
          `Build outputs under build/: ${exeList.slice(0, 25).join(', ')}`,
        );
      }
    } catch {
      // ignore
    }
  }

  return lines.join('\n');
}

export interface SubsystemBlock {
  id: string;
  title: string;
  body: string;
  componentCount: number;
}

function parseMilestones(specText: string): Milestone[] {
  const re =
    /<<<MILESTONE:\s*([^|\n]+?)\s*\|\s*([^\n]+?)\s*>>>\r?\n([\s\S]*?)\r?\n<<<END_MILESTONE>>>/g;
  const out: Milestone[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(specText)) !== null) {
    out.push({
      id: m[1].trim(),
      title: m[2].trim(),
      body: m[3].trim(),
    });
  }
  return out;
}

function parseSubsystems(specText: string): SubsystemBlock[] {
  const re =
    /<<<SUBSYSTEM:\s*([^|\n]+?)\s*\|\s*([^\n]+?)\s*>>>\r?\n([\s\S]*?)\r?\n<<<END_SUBSYSTEM>>>/g;
  const out: SubsystemBlock[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(specText)) !== null) {
    const body = m[3].trim();
    const explicitCompMatches = body.match(
      /^\s*[-*]\s*(?:\*\*)?(?:C|COMP|Component)[_\s-]?\d+\b/gim,
    );
    const fileStemSet = new Set<string>();
    const pathRe =
      /`([A-Za-z0-9_./-]+\.(?:h|hpp|hh|hxx|c|cc|cpp|cxx|ixx|rs|go|ts|tsx|js|py|lua))`/g;
    let pm: RegExpExecArray | null;
    while ((pm = pathRe.exec(body)) !== null) {
      const base = path.posix.basename(pm[1].replaceAll('\\', '/'));
      const stem = base.replace(/\.[^.]+$/, '').toLowerCase();
      if (stem) fileStemSet.add(stem);
    }
    const componentCount = Math.max(
      1,
      explicitCompMatches ? explicitCompMatches.length : fileStemSet.size,
    );
    out.push({
      id: m[1].trim(),
      title: m[2].trim(),
      body,
      componentCount,
    });
  }
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Deterministically applies incremental architectural patches emitted by a Rolling Audit round
 * onto `currentArch` WITHOUT ever requiring the LLM to re-emit unchanged sections.
 */
function applyArchitecturePatches(
  currentArch: string,
  auditOutput: string,
): { updatedArch: string; appliedCount: number; summary: string[] } {
  let updated = currentArch;
  let appliedCount = 0;
  const summary: string[] = [];

  // 1. <<<REPLACE_BLOCK>>> ... <<<OLD>>> ... <<<NEW>>> ... <<<END_REPLACE_BLOCK>>>
  const replaceRe =
    /<<<REPLACE_BLOCK>>>\r?\n<<<OLD>>>\r?\n([\s\S]*?)\r?\n<<<NEW>>>\r?\n([\s\S]*?)\r?\n<<<END_REPLACE_BLOCK>>>/g;
  let rm: RegExpExecArray | null;
  while ((rm = replaceRe.exec(auditOutput)) !== null) {
    const oldTxt = rm[1];
    const newTxt = rm[2];
    if (oldTxt.length > 0 && updated.includes(oldTxt)) {
      updated = updated.replace(oldTxt, () => newTxt);
      appliedCount++;
      summary.push(
        `REPLACE_BLOCK (${oldTxt.length} -> ${newTxt.length} chars)`,
      );
    }
  }

  // 2. <<<APPEND_SECTION: Heading >>> ... <<<END_APPEND_SECTION>>>
  const appendRe =
    /<<<APPEND_SECTION:\s*([^\n]+?)\s*>>>\r?\n([\s\S]*?)\r?\n<<<END_APPEND_SECTION>>>/g;
  let am: RegExpExecArray | null;
  while ((am = appendRe.exec(auditOutput)) !== null) {
    const heading = am[1].trim();
    const content = am[2].trim();
    if (!content) continue;
    const block = `\n\n### ${heading}\n\n${content}\n`;
    const firstSubIdx = updated.indexOf('<<<SUBSYSTEM:');
    if (firstSubIdx !== -1) {
      updated = `${updated.slice(0, firstSubIdx).trimEnd()}${block}\n${updated.slice(firstSubIdx)}`;
    } else {
      updated = `${updated.trimEnd()}${block}`;
    }
    appliedCount++;
    summary.push(`APPEND_SECTION "${heading}" (+${content.length} chars)`);
  }

  // 3. <<<PATCH_SUBSYSTEM: ID | Title >>> ... <<<END_PATCH_SUBSYSTEM>>>
  const patchSubRe =
    /<<<PATCH_SUBSYSTEM:\s*([^|\n]+?)\s*\|\s*([^\n]+?)\s*>>>\r?\n([\s\S]*?)\r?\n<<<END_PATCH_SUBSYSTEM>>>/g;
  let pm: RegExpExecArray | null;
  while ((pm = patchSubRe.exec(auditOutput)) !== null) {
    const subId = pm[1].trim();
    const subTitle = pm[2].trim();
    const subBody = pm[3].trim();
    const newBlock = `<<<SUBSYSTEM: ${subId} | ${subTitle}>>>\n${subBody}\n<<<END_SUBSYSTEM>>>`;
    const existingRe = new RegExp(
      `<<<SUBSYSTEM:\\s*${escapeRegExp(subId)}\\s*\\|[^\\n]+?>>>\\r?\\n[\\s\\S]*?\\r?\\n<<<END_SUBSYSTEM>>>`,
    );
    if (existingRe.test(updated)) {
      updated = updated.replace(existingRe, () => newBlock);
      appliedCount++;
      summary.push(`PATCH_SUBSYSTEM ${subId}`);
    } else {
      updated = `${updated.trimEnd()}\n\n${newBlock}\n`;
      appliedCount++;
      summary.push(`ADD_SUBSYSTEM ${subId} (via PATCH)`);
    }
  }

  // 4. <<<ADD_SUBSYSTEM: ID | Title | AFTER: TargetID >>> ... <<<END_ADD_SUBSYSTEM>>>
  const addSubRe =
    /<<<ADD_SUBSYSTEM:\s*([^|\n]+?)\s*\|\s*([^|\n]+?)(?:\s*\|\s*(AFTER|BEFORE):\s*([^\n]+?))?\s*>>>\r?\n([\s\S]*?)\r?\n<<<END_ADD_SUBSYSTEM>>>/g;
  let adm: RegExpExecArray | null;
  while ((adm = addSubRe.exec(auditOutput)) !== null) {
    const subId = adm[1].trim();
    const subTitle = adm[2].trim();
    const relPos = (adm[3] || '').trim().toUpperCase();
    const anchorId = (adm[4] || '').trim();
    const subBody = adm[5].trim();
    const newBlock = `<<<SUBSYSTEM: ${subId} | ${subTitle}>>>\n${subBody}\n<<<END_SUBSYSTEM>>>`;

    let inserted = false;
    if (anchorId && (relPos === 'AFTER' || relPos === 'BEFORE')) {
      const anchorRe = new RegExp(
        `<<<SUBSYSTEM:\\s*${escapeRegExp(anchorId)}\\s*\\|[^\\n]+?>>>\\r?\\n[\\s\\S]*?\\r?\\n<<<END_SUBSYSTEM>>>`,
      );
      const anchorMatch = anchorRe.exec(updated);
      if (anchorMatch) {
        const pos =
          relPos === 'BEFORE'
            ? anchorMatch.index
            : anchorMatch.index + anchorMatch[0].length;
        updated =
          relPos === 'BEFORE'
            ? `${updated.slice(0, pos)}${newBlock}\n\n${updated.slice(pos)}`
            : `${updated.slice(0, pos)}\n\n${newBlock}${updated.slice(pos)}`;
        inserted = true;
      }
    }
    if (!inserted) {
      updated = `${updated.trimEnd()}\n\n${newBlock}\n`;
    }
    appliedCount++;
    summary.push(
      `ADD_SUBSYSTEM ${subId}${anchorId ? ` (${relPos} ${anchorId})` : ''}`,
    );
  }

  return { updatedArch: updated, appliedCount, summary };
}

function groupSubsystemsIntoBatches(
  subsystems: SubsystemBlock[],
  targetPerBatch = 22,
  maxPerBatch = 30,
): SubsystemBlock[][] {
  const batches: SubsystemBlock[][] = [];
  let cur: SubsystemBlock[] = [];
  let curCount = 0;
  for (const sub of subsystems) {
    if (
      cur.length > 0 &&
      (curCount + sub.componentCount > maxPerBatch ||
        (curCount >= targetPerBatch &&
          curCount + sub.componentCount > targetPerBatch + 4))
    ) {
      batches.push(cur);
      cur = [];
      curCount = 0;
    }
    cur.push(sub);
    curCount += sub.componentCount;
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

function buildCompactStage1Summary(
  stage1ArchText: string,
  fullStage1Text: string,
  milestones: Milestone[],
  maxBytes = 220_000,
): string {
  if (Buffer.byteLength(fullStage1Text, 'utf8') <= maxBytes) {
    return fullStage1Text;
  }
  const indexLines = milestones.map((m) => {
    const files = new Set<string>();
    const re =
      /`([A-Za-z0-9_./-]+\.(?:h|hpp|hh|hxx|c|cc|cpp|cxx|ixx|rs|go|ts|tsx|js|py|lua|cmake|txt))`/g;
    let fm: RegExpExecArray | null;
    while ((fm = re.exec(m.body)) !== null) {
      files.add(fm[1]);
      if (files.size >= 4) break;
    }
    return `- **${m.id}: ${m.title}** (${[...files].join(', ') || 'component'})`;
  });
  return [
    stage1ArchText,
    '',
    `## Complete Expanded Milestone Index (${milestones.length} Single-Responsibility Components)`,
    ...indexLines,
  ].join('\n');
}

function materializeVerifyFiles(
  markdown: string,
  verifyDir: string,
): Array<{ rel: string; dest: string; lines: number }> {
  fsSync.mkdirSync(verifyDir, { recursive: true });
  const re =
    /<<<VERIFY_FILE_START:\s*([^\n>]+?)\s*>>>\r?\n([\s\S]*?)\r?\n<<<VERIFY_FILE_END:\s*\1\s*>>>/g;
  const written: Array<{ rel: string; dest: string; lines: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) {
    const rel = m[1].trim().replaceAll('\\', '/').replace(/^\/+/, '');
    if (rel.includes('..')) continue;
    const dest = path.join(verifyDir, rel);
    fsSync.mkdirSync(path.dirname(dest), { recursive: true });
    fsSync.writeFileSync(dest, m[2] + '\n', 'utf8');
    written.push({ rel, dest, lines: m[2].split(/\r?\n/).length });
  }
  return written;
}

function formatSteeringAddendum(steeringLog: string[]): string {
  if (steeringLog.length === 0) return '';
  return [
    '',
    '## HIGHEST-PRIORITY USER COURSE-CORRECTIONS & STEERING HINTS (MANDATORY)',
    ...steeringLog.map((s, idx) => `${idx + 1}. ${s}`),
  ].join('\n');
}

export interface RunAutonomousPipelineParams {
  config: Config;
  settings: LoadedSettings;
  input: string;
  prompt_id: string;
  resumedSessionData?: ResumedSessionData;
  steerController?: AutonomousSteerController;
  resumeFromState?: PipelineCheckpointState;
}

/**
 * End-to-End Autonomous, Steerable & Checkpointed 5-Stage Clean-Room Pipeline.
 */
export async function runAutonomousPipeline(
  params: RunAutonomousPipelineParams,
): Promise<void> {
  const vars = [
    'GEMINI_BENCHMARK_TRACE_FILE',
    'GEMINI_DUMP_API_DIR',
    'GEMINI_READABLE_TRACE_DIR',
    'GEMINI_ACTIVE_PASS_ID',
    'GEMINI_THINKING_LEVEL',
  ];
  try {
    await withPipelineLock(params.config.getTargetDir(), async () => {
      const previous = vars.map((name) => [name, process.env[name]] as const);
      try {
        await executeAutonomousPipeline(params);
      } finally {
        for (const [name, value] of previous) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    });
  } catch (error) {
    const failure =
      isRecord(error) && error['code'] === 'ELOCKED'
        ? new Error(
            'This workspace has an active autonomous pipeline. Inspect the current run before resuming.',
          )
        : error;
    if (!params.steerController) throw failure;
    params.steerController.emit(
      'error',
      failure instanceof Error ? failure.message : String(failure),
    );
  }
}

async function executeAutonomousPipeline(
  params: RunAutonomousPipelineParams,
): Promise<void> {
  const { config, settings, prompt_id } = params;
  const steer = params.steerController ?? new AutonomousSteerController();
  const rootDir = config.getTargetDir();
  const model = config.getModel() || 'gemini-4-carbon';
  const helperModel = process.env['GEMINI_HELPER_MODEL'] || model;

  let state: PipelineCheckpointState;
  if (params.resumeFromState) {
    state = {
      ...params.resumeFromState,
      status: 'running',
    };
    if (params.input.trim()) {
      state.steeringLog.push(params.input.trim());
    }
    steer.emit(
      'stage',
      `[AutoPipeline:RESUME] Resuming run ${state.runId} (completed milestones: ${state.completedMilestones.join(', ') || 'none'})`,
    );
  } else {
    const runId = new Date().toISOString().replace(/[:.]/g, '-');
    const outDir = path.join(rootDir, '.gemini', 'pipeline', runId);
    const traceFile =
      process.env['GEMINI_BENCHMARK_TRACE_FILE'] ||
      path.join(outDir, 'pipeline_trace.jsonl');
    const dumpDir =
      process.env['GEMINI_DUMP_API_DIR'] || path.join(outDir, 'api-dumps');
    state = {
      version: 1,
      runId,
      outDir,
      traceFile,
      dumpDir,
      status: 'running',
      input: params.input,
      stage1Done: false,
      milestones: [],
      completedMilestones: [],
      stage3Done: false,
      reviewVerdict: 'PENDING',
      stage4Done: false,
      stage5Done: false,
      verifyExit: null,
      steeringLog: [],
      updatedAt: new Date().toISOString(),
    };
  }

  await fs.mkdir(state.outDir, { recursive: true });
  await fs.mkdir(state.dumpDir, { recursive: true });
  await savePipelineState(rootDir, state);

  process.env['GEMINI_BENCHMARK_TRACE_FILE'] = state.traceFile;
  process.env['GEMINI_DUMP_API_DIR'] = state.dumpDir;
  const readableDir = path.join(state.outDir, 'readable');
  await fs.mkdir(readableDir, { recursive: true });
  process.env['GEMINI_READABLE_TRACE_DIR'] = readableDir;
  await writeLiveStatusDashboard(
    rootDir,
    state,
    'Stage 0: Workspace Scan & Compressed IR Sync',
  );

  const absorbPendingSteering = async () => {
    const queued = steer.drainQueued();
    const imm = steer.consumeImmediate();
    let added = false;
    for (const q of queued) {
      state.steeringLog.push(q);
      added = true;
    }
    if (imm) {
      state.steeringLog.push(imm);
      added = true;
    }
    if (added) {
      await savePipelineState(rootDir, state);
    }
    return { queued, imm };
  };

  steer.isRunning = true;
  steer.emit(
    'stage',
    `[AutoPipeline] Run=${state.runId} | Model=${model} (thinking=${config.getContentGenerator().getRequestMetadata?.({ model, contents: [] }).thinkingLevel ?? 'HIGH'}, KV-Memory ON) | Enter=排队 / Alt+M=立即纠偏 / 关闭后可 /resume pipeline`,
  );

  const envFacts = probeEnvironmentFacts(rootDir);
  const prevNoTests = process.env['GEMINI_AUTHOR_NO_TESTS'];
  const prevBatchMode = process.env['GEMINI_AUTHOR_BATCH_MODE'];
  const prevDeepThink = process.env['GEMINI_DEEP_THINK_PHASES'];

  try {
    // ── STAGE 0: Auto-sync Dense Logic IR cache for existing workspace files ──
    const beforeIrPath = path.join(state.outDir, 'before-dense-ir.md');
    let beforeText: string;
    if (fsSync.existsSync(beforeIrPath)) {
      beforeText = await fs.readFile(beforeIrPath, 'utf8');
    } else {
      const stage0 = await syncDenseLogicCache({
        config,
        rootDir,
        model: helperModel,
        outDir: state.outDir,
        traceFile: state.traceFile,
        stageTag: 'stage0',
        steer,
      });
      steer.emit(
        'info',
        `[AutoPipeline:stage0] Workspace scan: ${stage0.totalFiles} files (cacheHits=${stage0.cacheHits}, compiledNow=${stage0.compiledNow})`,
      );
      const snap = await buildCompressedWorkspaceSnapshot(rootDir, 'BEFORE');
      beforeText = snap.text;
      await fs.writeFile(beforeIrPath, beforeText, 'utf8');
    }
    let latestIrStats = await materializeCompressedIrMirror(
      rootDir,
      state.outDir,
    );
    await writeLiveStatusDashboard(
      rootDir,
      state,
      'Stage 1: Clean-Room Formal Spec & Single-Component Milestones',
      latestIrStats,
    );

    // ── STAGE 1: Hierarchical Clean-Room Formal Specification & Fine-Grained Topology (ZERO code) ──
    const stage1aPath = path.join(state.outDir, 'stage1a-architecture.md');
    const stage1Path = path.join(state.outDir, 'stage1-formal-spec.md');
    let stage1ArchText = '';
    let stage1Text = '';

    if (state.stage1Done && fsSync.existsSync(stage1Path)) {
      stage1Text = await fs.readFile(stage1Path, 'utf8');
      stage1ArchText = fsSync.existsSync(stage1aPath)
        ? await fs.readFile(stage1aPath, 'utf8')
        : stage1Text;
      steer.emit(
        'info',
        `[AutoPipeline:stage1] Restored Stage-1 Formal Spec from checkpoint (${state.milestones.length} milestones).`,
      );
    } else {
      // ── STAGE 1A: Global Architecture, Contracts, Invariants & Fine-Grained Single-Responsibility File Topology ──
      // CRITICAL: NEVER mention any follow-up audit/refinement rounds here! Treat Round 0 as the ONE AND ONLY
      // final shot so the model gives 100% effort upfront without slacking off!
      const stage1aSystem = [
        'You are Stage-1A Clean-Room Formal Specification & Fine-Grained System Architect.',
        'You are given ONLY the user requirements and local toolchain facts — ZERO source code.',
        'Treat this as your ONE AND ONLY FINAL architectural submission — make every decision, abstraction, interface, and file boundary 100% exhaustive, fine-grained, and production-ready right now!',
        'Produce a rigorous, exhaustive, zero-ambiguity External Formal Specification & STRICT BOTTOM-UP Layered Architecture Contract:',
        '1. **Strict Acyclic Subsystem Layering DAG & Permanent Modular Build System (ZERO DEMO-FIRST PROTOTYPING!)**:',
        '   - NEVER design a "demo / toy prototype first, then rewrite iteratively" workflow!',
        '   - NEVER schedule a throwaway entry point or temporary simplified build file in early milestones just to produce a fake early demo!',
        '   - Decompose the system into an acyclic bottom-up Subsystem DAG where each subsystem owns its OWN permanent, final-quality build/package definition wired cleanly into the project root build system, and the top-level final executable/application entry point is assembled ONLY at the very top layer once every lower layer is 100% finalized.',
        '2. **STRICT SINGLE-RESPONSIBILITY FINE-GRAINED FILE DECOMPOSITION (ANTI-GOD-FILE / ANTI-UMBRELLA-FILE LAW)**:',
        '   - **One distinct algorithm, data structure, codec/serializer, execution operator, state machine, protocol handler, storage/resource manager, or service = ONE dedicated cohesive module** (e.g., its own dedicated interface + implementation file pair, or its own standalone source file).',
        '   - **EXPLICITLY FORBIDDEN**: NEVER merge multiple independent algorithms, data structures, codecs, operators, type families, or unrelated utilities into a single umbrella/kitchen-sink/god file! NEVER create catch-all `utils.*` / `misc.*` / `helpers.*` dumping grounds or combine 3–6 distinct mechanisms into one combined file just to shrink the file count.',
        '   - **NATURAL INDUSTRIAL GRANULARITY (ZERO ARTIFICIAL UPPER CAP)**: Match the fine-grained modularity of mature industrial open-source repositories where every file owns one clear responsibility so the implementer can dedicate full engineering depth to each mechanism without compressing or cutting corners. A tiny utility naturally has a handful of files; a medium library has dozens; a large multi-subsystem industrial system naturally decomposes into as many fine-grained single-responsibility files and subsystems as its architectural complexity genuinely requires — NEVER artificially coarsen or merge files to fit a small milestone count!',
        '3. **Exact Complete Directory & File Topology** (list EVERY permanent file across every subsystem), **Public API / Binary / Wire / CLI Contracts**, **Mathematically Falsifiable Formal Invariants (`I1..Ik`)**, **Forbidden Anti-Patterns (`P1..Pm`)**, and **External Formal Verification Proof Gates (`V1..Vq` Positive + `N1..Nr` Mandatory Negative Counterexample/Mutation Proofs)**.',
        '4. **Scale-Adaptive Output Format (AUTOMATICALLY PREVENTS OUTPUT COMPRESSION)**:',
        '   - **Case A — Small / Single-Subsystem Task (<= 12 fine-grained single-responsibility components total)**: Emit the exhaustive `<<<MILESTONE: M1 | Short Title>>> ... <<<END_MILESTONE>>>` blocks directly right here (strictly 1 single-responsibility component = at most 1–2 primary source files per milestone, each with interfaces, `C1..Cm` production capability inventory, `E1..Ek` boundary checklist, and real build verification command).',
        '   - **Case B — Multi-Subsystem / Large Architecture (> 12 fine-grained single-responsibility components)**: Do **NOT** cram per-milestone expansions into this document (doing so creates output-length pressure that tempts you to merge files into god-files!). Instead, emit the COMPLETE fine-grained directory tree and EVERY subsystem in strict bottom-up topological order wrapped strictly as:',
        '     <<<SUBSYSTEM: S1 | Subsystem Name>>>',
        '     - Build Target & Build Definition File: <exact permanent target and build file>',
        '     - Dependencies: <strictly lower layers only>',
        '     - Fine-Grained Single-Responsibility Components (1 distinct mechanism = 1 component = at most 1–2 primary source files; NEVER bundle multiple independent mechanisms into one component):',
        '       - C1: `<exact file path(s)>` — <exact single responsibility, key data structures/algorithms, and coupling contract>',
        '       - C2: `<exact file path(s)>` — <exact single responsibility, key data structures/algorithms, and coupling contract>',
        '       ...',
        '     <<<END_SUBSYSTEM>>>',
        '5. Author AI is PHYSICALLY FORBIDDEN from writing test files (`GEMINI_AUTHOR_NO_TESTS=1`).',
      ].join('\n');

      if (state.stage1aDone && fsSync.existsSync(stage1aPath)) {
        stage1ArchText = await fs.readFile(stage1aPath, 'utf8');
        steer.emit(
          'info',
          '[AutoPipeline:stage1a] Restored Stage-1A Global Architecture & Topology from checkpoint.',
        );
      } else {
        while (!state.stage1aDone) {
          await absorbPendingSteering();
          try {
            const s1a = await cleanRoomStreamCall({
              config,
              stageName: 'stage1a-architecture',
              model,
              thinkingLevel: 'HIGH',
              systemPrompt: stage1aSystem,
              userPrompt: `## LOCAL ENVIRONMENT & TOOLCHAIN FACTS\n${envFacts}\n\n## USER REQUIREMENTS\n${state.input}${formatSteeringAddendum(state.steeringLog)}`,
              outDir: state.outDir,
              traceFile: state.traceFile,
              steer,
              maxContinuations: 5,
              readablePath: path.join(readableDir, '00-stage1a-r00-initial.md'),
            });
            stage1ArchText = s1a.text;
            const parsedSubs = parseSubsystems(stage1ArchText);
            const parsedDirectMs = parseMilestones(stage1ArchText);
            if (
              stage1ArchText.trim().length < 500 ||
              (state.input.length >= 2000 &&
                parsedSubs.length === 0 &&
                parsedDirectMs.length === 0)
            ) {
              throw new Error(
                `Stage-1A Architecture Spec incomplete (len=${stage1ArchText.length}, subsystems=${parsedSubs.length}, milestones=${parsedDirectMs.length}); refusing to fall back to dummy M1.`,
              );
            }
            state.stage1aDone = true;
            state.stage1aAuditRound = 0;
            state.stage1aConverged = false;
            state.stage1bCompletedBatches = state.stage1bCompletedBatches ?? [];
            await savePipelineState(rootDir, state);
          } catch (err) {
            if (err instanceof ImmediateSteerInterrupt) {
              steer.consumeImmediate();
              state.steeringLog.push(err.steerMessage);
              await savePipelineState(rootDir, state);
              steer.emit(
                'steer',
                '[AutoPipeline:stage1a] Re-running Stage-1A Architecture with your immediate correction...',
              );
              continue;
            }
            throw err;
          }
        }
      }

      // ── STAGE 1A ROLLING ARCHITECTURAL AUDIT & DEEPENING LOOP (HIDDEN FROM MODEL!) ──
      // Never disclose total/remaining rounds to the model so it never slacks off on any pass.
      // Continuously rolls the latest architecture back through an independent Principal-Architect
      // critique until coarse/god files, overloaded components, missing abstractions, and
      // requirement gaps are genuinely driven to ZERO (up to maxAuditRounds, default 10 for large systems).
      let subsystems = parseSubsystems(stage1ArchText);
      const initialDirectMs = parseMilestones(stage1ArchText);
      const initialTotalComps = subsystems.reduce(
        (s, b) => s + b.componentCount,
        0,
      );

      const isLargeArch = subsystems.length >= 4 || initialTotalComps >= 20;
      const isMediumArch = !isLargeArch && subsystems.length >= 2;
      const minAuditRounds = isLargeArch
        ? Math.max(
            0,
            Number(process.env['GEMINI_STAGE1_MIN_AUDIT_ROUNDS'] ?? '3'),
          )
        : isMediumArch
          ? Math.max(
              0,
              Number(process.env['GEMINI_STAGE1_MIN_AUDIT_ROUNDS'] ?? '1'),
            )
          : 0;
      const maxAuditRounds = isLargeArch
        ? Math.max(
            minAuditRounds,
            Number(process.env['GEMINI_STAGE1_MAX_AUDIT_ROUNDS'] ?? '10'),
          )
        : isMediumArch
          ? Math.max(
              minAuditRounds,
              Number(process.env['GEMINI_STAGE1_MAX_AUDIT_ROUNDS'] ?? '5'),
            )
          : 0;

      if (
        maxAuditRounds > 0 &&
        !state.stage1aConverged &&
        subsystems.length > 0 &&
        initialDirectMs.length <
          Math.max(1, Math.floor(initialTotalComps * 0.8))
      ) {
        // CRITICAL: Prompt NEVER mentions round numbers, caps, or remaining retries!
        // Uses INCREMENTAL PATCHES on an APPEND-ONLY KV-CACHED CONVERSATION so the model NEVER
        // wastes tokens re-emitting unchanged sections and achieves 85%-95% KV prefix cache hits!
        const stage1aAuditSystem = [
          'You are an Independent Principal Systems Architect conducting a ruthless final Architecture & Granularity Gate Audit.',
          'You are given the complete User Requirements, Local Toolchain Facts, and the current candidate Architecture & Fine-Grained Subsystem Blueprint.',
          'Treat this audit as the FINAL sign-off gate before implementation begins — do NOT leave any flaw for later!',
          'Systematically audit the candidate blueprint across ALL FIVE mandatory structural dimensions:',
          '1. **Coarse File Granularity & God-File Audit**: Inspect EVERY subsystem and EVERY file/component (`C*`). Identify EVERY file that bundles multiple distinct algorithms, data structures, codecs, operators, state machines, protocol handlers, or unrelated responsibilities into one umbrella/kitchen-sink file. SPLIT every such file into focused, cohesive single-responsibility modules!',
          '2. **Overloaded Component Audit**: Identify EVERY single component whose implementation complexity is still too heavy to write at full battle-tested industrial depth in 1–2 files without cutting corners or compressing into a shallow demo. SPLIT it into clean collaborating single-responsibility modules!',
          '3. **Missing Abstractions & Decoupling Audit**: Identify repeated cross-module patterns, shared low-level primitives, policy/strategy interfaces, error/diagnostic contracts, or hidden coupling/cycles that MUST be abstracted into explicit interfaces or dedicated shared foundational modules, and update the acyclic bottom-up Subsystem DAG cleanly!',
          '4. **Missing Requirements & Operational Mechanisms Audit**: Cross-check EVERY sentence of the User Requirements against the blueprint. Find EVERY missing functional requirement, edge case, failure/recovery path, resource lifecycle/reclamation/eviction/backpressure policy, concurrency/isolation rule, binary/wire/CLI contract, invariant (`I*`), anti-pattern (`P*`), or verification gate (`V*`/`N*`), and fill EVERY gap completely!',
          '5. **Specification Precision & Anti-Ambiguity Audit**: Replace any vague hand-waving with exact data layouts, state transition rules, lock-ordering/concurrency invariants, error propagation contracts, and exact file-level coupling contracts.',
          '',
          '**STRICT INCREMENTAL-PATCH OUTPUT PROTOCOL (ZERO FULL-DOCUMENT RE-EMISSION!)**:',
          '- **FORBIDDEN**: NEVER copy-paste or re-emit unchanged sections or unchanged subsystems! Emit ONLY your findings and the surgical patch blocks below so 100% of your output budget goes to genuine architectural upgrades:',
          '1. Start with `## Architectural Audit Findings` enumerating EVERY concrete god-file split, overloaded component split, newly extracted abstraction, and filled gap (or explicitly write `NONE — zero structural defects remain` ONLY if truly zero defects remain).',
          '2. Emit ONLY the exact incremental patch blocks needed to apply your upgrades deterministically:',
          '   - To replace/upgrade a modified subsystem (include the complete updated `C1..Ck` component list for THAT modified subsystem ONLY):',
          '     <<<PATCH_SUBSYSTEM: S1 | Updated Subsystem Title>>>',
          '     ... complete updated body of S1 ...',
          '     <<<END_PATCH_SUBSYSTEM>>>',
          '   - To insert a brand-new subsystem (e.g., a newly extracted shared abstraction layer):',
          '     <<<ADD_SUBSYSTEM: S_NEW | New Subsystem Title | AFTER: S1>>>',
          '     ... complete body of S_NEW ...',
          '     <<<END_ADD_SUBSYSTEM>>>',
          '   - To surgically update a specific contract/layout/invariant snippet in the global sections:',
          '     <<<REPLACE_BLOCK>>>',
          '     <<<OLD>>>',
          '     ... exact existing text ...',
          '     <<<NEW>>>',
          '     ... exact replacement text ...',
          '     <<<END_REPLACE_BLOCK>>>',
          '   - To append new global abstractions, contracts, invariants (`I*`), anti-patterns (`P*`), or verification gates (`V*`/`N*`):',
          '     <<<APPEND_SECTION: Audit Addendum — New Abstractions, Contracts & Invariants>>>',
          '     ... new entries only ...',
          '     <<<END_APPEND_SECTION>>>',
          '3. End with an explicit final verdict line:',
          '   - Output `ARCHITECTURE_CONVERGED: NO` if you emitted ANY patches/splits/abstractions/gap-fills in this audit (newly split modules and newly introduced abstractions still need independent verification that no secondary gaps remain).',
          '   - Output `ARCHITECTURE_CONVERGED: YES` ONLY if your audit found ZERO coarse/god files, ZERO overloaded components, ZERO missing abstractions, and ZERO missing requirements (and emitted zero patches).',
        ].join('\n');

        // Maintain an append-only multi-turn audit conversation so Turn 1 (Env + Reqs + Base Blueprint)
        // stays 100% bit-for-bit immutable across ALL audit rounds -> 85%-95% KV Prefix Cache hit!
        const auditTurns: Content[] = [];
        let auditRound = state.stage1aAuditRound ?? 0;
        let lastPassChangedBlueprint = true;
        let lastPatchFeedback = '';

        while (auditRound < maxAuditRounds && !state.stage1aConverged) {
          auditRound++;
          await absorbPendingSteering();
          const rLabel = String(auditRound).padStart(2, '0');
          const beforeSubs = parseSubsystems(stage1ArchText);
          const beforeComps = beforeSubs.reduce(
            (s, b) => s + b.componentCount,
            0,
          );

          await writeLiveStatusDashboard(
            rootDir,
            state,
            `Stage 1A: Incremental Rolling Audit #${auditRound} (${beforeSubs.length} subsystems, ~${beforeComps} components — KV-cached delta patches)`,
            latestIrStats,
          );
          steer.emit(
            'stage',
            `[AutoPipeline:stage1a-audit-r${rLabel}] Incremental KV-cached architecture audit (current: ${beforeSubs.length} subsystems, ~${beforeComps} components, ${stage1ArchText.split(/\r?\n/).length}L)...`,
          );

          const deeperProbeNote = !lastPassChangedBlueprint
            ? '\n\n## ADDITIONAL ADVERSARIAL AUDIT DIRECTIVE\nThe previous check left the blueprint unchanged. Audit EVERY subsystem and EVERY single component one by one with extreme skepticism: check whether ANY file still merges 2+ independent algorithms/data structures/codecs/operators/services, whether ANY shared abstraction/interface layer is missing, or whether ANY subtle requirement, boundary case, concurrency hazard, or failure-recovery path is missing or hand-waved.'
            : '';

          const currentAuditPrompt =
            auditTurns.length === 0
              ? [
                  `## LOCAL ENVIRONMENT & TOOLCHAIN FACTS\n${envFacts}`,
                  `## USER REQUIREMENTS\n${state.input}${formatSteeringAddendum(state.steeringLog)}`,
                  `## CANDIDATE ARCHITECTURE & FINE-GRAINED SUBSYSTEM BLUEPRINT TO AUDIT\n${stage1ArchText}${deeperProbeNote}`,
                ].join('\n\n')
              : [
                  `## INCREMENTAL PATCHES APPLIED CLEANLY TO LIVE BLUEPRINT`,
                  lastPatchFeedback ||
                    '(Previous pass produced no structural patches.)',
                  `Current live architecture state: **${beforeSubs.length} subsystems, ~${beforeComps} fine-grained components (${stage1ArchText.split(/\r?\n/).length} lines)**.`,
                  formatSteeringAddendum(state.steeringLog),
                  `Now audit the UPDATED live architecture (incorporating all patches above) from a fresh critical angle across ALL FIVE dimensions (remaining god-files, overloaded components, missing abstractions/decoupling, missing requirements/edge cases/failure paths, and spec precision). Emit ONLY incremental delta patches for any remaining flaws — NEVER re-emit unchanged subsystems or sections!${deeperProbeNote}`,
                ].join('\n\n');

          try {
            const auditRes = await cleanRoomStreamCall({
              config,
              stageName: `stage1a-audit-r${rLabel}`,
              model,
              thinkingLevel: 'HIGH',
              systemPrompt: stage1aAuditSystem,
              userPrompt: currentAuditPrompt,
              priorTurns: auditTurns,
              outDir: state.outDir,
              traceFile: state.traceFile,
              steer,
              maxContinuations: 4,
              readablePath: path.join(
                readableDir,
                `00-stage1a-r${rLabel}-audit.md`,
              ),
            });

            // Append the EXACT server-executed turns (including any -contN turns and per-turn
            // thoughtSignatures) to preserve 100% bit-for-bit KV prefix continuity for the next round!
            auditTurns.push(...auditRes.committedTurns);

            const convergedMatch = auditRes.text.match(
              /ARCHITECTURE_CONVERGED:\s*(YES|NO)/i,
            );
            const claimedConverged =
              convergedMatch?.[1]?.toUpperCase() === 'YES';

            const patchResult = applyArchitecturePatches(
              stage1ArchText,
              auditRes.text,
            );
            let acceptedUpdate = false;

            if (patchResult.appliedCount > 0) {
              const candSubs = parseSubsystems(patchResult.updatedArch);
              const candComps = candSubs.reduce(
                (s, b) => s + b.componentCount,
                0,
              );
              if (
                candSubs.length >= Math.max(1, beforeSubs.length - 1) &&
                candComps >= beforeComps
              ) {
                stage1ArchText = patchResult.updatedArch;
                await fs.writeFile(stage1aPath, stage1ArchText, 'utf8');
                await fs.writeFile(
                  path.join(readableDir, '00-stage1a-architecture.md'),
                  stage1ArchText,
                  'utf8',
                );
                acceptedUpdate = true;
                lastPassChangedBlueprint = true;
                lastPatchFeedback = `Applied ${patchResult.appliedCount} incremental patch(es): ${patchResult.summary.join('; ')}. Topology evolved: ${beforeSubs.length} -> ${candSubs.length} subsystems, ~${beforeComps} -> ~${candComps} components.`;
                steer.emit(
                  'stage',
                  `[AutoPipeline:stage1a-audit-r${rLabel}] ${lastPatchFeedback} | claimedConverged=${claimedConverged}`,
                );
              } else {
                lastPassChangedBlueprint = false;
                lastPatchFeedback = `Patch guard rejected regressive component count (${candComps} < ${beforeComps}); previous blueprint preserved.`;
                steer.emit(
                  'info',
                  `[AutoPipeline:stage1a-audit-r${rLabel}] ${lastPatchFeedback}`,
                );
              }
            } else {
              // Fallback: if model still emitted a full <<<UPDATED_ARCHITECTURE_START>>> block, handle cleanly
              const updMatch = auditRes.text.match(
                /<<<UPDATED_ARCHITECTURE_START>>>\r?\n([\s\S]*?)\r?\n<<<UPDATED_ARCHITECTURE_END>>>/,
              );
              if (updMatch && updMatch[1].trim().length > 0) {
                const candidateArch = updMatch[1].trim();
                const candSubs = parseSubsystems(candidateArch);
                const candComps = candSubs.reduce(
                  (s, b) => s + b.componentCount,
                  0,
                );
                if (
                  candSubs.length >= Math.max(1, beforeSubs.length - 1) &&
                  candComps >= beforeComps &&
                  candidateArch.length >=
                    Math.floor(stage1ArchText.length * 0.85)
                ) {
                  stage1ArchText = candidateArch;
                  await fs.writeFile(stage1aPath, stage1ArchText, 'utf8');
                  await fs.writeFile(
                    path.join(readableDir, '00-stage1a-architecture.md'),
                    stage1ArchText,
                    'utf8',
                  );
                  acceptedUpdate = true;
                  lastPassChangedBlueprint =
                    candComps > beforeComps ||
                    candidateArch.length > stage1ArchText.length + 500;
                  lastPatchFeedback = `Applied fallback full-architecture upgrade: ${beforeSubs.length} -> ${candSubs.length} subsystems, ~${beforeComps} -> ~${candComps} components.`;
                }
              } else {
                lastPassChangedBlueprint = false;
                lastPatchFeedback = 'Zero incremental patch blocks emitted.';
              }
            }

            state.stage1aAuditRound = auditRound;
            if (
              claimedConverged &&
              !acceptedUpdate &&
              auditRound >= minAuditRounds
            ) {
              state.stage1aConverged = true;
              steer.emit(
                'stage',
                `[AutoPipeline:stage1a] Architecture CONVERGED cleanly after ${auditRound} rolling audit pass(es)!`,
              );
            } else if (claimedConverged && auditRound < minAuditRounds) {
              steer.emit(
                'info',
                `[AutoPipeline:stage1a-audit-r${rLabel}] Early convergence claim ignored (minAuditRounds=${minAuditRounds}); rolling another verification pass...`,
              );
            }
            await savePipelineState(rootDir, state);
          } catch (err) {
            if (err instanceof ImmediateSteerInterrupt) {
              steer.consumeImmediate();
              state.steeringLog.push(err.steerMessage);
              await savePipelineState(rootDir, state);
              auditRound--;
              steer.emit(
                'steer',
                `[AutoPipeline:stage1a-audit] Applying immediate steering and re-running audit pass...`,
              );
              continue;
            }
            throw err;
          }
        }
        state.stage1aConverged = true;
        await savePipelineState(rootDir, state);
      } else {
        await fs.writeFile(
          path.join(readableDir, '00-stage1a-architecture.md'),
          stage1ArchText,
          'utf8',
        );
      }

      subsystems = parseSubsystems(stage1ArchText);
      const directMilestones = parseMilestones(stage1ArchText);
      const totalEstimatedComponents = subsystems.reduce(
        (s, b) => s + b.componentCount,
        0,
      );

      if (
        subsystems.length > 0 &&
        directMilestones.length <
          Math.max(1, Math.floor(totalEstimatedComponents * 0.8))
      ) {
        // ── STAGE 1B: Batched Subsystem-Group Expansion into Exhaustive 1-to-1 Single-Responsibility Milestones ──
        const batches = groupSubsystemsIntoBatches(subsystems, 22, 30);
        steer.emit(
          'stage',
          `[AutoPipeline:stage1b] Fine-grained topology locked: ${subsystems.length} subsystems, ~${totalEstimatedComponents} single-responsibility components -> expanding in ${batches.length} KV-cached batch(es)...`,
        );

        const stage1bSystem = [
          'You are Stage-1B Clean-Room Fine-Grained Component Milestone Architect.',
          'You are given the locked Stage-1A Global Architecture, Complete Fine-Grained File Topology, Contracts, and Invariants.',
          'Your task is to expand EVERY SINGLE component (`C1..Ck`) in the assigned bottom-up subsystem batch into its OWN dedicated, exhaustive `<<<MILESTONE: M<n> | Short Title>>> ... <<<END_MILESTONE>>>` execution contract.',
          '**NON-NEGOTIABLE RULES**:',
          '1. **STRICT 1-TO-1 COVERAGE (ZERO MERGING / ZERO SKIPPING)**: Emit ONE dedicated `<<<MILESTONE>>>` block for EVERY SINGLE `C*` component listed in the assigned subsystem(s). NEVER merge two `C*` components back into a single milestone and NEVER skip any component!',
          '2. **STRICTLY AT MOST 1–2 PRIMARY SOURCE FILES PER MILESTONE**: Each milestone implements ONLY that single-responsibility component (e.g., 1 interface + 1 implementation, or 1 standalone module, plus at most 1 build-registration edit when wiring into its subsystem build file).',
          "3. **EXACT BACKTICK DISCIPLINE**: Inside each milestone block, wrap ONLY this milestone's own target source files and already-built lower-layer files in backticks (do NOT wrap future unbuilt filenames in backticks).",
          '4. **EXHAUSTIVE PRODUCTION SPEC PER COMPONENT**: Every milestone block MUST contain:',
          '   - Exact permanent files to create/register for this single-responsibility component.',
          '   - Exact public interfaces, internal data/state contracts, and behavioral invariants.',
          '   - **Production Capability Inventory (`C1..Cm`)**: enumerate EVERY real operational mechanism, lifecycle/reclamation/eviction policy, concurrency/isolation behavior, hot/cold path separation, diagnostic hook, and failure/recovery mode that distinguishes a battle-tested production component from a shallow textbook demo.',
          '   - **Mandatory Boundary & Edge-Case Checklist (`E1..Ek`)**: enumerate every domain-relevant boundary condition, malformed input, overflow/limit, resource exhaustion, partial failure, concurrency/state hazard, and degenerate case.',
          '   - Exact real module/target build verification command (using the probed local toolchain environment).',
          '5. Wrap EVERY milestone strictly as:\n   <<<MILESTONE: M<n> | Short Title>>>\n   ...\n   <<<END_MILESTONE>>>',
        ].join('\n');

        // Immutable shared prefix across ALL Stage-1B turns inside an append-only multi-turn session.
        // Empirical proof on Gemini-4 implicit caching: `contents[0]` MUST remain 100% bit-for-bit
        // identical across turns AND model turns MUST preserve `thoughtSignature` -> 85%-95% KV cache hit!
        const sharedStage1bPrefix = [
          `## LOCAL ENVIRONMENT & TOOLCHAIN FACTS\n${envFacts}`,
          `## USER REQUIREMENTS\n${state.input}${formatSteeringAddendum(state.steeringLog)}`,
          `## STAGE-1A GLOBAL ARCHITECTURE, CONTRACTS, INVARIANTS & FINE-GRAINED FILE TOPOLOGY (IMMUTABLE)\n${stage1ArchText}`,
        ].join('\n\n');

        // Helper: split any oversized subsystem (>14 components) into <=14-component slices so every
        // single Stage-1B turn finishes cleanly in ~3-6 min with ZERO upstream 502 drops!
        const splitSubsystemForTurn = (
          sub: SubsystemBlock,
          maxCompsPerTurn = 14,
        ): Array<{ label: string; count: number; text: string }> => {
          const lines = sub.body.split(/\r?\n/);
          const compIdx: number[] = [];
          for (let li = 0; li < lines.length; li++) {
            if (
              /^\s*[-*]\s*(?:\*\*)?(?:C|COMP|Component)[_\s-]?\d+\b/i.test(
                lines[li],
              )
            ) {
              compIdx.push(li);
            }
          }
          if (compIdx.length <= maxCompsPerTurn) {
            return [
              {
                label: sub.id,
                count: Math.max(1, compIdx.length || sub.componentCount),
                text: `<<<SUBSYSTEM: ${sub.id} | ${sub.title}>>>\n${sub.body}\n<<<END_SUBSYSTEM>>>`,
              },
            ];
          }
          const headerLines = lines.slice(0, compIdx[0]);
          const totalParts = Math.ceil(compIdx.length / maxCompsPerTurn);
          const balancedSize = Math.ceil(compIdx.length / totalParts);
          const slices: Array<{ label: string; count: number; text: string }> =
            [];
          for (let partIdx = 0; partIdx < totalParts; partIdx++) {
            const start = partIdx * balancedSize;
            const end = Math.min(compIdx.length, start + balancedSize);
            if (start >= compIdx.length) break;
            const fromLine = compIdx[start];
            const toLine = end < compIdx.length ? compIdx[end] : lines.length;
            const partNum = partIdx + 1;
            const sliceBody = [
              ...headerLines,
              ...lines.slice(fromLine, toLine),
            ].join('\n');
            slices.push({
              label: `${sub.id}-part${partNum}of${totalParts}`,
              count: end - start,
              text: `<<<SUBSYSTEM: ${sub.id} (Part ${partNum}/${totalParts}) | ${sub.title}>>>\n${sliceBody}\n<<<END_SUBSYSTEM>>>`,
            });
          }
          return slices;
        };

        const batchTexts: string[] = [];
        const allExpandedMilestones: Milestone[] = [];
        let nextMilestoneIdx = 1;
        const completedBatchSet = new Set(state.stage1bCompletedBatches ?? []);
        let stage1bTurns: Content[] = [];
        let stage1bLastPromptTokens = 0;

        for (let bIdx = 0; bIdx < batches.length; bIdx++) {
          const batch = batches[bIdx];
          const batchLabel = String(bIdx + 1).padStart(2, '0');
          const batchStageName = `stage1b-milestones-b${batchLabel}`;
          const batchPath = path.join(state.outDir, `${batchStageName}.md`);
          const batchReadable = path.join(
            readableDir,
            `00-${batchStageName}.md`,
          );
          const batchCompCount = batch.reduce(
            (s, b) => s + b.componentCount,
            0,
          );

          await writeLiveStatusDashboard(
            rootDir,
            state,
            `Stage 1B: Expanding Fine-Grained Milestones Batch ${bIdx + 1}/${batches.length} (${batch.map((s) => s.id).join(', ')}, ~${batchCompCount} components)`,
            latestIrStats,
          );

          let batchText = '';
          if (completedBatchSet.has(bIdx) && fsSync.existsSync(batchPath)) {
            batchText = await fs.readFile(batchPath, 'utf8');
            steer.emit(
              'info',
              `[AutoPipeline:${batchStageName}] Restored from checkpoint.`,
            );
          } else {
            // Pack subsystems in this batch into <=14-component append-only turns on the shared KV session
            const rawSlices = batch.flatMap((sub) =>
              splitSubsystemForTurn(sub, 14),
            );
            const turnGroups: Array<{
              label: string;
              count: number;
              texts: string[];
            }> = [];
            for (const sl of rawSlices) {
              const prev = turnGroups[turnGroups.length - 1];
              if (prev && prev.count + sl.count <= 14) {
                prev.label = `${prev.label}+${sl.label}`;
                prev.count += sl.count;
                prev.texts.push(sl.text);
              } else {
                turnGroups.push({
                  label: sl.label,
                  count: sl.count,
                  texts: [sl.text],
                });
              }
            }

            const turnOutputs: string[] = [];
            let batchStartMilestoneIdx = nextMilestoneIdx;

            for (let tIdx = 0; tIdx < turnGroups.length; tIdx++) {
              const tg = turnGroups[tIdx];
              const turnStageName =
                turnGroups.length === 1
                  ? batchStageName
                  : `${batchStageName}-p${tIdx + 1}`;
              const turnFilePath = path.join(
                state.outDir,
                `${turnStageName}.md`,
              );
              const turnReadable =
                turnGroups.length === 1
                  ? batchReadable
                  : path.join(readableDir, `00-${turnStageName}.md`);

              // Resume-friendly sub-turn checkpoint: skip sub-turn if already completed cleanly on disk
              if (fsSync.existsSync(turnFilePath)) {
                const existingTurnText = await fs.readFile(
                  turnFilePath,
                  'utf8',
                );
                const existingParsed = parseMilestones(existingTurnText);
                if (existingParsed.length >= tg.count) {
                  steer.emit(
                    'info',
                    `[AutoPipeline:${turnStageName}] Restored completed sub-turn from disk (${existingParsed.length} milestones).`,
                  );
                  turnOutputs.push(existingTurnText);
                  batchStartMilestoneIdx += existingParsed.length;
                  continue;
                }
              }

              // Reset append-only session ONLY if approaching 550K tokens (keeps 85%-95% cache hit across all turns!)
              if (
                stage1bTurns.length > 0 &&
                stage1bLastPromptTokens >= 550_000
              ) {
                stage1bTurns = [];
                stage1bLastPromptTokens = 0;
              }

              let turnDone = false;
              while (!turnDone) {
                await absorbPendingSteering();
                const turnTask = [
                  `# ACTIVE STAGE-1B EXPANSION TURN (${tg.label}, ~${tg.count} components)`,
                  `Expand ALL components listed below into exhaustive 1-to-1 \`<<<MILESTONE: M<n> | Short Title>>> ... <<<END_MILESTONE>>>\` blocks, numbering sequentially starting at **M${batchStartMilestoneIdx}**:`,
                  '',
                  ...tg.texts,
                  '',
                  `Output ONLY the complete \`<<<MILESTONE: ...>>> ... <<<END_MILESTONE>>>\` blocks for every component above (strict 1-to-1 coverage, ZERO merging, ZERO omissions).`,
                ].join('\n');

                const userPromptForTurn =
                  stage1bTurns.length === 0
                    ? `${sharedStage1bPrefix}\n\n${turnTask}`
                    : `${formatSteeringAddendum(state.steeringLog)}\n${turnTask}`.trim();

                try {
                  const s1b = await cleanRoomStreamCall({
                    config,
                    stageName: turnStageName,
                    model,
                    thinkingLevel: 'HIGH',
                    systemPrompt: stage1bSystem,
                    userPrompt: userPromptForTurn,
                    priorTurns: stage1bTurns,
                    outDir: state.outDir,
                    traceFile: state.traceFile,
                    steer,
                    maxContinuations: 4,
                    readablePath: turnReadable,
                  });
                  const parsedTurn = parseMilestones(s1b.text);
                  if (parsedTurn.length === 0) {
                    throw new Error(
                      `Stage-1B turn ${turnStageName} produced 0 valid <<<MILESTONE>>> blocks.`,
                    );
                  }
                  // Append the EXACT server-executed turns (including any -contN turns and per-turn
                  // thoughtSignatures) so contents[0..N] stays 100% bit-for-bit immutable for KV cache!
                  stage1bTurns.push(...s1b.committedTurns);
                  stage1bLastPromptTokens = s1b.promptTokens;
                  turnOutputs.push(s1b.text);
                  batchStartMilestoneIdx += parsedTurn.length;
                  turnDone = true;
                } catch (err) {
                  if (err instanceof ImmediateSteerInterrupt) {
                    steer.consumeImmediate();
                    state.steeringLog.push(err.steerMessage);
                    await savePipelineState(rootDir, state);
                    steer.emit(
                      'steer',
                      `[AutoPipeline:${turnStageName}] Re-running turn with your immediate correction...`,
                    );
                    continue;
                  }
                  throw err;
                }
              }
            }

            batchText = turnOutputs.join('\n\n');
            await fs.writeFile(batchPath, batchText, 'utf8');
            if (turnGroups.length > 1) {
              await fs.writeFile(batchReadable, batchText, 'utf8');
            }
            completedBatchSet.add(bIdx);
            state.stage1bCompletedBatches = [...completedBatchSet].sort(
              (a, b) => a - b,
            );
            await savePipelineState(rootDir, state);
          }

          batchTexts.push(
            `## Stage-1B Batch ${bIdx + 1}/${batches.length} (${batch.map((s) => `${s.id}: ${s.title}`).join(' + ')})\n\n${batchText}`,
          );
          const parsedBatch = parseMilestones(batchText);
          for (const pm of parsedBatch) {
            allExpandedMilestones.push({
              id: `M${nextMilestoneIdx++}`,
              title: pm.title,
              body: pm.body,
            });
          }
        }

        state.milestones = allExpandedMilestones;
        stage1Text = [
          stage1ArchText,
          '',
          '---',
          '',
          `# Expanded Strict Bottom-Up Single-Responsibility Milestones (M1..M${allExpandedMilestones.length})`,
          '',
          ...batchTexts,
        ].join('\n');
      } else {
        // Small / single-subsystem task: milestones were already emitted directly in Stage 1A
        state.milestones =
          directMilestones.length > 0
            ? directMilestones.map((m, i) => ({
                id: `M${i + 1}`,
                title: m.title,
                body: m.body,
              }))
            : [
                {
                  id: 'M1',
                  title: 'Complete Production Implementation',
                  body: 'Implement 100% of the production codebase specified in Stage-1 Formal Specification and verify clean compilation.',
                },
              ];
        stage1Text = stage1ArchText;
      }

      await fs.writeFile(stage1Path, stage1Text, 'utf8');
      await fs.writeFile(
        path.join(readableDir, '00-stage1-formal-spec.md'),
        stage1Text,
        'utf8',
      );
      state.stage1Done = true;
      await savePipelineState(rootDir, state);
      await writeLiveStatusDashboard(
        rootDir,
        state,
        `Stage 1 DONE (${state.milestones.length} fine-grained single-responsibility milestones) -> Starting Stage 2`,
        latestIrStats,
      );
    }

    const stage1CompactSpec = buildCompactStage1Summary(
      stage1ArchText,
      stage1Text,
      state.milestones,
    );

    steer.emit(
      'stage',
      `[AutoPipeline:stage1] Milestones (${state.milestones.length}): ${state.milestones.map((m) => `${m.id}:${m.title}`).join(' -> ')}`,
    );

    // ── STAGE 2: Autonomous Multi-Milestone Author AI (PHYSICAL NO-TESTS GUARD) ──
    process.env['GEMINI_AUTHOR_NO_TESTS'] = '1';
    process.env['GEMINI_AUTHOR_BATCH_MODE'] = '1';
    if (!process.env['GEMINI_DEEP_THINK_PHASES']) {
      process.env['GEMINI_DEEP_THINK_PHASES'] = '2';
    }

    // Pin genuine verbatim user requirement & steering directives cleanly in KV Store
    // (keeps .gemini/USER_DIRECTIVES.md 100% pure without internal milestone prompt spam)
    try {
      const pinnedItems: Array<{
        key: string;
        value: string;
        kind: 'spec';
        turn: number;
        summary: string;
        tags: string[];
      }> = [
        {
          key: 'spec:user-requirement',
          value: state.input,
          kind: 'spec',
          turn: 0,
          summary: state.input.slice(0, 140).replace(/\s+/g, ' '),
          tags: ['pinned', 'requirements', 'user-directive'],
        },
      ];
      state.steeringLog.forEach((msg, i) => {
        pinnedItems.push({
          key: `user:steer-${i + 1}`,
          value: msg,
          kind: 'spec',
          turn: i + 1,
          summary: msg.slice(0, 140).replace(/\s+/g, ' '),
          tags: ['pinned', 'steering', 'user-directive'],
        });
      });
      kvPutBatch(rootDir, pinnedItems);
    } catch {
      // non-fatal KV pin
    }

    let authorSessionInitialized = false;
    let milestonesInCurrentEpoch = 0;
    let pendingToolResponseParts: Part[] = [];
    let interruptedAuthorRequest:
      | (InterruptedAuthorRequest & { passId: string })
      | undefined;
    if (params.resumeFromState) {
      const nextMilestone = state.milestones.find(
        (milestone) => !state.completedMilestones.includes(milestone.id),
      );
      if (nextMilestone) {
        const passId = `milestone-${nextMilestone.id}`;
        const metadata = config
          .getContentGenerator()
          .getRequestMetadata?.({ model, contents: [] });
        if (metadata?.model) {
          const recovery = await loadInterruptedAuthorRequest({
            dumpDir: state.dumpDir,
            passId,
            provider: metadata.provider,
            model: metadata.model,
            thinkingLevel: metadata.thinkingLevel,
          });
          if (recovery) {
            const client = config.getGeminiClient();
            await client.resetChat();
            client.setHistory(recovery.history);
            resetKvSyncWatermark(rootDir);
            authorSessionInitialized = true;
            interruptedAuthorRequest = { ...recovery, passId };
            steer.emit(
              'info',
              `[AutoPipeline:RESUME] Restored interrupted ${passId} request ${recovery.callSeq} with ${recovery.history.length} immutable history turns. Completed planning is retained.`,
            );
          }
        }
      }
    }
    const EPOCH_MAX_MILESTONES = Math.max(
      2,
      Number(process.env['GEMINI_EPOCH_MAX_MILESTONES'] || '8') || 8,
    );
    const EPOCH_PROMPT_TOKEN_THRESHOLD = Math.max(
      250_000,
      Number(process.env['GEMINI_EPOCH_PROMPT_TOKEN_THRESHOLD'] || '450000') ||
        450_000,
    );
    const EPOCH_IR_MAX_BYTES = Math.max(
      80_000,
      Number(process.env['GEMINI_EPOCH_IR_MAX_BYTES'] || '260000') || 260_000,
    );

    const runAuthorPass = async (
      passId: string,
      promptText: string,
      opts: {
        forceReset?: boolean;
        deepThinkPhases?: number;
        canEarlyExitOnCleanTools?: () => Promise<boolean>;
      } = {},
    ) => {
      const client = config.getGeminiClient();
      const recovery =
        interruptedAuthorRequest?.passId === passId
          ? interruptedAuthorRequest
          : undefined;
      const forceReset = Boolean(opts.forceReset) && !recovery;
      if (forceReset || !authorSessionInitialized) {
        pendingToolResponseParts = [];
        await client.resetChat();
        resetKvSyncWatermark(rootDir);
        authorSessionInitialized = true;
        milestonesInCurrentEpoch = 0;
      }
      const effectiveDeepThink = recovery
        ? recovery.deepThinkPhases
        : opts.deepThinkPhases !== undefined
          ? opts.deepThinkPhases
          : Number(process.env['GEMINI_DEEP_THINK_PHASES'] || '2');
      const fusedParts =
        pendingToolResponseParts.length > 0
          ? pendingToolResponseParts
          : undefined;
      let nextPendingParts: Part[] = [];
      steer.emit(
        'stage',
        `[AutoPipeline:author:${passId}] Launching Author Pass (NO_TESTS=1, DeepThink=${effectiveDeepThink}, KV-Prefix=${forceReset ? 'CLEAN_EPOCH' : 'CONTINUOUS'}${fusedParts ? '+FUSED_TOOL_RESP' : ''}, KV-Memory=ON)...`,
      );
      process.env['GEMINI_ACTIVE_PASS_ID'] = passId;
      const stepAc = steer.createStepAbortController();
      try {
        await runNonInteractive({
          config,
          settings,
          input: promptText,
          inputParts: recovery?.pendingParts,
          initialDeepThinkPhase: recovery?.deepThinkPhase,
          prompt_id: `${prompt_id}-${passId}`,
          externalAbortSignal: stepAc.signal,
          deepThinkPhasesOverride: effectiveDeepThink,
          prependParts: fusedParts,
          canEarlyExitOnCleanTools: opts.canEarlyExitOnCleanTools,
          onEarlyExitToolResponses: (parts) => {
            nextPendingParts = parts;
          },
        });
        pendingToolResponseParts = nextPendingParts;
        interruptedAuthorRequest = undefined;
      } catch (err) {
        // If pass was interrupted after chat committed the fused tool response, don't replay stale parts
        const hist = client.getHistory();
        const lastTurn = hist[hist.length - 1];
        const lastHasUnansweredCall =
          lastTurn?.role === 'model' &&
          Boolean(lastTurn.parts?.some((p) => Boolean(p.functionCall)));
        if (!lastHasUnansweredCall) {
          pendingToolResponseParts = [];
        }
        throw err;
      }
    };

    const STANDARD_SYSTEM_HEADERS = new Set([
      'assert.h',
      'ctype.h',
      'errno.h',
      'fcntl.h',
      'float.h',
      'inttypes.h',
      'limits.h',
      'math.h',
      'pthread.h',
      'signal.h',
      'stdarg.h',
      'stdbool.h',
      'stddef.h',
      'stdint.h',
      'stdio.h',
      'stdlib.h',
      'string.h',
      'strings.h',
      'time.h',
      'unistd.h',
      'windows.h',
      'winsock2.h',
      'ws2tcpip.h',
    ]);

    const authorRulesBlock = [
      `## MANDATORY AUTHOR EXECUTION RULES`,
      `1. **STRICT BOTTOM-UP FINAL-QUALITY CODE (ZERO DEMO / ZERO THROWAWAY REWRITES)**: Write FINAL, permanent, production-grade code and modular per-subsystem build targets from the bottom up. NEVER write a throwaway demo entry point or temporary simplified build file just to iterate later—each layer builds its own real permanent target cleanly and NEVER rewrites finished lower layers!`,
      `2. **COMPRESSED LOGIC FOR ANALYSIS, RAW SOURCE ONLY ON BACKTRACK**: Analyze existing architecture globally from the High-Density Compressed Logic Representation in context; only load verbatim L2 raw source (via \`read_context_bundle\` / \`batch_ops.reads\` / \`kv_memory\`) for specific files you are directly editing or coupling against.`,
      `3. **PACED STREAMING WRITES AND BATCHED SURGICAL FIXES**: Stream at most 1–2 primary files through exact \`<<<WRITE_FILE: relative/path >>> ... <<<END_WRITE_FILE: relative/path >>>\` fences. For localized fixes and build registration, use \`batch_ops({ replacements: [{file_path, old_string, new_string}], commands: [...] })\` so the precise edits and real build run in one call. Batch all required raw reads in \`batch_ops.reads\`. Standalone reads, shell calls, edits, and task-title updates are unavailable in Author mode. Report status in ordinary response text without a tool call. ZERO stubs or TODOs.`,
      `4. **STRICT SEPARATION OF DUTIES (NO TESTS)**: You are PHYSICALLY FORBIDDEN from writing test/spec/verify files (\`GEMINI_AUTHOR_NO_TESTS=1\`).`,
      `5. **ANTI-DEMO PRODUCTION DEPTH & HIGH LOGIC DENSITY (ZERO SHALLOW SKETCHES, ZERO BOILERPLATE PADDING)**: Every single file in this component MUST be a genuine, battle-tested production engineering implementation—NEVER a minimal toy/textbook wrapper, simplified homework sketch, or compressed happy-path approximation. Before writing code, exhaustively plan EVERY file's complete capabilities (\`C1..Cm\`), internal data structures, state machines, hot/cold paths, lifecycle/reclamation/eviction policies, concurrency/isolation strategy, observability, and every boundary condition (\`E1..Ek\`), then implement 100% of that locked plan faithfully with ZERO silent simplification. Eliminate repetitive low-density boilerplate (e.g., duplicated long switch/if-else lookup ladders or copy-pasted wrappers) using compact data-driven tables, declarative mappings, or macro/template tables.`,
      `6. **CONSOLIDATED REAL BUILD & CLEANLINESS GATE (ZERO EXTRA CHECK TURNS)**: Chain this layer's real compilation/build command AND any static cleanliness verification (e.g. zero-TODO check) into **ONE single \`batch_ops({ commands: [...] })\` call**—NEVER emit a separate tiny follow-up turn just to run grep or re-check build! Resolve all errors before finishing this milestone.`,
    ].join('\n');

    for (let idx = 0; idx < state.milestones.length; idx++) {
      const ms = state.milestones[idx];
      if (state.completedMilestones.includes(ms.id)) {
        steer.emit(
          'info',
          `[AutoPipeline:stage2] Skipping completed milestone ${ms.id} (from checkpoint).`,
        );
        continue;
      }

      await absorbPendingSteering();
      if (steer.isUserCancelled()) break;

      // Epoch-Based Compressed Representation Refresh:
      // Within an Epoch (up to EPOCH_MAX_MILESTONES and <550K prompt tokens), keep the exact
      // immutable KV prefix untouched for 80%-95% KV Prefix Cache hit rate. At an Epoch
      // boundary, batch-compile new files into L1 High-Density Compressed Logic Representation
      // and open a Clean Epoch so Author AI always holds the entire repo's lossless logic
      // without raw source bloat across dozens of milestones.
      const lastPromptTokens = authorSessionInitialized
        ? config.getGeminiClient().getChat().getLastPromptTokenCount()
        : 0;
      const shouldStartCleanEpoch =
        !authorSessionInitialized ||
        milestonesInCurrentEpoch >= EPOCH_MAX_MILESTONES ||
        lastPromptTokens >= EPOCH_PROMPT_TOKEN_THRESHOLD;

      if (
        shouldStartCleanEpoch &&
        (authorSessionInitialized || state.completedMilestones.length > 0)
      ) {
        steer.emit(
          'stage',
          `[AutoPipeline:stage2:EPOCH] Batch-compiling uncompiled repo files into L1 Compressed Logic Representation before ${ms.id} (epochMilestones=${milestonesInCurrentEpoch}, promptTokens=${lastPromptTokens})...`,
        );
        await syncDenseLogicCache({
          config,
          rootDir,
          model: helperModel,
          outDir: state.outDir,
          traceFile: state.traceFile,
          stageTag: `stage2-epoch-${ms.id}`,
          steer,
          minBytesToInvokeLlm: 1,
          minFilesToInvokeLlm: 1,
        });
        latestIrStats = await materializeCompressedIrMirror(
          rootDir,
          state.outDir,
        );
      }

      const extractPriorityHintsFromMilestone = (body: string): string[] => {
        const hints = new Set<string>();
        const pathRe =
          /`([A-Za-z0-9_./-]+\.(?:h|hpp|hh|hxx|c|cc|cpp|cxx|ixx|rs|go|ts|tsx|js|py|lua|cmake|toml))`/g;
        let hm: RegExpExecArray | null;
        while ((hm = pathRe.exec(body)) !== null) {
          hints.add(hm[1].replaceAll('\\', '/').replace(/^\.\//, ''));
        }
        return [...hints];
      };

      const buildAuthorPromptForMilestone = async (
        freshEpoch: boolean,
      ): Promise<string> => {
        if (freshEpoch) {
          const curSnap = await buildCompressedWorkspaceSnapshot(
            rootDir,
            `CURRENT_STATE_BEFORE_${ms.id}`,
            EPOCH_IR_MAX_BYTES,
            extractPriorityHintsFromMilestone(ms.body),
          );
          return [
            `<preloaded_context>`,
            `## ENVIRONMENT FACTS\n${envFacts}`,
            `## STAGE-1 GLOBAL ARCHITECTURE, FINE-GRAINED TOPOLOGY, CONTRACTS & INVARIANTS (IMMUTABLE)\n${stage1ArchText}`,
            curSnap.fileCount > 0
              ? `## CURRENT CODEBASE TIERED L1/L0 COMPRESSED REPRESENTATION (${curSnap.fileCount} files, ${curSnap.totalLines} raw LOC — analyze globally here; recall any L0/L1/L2 file losslessly via \`kv_memory\` or \`batch_ops.reads\` ONLY when directly coupling/editing)\n${curSnap.text}`
              : `## CURRENT CODEBASE\n(Empty greenfield workspace)`,
            `</preloaded_context>`,
            ``,
            `# ORIGINAL USER REQUIREMENT (VERBATIM — NEVER FORGET)`,
            state.input,
            formatSteeringAddendum(state.steeringLog),
            ``,
            `# ACTIVE MILESTONE (${idx + 1}/${state.milestones.length}): ${ms.id} — ${ms.title}`,
            ms.body,
            ``,
            authorRulesBlock,
          ].join('\n');
        }
        return [
          `<preloaded_context>`,
          `Previous milestone(s) in this Epoch completed cleanly (exit=0) and remain live in your active KV-cached context above.`,
          `</preloaded_context>`,
          formatSteeringAddendum(state.steeringLog),
          ``,
          `# ACTIVE MILESTONE (${idx + 1}/${state.milestones.length}): ${ms.id} — ${ms.title}`,
          ms.body,
          ``,
          authorRulesBlock,
        ].join('\n');
      };

      let authorPrompt = await buildAuthorPromptForMilestone(
        shouldStartCleanEpoch,
      );

      const filesBeforeSet = new Set(
        (await listWorkspaceSourceFiles(rootDir)).map((p) =>
          p.replaceAll('\\', '/'),
        ),
      );

      // Deterministic Milestone Completion Gate (defined BEFORE execution so ZeroWasteGate
      // can skip redundant trailing summary turns immediately upon clean exit=0 build!).
      const checkMilestoneGate = async (): Promise<{
        ok: boolean;
        reasons: string[];
      }> => {
        const reasons: string[] = [];
        const currentFiles = (await listWorkspaceSourceFiles(rootDir)).map(
          (p) => p.replaceAll('\\', '/'),
        );
        const relSet = new Set(currentFiles.map((p) => p.toLowerCase()));
        const basenames = new Set(
          currentFiles.map((p) => path.posix.basename(p).toLowerCase()),
        );

        if (currentFiles.length === 0) {
          reasons.push('Workspace has 0 source files.');
        } else if (idx === 0 && currentFiles.length === filesBeforeSet.size) {
          reasons.push(
            `0 new source files were created in M1 (expected complete component files).`,
          );
        }

        // Check code-named source filenames/paths referenced in milestone body (e.g. `include/pkg/status.h` or `status.h`)
        const expectedTokens = new Set<string>();
        const fileTokenRe =
          /`([A-Za-z0-9_./-]+\.(?:h|hpp|hh|hxx|c|cc|cpp|cxx|ixx|rs|go|ts|tsx|js|py|lua))`/g;
        let fm: RegExpExecArray | null;
        while ((fm = fileTokenRe.exec(ms.body)) !== null) {
          const tok = fm[1].replaceAll('\\', '/').replace(/^\.\//, '');
          const base = path.posix.basename(tok).toLowerCase();
          if (
            tok.startsWith('/') ||
            tok.startsWith('sys/') ||
            tok.startsWith('linux/') ||
            tok.startsWith('netinet/') ||
            tok.startsWith('arpa/') ||
            STANDARD_SYSTEM_HEADERS.has(base)
          ) {
            continue;
          }
          expectedTokens.add(tok);
        }
        const missingNames = [...expectedTokens].filter((tok) => {
          const lower = tok.toLowerCase();
          if (tok.includes('/')) {
            if (relSet.has(lower)) return false;
            // Also allow suffix match (e.g. `pkg/status.h` matching `include/pkg/status.h`)
            for (const f of relSet) {
              if (f.endsWith(`/${lower}`)) return false;
            }
            return true;
          }
          return !basenames.has(lower);
        });
        if (missingNames.length > 0) {
          reasons.push(
            `Missing ${missingNames.length}/${expectedTokens.size} milestone source file(s): ${missingNames.join(', ')}`,
          );
        }

        // Check CMake build artifacts for any `--target <name>` declared in ms.body
        const targetRe = /--target\s+([A-Za-z0-9_.-]+)/g;
        const requiredTargets = new Set<string>();
        let tm: RegExpExecArray | null;
        while ((tm = targetRe.exec(ms.body)) !== null) {
          requiredTargets.add(tm[1]);
        }
        if (requiredTargets.size > 0) {
          const buildDir = path.join(rootDir, 'build');
          const builtFiles = fsSync.existsSync(buildDir)
            ? glob.sync('**/*', { cwd: buildDir, nodir: true })
            : [];
          const builtBasenames = builtFiles.map((b) =>
            path.posix.basename(b.replaceAll('\\', '/')),
          );
          const builtSet = new Set(builtBasenames);
          const missingTargets = [...requiredTargets].filter(
            (t) =>
              !builtSet.has(`lib${t}.a`) &&
              !builtSet.has(`${t}.a`) &&
              !builtSet.has(`${t}.lib`) &&
              !builtSet.has(`lib${t}.so`) &&
              !builtSet.has(`lib${t}.dylib`) &&
              !builtSet.has(`${t}.dll`) &&
              !builtSet.has(t) &&
              !builtSet.has(`${t}.exe`) &&
              !builtBasenames.some((bn) => bn.startsWith(`lib${t}.so.`)),
          );
          if (missingTargets.length > 0) {
            reasons.push(
              `Missing compiled build artifact(s) under build/ for target(s): ${missingTargets.join(', ')}`,
            );
          }
        }

        return { ok: reasons.length === 0, reasons };
      };
      const canEarlyExitMilestone = async (): Promise<boolean> =>
        (await checkMilestoneGate()).ok;

      await writeLiveStatusDashboard(
        rootDir,
        state,
        `Stage 2: Milestone ${ms.id} (${idx + 1}/${state.milestones.length}) — ${ms.title} [Plan -> Anti-Demo Critique -> Stream 1-2 Files -> Build]`,
        latestIrStats,
      );

      // Run milestone with full live Alt+M immediate steer preemption support
      let milestoneExecuted = false;
      let nextPassForceReset = shouldStartCleanEpoch;
      let nextPassDeepThink: number | undefined = undefined;
      while (!milestoneExecuted) {
        try {
          await runAuthorPass(`milestone-${ms.id}`, authorPrompt, {
            forceReset: nextPassForceReset,
            deepThinkPhases: nextPassDeepThink,
            canEarlyExitOnCleanTools: canEarlyExitMilestone,
          });
          milestoneExecuted = true;
        } catch (err) {
          if (err instanceof ImmediateSteerInterrupt) {
            steer.consumeImmediate();
            state.steeringLog.push(err.steerMessage);
            await savePipelineState(rootDir, state);
            steer.emit(
              'steer',
              `[AutoPipeline:stage2:${ms.id}] Interrupted by Alt+M -> applying immediate course-correction now...`,
            );
            const chatEmpty =
              config.getGeminiClient().getHistory().length === 0;
            authorPrompt = `${await buildAuthorPromptForMilestone(chatEmpty)}\n\n# IMMEDIATE USER COURSE-CORRECTION (APPLY NOW)\n${err.steerMessage}\nApply this correction cleanly across the active component and re-verify compilation.`;
            nextPassForceReset = chatEmpty;
            nextPassDeepThink = 0;
            continue;
          }
          throw err;
        }
      }

      // If user sent an Alt+M immediate steer right as the pass finished, apply it immediately
      const { imm } = await absorbPendingSteering();
      if (imm) {
        await runAuthorPass(
          `milestone-${ms.id}-steer`,
          `${authorPrompt}\n\n# IMMEDIATE USER COURSE-CORRECTION (APPLY NOW)\n${imm}\nApply this correction across all relevant files in ONE consolidated batch and re-verify compilation.`,
          {
            deepThinkPhases: 0,
            canEarlyExitOnCleanTools: canEarlyExitMilestone,
          },
        );
      }

      let gate = await checkMilestoneGate();
      for (let retry = 1; !gate.ok && retry <= 2; retry++) {
        steer.emit(
          'info',
          `[AutoPipeline:stage2:${ms.id}] Completion gate failed (${gate.reasons.join(' | ')}); launching remediation pass ${retry}/2...`,
        );
        const remediationPrompt = [
          `<preloaded_context>`,
          `Continuing on the active KV-cached session to complete ${ms.id}.`,
          `</preloaded_context>`,
          ``,
          `# MILESTONE ${ms.id} INCOMPLETE — MANDATORY REMEDIATION PASS (${retry}/2)`,
          `The deterministic completion gate blocked advancing past ${ms.id} for these EXACT reasons:`,
          ...gate.reasons.map((r) => `- ${r}`),
          ``,
          `Complete EVERY missing file for ${ms.id} right now via \`<<<WRITE_FILE: relative/path >>> ... <<<END_WRITE_FILE: relative/path >>>\` (do NOT re-emit already completed files unless fixing a compile error), then compile the required target(s) using the local compiler (on Windows host use \`wsl -e bash -lc "cd <wsl_root> && ..."\`) until all artifacts exist under \`build/\` with ZERO errors.`,
        ].join('\n');
        await runAuthorPass(
          `milestone-${ms.id}-remediate-${retry}`,
          remediationPrompt,
          {
            deepThinkPhases: 0,
            canEarlyExitOnCleanTools: canEarlyExitMilestone,
          },
        );
        gate = await checkMilestoneGate();
      }
      if (!gate.ok) {
        throw new Error(
          `Milestone ${ms.id} failed deterministic completion gate after remediation: ${gate.reasons.join(' | ')}`,
        );
      }

      milestonesInCurrentEpoch++;
      state.completedMilestones.push(ms.id);
      await savePipelineState(rootDir, state);

      // Mirror the live deterministic compressed representation immediately after each
      // milestone (0 API calls) so humans can inspect progress in real time, while
      // batching LLM Semantic Dense-IR compilation strictly at Epoch boundaries (every
      // ~5 milestones / ~200-260KB) to avoid redundant uncached per-milestone calls!
      latestIrStats = await materializeCompressedIrMirror(
        rootDir,
        state.outDir,
      );
      const irRatio =
        latestIrStats.totalIrBytes > 0
          ? (latestIrStats.totalRawBytes / latestIrStats.totalIrBytes).toFixed(
              2,
            )
          : '1.00';
      steer.emit(
        'info',
        `[AutoPipeline:compressed-ir] Mirrored ${latestIrStats.totalFiles} files (${(latestIrStats.totalRawBytes / 1024).toFixed(1)}KB -> ${(latestIrStats.totalIrBytes / 1024).toFixed(1)}KB, ${irRatio}x | LLM-DENSE=${latestIrStats.llmDenseCount}, DET=${latestIrStats.deterministicCount}) -> .gemini/compressed-ir/ALL_COMPRESSED_REPO.md`,
      );
      await writeLiveStatusDashboard(
        rootDir,
        state,
        `Stage 2: Completed ${ms.id} (${state.completedMilestones.length}/${state.milestones.length})`,
        latestIrStats,
      );
    }

    // ── STAGE 3: Clean-Room BEFORE/AFTER Requirement-Compliance Diff Review (ALL prior chat stripped) ──
    const maxReviewRounds = Math.max(
      1,
      Number(process.env['GEMINI_CLEANROOM_MAX_REVIEW_ROUNDS'] || '2') || 2,
    );
    let afterSnap = await buildCompressedWorkspaceSnapshot(rootDir, 'AFTER');

    if (!state.stage3Done) {
      for (let round = 1; round <= maxReviewRounds; round++) {
        await absorbPendingSteering();
        if (steer.isUserCancelled()) break;

        await writeLiveStatusDashboard(
          rootDir,
          state,
          `Stage 3: Clean-Room BEFORE/AFTER Diff Review (Round ${round}/${maxReviewRounds})`,
          latestIrStats,
        );
        await syncDenseLogicCache({
          config,
          rootDir,
          model: helperModel,
          outDir: state.outDir,
          traceFile: state.traceFile,
          stageTag: `stage3-r${round}`,
          steer,
          minBytesToInvokeLlm: 8_000,
        });
        latestIrStats = await materializeCompressedIrMirror(
          rootDir,
          state.outDir,
        );
        afterSnap = await buildCompressedWorkspaceSnapshot(rootDir, 'AFTER');
        await fs.writeFile(
          path.join(state.outDir, `after-dense-ir-r${round}.md`),
          afterSnap.text,
          'utf8',
        );

        const stage3System = [
          'You are Stage-3 Clean-Room Adversarial Requirement-Compliance Reviewer.',
          'ALL prior author chat history has been completely stripped. You see ONLY:',
          '  1. Complete User Requirements & Steering Directives,',
          '  2. Stage-1 Formal Specification & Invariants (`I1..Ik`, `P1..Pm`),',
          '  3. BEFORE Compressed Logic Representation,',
          '  4. AFTER Compressed Logic Representation.',
          'Systematically find and report EVERY SINGLE item that does NOT fully satisfy the user requirements or Stage-1 formal invariants, including:',
          '  (1) Missing, incomplete, or unimplemented requirements/features/capabilities;',
          '  (2) Violated formal invariants (`I1..Ik`) or forbidden anti-patterns (`P1..Pm`);',
          '  (3) Stubs, TODOs, placeholders, silent shortcuts, or unhandled boundary/failure conditions (`E1..Ek`);',
          '  (4) Regressions or unintended behavioral breakage between BEFORE and AFTER.',
          'Be thorough and evidence-backed (cite exact file paths and logic rules from the compressed representation).',
          'End with an explicit final line: `REVIEW_VERDICT: PASS` (ONLY if 100% of requirements are satisfied with zero blocking defects) or `REVIEW_VERDICT: FAIL`.',
        ].join('\n');

        let reviewText = '';
        try {
          const r = await cleanRoomStreamCall({
            config,
            stageName: `stage3-cleanroom-review-r${round}`,
            model,
            thinkingLevel: 'HIGH',
            systemPrompt: stage3System,
            userPrompt: [
              `## USER REQUIREMENTS\n${state.input}${formatSteeringAddendum(state.steeringLog)}`,
              `## STAGE-1 FORMAL SPECIFICATION\n${stage1CompactSpec}`,
              `## BEFORE COMPRESSED LOGIC IR\n${beforeText}`,
              `## AFTER COMPRESSED LOGIC IR\n${afterSnap.text}`,
            ].join('\n\n'),
            outDir: state.outDir,
            traceFile: state.traceFile,
            steer,
            readablePath: path.join(
              readableDir,
              `90-stage3-cleanroom-review-r${round}.md`,
            ),
          });
          reviewText = r.text;
        } catch (err) {
          if (err instanceof ImmediateSteerInterrupt) {
            steer.consumeImmediate();
            state.steeringLog.push(err.steerMessage);
            await savePipelineState(rootDir, state);
            round--;
            continue;
          }
          throw err;
        }

        const verdictMatch = reviewText.match(/REVIEW_VERDICT:\s*(PASS|FAIL)/i);
        state.reviewVerdict = verdictMatch
          ? verdictMatch[1].toUpperCase()
          : 'FAIL';
        steer.emit(
          'stage',
          `[AutoPipeline:stage3:r${round}] REVIEW_VERDICT: ${state.reviewVerdict}`,
        );
        await savePipelineState(rootDir, state);

        if (state.reviewVerdict === 'PASS' || round >= maxReviewRounds) break;

        const fixPrompt = [
          `<preloaded_context>`,
          `## ENVIRONMENT FACTS\n${envFacts}`,
          `## STAGE-1 FORMAL SPECIFICATION\n${stage1CompactSpec}`,
          `## CURRENT CODEBASE COMPRESSED LOGIC IR\n${afterSnap.text}`,
          `</preloaded_context>`,
          ``,
          `# CLEAN-ROOM REVIEW DEFECT REMEDIATION (ROUND ${round})`,
          reviewText,
          formatSteeringAddendum(state.steeringLog),
          `Backtrack to verbatim L2 raw source ONLY for the defective files, fix ALL valid requirement gaps/defects in consolidated batches (ZERO stubs, NO test files), and re-verify compilation cleanly.`,
        ].join('\n');

        await runAuthorPass(`review-fix-r${round}`, fixPrompt, {
          forceReset: true,
          deepThinkPhases: 0,
        });
      }
      if (
        state.reviewVerdict !== 'PASS' &&
        process.env['GEMINI_ALLOW_REVIEW_FAIL_CONTINUE'] !== '1'
      ) {
        throw new Error(
          `Stage-3 Clean-Room Review finished with REVIEW_VERDICT: ${state.reviewVerdict} after ${maxReviewRounds} round(s). Inspect ${path.join(state.outDir, `stage3-cleanroom-review-r${maxReviewRounds}.md`)} before proceeding.`,
        );
      }
      state.stage3Done = true;
      await savePipelineState(rootDir, state);
    }

    // ── STAGE 4: Clean-Room Compressed Formal Verification Logic IR ──
    const updatedEnvFacts = probeEnvironmentFacts(rootDir);
    const stage4Path = path.join(state.outDir, 'stage4-formal-verify-ir.md');
    let stage4Text = '';
    if (state.stage4Done && fsSync.existsSync(stage4Path)) {
      stage4Text = await fs.readFile(stage4Path, 'utf8');
    } else {
      await writeLiveStatusDashboard(
        rootDir,
        state,
        'Stage 4: Clean-Room Compressed Formal Verification IR Design',
        latestIrStats,
      );
      afterSnap = await buildCompressedWorkspaceSnapshot(rootDir, 'AFTER');
      const stage4System = [
        'You are Stage-4 Clean-Room Formal Verification Designer.',
        'ALL prior author chat history has been completely stripped.',
        'Given ONLY User Requirements, Stage-1 Formal Specification, AFTER Compressed Logic Representation, and Probed Local Environment Facts, write a COMPRESSED FORMAL VERIFICATION LOGIC IR containing:',
        '1. Global Execution Axioms (exact binary/library paths, CLI flags, runtime invariants from probed environment facts).',
        '2. Positive Proof Gates (`V1..Vk`) achieving 1-to-1 coverage of EVERY Stage-1 invariant (`I1..Ik`) and functional contract.',
        '3. Mandatory Negative Counterexample / Mutation Proofs (`N1..Nm`) covering EVERY forbidden anti-pattern (`P1..Pm`) and proving the verifier catches real defects (never always-green).',
        '4. Exact Final Verdict Predicate (zero-tolerance exit code 0 iff ALL V1..Vk and N1..Nm pass).',
      ].join('\n');

      while (!state.stage4Done) {
        await absorbPendingSteering();
        try {
          const s4 = await cleanRoomStreamCall({
            config,
            stageName: 'stage4-formal-verify-ir',
            model,
            thinkingLevel: 'HIGH',
            systemPrompt: stage4System,
            userPrompt: [
              `## PROBED LOCAL ENVIRONMENT & BUILT OUTPUTS\n${updatedEnvFacts}`,
              `## USER REQUIREMENTS\n${state.input}${formatSteeringAddendum(state.steeringLog)}`,
              `## STAGE-1 FORMAL SPECIFICATION\n${stage1CompactSpec}`,
              `## AFTER COMPRESSED LOGIC IR\n${afterSnap.text}`,
            ].join('\n\n'),
            outDir: state.outDir,
            traceFile: state.traceFile,
            steer,
            readablePath: path.join(
              readableDir,
              '95-stage4-formal-verify-ir.md',
            ),
          });
          stage4Text = s4.text;
          state.stage4Done = true;
          await savePipelineState(rootDir, state);
        } catch (err) {
          if (err instanceof ImmediateSteerInterrupt) {
            steer.consumeImmediate();
            state.steeringLog.push(err.steerMessage);
            await savePipelineState(rootDir, state);
            continue;
          }
          throw err;
        }
      }
    }

    // ── STAGE 5: Clean-Room Materialize Formal Verification Code (from Stage-4 IR + Target Compressed API/Symbol Contract + Env Facts) ──
    await writeLiveStatusDashboard(
      rootDir,
      state,
      'Stage 5: Clean-Room Formal Verification Codegen (Stage-4 IR -> Executable Verification Code)',
      latestIrStats,
    );
    const verifyDir = path.join(state.outDir, 'formal-verify');
    const verifyOutDir = path.join(state.outDir, 'verify-run-out');
    await fs.mkdir(verifyOutDir, { recursive: true });
    const entryPy = path.join(verifyDir, 'run_formal_verify.py');

    if (!fsSync.existsSync(entryPy)) {
      afterSnap = await buildCompressedWorkspaceSnapshot(rootDir, 'AFTER');
      const stage5System = [
        'You are Stage-5 Clean-Room Formal Verification Code Generator.',
        'ALL prior development chat history has been stripped. You are given THREE exact inputs:',
        '  1. Stage-4 Compressed Formal Verification Specification (all positive proofs V1..Vk and negative counterexample/mutation proofs N1..Nm to implement 1:1);',
        '  2. Target Codebase Compressed Representation (exact file paths, public header/module signatures, namespaces, symbols, error codes, build targets, and CLI syntax so you NEVER guess interfaces);',
        '  3. Probed Local Environment & Built Outputs (exact compiler/toolchain paths, built libraries/binaries under build/, and VERIFY_OUT_DIR).',
        'Materialize 100% of the Stage-4 specification into complete, immediately executable verification code strictly inside this verification directory (NEVER modify production source files).',
        'Primary entry point MUST be `run_formal_verify.py` (Python 3 stdlib only; include transparent Windows->WSL2 bootstrap if target binaries/compilers live in WSL2; you may also emit standalone compiled verification driver source files compiled by `run_formal_verify.py` against the built libraries/headers).',
        'Write all temporary files strictly under `VERIFY_OUT_DIR` (never `/tmp`).',
        'Emit EVERY file strictly wrapped as:\n<<<VERIFY_FILE_START: relative/path >>>\n...\n<<<VERIFY_FILE_END: relative/path >>>',
      ].join('\n');

      const s5 = await cleanRoomStreamCall({
        config,
        stageName: 'stage5-formal-verify-codegen',
        model,
        thinkingLevel: 'HIGH',
        systemPrompt: stage5System,
        userPrompt: [
          `## PROBED LOCAL ENVIRONMENT & BUILT OUTPUTS\n${updatedEnvFacts}`,
          `## TARGET CODEBASE COMPRESSED REPRESENTATION (EXACT PUBLIC HEADERS, SYMBOLS, PATHS & CLI INTERFACES)\n${afterSnap.text}`,
          `## STAGE-4 COMPRESSED FORMAL VERIFICATION SPECIFICATION\n${stage4Text}`,
        ].join('\n\n'),
        outDir: state.outDir,
        traceFile: state.traceFile,
        steer,
        maxContinuations: 4,
        readablePath: path.join(
          readableDir,
          '98-stage5-formal-verify-codegen.md',
        ),
      });
      const mat = materializeVerifyFiles(s5.text, verifyDir);
      steer.emit(
        'stage',
        `[AutoPipeline:stage5] Materialized ${mat.length} file(s): ${mat.map((f) => `${f.rel}(${f.lines}L)`).join(', ')}`,
      );
    }

    // ── STAGE 6: Live Execution of Independent Formal Verification Suite ──
    await writeLiveStatusDashboard(
      rootDir,
      state,
      'Stage 6: Running Independent Formal Verification Suite Live',
      latestIrStats,
    );

    const resolvePythonExe = (): string => {
      const candidates =
        process.platform === 'win32'
          ? ['python', 'python3', 'py']
          : ['python3', 'python'];
      for (const exe of candidates) {
        const probe = spawnSync(exe, ['--version'], {
          encoding: 'utf8',
          timeout: 3000,
        });
        if (!probe.error && probe.status === 0) return exe;
      }
      return process.platform === 'win32' ? 'python' : 'python3';
    };
    const pythonExe = resolvePythonExe();

    let verifyExit = 1;
    let verifyOutput = '';
    for (let vRound = 1; vRound <= 2; vRound++) {
      if (!fsSync.existsSync(entryPy)) {
        verifyOutput = `run_formal_verify.py missing in ${verifyDir}`;
        verifyExit = 2;
        break;
      }
      steer.emit(
        'stage',
        `[AutoPipeline:stage5:r${vRound}] Executing live formal verification (${pythonExe})...`,
      );
      // Keep the workspace lock heartbeat alive during long verification runs.
      const execRes = await new Promise<{
        status: number;
        stdout: string;
        stderr: string;
      }>((resolve) => {
        const env = {
          ...process.env,
          VERIFY_OUT_DIR: verifyOutDir,
        };
        execFile(
          pythonExe,
          ['-B', entryPy],
          {
            cwd: rootDir,
            env,
            windowsHide: true,
            encoding: 'utf8',
            maxBuffer: 50 * 1024 * 1024,
          },
          (error, stdout, stderr) =>
            resolve({
              status: !error
                ? 0
                : typeof error.code === 'number'
                  ? error.code
                  : 1,
              stdout,
              stderr: stderr || error?.message || '',
            }),
        ).stdin?.end();
      });
      verifyExit = execRes.status ?? 1;
      verifyOutput = `${execRes.stdout || ''}\n${execRes.stderr || ''}`.trim();
      await fs.writeFile(
        path.join(state.outDir, `stage5-verify-execution-r${vRound}.log`),
        verifyOutput,
        'utf8',
      );
      state.verifyExit = verifyExit;
      await savePipelineState(rootDir, state);

      if (verifyExit === 0 || vRound >= 2) break;

      await runAuthorPass(
        `verify-fix-r${vRound}`,
        [
          `<preloaded_context>`,
          `## ENVIRONMENT FACTS\n${updatedEnvFacts}`,
          `## STAGE-1 FORMAL SPECIFICATION\n${stage1CompactSpec}`,
          `</preloaded_context>`,
          `# INDEPENDENT FORMAL VERIFICATION FAILURE (ROUND ${vRound})`,
          verifyOutput.slice(-12000),
          formatSteeringAddendum(state.steeringLog),
          `Fix the REAL production defects in the workspace (Author is PHYSICALLY FORBIDDEN from touching test/verification files), rebuild cleanly, and confirm compilation succeeds.`,
        ].join('\n'),
        { forceReset: true, deepThinkPhases: 0 },
      );
    }

    state.stage5Done = true;
    state.status = verifyExit === 0 ? 'completed' : 'failed';
    await savePipelineState(rootDir, state);
    latestIrStats = await materializeCompressedIrMirror(rootDir, state.outDir);
    await writeLiveStatusDashboard(
      rootDir,
      state,
      `PIPELINE ${state.status.toUpperCase()} (Review=${state.reviewVerdict}, VerifyExit=${verifyExit})`,
      latestIrStats,
    );

    const finalReport = [
      `========================================================================`,
      `AUTONOMOUS 5-STAGE CLEAN-ROOM ENGINEERING SUMMARY`,
      `  Run ID            : ${state.runId}`,
      `  Produced Code     : ${afterSnap.fileCount} source files (${afterSnap.totalLines} LOC)`,
      `  Stage-3 Review    : ${state.reviewVerdict}`,
      `  Stage-5 FormalRun : ${verifyExit === 0 ? 'VERIFIED_PASS (exit 0)' : `FAIL (exit ${verifyExit})`}`,
      `  Artifacts & Dumps : ${state.outDir}`,
      `  Trace JSONL       : ${state.traceFile}`,
      `========================================================================`,
    ].join('\n');
    steer.emit('done', finalReport);
    if (!params.steerController) {
      process.stdout.write(finalReport + '\n');
    }
  } catch (err) {
    state.status = 'paused';
    await savePipelineState(rootDir, state);
    steer.emit(
      'error',
      `[AutoPipeline] Paused/Interrupted (checkpoint saved — run /resume pipeline or gemini --resume-pipeline to continue): ${err instanceof Error ? err.message : String(err)}`,
    );
    if (!params.steerController) {
      throw err;
    }
  } finally {
    steer.isRunning = false;
    if (prevNoTests === undefined) delete process.env['GEMINI_AUTHOR_NO_TESTS'];
    else process.env['GEMINI_AUTHOR_NO_TESTS'] = prevNoTests;
    if (prevBatchMode === undefined)
      delete process.env['GEMINI_AUTHOR_BATCH_MODE'];
    else process.env['GEMINI_AUTHOR_BATCH_MODE'] = prevBatchMode;
    if (prevDeepThink === undefined)
      delete process.env['GEMINI_DEEP_THINK_PHASES'];
    else process.env['GEMINI_DEEP_THINK_PHASES'] = prevDeepThink;
  }
}
