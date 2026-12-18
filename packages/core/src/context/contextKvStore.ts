/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Content, Part } from '@google/genai';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Default Always-On Content-Addressed Context KV Store.
 *
 * Persists conversation turns, requirements/specs, read/written files, shell
 * command outputs, tool payloads, and model blueprints as deterministic Key-Value
 * pairs on disk (`<rootDir>/.gemini/context-kv/`):
 *
 *   - `index.json`: Fast deterministic KV metadata catalog (keys, kind, turn,
 *     sha256, bytes, lines, extracted symbols, tags, blob filename, aliasOf).
 *   - `blobs/<sha256>.txt`: Deduplicated content-addressed lossless raw blobs.
 *
 * Why this solves >1M context overflow WITHOUT lossy LLM summarization:
 *   1. Every substantive context unit is archived by default into KV pairs BEFORE
 *      RAM approaches 1M tokens — nothing is ever lost when evicted from RAM!
 *   2. Irrelevant/resolved/superseded blocks are evicted cleanly into 1-line KV
 *      pointers (`[KV: cmd:t3:1 | ...]`).
 *   3. Cold useful blocks are demoted to L1 Dense Logic IR or evicted to exact
 *      KV Index pointers (`[KV_COLD: file:foo.c@t2 | syms=...]`).
 *   4. The model can batch-retrieve any evicted KV entries losslessly in O(1)
 *      via the native `kv_memory` tool (`action: "get", keys: [...]`).
 */

export type KvEntryKind =
  | 'spec'
  | 'file'
  | 'write'
  | 'cmd'
  | 'plan'
  | 'tool'
  | 'note'
  | 'epoch';

export interface KvIndexEntry {
  key: string;
  kind: KvEntryKind;
  turn: number;
  sha256: string;
  bytes: number;
  lines: number;
  symbols: string[];
  summary?: string;
  tags: string[];
  blob: string;
  aliasOf?: string;
  updatedAt: string;
}

export interface KvIndexFile {
  version: 1;
  updatedAt: string;
  epochSeq?: number;
  lastFirstTurnHash?: string;
  entries: Record<string, KvIndexEntry>;
}

const FILE_BLOCK_RE =
  /=== FILE:\s*([^\n(]+?)\s*(?:\([^)]*\))?\s*===\n([\s\S]*?)\n=== END FILE:\s*\1\s*===/g;

