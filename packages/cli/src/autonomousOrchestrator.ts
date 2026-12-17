/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { glob } from 'glob';
import type { Config, ResumedSessionData } from '@google/gemini-cli-core';
import type { LoadedSettings } from './config/settings.js';
import { runNonInteractive } from './nonInteractiveCli.js';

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
  '.h', '.hpp', '.hh', '.hxx', '.c', '.cc', '.cpp', '.cxx', '.ixx',
  '.ts', '.tsx', '.js', '.mjs', '.cjs', '.py', '.rs', '.go', '.lua',
  '.yaml', '.yml', '.cmake', '.toml', '.json', '.sh',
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
  constructor(public readonly steerMessage: string) {
    super(`Immediate steer interrupt: ${steerMessage}`);
    this.name = 'ImmediateSteerInterrupt';
  }
}

export interface PipelineCheckpointState {
  version: 1;
  runId: string;
  outDir: string;
  traceFile: string;
  dumpDir: string;
  status: 'running' | 'paused' | 'completed' | 'failed';
  input: string;
  stage1Done: boolean;
  milestones: Milestone[];
  completedMilestones: string[];
  stage3Done: boolean;
  reviewVerdict: string;
  stage4Done: boolean;
  stage5Done: boolean;
  verifyExit: number | null;
  steeringLog: string[];
  updatedAt: string;
}

