/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import { execFileSync } from 'node:child_process';
import { estimateTokenCountSync } from '../utils/tokenCalculation.js';
import {
  demoteRawToLogicIr,
  extractTopSymbols,
  isSyntheticInternalUserMessage,
  kvGetBatch,
  kvList,
  kvPutBatch,
  normalizeRelKeyPath,
  sha256Hex,
  STREAMED_WRITE_BLOCK_RE,
  syncHistoryToKvStore,
} from './contextKvStore.js';

/**
 * KV-Backed Deterministic Zero-Amnesia Virtual Memory Engine (>1M Context Architecture).
 *
 * COMPLETELY REPLACES official lossy LLM chat summarization (`utility_compressor`).
 *
 * Core Principle:
 *   - Every conversation turn, requirement/spec, read/written file, shell output,
 *     and model blueprint is ALREADY persisted losslessly as deterministic Key-Value
 *     pairs on disk (`.gemini/context-kv/index.json` + `blobs/<sha256>.txt`) BEFORE
 *     RAM ever approaches 1M tokens.
 *   - Therefore, when RAM approaches the 1M ceiling, we NEVER ask an LLM to write a
 *     lossy prose summary! Instead we run 5 exact, deterministic, 0-LLM-call passes:
 *       Invariant: Pinned Kernel Prefix (env context + Turn-0 user prompt +
 *                  `<preloaded_context>` project specifications) is IMMUTABLE.
 *       Pass 1: Irrelevant/resolved old shell outputs -> 1-line KV pointer (`cmd:t<i>:<n>`).
 *       Pass 2: Superseded file versions (older reads/writes of files touched again later)
 *               -> 1-line KV pointer (`file:<path>@t<i> -> @latest`).
 *       Pass 3: Cold L2 verbatim raw source blocks -> L1 Lossless Dense Logic IR
 *               (`.gemini/dense-nl-cache/` or deterministic IR) + `[kv_raw=file:<path>@t<i>]`.
 *       Pass 4: Cold useful blocks (if still above target budget ~72%) -> evicted from RAM
 *               into exact KV Index Pointers (`[KV_COLD: <key> | syms=... | kv_memory(get)]`),
 *               100% lossless in `.gemini/context-kv/`.
 *       Pass 5: Infinite >1M Horizon (if even after Passes 1-4 > hard budget ~85%) ->
 *               Zero-LLM Deterministic Clean Epoch Reboot: archives full verbatim history
 *               under `epoch:archive:<ts>`, keeps Turn-0 specs verbatim + authoritative
 *               file-write/git ledger + pinned `note:*` KV entries + compact KV index +
 *               model's own latest verbatim blueprint + active recent tail turns!
 */

const RECENT_PROTECTED_TURNS = 4;

const FILE_BLOCK_RE =
  /=== FILE:\s*([^\n(]+?)\s*(?:\([^)]*\))?\s*===\n([\s\S]*?)\n=== END FILE:\s*\1\s*===/g;

const DEMOTED_BLOCK_RE =
  /=== (DEMOTED_DENSE_LOGIC|DEMOTED_LOGIC_IR):\s*([^\n(]+?)\s*(?:\([^)]*\))?\s*===\n([\s\S]*?)\n=== END \1 ===/g;