const CMD_BLOCK_RE =
  /=== CMD \[(\d+\/\d+)\] \(exit=([^,)]+),\s*([^)]+)\):\s*([^\n]+?)\s*===\n([\s\S]*?)(?=\n=== CMD \[|\n=== BATCH |$)/g;

const HEX_TABLE_LINE_RE = /^(?:0x[0-9a-fA-F]+[uUlL]*\s*,\s*){4,}/;

// Per-rootDir epoch-aware incremental sync watermark so per-turn archiving costs <5ms
// AND automatically resets cleanly whenever client.resetChat() starts a new Epoch.
const syncStateByDir = new Map<
  string,
  { epochSeq: number; syncedLen: number; firstTurnHash: string }
>();

export function resetKvSyncWatermark(rootDir?: string): void {
  if (!rootDir) {
    syncStateByDir.clear();
    return;
  }
  syncStateByDir.delete(path.resolve(rootDir));
}

export function isContextKvEnabled(): boolean {
  return process.env['GEMINI_DISABLE_CONTEXT_KV'] !== '1';
}

export function getContextKvDir(rootDir: string): string {
  const override = process.env['GEMINI_CONTEXT_KV_DIR']?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(rootDir, '.gemini', 'context-kv');
}

export function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function normalizeRelKeyPath(p: string): string {
  return p.trim().replaceAll('\\', '/').replace(/^\.\//, '');
}

const SYMBOL_STOPWORDS = new Set([
  'if', 'else', 'for', 'while', 'switch', 'case', 'catch', 'return', 'sizeof',
  'alignof', 'decltype', 'static_assert', 'requires', 'class', 'struct', 'enum',
  'union', 'namespace', 'template', 'typename', 'const', 'constexpr', 'virtual',
  'override', 'final', 'noexcept', 'public', 'private', 'protected', 'typedef',
  'using', 'new', 'delete', 'throw', 'try', 'do', 'break', 'continue', 'goto',
  'set', 'unset', 'option', 'endif', 'foreach', 'endforeach', 'endfunction',
  'endmacro', 'project', 'cmake_minimum_required', 'add_compile_options',
  'add_link_options', 'find_package', 'add_library', 'add_executable',
  'target_include_directories', 'target_link_libraries', 'target_compile_definitions',
  'add_subdirectory', 'file', 'message', 'include',
]);

export function extractTopSymbols(text: string, maxSymbols = 10): string[] {
  const syms: string[] = [];
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const m =
      t.match(
        /^(?:fn|func|def|class|struct|enum(?:\s+class)?|interface|type|export\s+(?:function|class|const))\s+(?:\[\[[^\]]+\]\]\s+)*([A-Za-z_][\w:.*<>-]*)/,
      ) ||
      t.match(
        /^(?:static\s+|inline\s+|extern\s+|local\s+)?(?:function\s+)?([A-Za-z_][\w:.]*)\s*\([^)]{0,80}\)\s*(?:\{|=>|:|$)/,
      ) ||
      t.match(/^#\s*define\s+([A-Z_][A-Z0-9_]{2,})/);
    const sym = m?.[1];
    if (
      sym &&
      sym.length >= 2 &&
      !SYMBOL_STOPWORDS.has(sym.toLowerCase()) &&
      !seen.has(sym)
    ) {
      seen.add(sym);
      syms.push(sym);
      if (syms.length >= maxSymbols) break;
    }
  }
  return syms;
}

export function demoteRawToLogicIr(
  relPath: string,
  raw: string,
  rootDir?: string,
): { text: string; source: 'dense-nl-cache' | 'deterministic-ir' } {
  if (rootDir) {
    try {
      const sha = sha256Hex(raw);
      const densePath = path.join(
        rootDir,
        '.gemini',
        'dense-nl-cache',
        `${sha}.md`,
      );
      if (fs.existsSync(densePath)) {
        const cached = fs.readFileSync(densePath, 'utf8').trim();
        if (cached.length > 0) {
          return { text: cached, source: 'dense-nl-cache' };
        }
      }
    } catch {
      // fall through
    }
  }

  const ext = path.extname(relPath).toLowerCase();
  const cFamily = new Set([
    '.c',
    '.cc',
    '.cpp',
    '.cxx',
    '.h',
    '.hpp',
    '.hh',
    '.ts',
    '.tsx',
    '.js',
    '.mjs',
    '.rs',
    '.go',
  ]);
  let s = raw;
  if (cFamily.has(ext)) {
    s = s.replace(/\/\*[\s\S]*?\*\//g, '');
  } else if (ext === '.lua') {
    s = s.replace(/--\[(=*)\[[\s\S]*?\]\1\]/g, '');
  }

  const out: string[] = [];
  let hexRun = 0;
  const flushHex = () => {
    if (hexRun > 4) {
      out.push(`[DATA_TABLE: ${hexRun} hex lines elided; use kv_memory mode=raw if editing]`);
    }
    hexRun = 0;
  };
  for (const line of s.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t === '{' || t === '}') continue;
    if ((ext === '.yaml' || ext === '.yml' || ext === '.py') && t.startsWith('#')) {
      continue;
    }
    if (ext === '.lua' && t.startsWith('--')) continue;
    if (cFamily.has(ext) && t.startsWith('//')) continue;
    if (HEX_TABLE_LINE_RE.test(t)) {
      hexRun++;
      if (hexRun <= 4) out.push(t.replace(/\s+/g, ' '));
      continue;
    }
    flushHex();
    out.push(t.replace(/\s+/g, ' '));
  }
  flushHex();
  return { text: out.join('\n'), source: 'deterministic-ir' };
}

function ensureStoreDirs(rootDir: string): { kvDir: string; blobsDir: string; indexPath: string } {
  const kvDir = getContextKvDir(rootDir);
  const blobsDir = path.join(kvDir, 'blobs');
  fs.mkdirSync(blobsDir, { recursive: true });
  return { kvDir, blobsDir, indexPath: path.join(kvDir, 'index.json') };
}

export function loadKvIndex(rootDir: string): KvIndexFile {
  const { indexPath } = ensureStoreDirs(rootDir);
  if (fs.existsSync(indexPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as KvIndexFile;
      if (parsed && typeof parsed === 'object' && parsed.entries) {
        return parsed;
      }
    } catch {
      // recreate clean index if corrupted
    }
  }
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    entries: {},
  };
}