export class AutonomousSteerController {
  private queued: string[] = [];
  private immediateMsg: string | null = null;
  private activeAbort: AbortController | null = null;
  private userCancelled = false;
  public isRunning = false;
  public onEvent?: (kind: 'info' | 'stage' | 'steer' | 'error' | 'done', msg: string) => void;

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

export function getLatestPipelineStatePath(rootDir: string): string {
  return path.join(rootDir, '.gemini', 'pipeline', 'latest-state.json');
}

export function loadLatestPipelineState(
  rootDir: string,
): PipelineCheckpointState | null {
  const p = getLatestPipelineStatePath(rootDir);
  if (!fsSync.existsSync(p)) return null;
  try {
    const parsed = JSON.parse(
      fsSync.readFileSync(p, 'utf8'),
    ) as PipelineCheckpointState;
    if (parsed && parsed.version === 1 && parsed.outDir) {
      return parsed;
    }
  } catch {
    // ignore corrupt checkpoint
  }
  return null;
}

async function savePipelineState(
  rootDir: string,
  state: PipelineCheckpointState,
): Promise<void> {
  state.updatedAt = new Date().toISOString();
  const payload = JSON.stringify(state, null, 2);
  await fs.mkdir(state.outDir, { recursive: true });
  await fs.writeFile(path.join(state.outDir, 'state.json'), payload, 'utf8');
  const latestPath = getLatestPipelineStatePath(rootDir);
  await fs.mkdir(path.dirname(latestPath), { recursive: true });
  const tmp = `${latestPath}.tmp.${process.pid}`;
  await fs.writeFile(tmp, payload, 'utf8');
  await fs.rename(tmp, latestPath);
}

export function shouldUseAutonomousPipeline(
  input: string,
  explicitAutonomous: boolean,
  explicitSimple: boolean,
): boolean {
  if (explicitSimple || process.env['GEMINI_SIMPLE_MODE'] === '1') {
    return false;
  }
  if (
    explicitAutonomous ||
    process.env['GEMINI_AUTONOMOUS_PIPELINE'] === '1'
  ) {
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

function getApiConnection(): { baseUrl: string; apiKey: string } {
  const baseUrl = (
    process.env['GOOGLE_GEMINI_BASE_URL'] ||
    'https://generativelanguage.googleapis.com'
  ).replace(/\/$/, '');
  const apiKey = (
    process.env['GEMINI_API_KEY'] ||
    process.env['GOOGLE_API_KEY'] ||
    ''
  ).trim();
  if (!apiKey) {
    throw new Error(
      'Autonomous orchestrator requires GEMINI_API_KEY (configure in ~/.gemini/.env).',
    );
  }
  return { baseUrl, apiKey };
}

interface CleanRoomResult {
  text: string;
  thought: string;
  durationMs: number;
  finishReason: string | null;
  promptTokens: number;
  candidatesTokens: number;
}

async function cleanRoomStreamCall(opts: {
  stageName: string;
  model: string;
  thinkingLevel: string;
  systemPrompt: string;
  userPrompt: string;
  outDir: string;
  traceFile: string;
  steer?: AutonomousSteerController;
  maxContinuations?: number;
}): Promise<CleanRoomResult> {
  const { baseUrl, apiKey } = getApiConnection();
  const maxCont = opts.maxContinuations ?? 3;

  let fullText = '';
  let fullThought = '';
  let totalDurationMs = 0;
  let lastPromptTokens = 0;
  let totalCandidatesTokens = 0;
  let finishReason: string | null = null;

  for (let attempt = 0; attempt <= maxCont; attempt++) {
    const isCont = attempt > 0;
    const subStage = isCont ? `${opts.stageName}-cont${attempt}` : opts.stageName;
    const activeThinking = opts.thinkingLevel;
    const t0 = Date.now();
    const ac = opts.steer
      ? opts.steer.createStepAbortController()
      : new AbortController();

    const contents = isCont
      ? fullText.length > 0
        ? [
            { role: 'user', parts: [{ text: opts.userPrompt }] },
            { role: 'model', parts: [{ text: fullText }] },
            {
              role: 'user',
              parts: [
                {
                  text: `Your previous output was interrupted (${finishReason ?? 'STREAM_TIMEOUT'}) mid-stream. Continue VERBATIM from the exact next character after:\n<<<TAIL_ANCHOR>>>\n${fullText.slice(-1500)}\n<<<END_TAIL_ANCHOR>>>\nDo NOT repeat already emitted text, do NOT add greetings or markdown wrappers, finish all remaining lines and closing fences cleanly.`,
                },
              ],
            },
          ]
        : [
            {
              role: 'user',
              parts: [
                {
                  text: `${opts.userPrompt}\n\n<prior_reasoning_checkpoint>\nYour previous stream hit an upstream 600s timeout while finishing deep thinking before outputting final text. Your completed reasoning notes are preserved below—DO NOT re-derive from scratch; immediately output the COMPLETE, exhaustive final specification/document right now!\n\n${fullThought.slice(-36000)}\n</prior_reasoning_checkpoint>`,
                },
              ],
            },
          ]
      : [{ role: 'user', parts: [{ text: opts.userPrompt }] }];

    const payload = {
      systemInstruction: { parts: [{ text: opts.systemPrompt }] },
      contents,
      generationConfig: {
        maxOutputTokens: 1_048_576,
        thinkingConfig: {
          includeThoughts: true,
          thinkingLevel: activeThinking,
        },
      },
    };

    const dumpPrefix = path.join(opts.outDir, subStage);
    await fs.writeFile(
      `${dumpPrefix}-request.json`,
      JSON.stringify(payload, null, 2),
      'utf8',
    );
    const reqKB = (
      Buffer.byteLength(JSON.stringify(payload), 'utf8') / 1024
    ).toFixed(1);
    opts.steer?.emit(
      'stage',
      `[AutoPipeline:${subStage}] -> model=${opts.model} thinking=${activeThinking} reqKB=${reqKB}`,
    );
    if (!opts.steer) {
      process.stderr.write(
        `[AutoPipeline:${subStage}] -> model=${opts.model} thinking=${activeThinking} reqKB=${reqKB}\n`,
      );
    }

    const url = `${baseUrl}/v1beta/models/${opts.model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: ac.signal,
      });
    } catch (err) {
      if (ac.signal.aborted && ac.signal.reason instanceof ImmediateSteerInterrupt) {
        throw ac.signal.reason;
      }
      throw err;
    }

    if (!res.ok) {
      const errBody = await res.text();
      throw new Error(
        `[AutoPipeline:${subStage}] HTTP ${res.status}: ${errBody.slice(0, 600)}`,
      );
    }

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let text = '';
    let thought = '';
    let usage: Record<string, number> = {};
    finishReason = null;
    let chunks = 0;
    let lastLog = t0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const rawJson = line.slice(5).trim();
          if (!rawJson || rawJson === '[DONE]') continue;
          let obj: {
            usageMetadata?: Record<string, number>;
            candidates?: Array<{
              finishReason?: string;
              content?: { parts?: Array<{ text?: string; thought?: boolean }> };
            }>;
          };
          try {
            obj = JSON.parse(rawJson);
          } catch {
            continue;
          }
          chunks++;
          if (obj.usageMetadata) usage = obj.usageMetadata;
          for (const c of obj.candidates || []) {
            if (c.finishReason) finishReason = c.finishReason;
            for (const p of c.content?.parts || []) {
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
      }
    } catch (err) {
      if (ac.signal.aborted && ac.signal.reason instanceof ImmediateSteerInterrupt) {
        throw ac.signal.reason;
      }
      throw err;
    }

    const durationMs = Date.now() - t0;
    totalDurationMs += durationMs;
    lastPromptTokens = usage['promptTokenCount'] ?? 0;
    const candTok = usage['candidatesTokenCount'] ?? 0;
    totalCandidatesTokens += candTok;
    fullText += text;
    fullThought += thought;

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

    const traceEntry = {
      timestamp: new Date().toISOString(),
      role: 'autonomous_pipeline',
      stage: subStage,
      model: opts.model,
      thinkingLevel: activeThinking,
      durationMs,
      finishReason,
      promptTokens: lastPromptTokens,
      cachedTokens: usage['cachedContentTokenCount'] ?? 0,
      candidatesTokens: candTok,
      thoughtChars: thought.length,
      textChars: text.length,
    };
    await fs.appendFile(opts.traceFile, JSON.stringify(traceEntry) + '\n', 'utf8');
    const doneMsg = `[AutoPipeline:${subStage}] DONE dur=${Math.round(durationMs / 1000)}s in=${traceEntry.promptTokens} (cached=${traceEntry.cachedTokens}) out=${candTok} finish=${finishReason}`;
    if (opts.steer) opts.steer.emit('stage', doneMsg);
    else process.stderr.write(`${doneMsg}\n`);

    if (finishReason === 'STOP' && fullText.trim().length > 0) break;
    const contMsg = `[AutoPipeline:${subStage}] Incomplete stream (finish=${finishReason}, textChars=${fullText.length}, thoughtChars=${fullThought.length}) -> launching seamless continuation (${attempt + 1}/${maxCont})...`;
    if (opts.steer) opts.steer.emit('info', contMsg);
    else process.stderr.write(`${contMsg}\n`);
  }

  if (fullText.trim().length === 0) {
    throw new Error(
      `[AutoPipeline:${opts.stageName}] Failed: produced 0 output characters across ${maxCont + 1} attempts (last finishReason=${finishReason}).`,
    );
  }

  await fs.writeFile(path.join(opts.outDir, `${opts.stageName}.md`), fullText, 'utf8');
  return {
    text: fullText,
    thought: fullThought,
    durationMs: totalDurationMs,
    finishReason,
    promptTokens: lastPromptTokens,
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
    if ((ext === '.yaml' || ext === '.yml' || ext === '.py') && t.startsWith('#')) {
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
  rootDir: string;
  model: string;
  outDir: string;
  traceFile: string;
  stageTag: string;
  steer?: AutonomousSteerController;
  minBytesToInvokeLlm?: number;
}): Promise<{ totalFiles: number; compiledNow: number; cacheHits: number }> {
  const cacheDir = path.join(opts.rootDir, '.gemini', 'dense-nl-cache');
  await fs.mkdir(cacheDir, { recursive: true });
  const files = await listWorkspaceSourceFiles(opts.rootDir);

  const uncached: Array<{ rel: string; raw: string; sha: string; bytes: number }> = [];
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
  if (uncached.length < 3 || uncachedBytes < threshold) {
    return { totalFiles: files.length, compiledNow: 0, cacheHits };
  }

  const MAX_BATCH_BYTES = 200_000;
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
    'Convert each input source file into a MINIMAL-BPE-TOKEN, 100% LOSSLESS logic representation for AI-only consumption.',
    'Preserve EVERY branch condition, boundary threshold, macro guard (#ifdef), error code, lock/concurrency rule, state mutation, and exact symbol/API signature.',
    'Fold repetitive loops, switch ladders, glue wrappers, and boilerplate into compact declarative rule tables with `@Lstart-Lend` line anchors.',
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
          await fs.writeFile(path.join(cacheDir, `${meta.sha}.md`), body, 'utf8');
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
    allBlocks.push(`## \`${rel}\` (${lines}L, ${(rawBytes / 1024).toFixed(1)}KB -> ${(irBytes / 1024).toFixed(1)}KB, ${ratio}x, ${mode})\n\n${irBody}`);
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
    ...(tableRows.length > 0 ? tableRows : ['| *(no source files yet)* | 0 | 0 KB | 0 KB | - | - |']),
    ``,
    `---`,
    ``,
    ...allBlocks,
    '',
  ].join('\n');

  await fs.writeFile(path.join(mirrorRoot, 'ALL_COMPRESSED_REPO.md'), summaryDoc, 'utf8');
  await fs.writeFile(path.join(outDir, 'LIVE_COMPRESSED_REPO.md'), summaryDoc, 'utf8');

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
          const r = JSON.parse(line) as Record<string, unknown>;
          const pTok = Number(r['promptTokens'] ?? 0);
          const cTok = Number(r['cachedTokens'] ?? 0);
          const oTok = Number(r['candidatesTokens'] ?? 0);
          const durS = Math.round(Number(r['durationMs'] ?? 0) / 1000);
          const hitPct = pTok > 0 ? `${Math.round((cTok / pTok) * 100)}%` : '0%';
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
    ...(traceRows.length > 0 ? traceRows : ['| - | *(Waiting for first call completion...)* | - | - | - | - | - | - | - |']),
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
): Promise<{ text: string; fileCount: number; totalLines: number }> {
  const files = await listWorkspaceSourceFiles(rootDir);
  const cacheDir = path.join(rootDir, '.gemini', 'dense-nl-cache');
  const blocks: string[] = [];
  let totalRawBytes = 0;
  let totalIrBytes = 0;
  let totalLines = 0;

  for (const rel of files) {
    const abs = path.join(rootDir, rel);
    let raw: string;
    try {
      raw = await fs.readFile(abs, 'utf8');
    } catch {
      continue;
    }
    if (raw.includes('\0')) continue;
    totalRawBytes += Buffer.byteLength(raw, 'utf8');
    totalLines += raw.split(/\r?\n/).length;

    const sha = sha256(raw);
    const cachedPath = path.join(cacheDir, `${sha}.md`);
    let ir: string;
    if (fsSync.existsSync(cachedPath)) {
      ir = `@${rel}(cached-dense-ir)\n${(await fs.readFile(cachedPath, 'utf8')).trim()}`;
    } else {
      ir = deterministicCompressFile(rel, raw);
    }

    const irBytes = Buffer.byteLength(ir, 'utf8');
    if (totalIrBytes + irBytes > maxBytes) {
      const syms = raw
        .split(/\r?\n/)
        .filter((l) =>
          /^\s*(?:class|struct|enum|namespace|fn|func|def|export|template|interface|type)\s+/.test(
            l,
          ),
        )
        .slice(0, 15)
        .map((l) => l.trim().slice(0, 100));
      const compact = `@${rel}(${raw.split(/\r?\n/).length}L, L0-symbols): ${syms.join(' ; ')}`;
      blocks.push(compact);
      totalIrBytes += Buffer.byteLength(compact, 'utf8');
    } else {
      blocks.push(ir);
      totalIrBytes += irBytes;
    }
  }

  const header = `# ${label} COMPRESSED LOGIC SNAPSHOT (${files.length} files, ${totalLines} raw LOC, ${(totalRawBytes / 1024).toFixed(1)}KB -> ${(totalIrBytes / 1024).toFixed(1)}KB)\n\n`;
  return {
    text: header + blocks.join('\n\n'),
    fileCount: files.length,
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
        { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] },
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
        lines.push(`Build outputs under build/: ${exeList.slice(0, 25).join(', ')}`);
      }
    } catch {
      // ignore
    }
  }