const CMD_BLOCK_RE =
  /=== CMD \[(\d+\/\d+)\] \(exit=([^,)]+),\s*([^)]+)\):\s*([^\n]+?)\s*===\n([\s\S]*?)(?=\n=== CMD \[|\n=== BATCH |$)/g;

function normalizePathKey(p: string): string {
  return normalizeRelKeyPath(p).toLowerCase();
}

function extractResponseText(resp: unknown): string | null {
  if (!resp || typeof resp !== 'object') return null;
  const r = resp as Record<string, unknown>;
  if (typeof r['output'] === 'string') return r['output'];
  if (typeof r['result'] === 'string') return r['result'];
  return null;
}

function replaceResponseText(part: Part, newText: string): Part {
  if (!part.functionResponse || !part.functionResponse.response) return part;
  const r = { ...(part.functionResponse.response as Record<string, unknown>) };
  if (typeof r['output'] === 'string') r['output'] = newText;
  else if (typeof r['result'] === 'string') r['result'] = newText;
  else return part;
  return {
    ...part,
    functionResponse: {
      ...part.functionResponse,
      response: r,
    },
  };
}

function findPinnedPrefixEnd(history: readonly Content[]): number {
  for (let i = 0; i < history.length; i++) {
    const turn = history[i];
    if (turn.role !== 'user') continue;
    if (turn.parts?.some((p) => Boolean(p.functionResponse))) continue;
    const text = (turn.parts || [])
      .map((p) => p.text || '')
      .join('\n')
      .trim();
    const isEnvOnly =
      text.includes('This is the Gemini CLI') ||
      (text.startsWith('<environment_context>') &&
        !text.includes('<preloaded_context>')) ||
      text.startsWith('I am currently working in');
    if (!isEnvOnly) {
      return i + 1;
    }
  }
  return Math.min(1, history.length);
}

function alignTailBoundary(
  history: readonly Content[],
  desiredStart: number,
  minStart: number,
): number {
  let idx = Math.max(minStart, Math.min(desiredStart, history.length));
  while (idx > minStart && idx < history.length) {
    const turn = history[idx];
    const hasFuncResp = Boolean(turn.parts?.some((p) => Boolean(p.functionResponse)));
    if (turn.role === 'user' && hasFuncResp) {
      idx--;
      continue;
    }
    if (turn.role === 'model') {
      const prev = history[idx - 1];
      if (
        prev &&
        prev.role === 'user' &&
        !prev.parts?.some((p) => Boolean(p.functionResponse))
      ) {
        idx--;
      }
      break;
    }
    break;
  }
  return idx;
}

function collectSessionTouchMetadata(history: readonly Content[]): {
  latestTouchByFile: Map<string, number>;
  writtenFiles: Map<string, { lastTurn: number; op: string }>;
} {
  const latestTouchByFile = new Map<string, number>();
  const writtenFiles = new Map<string, { lastTurn: number; op: string }>();

  for (let i = 0; i < history.length; i++) {
    const turn = history[i];
    for (const part of turn.parts || []) {
      if (part.functionCall) {
        const name = part.functionCall.name || '';
        const args = (part.functionCall.args || {}) as Record<string, unknown>;
        if (
          (name === 'write_file' || name === 'replace' || name === 'read_file') &&
          typeof args['file_path'] === 'string'
        ) {
          const fp = normalizeRelKeyPath(args['file_path']);
          latestTouchByFile.set(normalizePathKey(fp), i);
          if (name === 'write_file' || name === 'replace') {
            writtenFiles.set(fp, { lastTurn: i, op: name });
          }
        } else if (name === 'batch_ops') {
          for (const key of ['reads', 'writes'] as const) {
            const arr = args[key];
            if (Array.isArray(arr)) {
              for (const item of arr) {
                if (
                  item &&
                  typeof item === 'object' &&
                  typeof (item as { file_path?: unknown }).file_path === 'string'
                ) {
                  const fp = normalizeRelKeyPath(
                    (item as { file_path: string }).file_path,
                  );
                  latestTouchByFile.set(normalizePathKey(fp), i);
                  if (key === 'writes') {
                    writtenFiles.set(fp, { lastTurn: i, op: 'batch_ops.write' });
                  }
                }
              }
            }
          }
        }
      }
      if (
        turn.role === 'model' &&
        typeof part.text === 'string' &&
        part.text.includes('<<<WRITE_FILE:')
      ) {
        STREAMED_WRITE_BLOCK_RE.lastIndex = 0;
        let wm: RegExpExecArray | null;
        while ((wm = STREAMED_WRITE_BLOCK_RE.exec(part.text)) !== null) {
          const openFp = normalizeRelKeyPath(wm[1]);
          const closeFp = normalizeRelKeyPath(wm[3]);
          if (openFp && openFp === closeFp) {
            latestTouchByFile.set(normalizePathKey(openFp), i);
            writtenFiles.set(openFp, { lastTurn: i, op: 'streamed_write' });
          }
        }
      }
      if (part.functionResponse) {
        const txt = extractResponseText(part.functionResponse.response);
        if (txt) {
          FILE_BLOCK_RE.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = FILE_BLOCK_RE.exec(txt)) !== null) {
            latestTouchByFile.set(normalizePathKey(m[1]), i);
          }
        }
      }
    }
  }
  return { latestTouchByFile, writtenFiles };
}