export function saveKvIndex(rootDir: string, index: KvIndexFile): void {
  const { kvDir, indexPath } = ensureStoreDirs(rootDir);
  index.updatedAt = new Date().toISOString();
  // Compact 1-line-per-entry JSON to minimize disk & token overhead when inspected
  const entryLines = Object.entries(index.entries).map(
    ([k, v]) => `    ${JSON.stringify(k)}:${JSON.stringify(v)}`,
  );
  const compactJson =
    `{"version":${index.version},"updatedAt":${JSON.stringify(index.updatedAt)}` +
    (index.epochSeq !== undefined ? `,"epochSeq":${index.epochSeq}` : '') +
    (index.lastFirstTurnHash
      ? `,"lastFirstTurnHash":${JSON.stringify(index.lastFirstTurnHash)}`
      : '') +
    `,"entries":{\n${entryLines.join(',\n')}\n}}\n`;
  const tmpPath = `${indexPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, compactJson, 'utf8');
  fs.renameSync(tmpPath, indexPath);

  // Also emit an ultra-dense 1-line-per-key AI-native catalog at INDEX.md
  try {
    const primary = Object.values(index.entries)
      .filter((e) => !e.aliasOf)
      .sort((a, b) => (a.updatedAt || '').localeCompare(b.updatedAt || ''));
    const denseLines = [
      `# KV Catalog (${primary.length} primary / ${Object.keys(index.entries).length} total keys, epoch=${index.epochSeq ?? 1})`,
      ...primary.map((e) => {
        const syms = e.symbols?.length ? ` syms=${e.symbols.slice(0, 5).join(',')}` : '';
        const sum = e.summary ? ` | ${e.summary.slice(0, 90)}` : '';
        return `${e.key} [${e.kind} ${e.lines}L/${(e.bytes / 1024).toFixed(1)}K${syms}]${sum}`;
      }),
      '',
    ];
    const mdPath = path.join(kvDir, 'INDEX.md');
    const mdTmp = `${mdPath}.tmp.${process.pid}`;
    fs.writeFileSync(mdTmp, denseLines.join('\n'), 'utf8');
    fs.renameSync(mdTmp, mdPath);
  } catch {
    // non-fatal dense mirror write
  }
}

export function kvPutInIndex(
  rootDir: string,
  index: KvIndexFile,
  key: string,
  value: string,
  meta: {
    kind: KvEntryKind;
    turn: number;
    summary?: string;
    tags?: string[];
    alsoLatestAlias?: string;
  },
): KvIndexEntry {
  const { blobsDir } = ensureStoreDirs(rootDir);
  const sha = sha256Hex(value);
  const blobRel = `blobs/${sha}.txt`;
  const blobAbs = path.join(blobsDir, `${sha}.txt`);
  if (!fs.existsSync(blobAbs)) {
    fs.writeFileSync(blobAbs, value, 'utf8');
  }
  const now = new Date().toISOString();
  const entry: KvIndexEntry = {
    key,
    kind: meta.kind,
    turn: meta.turn,
    sha256: sha,
    bytes: Buffer.byteLength(value, 'utf8'),
    lines: value.split(/\r?\n/).length,
    symbols: extractTopSymbols(value),
    summary: meta.summary,
    tags: Array.from(new Set(meta.tags || [])),
    blob: blobRel,
    updatedAt: now,
  };
  index.entries[key] = entry;

  if (meta.alsoLatestAlias) {
    index.entries[meta.alsoLatestAlias] = {
      ...entry,
      key: meta.alsoLatestAlias,
      aliasOf: key,
    };
  }
  return entry;
}

export function kvPutBatch(
  rootDir: string,
  items: Array<{
    key: string;
    value: string;
    kind?: KvEntryKind;
    turn?: number;
    summary?: string;
    tags?: string[];
  }>,
): KvIndexEntry[] {
  const index = loadKvIndex(rootDir);
  const written: KvIndexEntry[] = [];
  for (const item of items) {
    written.push(
      kvPutInIndex(rootDir, index, item.key, item.value, {
        kind: item.kind ?? 'note',
        turn: item.turn ?? -1,
        summary: item.summary,
        tags: item.tags,
      }),
    );
  }
  saveKvIndex(rootDir, index);
  if (items.some((it) => it.tags?.includes('user-directive'))) {
    syncUserDirectivesLedgerFile(path.resolve(rootDir), index);
  }
  return written;
}