  return lines.join('\n');
}

export interface Milestone {
  id: string;
  title: string;
  body: string;
}

function parseMilestones(specText: string): Milestone[] {
  const re =
    /<<<MILESTONE:\s*([^|\n]+?)\s*\|\s*([^\n>]+?)\s*>>>\r?\n([\s\S]*?)\r?\n<<<END_MILESTONE>>>/g;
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
  await writeLiveStatusDashboard(rootDir, state, 'Stage 0: Workspace Scan & Compressed IR Sync');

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
    `[AutoPipeline] Run=${state.runId} | Model=${model} (HIGH, 1M, KV-Memory ON) | Enter=排队 / Alt+M=立即纠偏 / 关闭后可 /resume pipeline`,
  );

  const envFacts = probeEnvironmentFacts(rootDir);
  const prevNoTests = process.env['GEMINI_AUTHOR_NO_TESTS'];
  const prevDeepThink = process.env['GEMINI_DEEP_THINK_PHASES'];

  try {
    // ── STAGE 0: Auto-sync Dense Logic IR cache for existing workspace files ──
    const beforeIrPath = path.join(state.outDir, 'before-dense-ir.md');
    let beforeText: string;
    if (fsSync.existsSync(beforeIrPath)) {
      beforeText = await fs.readFile(beforeIrPath, 'utf8');
    } else {
      const stage0 = await syncDenseLogicCache({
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
    let latestIrStats = await materializeCompressedIrMirror(rootDir, state.outDir);
    await writeLiveStatusDashboard(
      rootDir,
      state,
      'Stage 1: Clean-Room Formal Spec & Single-Component Milestones',
      latestIrStats,
    );

    // ── STAGE 1: Clean-Room Formal Specification & Milestone Contract (ZERO code) ──
    const stage1Path = path.join(state.outDir, 'stage1-formal-spec.md');
    let stage1Text = '';
    if (state.stage1Done && fsSync.existsSync(stage1Path)) {
      stage1Text = await fs.readFile(stage1Path, 'utf8');
      steer.emit('info', '[AutoPipeline:stage1] Restored Stage-1 Formal Spec from checkpoint.');
    } else {
      const stage1System = [
        'You are Stage-1 Clean-Room Formal Specification Architect.',
        'You are given ONLY the user requirements and local toolchain facts — ZERO source code.',
        'Produce a rigorous, exhaustive, zero-ambiguity External Formal Specification & STRICT BOTTOM-UP Layered Execution Contract:',
        '1. Exact System Architecture, Module/Directory Topology, Permanent Modular Build System, and Public API/Protocol Contracts.',
        '2. **STRICT BOTTOM-UP FINAL-QUALITY CONSTRUCTION (ZERO DEMO-FIRST PROTOTYPING!):**',
        '   - NEVER design a "demo / toy prototype first, then rewrite iteratively" workflow!',
        '   - NEVER schedule a throwaway entry point or temporary simplified build file in early milestones just to produce a fake early demo!',
        '   - Instead, decompose the project into a **Strict Bottom-Up Layered Module DAG**:',
        '     * Each subsystem owns its OWN permanent, final-quality build/package definition wired cleanly into the project root build system.',
        '     * Every bottom-up Milestone writes ONLY permanent, final-quality source files for that dependency layer and builds/verifies its **own real module/library target(s)** with ZERO stubs and ZERO rewriting of earlier layers!',
        '     * The top-level final executable/application entry point is assembled ONLY in the final top Milestone once every lower layer is 100% finalized.',
        '3. Complete Formal Invariants (`I1..Ik`) and Forbidden Anti-Patterns (`P1..Pm`), each mathematically falsifiable.',
        '4. External Formal Verification Requirements (Positive Proof Gates `V1..Vq` + Mandatory Negative Counterexample/Mutation Proofs `N1..Nr`).',
        '5. Concrete Strict Bottom-Up Single-Concern Milestone Schedule wrapped strictly as:',
        '   <<<MILESTONE: M1 | Short Title>>>',
        '   - Exact permanent files to implement for THIS single-concern cohesive component (**STRICTLY AT MOST 1–2 primary source files per milestone** — e.g., 1 single complex file, OR 1 paired interface + implementation, plus at most 1 tiny build-registration file when needed — NEVER schedule 3+ heavy source files or multiple unrelated utilities into a single milestone!).',
        '   - Exact public interfaces, internal data/state contracts, and behavioral invariants.',
        '   - **Production Capability Inventory (`C1..Cm`)**: enumerate EVERY real operational mechanism, lifecycle/reclamation/eviction policy, concurrency/isolation behavior, hot/cold path separation, observability/diagnostic hook, and failure/recovery mode that distinguishes a true battle-tested production component from a shallow textbook demo.',
        '   - **Mandatory Boundary & Edge-Case Checklist (`E1..Ek`)**: enumerate every domain-relevant boundary condition, malformed input, overflow/limit, resource exhaustion, partial failure, concurrency/state hazard, and degenerate case that MUST be rigorously handled in code.',
        '   - Exact module/target build verification command (using the probed local toolchain environment).',
        '   <<<END_MILESTONE>>>',
        '   **SINGLE-COMPONENT / MAX 1–2 PRIMARY FILES PER MILESTONE RULE (ANTI-DEMO / ANTI-COMPRESSION):** NEVER ask the implementer to write too much code in one shot! Cramming 4–18 files into a single milestone forces the implementer to rush and compress every file into a shallow toy demo. Instead, dedicate ONE milestone to ONE cohesive component of **AT MOST 1–2 primary source files** (e.g., 1 interface + 1 implementation, or 1 standalone complex module). For small tasks emit 1–2 milestones; for medium projects emit 8–20; for large multi-subsystem systems emit as many strict bottom-up single-component milestones as there are distinct components (e.g., 35–80+ focused 1–2 file milestones) so EVERY single file receives its own dedicated exhaustive planning, adversarial anti-demo critique, and unhurried full-depth implementation on the shared KV-cached session.',
        '6. Author AI is PHYSICALLY FORBIDDEN from writing test files (`GEMINI_AUTHOR_NO_TESTS=1`).',
      ].join('\n');

      while (!state.stage1Done) {
        await absorbPendingSteering();
        try {
          const s1 = await cleanRoomStreamCall({
            stageName: 'stage1-formal-spec',
            model,
            thinkingLevel: 'HIGH',
            systemPrompt: stage1System,
            userPrompt: `## LOCAL ENVIRONMENT & TOOLCHAIN FACTS\n${envFacts}\n\n## USER REQUIREMENTS\n${state.input}${formatSteeringAddendum(state.steeringLog)}`,
            outDir: state.outDir,
            traceFile: state.traceFile,
            steer,
            maxContinuations: 5,
          });
          stage1Text = s1.text;
          const parsed = parseMilestones(stage1Text);
          if (
            stage1Text.trim().length < 500 ||
            (state.input.length >= 2000 && parsed.length === 0)
          ) {
            throw new Error(
              `Stage-1 Formal Spec incomplete (len=${stage1Text.length}, parsedMilestones=${parsed.length}); refusing to fall back to dummy M1.`,
            );
          }
          state.milestones =
            parsed.length > 0
              ? parsed
              : [
                  {
                    id: 'M1',
                    title: 'Complete Production Implementation',
                    body: 'Implement 100% of the production codebase specified in Stage-1 Formal Specification and verify clean compilation.',
                  },
                ];
          state.stage1Done = true;
          await savePipelineState(rootDir, state);
          await writeLiveStatusDashboard(
            rootDir,
            state,
            `Stage 1 DONE (${state.milestones.length} single-component milestones) -> Starting Stage 2`,
            latestIrStats,
          );
        } catch (err) {
          if (err instanceof ImmediateSteerInterrupt) {
            steer.consumeImmediate();
            state.steeringLog.push(err.steerMessage);
            await savePipelineState(rootDir, state);
            steer.emit('steer', '[AutoPipeline:stage1] Re-running Stage-1 Spec with your immediate correction...');
            continue;
          }
          throw err;
        }
      }
    }

    steer.emit(
      'stage',
      `[AutoPipeline:stage1] Milestones (${state.milestones.length}): ${state.milestones.map((m) => `${m.id}:${m.title}`).join(' -> ')}`,
    );

    // ── STAGE 2: Autonomous Multi-Milestone Author AI (PHYSICAL NO-TESTS GUARD) ──
    process.env['GEMINI_AUTHOR_NO_TESTS'] = '1';
    if (!process.env['GEMINI_DEEP_THINK_PHASES']) {
      process.env['GEMINI_DEEP_THINK_PHASES'] = '2';
    }

    let authorSessionInitialized = false;
    let milestonesInCurrentEpoch = 0;
    const EPOCH_MAX_MILESTONES = Math.max(
      2,
      Number(process.env['GEMINI_EPOCH_MAX_MILESTONES'] || '5') || 5,
    );
    const EPOCH_PROMPT_TOKEN_THRESHOLD = 550_000;

    const runAuthorPass = async (
      passId: string,
      promptText: string,
      opts: { forceReset?: boolean; deepThinkPhases?: number } = {},
    ) => {
      const client = config.getGeminiClient();
      const forceReset = Boolean(opts.forceReset);
      if (forceReset || !authorSessionInitialized) {
        await client.resetChat();
        authorSessionInitialized = true;
        milestonesInCurrentEpoch = 0;
      }
      const effectiveDeepThink =
        opts.deepThinkPhases !== undefined
          ? opts.deepThinkPhases
          : Number(process.env['GEMINI_DEEP_THINK_PHASES'] || '2');
      steer.emit(
        'stage',
        `[AutoPipeline:author:${passId}] Launching Author Pass (NO_TESTS=1, DeepThink=${effectiveDeepThink}, KV-Prefix=${forceReset ? 'CLEAN_EPOCH' : 'CONTINUOUS'}, KV-Memory=ON)...`,
      );
      process.env['GEMINI_ACTIVE_PASS_ID'] = passId;
      const stepAc = steer.createStepAbortController();
      await runNonInteractive({
        config,
        settings,
        input: promptText,
        prompt_id: `${prompt_id}-${passId}`,
        externalAbortSignal: stepAc.signal,
        deepThinkPhasesOverride: opts.deepThinkPhases,
      });
    };

    const STANDARD_SYSTEM_HEADERS = new Set([
      'assert.h', 'ctype.h', 'errno.h', 'fcntl.h', 'float.h', 'inttypes.h',
      'limits.h', 'math.h', 'pthread.h', 'signal.h', 'stdarg.h', 'stdbool.h',
      'stddef.h', 'stdint.h', 'stdio.h', 'stdlib.h', 'string.h', 'strings.h',
      'time.h', 'unistd.h', 'windows.h', 'winsock2.h', 'ws2tcpip.h',
    ]);

    const authorRulesBlock = [
      `## MANDATORY AUTHOR EXECUTION RULES`,
      `1. **STRICT BOTTOM-UP FINAL-QUALITY CODE (ZERO DEMO / ZERO THROWAWAY REWRITES)**: Write FINAL, permanent, production-grade code and modular per-subsystem build targets from the bottom up. NEVER write a throwaway demo entry point or temporary simplified build file just to iterate later—each layer builds its own real permanent target cleanly and NEVER rewrites finished lower layers!`,
      `2. **COMPRESSED LOGIC FOR ANALYSIS, RAW SOURCE ONLY ON BACKTRACK**: Analyze existing architecture globally from the High-Density Compressed Logic Representation in context; only load verbatim L2 raw source (via \`read_context_bundle\` / \`batch_ops.reads\` / \`kv_memory\`) for specific files you are directly editing or coupling against.`,
      `3. **PACED HIGH-DEPTH STREAMING WRITES (1–2 PRIMARY FILES/TURN, ZERO SHORT CALLS)**: NEVER cram too many files into one generation turn and NEVER pack large files into \`batch_ops({ writes: [...] })\` JSON (it stalls SSE server buffering!). Stream **AT MOST 1–2 primary files per turn** directly in plain text using exact fences \`<<<WRITE_FILE: relative/path >>> ... <<<END_WRITE_FILE: relative/path >>>\` (flushed LIVE to disk during streaming; if more files remain in this milestone, continue seamlessly on the warm KV-cached session), then run the consolidated module/target build verification command via \`batch_ops({ commands: [...] })\`. ZERO stubs, ZERO TODOs.`,
      `4. **STRICT SEPARATION OF DUTIES (NO TESTS)**: You are PHYSICALLY FORBIDDEN from writing test/spec/verify files (\`GEMINI_AUTHOR_NO_TESTS=1\`).`,
      `5. **ANTI-DEMO PRODUCTION DEPTH & HIGH LOGIC DENSITY (ZERO SHALLOW SKETCHES, ZERO BOILERPLATE PADDING)**: Every single file in this component MUST be a genuine, battle-tested production engineering implementation—NEVER a minimal toy/textbook wrapper, simplified homework sketch, or compressed happy-path approximation. Before writing code, exhaustively plan EVERY file's complete capabilities (\`C1..Cm\`), internal data structures, state machines, hot/cold paths, lifecycle/reclamation/eviction policies, concurrency/isolation strategy, observability, and every boundary condition (\`E1..Ek\`), then implement 100% of that locked plan faithfully with ZERO silent simplification and ZERO low-density boilerplate padding.`,
      `6. **REAL BUILD GATE**: Build/verify this layer's real target(s) with the local toolchain and resolve all errors before finishing this milestone.`,
    ].join('\n');

    for (let idx = 0; idx < state.milestones.length; idx++) {
      const ms = state.milestones[idx];
      if (state.completedMilestones.includes(ms.id)) {
        steer.emit('info', `[AutoPipeline:stage2] Skipping completed milestone ${ms.id} (from checkpoint).`);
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

      if (shouldStartCleanEpoch && authorSessionInitialized) {
        steer.emit(
          'stage',
          `[AutoPipeline:stage2:EPOCH] Refreshing full-repo L1 Compressed Logic Representation before ${ms.id} (epochMilestones=${milestonesInCurrentEpoch}, promptTokens=${lastPromptTokens})...`,
        );
        await syncDenseLogicCache({
          rootDir,
          model: helperModel,
          outDir: state.outDir,
          traceFile: state.traceFile,
          stageTag: `stage2-epoch-${ms.id}`,
          steer,
          minBytesToInvokeLlm: 12_000,
        });
        latestIrStats = await materializeCompressedIrMirror(rootDir, state.outDir);
      }

      const buildAuthorPromptForMilestone = async (freshEpoch: boolean): Promise<string> => {
        if (freshEpoch) {
          const curSnap = await buildCompressedWorkspaceSnapshot(
            rootDir,
            `CURRENT_STATE_BEFORE_${ms.id}`,
            1_600_000,
          );
          return [
            `<preloaded_context>`,
            `## ENVIRONMENT FACTS\n${envFacts}`,
            `## STAGE-1 FORMAL SPECIFICATION CONTRACT (IMMUTABLE)\n${stage1Text}`,
            curSnap.fileCount > 0
              ? `## CURRENT CODEBASE L1 HIGH-DENSITY COMPRESSED REPRESENTATION (${curSnap.fileCount} files, ${curSnap.totalLines} raw LOC — analyze globally here; backtrack to L2 raw source ONLY for files you directly edit/couple against)\n${curSnap.text}`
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
          `Previous milestone(s) in this Epoch completed cleanly and remain live in your active KV-cached context above.`,
          `</preloaded_context>`,
          formatSteeringAddendum(state.steeringLog),
          ``,
          `# ACTIVE MILESTONE (${idx + 1}/${state.milestones.length}): ${ms.id} — ${ms.title}`,
          ms.body,
          ``,
          authorRulesBlock,
        ].join('\n');
      };

      let authorPrompt = await buildAuthorPromptForMilestone(shouldStartCleanEpoch);

      const filesBeforeSet = new Set(
        (await listWorkspaceSourceFiles(rootDir)).map((p) => p.replaceAll('\\', '/')),
      );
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
            const chatEmpty = config.getGeminiClient().getHistory().length === 0;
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
          { deepThinkPhases: 0 },
        );
      }

      // Deterministic Milestone Completion Gate:
      // 1. Verify expected source files named in ms.body actually exist on disk.
      // 2. Verify every CMake --target <name> specified in ms.body actually produced its compiled artifact in build/.
      // 3. If anything is missing, run up to 2 automatic remediation passes (skipping 2-phase read-only DeepThink!).
      const checkMilestoneGate = async (): Promise<{ ok: boolean; reasons: string[] }> => {
        const reasons: string[] = [];
        const currentFiles = (await listWorkspaceSourceFiles(rootDir)).map((p) =>
          p.replaceAll('\\', '/'),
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
        await runAuthorPass(`milestone-${ms.id}-remediate-${retry}`, remediationPrompt, {
          deepThinkPhases: 0,
        });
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

      // Keep the human-inspectable compressed representation continuously up-to-date!
      // Triggers a batched LLM Semantic Dense-IR compile call ONLY once >=35KB of
      // uncompiled source accumulates (zero short calls), and mirrors every file immediately.
      const irSync = await syncDenseLogicCache({
        rootDir,
        model: helperModel,
        outDir: state.outDir,
        traceFile: state.traceFile,
        stageTag: `stage2-${ms.id}`,
        steer,
        minBytesToInvokeLlm: 35_000,
      });
      latestIrStats = await materializeCompressedIrMirror(rootDir, state.outDir);
      const irRatio =
        latestIrStats.totalIrBytes > 0
          ? (latestIrStats.totalRawBytes / latestIrStats.totalIrBytes).toFixed(2)
          : '1.00';
      steer.emit(
        'info',
        `[AutoPipeline:compressed-ir] Mirrored ${latestIrStats.totalFiles} files (${(latestIrStats.totalRawBytes / 1024).toFixed(1)}KB -> ${(latestIrStats.totalIrBytes / 1024).toFixed(1)}KB, ${irRatio}x | LLM-DENSE=${latestIrStats.llmDenseCount}, DET=${latestIrStats.deterministicCount}, compiledNow=${irSync.compiledNow}) -> .gemini/compressed-ir/ALL_COMPRESSED_REPO.md`,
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
          rootDir,
          model: helperModel,
          outDir: state.outDir,
          traceFile: state.traceFile,
          stageTag: `stage3-r${round}`,
          steer,
          minBytesToInvokeLlm: 8_000,
        });
        latestIrStats = await materializeCompressedIrMirror(rootDir, state.outDir);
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
            stageName: `stage3-cleanroom-review-r${round}`,
            model,
            thinkingLevel: 'HIGH',
            systemPrompt: stage3System,
            userPrompt: [
              `## USER REQUIREMENTS\n${state.input}${formatSteeringAddendum(state.steeringLog)}`,
              `## STAGE-1 FORMAL SPECIFICATION\n${stage1Text}`,
              `## BEFORE COMPRESSED LOGIC IR\n${beforeText}`,
              `## AFTER COMPRESSED LOGIC IR\n${afterSnap.text}`,
            ].join('\n\n'),
            outDir: state.outDir,
            traceFile: state.traceFile,
            steer,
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
        state.reviewVerdict = verdictMatch ? verdictMatch[1].toUpperCase() : 'FAIL';
        steer.emit(
          'stage',
          `[AutoPipeline:stage3:r${round}] REVIEW_VERDICT: ${state.reviewVerdict}`,
        );
        await savePipelineState(rootDir, state);

        if (state.reviewVerdict === 'PASS' || round >= maxReviewRounds) break;

        const fixPrompt = [
          `<preloaded_context>`,
          `## ENVIRONMENT FACTS\n${envFacts}`,
          `## STAGE-1 FORMAL SPECIFICATION\n${stage1Text}`,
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
            stageName: 'stage4-formal-verify-ir',
            model,
            thinkingLevel: 'HIGH',
            systemPrompt: stage4System,
            userPrompt: [
              `## PROBED LOCAL ENVIRONMENT & BUILT OUTPUTS\n${updatedEnvFacts}`,
              `## USER REQUIREMENTS\n${state.input}${formatSteeringAddendum(state.steeringLog)}`,
              `## STAGE-1 FORMAL SPECIFICATION\n${stage1Text}`,
              `## AFTER COMPRESSED LOGIC IR\n${afterSnap.text}`,
            ].join('\n\n'),
            outDir: state.outDir,
            traceFile: state.traceFile,
            steer,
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
      const execRes = spawnSync(pythonExe, [entryPy], {
        cwd: rootDir,
        env: { ...process.env, VERIFY_OUT_DIR: verifyOutDir },
        encoding: 'utf8',
        timeout: 600_000,
        maxBuffer: 20 * 1024 * 1024,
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
          `## STAGE-1 FORMAL SPECIFICATION\n${stage1Text}`,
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
    if (prevDeepThink === undefined) delete process.env['GEMINI_DEEP_THINK_PHASES'];
    else process.env['GEMINI_DEEP_THINK_PHASES'] = prevDeepThink;
  }
}