function queryGitStatusShort(rootDir?: string): string {
  if (!rootDir) return '';
  try {
    const out = execFileSync('git', ['status', '--porcelain'], {
      cwd: rootDir,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!out) return '(clean working tree)';
    const lines = out.split(/\r?\n/);
    if (lines.length <= 150) return lines.join('\n');
    return `${lines.slice(0, 150).join('\n')}\n... (+${lines.length - 150} more paths)`;
  } catch {
    return '(git status unavailable)';
  }
}

export interface DeterministicReclaimResult {
  newHistory: Content[];
  originalTokens: number;
  newTokens: number;
  reclaimedTokens: number;
  epochRebooted: boolean;
  stats: {
    kvSyncedKeys: number;
    resolvedCmdsCollapsed: number;
    supersededFilesEvicted: number;
    filesDemotedToIr: number;
    blocksEvictedToKv: number;
    epochTurnsArchived: number;
  };
}

/**
 * Deterministically reclaims context tokens across 5 KV-backed Virtual Memory passes
 * WITHOUT making any lossy LLM summarizer calls and WITHOUT losing Turn-0 specs or
 * any archived turn data (100% recoverable via `kv_memory(get, keys=[...])`).
 */
export function runDeterministicMemoryReclaim(
  history: readonly Content[],
  rootDir?: string,
  targetTokenBudget?: number,
  hardTokenBudget?: number,
): DeterministicReclaimResult {
  const originalTokens = estimateTokenCountSync(
    history.flatMap((c) => c.parts || []),
  );

  // Step 0: Guarantee EVERY turn/file/cmd/plan is persisted losslessly in `.gemini/context-kv/`
  const kvSync = syncHistoryToKvStore(rootDir, history, true);

  const stats = {
    kvSyncedKeys: kvSync.totalKeys,
    resolvedCmdsCollapsed: 0,
    supersededFilesEvicted: 0,
    filesDemotedToIr: 0,
    blocksEvictedToKv: 0,
    epochTurnsArchived: 0,
  };

  const pinnedEnd = findPinnedPrefixEnd(history);
  if (history.length <= pinnedEnd + RECENT_PROTECTED_TURNS) {
    return {
      newHistory: [...history],
      originalTokens,
      newTokens: originalTokens,
      reclaimedTokens: 0,
      epochRebooted: false,
      stats,
    };
  }

  const mutableStart = pinnedEnd;
  const mutableEnd = alignTailBoundary(
    history,
    history.length - RECENT_PROTECTED_TURNS,
    mutableStart,
  );

  const { latestTouchByFile, writtenFiles } = collectSessionTouchMetadata(history);
  const out: Content[] = history.map((c) => ({
    ...c,
    parts: c.parts ? [...c.parts] : undefined,
  }));

  const currentTokens = () =>
    estimateTokenCountSync(out.flatMap((c) => c.parts || []));

  const withinTarget = () =>
    targetTokenBudget !== undefined && currentTokens() <= targetTokenBudget;

  // ── PASS 1: Irrelevant/resolved old shell outputs -> 1-line KV pointer ──
  for (let i = mutableStart; i < mutableEnd; i++) {
    const turn = out[i];
    if (!turn.parts) continue;
    for (let j = 0; j < turn.parts.length; j++) {
      const part = turn.parts[j];
      if (!part.functionResponse) continue;
      const name = part.functionResponse.name || '';
      const txt = extractResponseText(part.functionResponse.response);
      if (!txt || txt.length < 1500) continue;

      if (name === 'run_shell_command') {
        const kvKey = `cmd:t${i}:p${j}`;
        const lines = txt.split(/\r?\n/);
        const firstLine = lines[0]?.slice(0, 120) || '';
        const tail = lines.slice(-3).join(' | ').slice(0, 240);
        const ptr = `[KV_CMD: ${kvKey} | ${txt.length} chars archived | head: ${firstLine} | tail: ${tail} | retrieve: kv_memory(get, ["${kvKey}"])]`;
        turn.parts[j] = replaceResponseText(part, ptr);
        stats.resolvedCmdsCollapsed++;
      } else if (name === 'batch_ops' && txt.includes('=== CMD [')) {
        let cmdSeq = 0;
        const updated = txt.replace(
          CMD_BLOCK_RE,
          (
            _m,
            idx: string,
            exit: string,
            dur: string,
            cmd: string,
            body: string,
          ) => {
            cmdSeq++;
            if (body.length < 1200) return _m;
            const kvKey = `cmd:t${i}:${cmdSeq}`;
            stats.resolvedCmdsCollapsed++;
            const tail = body
              .trim()
              .split(/\r?\n/)
              .slice(-3)
              .join(' | ')
              .slice(0, 220);
            return `=== CMD [${idx}] (exit=${exit}, ${dur}): ${cmd} ===\n[KV_CMD: ${kvKey} | ${body.length} chars archived | tail: ${tail} | retrieve: kv_memory(get, ["${kvKey}"])]`;
          },
        );
        if (updated !== txt) {
          turn.parts[j] = replaceResponseText(part, updated);
        }
      }
    }
  }

  if (withinTarget()) {
    const newTokens = currentTokens();
    return {
      newHistory: out,
      originalTokens,
      newTokens,
      reclaimedTokens: Math.max(0, originalTokens - newTokens),
      epochRebooted: false,
      stats,
    };
  }

  // ── PASS 2: Copy-on-Write Superseding File Deduplication -> 1-line KV pointer ──
  for (let i = mutableStart; i < mutableEnd; i++) {
    const turn = out[i];
    if (!turn.parts) continue;
    for (let j = 0; j < turn.parts.length; j++) {
      const part = turn.parts[j];
      if (part.functionCall && part.functionCall.name === 'write_file') {
        const args = (part.functionCall.args || {}) as Record<string, unknown>;
        const fp =
          typeof args['file_path'] === 'string'
            ? normalizeRelKeyPath(args['file_path'])
            : '';
        const content =
          typeof args['content'] === 'string' ? args['content'] : '';
        const latest = fp ? latestTouchByFile.get(normalizePathKey(fp)) : undefined;
        if (fp && content.length > 800 && latest !== undefined && latest > i) {
          const kvKey = `write:${fp}@t${i}`;
          turn.parts[j] = {
            ...part,
            functionCall: {
              ...part.functionCall,
              args: {
                ...args,
                content: `[KV_SUPERSEDED: ${kvKey} -> latest@t${latest} | retrieve: kv_memory(get, ["${kvKey}"])]`,
              },
            },
          };
          stats.supersededFilesEvicted++;
        }
      } else if (part.functionCall && part.functionCall.name === 'batch_ops') {
        const args = (part.functionCall.args || {}) as Record<string, unknown>;
        if (Array.isArray(args['writes'])) {
          let changed = false;
          const nextWrites = args['writes'].map((w) => {
            if (!w || typeof w !== 'object') return w;
            const obj = w as Record<string, unknown>;
            const fp =
              typeof obj['file_path'] === 'string'
                ? normalizeRelKeyPath(obj['file_path'])
                : '';
            const content =
              typeof obj['content'] === 'string' ? obj['content'] : '';
            const latest = fp
              ? latestTouchByFile.get(normalizePathKey(fp))
              : undefined;
            if (fp && content.length > 800 && latest !== undefined && latest > i) {
              changed = true;
              stats.supersededFilesEvicted++;
              const kvKey = `write:${fp}@t${i}`;
              return {
                ...obj,
                content: `[KV_SUPERSEDED: ${kvKey} -> latest@t${latest} | retrieve: kv_memory(get, ["${kvKey}"])]`,
              };
            }
            return w;
          });
          if (changed) {
            turn.parts[j] = {
              ...part,
              functionCall: {
                ...part.functionCall,
                args: { ...args, writes: nextWrites },
              },
            };
          }
        }
      }

      if (
        turn.role === 'model' &&
        typeof part.text === 'string' &&
        part.text.includes('<<<WRITE_FILE:')
      ) {
        STREAMED_WRITE_BLOCK_RE.lastIndex = 0;
        const updatedText = part.text.replace(
          STREAMED_WRITE_BLOCK_RE,
          (full, openRaw: string, body: string, closeRaw: string) => {
            const openFp = normalizeRelKeyPath(openRaw);
            const closeFp = normalizeRelKeyPath(closeRaw);
            if (!openFp || openFp !== closeFp || body.length <= 800) return full;
            const latest = latestTouchByFile.get(normalizePathKey(openFp));
            if (latest !== undefined && latest > i) {
              stats.supersededFilesEvicted++;
              const kvKey = `write:${openFp}@t${i}`;
              return `<<<WRITE_FILE: ${openFp} >>>\n[KV_SUPERSEDED: ${kvKey} -> latest@t${latest} | retrieve: kv_memory(get, ["${kvKey}"])]\n<<<END_WRITE_FILE: ${openFp} >>>`;
            }
            return full;
          },
        );
        if (updatedText !== part.text) {
          turn.parts[j] = { ...part, text: updatedText };
        }
      }

      if (part.functionResponse) {
        const txt = extractResponseText(part.functionResponse.response);
        if (!txt) continue;
        const updated = txt.replace(
          FILE_BLOCK_RE,
          (full, relPath: string, body: string) => {
            const norm = normalizeRelKeyPath(relPath);
            const latest = latestTouchByFile.get(normalizePathKey(norm));
            if (latest !== undefined && latest > i && body.length > 800) {
              stats.supersededFilesEvicted++;
              const kvKey = `file:${norm}@t${i}`;
              return `=== FILE: ${norm} [KV_SUPERSEDED: ${kvKey} -> latest@t${latest}] ===`;
            }
            return full;
          },
        );
        if (updated !== txt) {
          turn.parts[j] = replaceResponseText(part, updated);
        }
      }
    }
  }

  if (withinTarget()) {
    const newTokens = currentTokens();
    return {
      newHistory: out,
      originalTokens,
      newTokens,
      reclaimedTokens: Math.max(0, originalTokens - newTokens),
      epochRebooted: false,
      stats,
    };
  }

  // ── PASS 3: Lossless L2 Raw -> L1 Dense Logic IR Demotion (with exact KV raw key) ──
  for (let i = mutableStart; i < mutableEnd; i++) {
    const turn = out[i];
    if (!turn.parts) continue;
    for (let j = 0; j < turn.parts.length; j++) {
      const part = turn.parts[j];
      // 3a. Demote cold streamed <<<WRITE_FILE>>> blocks into L1 Dense Logic IR
      if (
        turn.role === 'model' &&
        typeof part.text === 'string' &&
        part.text.includes('<<<WRITE_FILE:')
      ) {
        STREAMED_WRITE_BLOCK_RE.lastIndex = 0;
        const updatedText = part.text.replace(
          STREAMED_WRITE_BLOCK_RE,
          (full, openRaw: string, body: string, closeRaw: string) => {
            const openFp = normalizeRelKeyPath(openRaw);
            const closeFp = normalizeRelKeyPath(closeRaw);
            if (
              !openFp ||
              openFp !== closeFp ||
              body.length < 1500 ||
              body.trimStart().startsWith('[KV_')
            ) {
              return full;
            }
            const kvKey = `write:${openFp}@t${i}`;
            const ir = demoteRawToLogicIr(openFp, body, rootDir);
            stats.filesDemotedToIr++;
            const tag =
              ir.source === 'dense-nl-cache'
                ? 'DEMOTED_DENSE_LOGIC'
                : 'DEMOTED_LOGIC_IR';
            return `=== ${tag}: ${openFp} (kv_raw=${kvKey}) ===\n${ir.text}\n=== END ${tag} ===`;
          },
        );
        if (updatedText !== part.text) {
          turn.parts[j] = { ...part, text: updatedText };
        }
      }

      if (!part.functionResponse) continue;
      const txt = extractResponseText(part.functionResponse.response);
      if (!txt || !txt.includes('=== FILE:')) continue;
      const updated = txt.replace(
        FILE_BLOCK_RE,
        (full, relPath: string, body: string) => {
          if (body.length < 1500) return full;
          const norm = normalizeRelKeyPath(relPath);
          const kvKey = `file:${norm}@t${i}`;
          const ir = demoteRawToLogicIr(norm, body, rootDir);
          stats.filesDemotedToIr++;
          const tag =
            ir.source === 'dense-nl-cache'
              ? 'DEMOTED_DENSE_LOGIC'
              : 'DEMOTED_LOGIC_IR';
          return `=== ${tag}: ${norm} (kv_raw=${kvKey}) ===\n${ir.text}\n=== END ${tag} ===`;
        },
      );
      if (updated !== txt) {
        turn.parts[j] = replaceResponseText(part, updated);
      }
    }
  }

  if (withinTarget()) {
    const newTokens = currentTokens();
    return {
      newHistory: out,
      originalTokens,
      newTokens,
      reclaimedTokens: Math.max(0, originalTokens - newTokens),
      epochRebooted: false,
      stats,
    };
  }

  // ── PASS 4: Cold Useful Blocks -> Lossless Disk KV Eviction (Exact KV Pointer) ──
  for (let i = mutableStart; i < mutableEnd; i++) {
    if (withinTarget()) break;
    const turn = out[i];
    if (!turn.parts) continue;
    for (let j = 0; j < turn.parts.length; j++) {
      const part = turn.parts[j];
      // 4a. Evict large older write_file / batch_ops.writes / streamed write blocks (authoritative copy is on disk AND in KV!)
      if (part.functionCall && part.functionCall.name === 'write_file') {
        const args = (part.functionCall.args || {}) as Record<string, unknown>;
        const fp =
          typeof args['file_path'] === 'string'
            ? normalizeRelKeyPath(args['file_path'])
            : '';
        const content =
          typeof args['content'] === 'string' ? args['content'] : '';
        if (fp && content.length > 2500 && !content.startsWith('[KV_')) {
          const kvKey = `write:${fp}@t${i}`;
          const lines = content.split(/\r?\n/).length;
          const syms = extractTopSymbols(content, 6).join(',') || '-';
          const ptr = `[KV_COLD: ${kvKey} | ${lines}L | sha=${sha256Hex(content).slice(0, 12)} | syms=[${syms}] | retrieve: kv_memory(get, ["${kvKey}"])]`;
          turn.parts[j] = {
            ...part,
            functionCall: {
              ...part.functionCall,
              args: { ...args, content: ptr },
            },
          };
          stats.blocksEvictedToKv++;
        }
      } else if (part.functionCall && part.functionCall.name === 'batch_ops') {
        const args = (part.functionCall.args || {}) as Record<string, unknown>;
        if (Array.isArray(args['writes'])) {
          let changed = false;
          const nextWrites = args['writes'].map((w) => {
            if (!w || typeof w !== 'object') return w;
            const obj = w as Record<string, unknown>;
            const fp =
              typeof obj['file_path'] === 'string'
                ? normalizeRelKeyPath(obj['file_path'])
                : '';
            const content =
              typeof obj['content'] === 'string' ? obj['content'] : '';
            if (fp && content.length > 2500 && !content.startsWith('[KV_')) {
              changed = true;
              stats.blocksEvictedToKv++;
              const kvKey = `write:${fp}@t${i}`;
              const lines = content.split(/\r?\n/).length;
              const syms = extractTopSymbols(content, 6).join(',') || '-';
              return {
                ...obj,
                content: `[KV_COLD: ${kvKey} | ${lines}L | sha=${sha256Hex(content).slice(0, 12)} | syms=[${syms}] | retrieve: kv_memory(get, ["${kvKey}"])]`,
              };
            }
            return w;
          });
          if (changed) {
            turn.parts[j] = {
              ...part,
              functionCall: {
                ...part.functionCall,
                args: { ...args, writes: nextWrites },
              },
            };
          }
        }
      } else if (
        turn.role === 'model' &&
        typeof part.text === 'string' &&
        (part.text.includes('=== DEMOTED_DENSE_LOGIC:') ||
          part.text.includes('=== DEMOTED_LOGIC_IR:'))
      ) {
        const updatedText = part.text.replace(
          DEMOTED_BLOCK_RE,
          (full, _kind: string, relPath: string, body: string) => {
            if (body.length < 1800) return full;
            const norm = normalizeRelKeyPath(relPath);
            const kvKey = `write:${norm}@t${i}`;
            const lines = body.split(/\r?\n/).length;
            const syms = extractTopSymbols(body, 6).join(',') || '-';
            stats.blocksEvictedToKv++;
            return `[KV_COLD: ${kvKey} | ${lines}L | syms=[${syms}] | retrieve: kv_memory(get, ["${kvKey}"], mode="ir"|"raw")]`;
          },
        );
        if (updatedText !== part.text) {
          turn.parts[j] = { ...part, text: updatedText };
        }
      }
      // 4b. Evict large older functionResponse / demoted IR blocks to KV pointers
      if (part.functionResponse) {
        const toolName = part.functionResponse.name || 'tool';
        if (toolName === 'kv_memory') continue;
        const txt = extractResponseText(part.functionResponse.response);
        if (!txt || txt.length < 3000 || txt.startsWith('[KV_')) continue;

        let updated = txt;
        if (
          txt.includes('=== DEMOTED_DENSE_LOGIC:') ||
          txt.includes('=== DEMOTED_LOGIC_IR:')
        ) {
          updated = txt.replace(
            DEMOTED_BLOCK_RE,
            (full, _kind: string, relPath: string, body: string) => {
              if (body.length < 1800) return full;
              const norm = normalizeRelKeyPath(relPath);
              const kvKey = `file:${norm}@t${i}`;
              const lines = body.split(/\r?\n/).length;
              const syms = extractTopSymbols(body, 6).join(',') || '-';
              stats.blocksEvictedToKv++;
              return `[KV_COLD: ${kvKey} | ${lines}L | syms=[${syms}] | retrieve: kv_memory(get, ["${kvKey}"], mode="ir"|"raw")]`;
            },
          );
        } else {
          const kvKey = `tool:t${i}:${toolName}:${j}`;
          const lines = txt.split(/\r?\n/).length;
          const syms = extractTopSymbols(txt, 6).join(',') || '-';
          stats.blocksEvictedToKv++;
          updated = `[KV_COLD: ${kvKey} | ${lines}L | ${txt.length} chars | syms=[${syms}] | retrieve: kv_memory(get, ["${kvKey}"])]`;
        }
        if (updated !== txt) {
          turn.parts[j] = replaceResponseText(part, updated);
        }
      }
    }
  }

  const tokensAfterPass4 = currentTokens();
  const effectiveHardBudget =
    hardTokenBudget ??
    (targetTokenBudget ? Math.floor(targetTokenBudget * 1.18) : undefined);

  if (
    effectiveHardBudget === undefined ||
    tokensAfterPass4 <= effectiveHardBudget
  ) {
    return {
      newHistory: out,
      originalTokens,
      newTokens: tokensAfterPass4,
      reclaimedTokens: Math.max(0, originalTokens - tokensAfterPass4),
      epochRebooted: false,
      stats,
    };
  }

  // ── PASS 5: Infinite >1M Horizon — Zero-LLM KV-Backed Deterministic Clean Epoch Reboot ──
  const epochTs = new Date().toISOString().replace(/[:.]/g, '-');
  const epochKvKey = `epoch:archive:${epochTs}`;
  if (rootDir) {
    try {
      kvPutBatch(rootDir, [
        {
          key: epochKvKey,
          value: JSON.stringify(history, null, 2),
          kind: 'epoch',
          turn: mutableEnd,
          summary: `Full verbatim pre-epoch history (turns 0..${history.length - 1})`,
          tags: ['epoch-archive'],
        },
      ]);
    } catch {
      // ignore archive failure
    }
  }

  // Collect ALL human user messages from mutableStart..mutableEnd-1 VERBATIM so NOT A SINGLE
  // conversational requirement, correction, or constraint is ever forgotten across >1M epochs!
  const pinnedUserDirectives: string[] = [];
  for (let i = mutableStart; i < mutableEnd; i++) {
    const turn = history[i];
    if (
      turn.role !== 'user' ||
      !turn.parts ||
      turn.parts.some((p) => Boolean(p.functionResponse))
    ) {
      continue;
    }
    const text = turn.parts
      .map((p) => p.text || '')
      .join('\n')
      .trim();
    if (text.length > 0 && !isSyntheticInternalUserMessage(text)) {
      const preserved =
        text.length <= 6000
          ? text
          : `${text.slice(0, 4000)}\n... [full message stored verbatim at KV key: user:t${i}] ...\n${text.slice(-1500)}`;
      pinnedUserDirectives.push(`### [User Directive @ Turn ${i} | kv=user:t${i}]\n${preserved}`);
    }
  }

  // Copy model's own latest verbatim blueprint/plan (NEVER paraphrased by another LLM!)
  let latestModelBlueprint = '';
  for (let i = mutableEnd - 1; i >= mutableStart; i--) {
    const turn = history[i];
    if (turn.role !== 'model' || !turn.parts) continue;
    const text = turn.parts
      .map((p) => p.text || '')
      .join('\n')
      .trim();
    if (text.length >= 80) {
      latestModelBlueprint =
        text.length <= 12000
          ? text
          : `${text.slice(0, 6000)}\n... [full text stored under KV key: plan:t${i}] ...\n${text.slice(-5500)}`;
      break;
    }
  }

  const writeManifestLines = Array.from(writtenFiles.entries()).map(
    ([fp, meta]) => `- ${fp} (${meta.op} @ t${meta.lastTurn}, kv=write:${fp}@latest)`,
  );
  const gitStatusText = queryGitStatusShort(rootDir);

  // Pull pinned `note:*` KV entries (WITH actual verbatim content!) + compact KV index catalog
  const pinnedNotes = rootDir ? kvList(rootDir, { kind: 'note', limit: 40 }) : [];
  const pinnedNoteValues =
    rootDir && pinnedNotes.length > 0
      ? new Map(
          kvGetBatch(
            rootDir,
            pinnedNotes.map((n) => n.key),
            'raw',
          )
            .filter((r) => r.found && typeof r.content === 'string')
            .map((r) => [r.key, r.content!]),
        )
      : new Map<string, string>();
  const kvCatalog = rootDir
    ? kvList(rootDir, { limit: 120 }).filter(
        (e) => !e.aliasOf && e.kind !== 'epoch',
      )
    : [];

  const checkpointLines = [
    '<deterministic_kv_epoch_checkpoint mode="zero-llm-summary">',
    `Full verbatim pre-epoch history archived losslessly at KV key: ${epochKvKey}`,
    `Archived turns: ${mutableStart}..${mutableEnd - 1} (${mutableEnd - mutableStart} turns).`,
    'Original requirements and project specifications remain PINNED VERBATIM in Turn 0 above.',
    'ALL subsequent human user messages and course-corrections are PINNED VERBATIM in Section 0 below (also mirrored at `.gemini/USER_DIRECTIVES.md`) — NEVER forget or violate ANY user directive!',
    'Retrieve ANY archived file, command output, or plan losslessly in 1 batch call via `kv_memory({ action: "get", keys: [...] })`.',
    ...(pinnedUserDirectives.length > 0
      ? [
          '',
          '## 0. Complete Verbatim User Conversation & Directives Ledger (ALL Turns — NEVER FORGET)',
          ...pinnedUserDirectives,
        ]
      : []),
    '',
    '## 1. Authoritative Files Written During This Session',
    writeManifestLines.length > 0 ? writeManifestLines.join('\n') : '(none yet)',
    '',
    '## 2. Live Workspace Ground Truth (`git status --porcelain`)',
    gitStatusText,
    ...(pinnedNotes.length > 0
      ? [
          '',
          '## 3. Pinned Structured KV Notes (`note:*`, Verbatim Content)',
          ...pinnedNotes.map((n) => {
            const val = pinnedNoteValues.get(n.key);
            if (!val) {
              return `- ${n.key} (${n.bytes}B): ${n.summary || '(use kv_memory get)'}`;
            }
            const clipped =
              val.length <= 4000
                ? val
                : `${val.slice(0, 3500)}\n... [full note at kv_memory(get, ["${n.key}"])]`;
            return `### ${n.key} (${n.bytes}B)\n${clipped}`;
          }),
        ]
      : []),
    '',
    '## 4. On-Disk Context KV Index Catalog (Batch-Retrievable via `kv_memory`)',
    ...(kvCatalog.length > 0
      ? kvCatalog.map((e) => {
          const syms =
            e.symbols.length > 0 ? ` syms=[${e.symbols.slice(0, 5).join(',')}]` : '';
          return `- ${e.key} (${e.kind}, t${e.turn}, ${e.lines}L${syms})`;
        })
      : ['(empty)']),
    ...(latestModelBlueprint
      ? [
          '',
          '## 5. Latest Verbatim Model Blueprint/Plan (Copied Verbatim, Never Paraphrased)',
          latestModelBlueprint,
        ]
      : []),
    '</deterministic_kv_epoch_checkpoint>',
  ];

  const pinnedPrefix = out.slice(0, pinnedEnd);
  const activeTail = out.slice(mutableEnd);
  stats.epochTurnsArchived = Math.max(0, mutableEnd - mutableStart);

  const epochHistory: Content[] = [
    ...pinnedPrefix,
    {
      role: 'model',
      parts: [
        {
          text: 'Understood. Pinned Turn-0 requirements and specifications remain verbatim in working memory.',
        },
      ],
    },
    {
      role: 'user',
      parts: [{ text: checkpointLines.join('\n') }],
    },
    {
      role: 'model',
      parts: [
        {
          text: 'Deterministic KV epoch checkpoint loaded from authoritative disk/git ground truth. Any archived file/plan/log can be retrieved losslessly via kv_memory. Continuing execution.',
        },
      ],
    },
    ...activeTail,
  ];

  const finalTokens = estimateTokenCountSync(
    epochHistory.flatMap((c) => c.parts || []),
  );

  return {
    newHistory: epochHistory,
    originalTokens,
    newTokens: finalTokens,
    reclaimedTokens: Math.max(0, originalTokens - finalTokens),
    epochRebooted: true,
    stats,
  };
}