export interface KvGetResultItem {
  key: string;
  found: boolean;
  entry?: KvIndexEntry;
  content?: string;
  mode?: 'raw' | 'ir';
  irSource?: 'dense-nl-cache' | 'deterministic-ir';
}

export function kvGetBatch(
  rootDir: string,
  keys: string[],
  mode: 'raw' | 'ir' = 'raw',
): KvGetResultItem[] {
  const { kvDir } = ensureStoreDirs(rootDir);
  const index = loadKvIndex(rootDir);
  const results: KvGetResultItem[] = [];

  for (const rawKey of keys) {
    const key = rawKey.trim();
    const entry = index.entries[key];
    if (!entry) {
      results.push({ key, found: false });
      continue;
    }
    const blobAbs = path.join(kvDir, entry.blob);
    if (!fs.existsSync(blobAbs)) {
      results.push({ key, found: false, entry });
      continue;
    }
    const rawContent = fs.readFileSync(blobAbs, 'utf8');
    if (mode === 'ir' && (entry.kind === 'file' || entry.kind === 'write')) {
      const pathHint = key
        .replace(/^(?:file|write):/, '')
        .replace(/@(?:t\d+|latest)$/, '');
      const ir = demoteRawToLogicIr(pathHint, rawContent, rootDir);
      results.push({
        key,
        found: true,
        entry,
        content: ir.text,
        mode: 'ir',
        irSource: ir.source,
      });
    } else {
      results.push({
        key,
        found: true,
        entry,
        content: rawContent,
        mode: 'raw',
      });
    }
  }
  return results;
}

export function kvList(
  rootDir: string,
  opts?: {
    prefix?: string;
    kind?: KvEntryKind;
    keyword?: string;
    limit?: number;
  },
): KvIndexEntry[] {
  const index = loadKvIndex(rootDir);
  const prefix = opts?.prefix?.trim().toLowerCase();
  const kind = opts?.kind;
  const keyword = opts?.keyword?.trim().toLowerCase();
  const limit = Math.max(1, Math.min(opts?.limit ?? 200, 1000));

  const matched: KvIndexEntry[] = [];
  for (const entry of Object.values(index.entries)) {
    if (prefix && !entry.key.toLowerCase().startsWith(prefix)) continue;
    if (kind && entry.kind !== kind) continue;
    if (keyword) {
      const hay =
        `${entry.key} ${entry.summary || ''} ${entry.symbols.join(' ')} ${entry.tags.join(' ')}`.toLowerCase();
      if (!hay.includes(keyword)) continue;
    }
    matched.push(entry);
  }
  matched.sort((a, b) => a.turn - b.turn || a.key.localeCompare(b.key));
  return matched.slice(0, limit);
}

function extractResponseText(resp: unknown): string | null {
  if (!resp || typeof resp !== 'object') return null;
  const r = resp as Record<string, unknown>;
  if (typeof r['output'] === 'string') return r['output'];
  if (typeof r['result'] === 'string') return r['result'];
  return null;
}

/**
 * Default Always-On Conversation KV Archiver.
 *
 * Incrementally persists all substantive turns (Turn-0 specs, file reads/writes,
 * shell outputs, tool payloads, model plans/blueprints) into `.gemini/context-kv/`
 * so EVERY unit of context is losslessly indexed as a KV pair BEFORE RAM overflows.
 */
export function isSyntheticInternalUserMessage(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (
    t.startsWith('[StreamingFileMaterializer]') ||
    t.startsWith('[DEEP-THINK') ||
    t.startsWith('[EXECUTION PHASE') ||
    t.startsWith('[STREAM DROP RECOVERY') ||
    t.startsWith('[STREAM DROP CONTINUATION') ||
    t.startsWith('[STREAM DROP ') ||
    t.startsWith('<deterministic_kv_epoch_checkpoint') ||
    t.startsWith('<preloaded_context>') ||
    t.startsWith('[Previous milestone build succeeded') ||
    t.includes('# ACTIVE MILESTONE (') ||
    t.includes('## MANDATORY AUTHOR EXECUTION RULES') ||
    t.includes('Previous milestone(s) in this Epoch completed cleanly') ||
    t.includes('This is the Gemini CLI') ||
    (t.startsWith('<environment_context>') && !t.includes('<preloaded_context>')) ||
    t.startsWith('I am currently working in')
  ) {
    return true;
  }
  return false;
}

function syncUserDirectivesLedgerFile(
  absRoot: string,
  index: KvIndexFile,
): void {
  try {
    const kvDir = getContextKvDir(absRoot);
    const userEntries = Object.values(index.entries)
      .filter((e) => !e.aliasOf && e.tags.includes('user-directive'))
      .sort((a, b) => a.turn - b.turn || a.key.localeCompare(b.key));
    if (userEntries.length === 0) return;

    const sections: string[] = [
      '# Pinned User Conversation & Directives Ledger (Zero-Amnesia)',
      '',
      '> Automatically archived verbatim from every genuine user message & steering directive in this workspace. Permanently pinned across >1M KV virtual memory epochs and never summarized or discarded.',
      '',
    ];
    let keptCount = 0;
    for (const e of userEntries) {
      const blobAbs = path.join(kvDir, e.blob);
      if (!fs.existsSync(blobAbs)) continue;
      const body = fs.readFileSync(blobAbs, 'utf8').trim();
      // Self-heal: exclude any legacy orchestrator-generated milestone prompts
      if (isSyntheticInternalUserMessage(body)) continue;
      sections.push(`## Turn ${e.turn} (\`${e.key}\`, ${e.updatedAt})`);
      sections.push(body);
      sections.push('');
      keptCount++;
    }
    if (keptCount === 0) return;
    const ledgerPath = path.join(absRoot, '.gemini', 'USER_DIRECTIVES.md');
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    const tmp = `${ledgerPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, sections.join('\n'), 'utf8');
    fs.renameSync(tmp, ledgerPath);
  } catch {
    // non-fatal ledger mirror write
  }
}

export const STREAMED_WRITE_BLOCK_RE =
  /<<<WRITE_FILE:\s*([^\n>]+?)\s*>>>\r?\n([\s\S]*?)<<<END_WRITE_FILE:\s*([^\n>]+?)\s*>>>/g;

export function syncHistoryToKvStore(
  rootDir: string | undefined,
  history: readonly Content[],
  forceFullScan = false,
): { archivedCount: number; totalKeys: number } {
  if (!rootDir || !isContextKvEnabled() || history.length === 0) {
    return { archivedCount: 0, totalKeys: 0 };
  }
  const absRoot = path.resolve(rootDir);
  const firstTurnHash = sha256Hex(JSON.stringify(history[0] ?? null)).slice(0, 16);
  const prevState = syncStateByDir.get(absRoot);
  const epochChangedInMemory =
    Boolean(prevState) &&
    (history.length < prevState!.syncedLen ||
      firstTurnHash !== prevState!.firstTurnHash);

  if (
    !forceFullScan &&
    prevState &&
    !epochChangedInMemory &&
    prevState.syncedLen >= history.length
  ) {
    return { archivedCount: 0, totalKeys: 0 };
  }

  try {
    const index = loadKvIndex(absRoot);
    let epochSeq = prevState?.epochSeq ?? index.epochSeq ?? 1;
    let startIdx = 0;

    if (epochChangedInMemory) {
      epochSeq = Math.max(epochSeq, index.epochSeq ?? 1) + 1;
      index.epochSeq = epochSeq;
      index.lastFirstTurnHash = firstTurnHash;
      startIdx = 0;
    } else if (!prevState) {
      // Cold process start / resume: if firstTurnHash changed vs persisted index, advance epochSeq
      if (
        index.lastFirstTurnHash &&
        index.lastFirstTurnHash !== firstTurnHash
      ) {
        epochSeq = (index.epochSeq ?? 1) + 1;
      } else if (!index.epochSeq && Object.keys(index.entries).length > 0) {
        epochSeq = 2;
      }
      index.epochSeq = epochSeq;
      index.lastFirstTurnHash = firstTurnHash;
      startIdx = 0;
    } else {
      startIdx = forceFullScan
        ? 0
        : Math.max(0, Math.min(prevState.syncedLen, history.length));
    }

    const turnTag = (i: number) => `e${epochSeq}t${i}`;
    let archivedCount = 0;

    for (let i = startIdx; i < history.length; i++) {
      const turn = history[i];
      if (!turn.parts || turn.parts.length === 0) continue;
      const tTag = turnTag(i);

      // 1. ALL genuine human user messages & Turn-0 specs — ZERO minimum length threshold!
      // Even a 5-character user constraint ("不要写demo", "禁短调用") MUST be archived
      // verbatim and pinned so the agent NEVER forgets any conversational directive.
      if (
        turn.role === 'user' &&
        !turn.parts.some((p) => Boolean(p.functionResponse))
      ) {
        const text = turn.parts
          .map((p) => p.text || '')
          .join('\n')
          .trim();
        if (text.length > 0 && !isSyntheticInternalUserMessage(text)) {
          const isSpec = i <= 2;
          const key = isSpec ? `spec:${tTag}` : `user:${tTag}`;
          if (!index.entries[key]) {
            kvPutInIndex(absRoot, index, key, text, {
              kind: 'spec',
              turn: i,
              summary: text.slice(0, 140).replace(/\s+/g, ' '),
              tags: isSpec
                ? ['pinned', 'requirements', 'user-directive']
                : ['pinned', 'user-directive'],
            });
            archivedCount++;
          }
        }
      }

      // 2. Model turns: text plans/blueprints, streamed <<<WRITE_FILE>>> blocks, and write_file / batch_ops.writes payloads
      if (turn.role === 'model') {
        const modelText = turn.parts
          .map((p) => p.text || '')
          .join('\n')
          .trim();
        const nonWriteText = modelText.includes('<<<WRITE_FILE:')
          ? modelText.replace(STREAMED_WRITE_BLOCK_RE, '').trim()
          : modelText;
        if (nonWriteText.length >= 160) {
          const key = `plan:${tTag}`;
          if (!index.entries[key]) {
            kvPutInIndex(absRoot, index, key, nonWriteText, {
              kind: 'plan',
              turn: i,
              summary: nonWriteText.slice(0, 120).replace(/\s+/g, ' '),
              tags: ['model-plan'],
              alsoLatestAlias: 'plan:latest',
            });
            archivedCount++;
          }
        }

        // Index every streamed <<<WRITE_FILE: path >>> ... <<<END_WRITE_FILE: path >>> block
        if (modelText.includes('<<<WRITE_FILE:')) {
          STREAMED_WRITE_BLOCK_RE.lastIndex = 0;
          let wm: RegExpExecArray | null;
          while ((wm = STREAMED_WRITE_BLOCK_RE.exec(modelText)) !== null) {
            const openFp = normalizeRelKeyPath(wm[1]);
            const closeFp = normalizeRelKeyPath(wm[3]);
            if (!openFp || openFp !== closeFp) continue;
            const body = wm[2].replace(/\r?\n$/, '');
            if (body.length === 0 || body.startsWith('[KV_')) continue;
            const key = `write:${openFp}@${tTag}`;
            if (!index.entries[key]) {
              kvPutInIndex(absRoot, index, key, body, {
                kind: 'write',
                turn: i,
                summary: `streamed_write ${openFp}`,
                tags: ['authoritative-write', 'streamed-write'],
                alsoLatestAlias: `write:${openFp}@latest`,
              });
              archivedCount++;
            }
          }
        }

        for (const part of turn.parts) {
          if (!part.functionCall) continue;
          const name = part.functionCall.name || '';
          const args = (part.functionCall.args || {}) as Record<string, unknown>;
          if (name === 'write_file') {
            const fp =
              typeof args['file_path'] === 'string'
                ? normalizeRelKeyPath(args['file_path'])
                : '';
            const content =
              typeof args['content'] === 'string' ? args['content'] : '';
            if (fp && content.length > 0 && !content.startsWith('[KV_')) {
              const key = `write:${fp}@${tTag}`;
              if (!index.entries[key]) {
                kvPutInIndex(absRoot, index, key, content, {
                  kind: 'write',
                  turn: i,
                  summary: `write_file ${fp}`,
                  tags: ['authoritative-write'],
                  alsoLatestAlias: `write:${fp}@latest`,
                });
                archivedCount++;
              }
            }
          } else if (name === 'batch_ops' && Array.isArray(args['writes'])) {
            for (const w of args['writes']) {
              if (!w || typeof w !== 'object') continue;
              const obj = w as Record<string, unknown>;
              const fp =
                typeof obj['file_path'] === 'string'
                  ? normalizeRelKeyPath(obj['file_path'])
                  : '';
              const content =
                typeof obj['content'] === 'string' ? obj['content'] : '';
              if (fp && content.length > 0 && !content.startsWith('[KV_')) {
                const key = `write:${fp}@${tTag}`;
                if (!index.entries[key]) {
                  kvPutInIndex(absRoot, index, key, content, {
                    kind: 'write',
                    turn: i,
                    summary: `batch_ops.write ${fp}`,
                    tags: ['authoritative-write'],
                    alsoLatestAlias: `write:${fp}@latest`,
                  });
                  archivedCount++;
                }
              }
            }
          }
        }
      }

      // 3. Tool functionResponses: extract individual file blocks, cmd outputs, or full tool output
      for (let j = 0; j < turn.parts.length; j++) {
        const part: Part = turn.parts[j];
        if (!part.functionResponse) continue;
        const toolName: string = part.functionResponse.name || 'tool';
        if (toolName === 'kv_memory') continue; // avoid recursive archiving of KV lookups
        const txt = extractResponseText(part.functionResponse.response);
        if (!txt || txt.length < 400 || txt.startsWith('[KV_')) continue;

        let extractedAny = false;

        // 3a. Individual `=== FILE: ... ===` blocks
        if (txt.includes('=== FILE:')) {
          FILE_BLOCK_RE.lastIndex = 0;
          let m: RegExpExecArray | null;
          while ((m = FILE_BLOCK_RE.exec(txt)) !== null) {
            const rel = normalizeRelKeyPath(m[1]);
            const body = m[2];
            if (body.length < 200) continue;
            const key = `file:${rel}@${tTag}`;
            if (!index.entries[key]) {
              kvPutInIndex(absRoot, index, key, body, {
                kind: 'file',
                turn: i,
                summary: `read ${rel} via ${toolName}`,
                tags: ['source', toolName],
                alsoLatestAlias: `file:${rel}@latest`,
              });
              archivedCount++;
            }
            extractedAny = true;
          }
        }

        // 3b. Individual `=== CMD [...] ===` blocks inside batch_ops
        if (txt.includes('=== CMD [')) {
          CMD_BLOCK_RE.lastIndex = 0;
          let m: RegExpExecArray | null;
          let cmdSeq = 0;
          while ((m = CMD_BLOCK_RE.exec(txt)) !== null) {
            cmdSeq++;
            const exit = m[2];
            const dur = m[3];
            const cmd = m[4].trim();
            const body = m[5];
            const key = `cmd:${tTag}:${cmdSeq}`;
            if (!index.entries[key]) {
              kvPutInIndex(absRoot, index, key, `${cmd}\n---\n${body}`, {
                kind: 'cmd',
                turn: i,
                summary: `exit=${exit} (${dur}) ${cmd.slice(0, 100)}`,
                tags: exit === '0' ? ['cmd', 'ok'] : ['cmd', 'err'],
              });
              archivedCount++;
            }
            extractedAny = true;
          }
        }

        // 3c. Standalone run_shell_command
        if (toolName === 'run_shell_command') {
          const key = `cmd:${tTag}:p${j}`;
          if (!index.entries[key]) {
            const firstLine = txt.split(/\r?\n/)[0]?.slice(0, 120) || '';
            kvPutInIndex(absRoot, index, key, txt, {
              kind: 'cmd',
              turn: i,
              summary: firstLine,
              tags: ['cmd'],
            });
            archivedCount++;
          }
          extractedAny = true;
        }

        // 3d. Other large tool outputs (repo_map, code_logic_ir, grep, etc.)
        if (!extractedAny && txt.length >= 1200) {
          const key = `tool:${tTag}:${toolName}:${j}`;
          if (!index.entries[key]) {
            kvPutInIndex(absRoot, index, key, txt, {
              kind: 'tool',
              turn: i,
              summary: `${toolName} (${txt.length} chars)`,
              tags: ['tool', toolName],
            });
            archivedCount++;
          }
        }
      }
    }

    if (archivedCount > 0 || epochChangedInMemory) {
      saveKvIndex(absRoot, index);
      syncUserDirectivesLedgerFile(absRoot, index);
    }
    syncStateByDir.set(absRoot, {
      epochSeq,
      syncedLen: history.length,
      firstTurnHash,
    });
    return { archivedCount, totalKeys: Object.keys(index.entries).length };
  } catch {
    return { archivedCount: 0, totalKeys: 0 };
  }
}
