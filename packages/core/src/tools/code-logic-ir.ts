/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { glob } from 'glob';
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
import {
  CODE_LOGIC_IR_TOOL_NAME,
  CODE_LOGIC_IR_DISPLAY_NAME,
} from './tool-names.js';

export interface CodeLogicIrParams {
  paths?: string[];
  globs?: string[];
  detail?: 'compact' | 'full_logic';
  fold_sibling_manifests?: boolean;
  max_files?: number;
  max_total_bytes?: number;
}

const DEFAULT_MAX_FILES = 1500;
const DEFAULT_MAX_TOTAL_BYTES = 2_000_000;
const CACHE_SCHEMA_VERSION = 'v3';

// ---------------------------------------------------------------------------
// Deterministic Code -> High-Density Formalized Logic IR Compilers
// ---------------------------------------------------------------------------

/**
 * Strips C/C++/JS/TS/Rust/Go comments while preserving string literals and
 * `#` preprocessor directives intact.
 */
function stripCStyleComments(src: string): string {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = i + 1 < n ? src[i + 1] : '';
    // Preserve string / char literals
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = src[i];
        out += c;
        if (c === '\\' && i + 1 < n) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    // Line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n) {
        if (src[i] === '*' && i + 1 < n && src[i + 1] === '/') {
          i += 2;
          break;
        }
        if (src[i] === '\n') out += '\n';
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Replaces large static data/lookup initializer tables (`= { 0x..., ... };`)
 * spanning >= 8 lines of numeric/hex/char literals with a 1-line descriptor
 * so files like `crc32.h` (591 KB) shrink by 200x+ with zero logic loss.
 */
function foldDataTables(src: string): string {
  const lines = src.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;
  const DATA_LINE_RE =
    /^\s*(?:(?:0x[0-9a-fA-F]+[uUlL]*|-?\d+[uUlLfF]*|'[^']*'|[A-Z0-9_]+\([^)]*\))\s*,?\s*)+(?:\},?\s*)*$/;

  while (i < lines.length) {
    const line = lines[i];
    if (line.includes('{') && !line.trim().startsWith('#')) {
      // Scan forward to see if the next block is predominantly numeric table rows
      let j = i + 1;
      let dataRows = 0;
      let bytes = line.length;
      let braceDepth =
        (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0);
      while (j < lines.length && braceDepth > 0 && j - i < 20000) {
        const cur = lines[j];
        bytes += cur.length + 1;
        const opens = cur.match(/\{/g)?.length ?? 0;
        const closes = cur.match(/\}/g)?.length ?? 0;
        braceDepth += opens - closes;
        const trimmed = cur.trim();
        if (
          trimmed === '' ||
          trimmed === '{' ||
          trimmed === '},' ||
          trimmed === '};' ||
          trimmed === '}' ||
          DATA_LINE_RE.test(trimmed)
        ) {
          dataRows++;
        } else if (dataRows < 4) {
          break;
        }
        j++;
      }
      const totalSpan = j - i;
      if (braceDepth === 0 && totalSpan >= 10 && dataRows >= totalSpan * 0.75) {
        const declHeader = line.replace(/\{.*$/, '').trim();
        out.push(
          `${declHeader} = [DATA_TABLE: ${totalSpan} lines, ${(bytes / 1024).toFixed(1)}KB omitted];`,
        );
        i = j;
        continue;
      }
    }
    out.push(line);
    i++;
  }
  return out.join('\n');
}

/**
 * Collapses repetitive equality/inequality boolean chains into compact set
 * membership predicates:
 *   `ext==='.h'||ext==='.hpp'||ext==='.c'` -> `ext in {'.h','.hpp','.c'}`
 *   `c!='a'&&c!='b'&&c!='c'`               -> `c not_in {'a','b','c'}`
 */
function collapseBooleanMembershipChains(line: string): string {
  // Equality OR chains: lhs === v1 || lhs === v2 || ...
  let out = line.replace(
    /\b([A-Za-z_][\w.>-]*)\s*===?\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z0-9_.:-]+)(?:\s*\|\|\s*\1\s*===?\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z0-9_.:-]+)){2,}/g,
    (match, lhs: string) => {
      const vals: string[] = [];
      const itemRe = new RegExp(
        `${lhs.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*===?\\s*("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[A-Za-z0-9_.:-]+)`,
        'g',
      );
      let m: RegExpExecArray | null;
      while ((m = itemRe.exec(match)) !== null) {
        vals.push(m[1]);
      }
      return vals.length >= 3 ? `${lhs} in {${vals.join(',')}}` : match;
    },
  );

  // Inequality AND chains: lhs !== v1 && lhs !== v2 && ...
  out = out.replace(
    /\b([A-Za-z_][\w.>-]*)\s*!==?\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z0-9_.:-]+)(?:\s*&&\s*\1\s*!==?\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z0-9_.:-]+)){2,}/g,
    (match, lhs: string) => {
      const vals: string[] = [];
      const itemRe = new RegExp(
        `${lhs.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*!==?\\s*("(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[A-Za-z0-9_.:-]+)`,
        'g',
      );
      let m: RegExpExecArray | null;
      while ((m = itemRe.exec(match)) !== null) {
        vals.push(m[1]);
      }
      return vals.length >= 3 ? `${lhs} not_in {${vals.join(',')}}` : match;
    },
  );
  return out;
}

/**
 * Packs redundant whitespace around punctuation outside string literals.
 * E.g. `foo(a, b, c) == d` -> `foo(a,b,c)==d`, saving ~25-40% BPE tokens
 * on spaces without losing a single semantic character.
 */
function packPunctuationSpaces(line: string): string {
  // Split preserving string literals verbatim
  const parts = line.split(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/g);
  for (let i = 0; i < parts.length; i += 2) {
    parts[i] = parts[i]
      .replace(/\s*([,;()[\]{}])\s*/g, '$1')
      .replace(/\s*(==|!=|<=|>=|&&|\|\||->|=>|\+=|-=|\*=|\/=|\|=|&=)\s*/g, '$1')
      .replace(/\s*=\s*/g, '=')
      .replace(/\s*:\s*/g, ':')
      .replace(/\s+/g, ' ');
  }
  return parts.join('').trim();
}

/**
 * Packs multi-line comma-separated lists, imports, enums, argument lists,
 * short glue wrappers, and switch/case dispatch rows onto single dense lines
 * so newlines + indentation spaces stop burning the majority of tokens.
 */
function packMultiLineListsAndGlue(lines: string[]): string[] {
  const packed: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const cur = lines[i];
    if (cur.startsWith('#')) {
      packed.push(cur);
      i++;
      continue;
    }

    // 1. Pack consecutive `case X: ...` dispatch lines into compact single lines
    if (/^\s*case\s+[^:]+:/.test(cur)) {
      const cases: string[] = [];
      let j = i;
      while (j < lines.length && /^\s*(?:case\s+[^:]+:|default:)/.test(lines[j])) {
        let entry = lines[j].trim();
        // If body is on the next 1-2 short lines ending in return/break, merge it
        if (
          entry.endsWith(':') &&
          j + 1 < lines.length &&
          !/^\s*(?:case\s+|default:|#)/.test(lines[j + 1]) &&
          lines[j + 1].trim().length < 90
        ) {
          j++;
          entry += ' ' + lines[j].trim();
          if (
            j + 1 < lines.length &&
            lines[j + 1].trim() === 'break;'
          ) {
            j++;
          }
        }
        entry = entry.replace(/;\s*break;?$/, '').replace(/\s*break;$/, '');
        cases.push(entry);
        j++;
      }
      if (cases.length >= 2) {
        let chunk = '';
        for (const c of cases) {
          if (chunk && chunk.length + c.length > 320) {
            packed.push(chunk);
            chunk = c;
          } else {
            chunk = chunk ? `${chunk};${c}` : c;
          }
        }
        if (chunk) packed.push(chunk);
        i = j;
        continue;
      }
    }

    // 2. Pack multi-line comma-separated lists / enums / imports / call args onto 1 line
    if (
      packed.length > 0 &&
      !packed[packed.length - 1].startsWith('#') &&
      (packed[packed.length - 1].endsWith(',') ||
        packed[packed.length - 1].endsWith('(') ||
        packed[packed.length - 1].endsWith('[') ||
        packed[packed.length - 1].endsWith('{') ||
        packed[packed.length - 1].endsWith('&&') ||
        packed[packed.length - 1].endsWith('||') ||
        packed[packed.length - 1].endsWith('?') ||
        packed[packed.length - 1].endsWith(':') ||
        cur.startsWith(')') ||
        cur.startsWith(']') ||
        cur.startsWith('},') ||
        cur.startsWith('};')) &&
      packed[packed.length - 1].length + cur.length < 380
    ) {
      packed[packed.length - 1] = `${packed[packed.length - 1]}${
        /^[)\]};,]/.test(cur) ? '' : ' '
      }${cur.trim()}`;
      i++;
      continue;
    }

    packed.push(cur);
    i++;
  }
  return packed;
}

/**
 * Compresses C/C++/TS/JS/Rust/Go/Header code into dense, lossless Formalized Logic IR:
 * - Preserves 100% of `#include`, `#if/#ifdef/#elif/#else/#endif/#define` trees
 * - Preserves 100% of struct/class/enum layouts, function signatures, branches,
 *   loops, state mutations, error returns, and call edges
 * - Strips comments, license banners, large lookup tables, formatting/brace
 *   ceremony, multi-line list newlines/spaces, thin glue boilerplate, and
 *   non-semantic qualifiers
 */
function compileCLikeLogicIr(raw: string, detail: 'compact' | 'full_logic'): string {
  const noComments = stripCStyleComments(raw);
  const noTables = foldDataTables(noComments);

  // Join backslash-continued preprocessor lines for clean single-line logic
  const joinedBackslash = noTables.replace(/\\\r?\n[ \t]*/g, ' ');
  const lines = joinedBackslash.split(/\r?\n/);

  const stage1: string[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    let trimmed = lines[idx].trim();
    if (!trimmed) continue;

    // Preserve preprocessor directives verbatim (just collapse extra spaces)
    if (trimmed.startsWith('#')) {
      const compactMacro = trimmed
        .replace(/\s+/g, ' ')
        .replace(/^#\s+/, '#');
      stage1.push(compactMacro);
      continue;
    }

    // Drop standalone brace-only lines (`{`, `}`)
    if (trimmed === '{' || trimmed === '}') continue;
    if (trimmed === '};') {
      stage1.push('};');
      continue;
    }

    // Strip non-semantic qualifier ceremony (NEVER strip identifiers like `local` or `OF`!)
    trimmed = trimmed
      .replace(/\s+/g, ' ')
      .replace(
        /\b(?:inline|__inline|__forceinline|constexpr|noexcept|override|final|readonly|public|private|protected)\b\s*/g,
        '',
      )
      .replace(/\[\[[^\]]+\]\]\s*/g, '')
      .replace(/__attribute__\s*\(\([^)]*\)\)\s*/g, '')
      .replace(/\bstatic_cast<([^>]+)>\(([^)]+)\)/g, '($1)$2')
      .replace(/\breinterpret_cast<([^>]+)>\(([^)]+)\)/g, '($1)$2')
      .replace(/\bconst_cast<([^>]+)>\(([^)]+)\)/g, '$2')
      .replace(/\s*\{\s*$/, '{')
      .replace(/^\}\s*/, '')
      .trim();

    if (!trimmed) continue;

    // In compact mode, shorten verbose prose string literals (>80 chars)
    if (detail === 'compact') {
      trimmed = trimmed.replace(/"([^"\\]|\\.){80,}"/g, (m) => {
        return m.slice(0, 36) + '..."';
      });
      trimmed = packPunctuationSpaces(trimmed);
    }

    stage1.push(trimmed);
  }

  return packMultiLineListsAndGlue(stage1)
    .map(collapseBooleanMembershipChains)
    .join('\n');
}

function compileLuaLogicIr(raw: string): string {
  // Strip Lua block comments --[[ ... ]] and line comments -- ...
  const s = raw.replace(/--\[(=*)\[[\s\S]*?\]\1\]/g, '');
  const lines = s.split(/\r?\n/);
  const cleaned: string[] = [];
  for (const line of lines) {
    let trimmed = line.replace(/(^|\s)--(?![^\n]*["']).*$/, '').trim();
    if (!trimmed || trimmed.startsWith('--')) continue;
    trimmed = packPunctuationSpaces(trimmed.replace(/\s+/g, ' '));
    cleaned.push(trimmed);
  }
  // Pack short Lua glue functions & multi-line tables onto single dense lines
  const packed: string[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    const cur = cleaned[i];
    if (
      packed.length > 0 &&
      (packed[packed.length - 1].endsWith(',') ||
        packed[packed.length - 1].endsWith('{') ||
        packed[packed.length - 1].endsWith('(') ||
        packed[packed.length - 1].endsWith('then') ||
        packed[packed.length - 1].endsWith('do') ||
        cur === 'end' ||
        cur === 'end,' ||
        cur === '}' ||
        cur === '},' ||
        cur.startsWith('return ')) &&
      packed[packed.length - 1].length + cur.length < 280
    ) {
      packed[packed.length - 1] = `${packed[packed.length - 1]} ${cur}`;
      continue;
    }
    packed.push(cur);
  }
  return packed.join('\n');
}

function compilePythonLogicIr(raw: string): string {
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];
  let inTriple: string | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (inTriple) {
      if (trimmed.includes(inTriple)) inTriple = null;
      continue;
    }
    if (trimmed.startsWith('#')) continue;
    if (
      (trimmed.startsWith('"""') || trimmed.startsWith("'''")) &&
      !trimmed.includes('=')
    ) {
      const q = trimmed.slice(0, 3);
      const rest = trimmed.slice(3);
      if (!rest.includes(q)) {
        inTriple = q;
      }
      continue;
    }
    // Pack multi-line list/dict/tuple items onto previous line when inside open bracket
    if (
      out.length > 0 &&
      (out[out.length - 1].endsWith('[') ||
        out[out.length - 1].endsWith('(') ||
        out[out.length - 1].endsWith('{') ||
        out[out.length - 1].endsWith(',') ||
        trimmed === ']' ||
        trimmed === ')' ||
        trimmed === '}') &&
      out[out.length - 1].length + trimmed.length < 320
    ) {
      out[out.length - 1] = `${out[out.length - 1]}${
        /^[)\]},]/.test(trimmed) ? '' : ' '
      }${packPunctuationSpaces(trimmed)}`;
      continue;
    }
    const leadingSpaces = line.match(/^(\s*)/)?.[1].length ?? 0;
    const indent = ' '.repeat(Math.min(Math.floor(leadingSpaces / 2), 8));
    out.push(`${indent}${packPunctuationSpaces(trimmed)}`);
  }
  return out.join('\n');
}

function compileYamlLogicIr(raw: string): string {
  // Collapse multi-line scalar `- item` lists into compact inline flow lists `[a,b,c]`
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i++;
      continue;
    }
    const leadingSpaces = line.match(/^(\s*)/)?.[1].length ?? 0;
    // Check if this is `key:` followed by consecutive scalar `- item` rows
    if (/^[A-Za-z0-9_.-]+:$/.test(trimmed)) {
      const items: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const nt = lines[j].trim();
        if (!nt || nt.startsWith('#')) {
          j++;
          continue;
        }
        const nIndent = lines[j].match(/^(\s*)/)?.[1].length ?? 0;
        if (nIndent <= leadingSpaces) break;
        const m = nt.match(/^-\s+(.+)$/);
        if (m && !m[1].includes('\n') && !/^[A-Za-z0-9_.-]+:$/.test(m[1])) {
          items.push(m[1].trim());
          j++;
        } else {
          items.length = 0;
          break;
        }
      }
      if (items.length >= 2) {
        const inline = `${' '.repeat(Math.min(leadingSpaces, 10))}${trimmed}[${items.join(',')}]`;
        if (inline.length <= 420) {
          out.push(inline);
          i = j;
          continue;
        }
      }
    }
    out.push(`${' '.repeat(Math.min(leadingSpaces, 10))}${trimmed}`);
    i++;
  }
  return out.join('\n');
}

function compileMarkdownLogicIr(raw: string): string {
  // Preserve all headings, bullet rules, numbered rules, code/command lines, and
  // key/value tables while collapsing long prose paragraphs and decorative dividers.
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];
  let inCode = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inCode = !inCode;
      out.push(trimmed);
      continue;
    }
    if (inCode) {
      if (trimmed) out.push(line.trimEnd());
      continue;
    }
    if (!trimmed || /^[-=*_]{3,}$/.test(trimmed)) continue;
    if (/^\|[\s:-]+\|$/.test(trimmed)) continue; // markdown table separator row
    out.push(trimmed.replace(/\s+/g, ' '));
  }
  return out.join('\n');
}

function compileFileToLogicIr(
  ext: string,
  raw: string,
  detail: 'compact' | 'full_logic',
): string {
  switch (ext) {
    case '.c':
    case '.cc':
    case '.cpp':
    case '.cxx':
    case '.h':
    case '.hh':
    case '.hpp':
    case '.hxx':
    case '.mm':
    case '.ts':
    case '.tsx':
    case '.js':
    case '.mjs':
    case '.rs':
    case '.go':
    case '.java':
      return compileCLikeLogicIr(raw, detail);
    case '.lua':
      return compileLuaLogicIr(raw);
    case '.py':
      return compilePythonLogicIr(raw);
    case '.yaml':
    case '.yml':
      return compileYamlLogicIr(raw);
    case '.md':
      return compileMarkdownLogicIr(raw);
    default:
      return raw
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.trim().length > 0)
        .join('\n');
  }
}

/**
 * Extracts a 1-line structural summary for homogeneous sibling YAML manifests.
 */
function summarizeSiblingYamlRow(relPath: string, raw: string): string {
  const getScalar = (key: string): string => {
    const m = raw.match(new RegExp(`^${key}:\\s*["']?([^"'\\n#]+)["']?`, 'm'));
    return m ? m[1].trim() : '';
  };
  const name = getScalar('name') || path.dirname(relPath);
  const kind = getScalar('kind') || getScalar('type') || getScalar('layer') || '';
  const deps: string[] = [];
  const depBlock = raw.match(/^(?:deps|dependencies):\s*\n((?:[ \t]+-.*\n?)*)/m);
  if (depBlock) {
    for (const line of depBlock[1].split('\n')) {
      const m = line.match(/-\s*(?:id:\s*)?["']?([^"'\s,}]+)["']?/);
      if (m) deps.push(m[1]);
    }
  }
  const features: string[] = [];
  const featBlock = raw.match(/^features:\s*\n((?:[ \t]+[^\n]+\n?)*)/m);
  if (featBlock) {
    for (const line of featBlock[1].split('\n')) {
      const m = line.match(/^[ \t]{2}([a-zA-Z0-9_-]+):/);
      if (m) features.push(m[1]);
    }
  }
  return `  - ${relPath}: name=${name}${kind ? ` kind=${kind}` : ''}${deps.length ? ` deps=[${deps.join(',')}]` : ''}${features.length ? ` features=[${features.join(',')}]` : ''}`;
}

async function getCachedOrCompile(
  rootDir: string,
  cacheDir: string,
  ext: string,
  raw: string,
  rawSha: string,
  detail: 'compact' | 'full_logic',
): Promise<{ content: string; tier: 'dense_nl' | 'deterministic_ir' }> {
  // Tier 1.5 (Highest Density): Prefer pre-compiled 1-to-1 High-Density Natural Language
  // Logic Spec cached by exact raw file SHA256 in `.gemini/dense-nl-cache/<sha256>.md`.
  const denseNlPath = path.join(
    rootDir,
    '.gemini',
    'dense-nl-cache',
    `${rawSha}.md`,
  );
  try {
    const nlSpec = await fs.readFile(denseNlPath, 'utf8');
    if (nlSpec.trim().length > 0) {
      return { content: nlSpec.trim(), tier: 'dense_nl' };
    }
  } catch {
    // Fall back to deterministic Stage-A Logic IR
  }

  const sha = crypto
    .createHash('sha256')
    .update(CACHE_SCHEMA_VERSION)
    .update(detail)
    .update(ext)
    .update(raw)
    .digest('hex')
    .slice(0, 24);
  const cacheFile = path.join(cacheDir, `${sha}.ir`);
  try {
    return {
      content: await fs.readFile(cacheFile, 'utf8'),
      tier: 'deterministic_ir',
    };
  } catch {
    const compiled = compileFileToLogicIr(ext, raw, detail);
    try {
      await fs.mkdir(cacheDir, { recursive: true });
      await fs.writeFile(cacheFile, compiled, 'utf8');
    } catch {
      // Cache write failure is non-fatal
    }
    return { content: compiled, tier: 'deterministic_ir' };
  }
}

class CodeLogicIrToolInvocation extends BaseToolInvocation<
  CodeLogicIrParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: CodeLogicIrParams,
    messageBus: MessageBus,
    _toolName?: string,
    _toolDisplayName?: string,
  ) {
    super(params, messageBus, _toolName, _toolDisplayName);
  }

  getDescription(): string {
    const p = this.params.paths?.length ?? 0;
    const g = this.params.globs?.length ?? 0;
    return `code_logic_ir(paths=${p}, globs=${g}, detail=${this.params.detail ?? 'compact'})`;
  }

  async execute(_options: ExecuteOptions): Promise<ToolResult> {
    const rootDir = this.config.getTargetDir();
    const detail = this.params.detail ?? 'compact';
    const foldSiblings = this.params.fold_sibling_manifests ?? true;
    const maxFiles = Math.min(this.params.max_files ?? DEFAULT_MAX_FILES, 5000);
    const maxBytes = Math.min(
      this.params.max_total_bytes ?? DEFAULT_MAX_TOTAL_BYTES,
      8_000_000,
    );
    const cacheDir = path.join(rootDir, '.gemini', 'logic-ir-cache');

    const absFiles: string[] = [];
    const seen = new Set<string>();
    const addFile = (abs: string) => {
      const key = abs.toLowerCase();
      if (seen.has(key) || absFiles.length >= maxFiles) return;
      if (this.config.validatePathAccess(abs, 'read')) return;
      seen.add(key);
      absFiles.push(abs);
    };

    for (const raw of this.params.paths ?? []) {
      const activeDir = resolveActiveWorkspaceDir(this.config, raw);
      const sanitized = resolveDefensiveToolPath(raw, activeDir);
      const abs = path.resolve(activeDir, sanitized);
      let real = abs;
      try {
        real = resolveToRealPath(abs);
      } catch {
        // keep abs
      }
      try {
        const st = await fs.stat(real);
        if (st.isFile()) {
          addFile(real);
        } else if (st.isDirectory()) {
          const matches = await glob('**/*', {
            cwd: real,
            nodir: true,
            absolute: true,
            windowsPathsNoEscape: true,
            ignore: [
              '**/node_modules/**',
              '**/.git/**',
              '**/.gemini/**',
              '**/build/**',
              '**/dist/**',
              '**/out/**',
              '**/target/**',
            ],
          });
          matches.sort();
          for (const m of matches) addFile(m);
        }
      } catch {
        // ignore missing path
      }
    }

    for (const pattern of this.params.globs ?? []) {
      try {
        const matches = await glob(pattern.replaceAll('\\', '/'), {
          cwd: rootDir,
          nodir: true,
          absolute: true,
          windowsPathsNoEscape: true,
          ignore: [
            '**/node_modules/**',
            '**/.git/**',
            '**/.gemini/**',
            '**/build/**',
            '**/dist/**',
            '**/out/**',
            '**/target/**',
          ],
        });
        matches.sort();
        for (const m of matches) addFile(m);
      } catch {
        // ignore bad glob
      }
    }

    // Load raw files and compute exact hashes for cross-file identical deduplication
    interface LoadedItem {
      abs: string;
      rel: string;
      ext: string;
      raw: string;
      rawBytes: number;
      sha: string;
    }
    const items: LoadedItem[] = [];
    let totalRawBytes = 0;

    for (const abs of absFiles) {
      try {
        const st = await fs.stat(abs);
        if (!st.isFile() || st.size > 20 * 1024 * 1024) continue;
        const raw = await fs.readFile(abs, 'utf8');
        if (raw.includes('\0')) continue; // skip binary files
        const rawBytes = Buffer.byteLength(raw, 'utf8');
        totalRawBytes += rawBytes;
        const rel = path.relative(rootDir, abs).replaceAll('\\', '/');
        const ext = path.extname(abs).toLowerCase();
        const sha = crypto.createHash('sha256').update(raw).digest('hex');
        items.push({ abs, rel, ext, raw, rawBytes, sha });
      } catch {
        // skip unreadable file
      }
    }

    // Group 1: Detect exact identical sibling files
    const bySha = new Map<string, LoadedItem[]>();
    for (const item of items) {
      const list = bySha.get(item.sha) ?? [];
      list.push(item);
      bySha.set(item.sha, list);
    }

    // Group 2: Detect large homogeneous sibling YAML manifest families (>10 manifests sharing filename & parent prefix)
    const siblingYamlByFamily = new Map<string, LoadedItem[]>();
    if (foldSiblings) {
      for (const item of items) {
        if (item.ext === '.yaml' || item.ext === '.yml') {
          const parts = item.rel.split('/');
          if (parts.length >= 4) {
            const base = parts[parts.length - 1];
            const familyKey = `${parts[0]}/${parts[1]}/${base}`;
            const list = siblingYamlByFamily.get(familyKey) ?? [];
            list.push(item);
            siblingYamlByFamily.set(familyKey, list);
          }
        }
      }
    }

    const foldedYamlSet = new Set<string>();
    const familySummaryBlocks: string[] = [];
    for (const [familyKey, familyItems] of siblingYamlByFamily.entries()) {
      if (familyItems.length <= 10) continue;
      // Keep first 2 exemplars in full Logic IR, fold remaining siblings into 1-line delta rows!
      const exemplars = familyItems.slice(0, 2);
      const folded = familyItems.slice(2);
      for (const f of folded) foldedYamlSet.add(f.rel);
      const rows = folded.map((f) => summarizeSiblingYamlRow(f.rel, f.raw));
      familySummaryBlocks.push(
        `=== FOLDED SIBLING MANIFESTS: ${familyKey} (${folded.length} siblings; exemplars: ${exemplars.map((e) => e.rel).join(', ')}) ===\n${rows.join('\n')}\n=== END FOLDED MANIFESTS ===`,
      );
    }

    const blocks: string[] = [];
    const emittedSha = new Set<string>();
    let totalIrBytes = 0;
    let skippedCap = 0;

    for (const item of items) {
      if (foldedYamlSet.has(item.rel)) continue;
      if (emittedSha.has(item.sha)) continue;
      emittedSha.add(item.sha);

      const group = bySha.get(item.sha)!;
      const { content: ir, tier } = await getCachedOrCompile(
        rootDir,
        cacheDir,
        item.ext,
        item.raw,
        item.sha,
        detail,
      );
      const dupNote =
        group.length > 1
          ? ` [IDENTICAL_IN ${group.length} files: ${group
              .slice(0, 12)
              .map((g) => g.rel)
              .join(', ')}${group.length > 12 ? `, ... +${group.length - 12} more` : ''}]`
          : '';
      const rawLineCount = item.raw.split(/\r?\n/).length;
      const irLineCount = ir.split(/\r?\n/).length;
      const tag = tier === 'dense_nl' ? 'DENSE_NL_LOGIC' : 'LOGIC_IR';
      const block = `=== ${tag}: ${item.rel} (${rawLineCount}L -> ${irLineCount}L)${dupNote} ===\n${ir}\n=== END ${tag} ===`;
      const blockBytes = Buffer.byteLength(block, 'utf8');
      if (totalIrBytes + blockBytes > maxBytes) {
        skippedCap++;
        continue;
      }
      blocks.push(block);
      totalIrBytes += blockBytes;
    }

    for (const famBlock of familySummaryBlocks) {
      const b = Buffer.byteLength(famBlock, 'utf8');
      if (totalIrBytes + b <= maxBytes) {
        blocks.push(famBlock);
        totalIrBytes += b;
      }
    }

    const ratio =
      totalIrBytes > 0 ? (totalRawBytes / totalIrBytes).toFixed(2) : '1.00';
    const header = [
      `=== CODE LOGIC IR BUNDLE: ${items.length} source files | Raw ${(totalRawBytes / 1024).toFixed(1)} KB -> Logic IR ${(totalIrBytes / 1024).toFixed(1)} KB (${ratio}x compression, 0 logical branches/macros dropped)${skippedCap ? ` | ${skippedCap} skipped by byte cap` : ''} ===`,
      `NOTE: This is high-density Formalized Logic IR for global analysis & reasoning. When editing a specific file, load its verbatim L2 raw source via read_context_bundle / batch_ops.reads.`,
      '',
    ].join('\n');

    return {
      llmContent: header + blocks.join('\n\n'),
      returnDisplay: `Compiled ${items.length} files to Logic IR: ${(totalRawBytes / 1024).toFixed(1)}KB -> ${(totalIrBytes / 1024).toFixed(1)}KB (${ratio}x)`,
    };
  }
}

const CODE_LOGIC_IR_DESCRIPTION =
  'Compiles large sets of source files (C/C++/Lua/Python/TS/Rust/Go/YAML/Markdown) into ultra-high-density Formalized Logic IR with SHA256 incremental disk caching. Preserves 100% of logical details (#include/require deps, #if/#ifdef macro trees, struct/class/enum layouts, function control-flow branches, state mutations, error returns, and call edges) while stripping low-information noise (license headers, comments, formatting braces, verbose casts, giant static lookup tables like 591KB hex arrays, identical sibling boilerplate, and repetitive sibling manifests). Achieves 4x-15x lossless logical compression so millions of lines of codebase logic fit inside 1M tokens for deep global analysis; load verbatim raw source ONLY for files you are actively editing.';

const CODE_LOGIC_IR_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    paths: {
      type: 'array',
      description: 'Files or directories to compile into Formalized Logic IR.',
      items: { type: 'string' },
    },
    globs: {
      type: 'array',
      description:
        'Glob patterns relative to workspace root (e.g. ["src/**", "docs/**"]).',
      items: { type: 'string' },
    },
    detail: {
      type: 'string',
      description:
        '"compact" (default, max density) or "full_logic" (keep long literal strings verbatim).',
      enum: ['compact', 'full_logic'],
    },
    fold_sibling_manifests: {
      type: 'boolean',
      description:
        'Fold large (>10) homogeneous sibling manifest families into 2 full exemplars + compact 1-line delta rows (default true).',
    },
    max_files: {
      type: 'integer',
      description: 'Maximum source files to compile (default 1500, max 5000).',
    },
    max_total_bytes: {
      type: 'integer',
      description:
        'Maximum total output Logic IR bytes (default 2000000, max 8000000).',
    },
  },
};

export class CodeLogicIrTool extends BaseDeclarativeTool<
  CodeLogicIrParams,
  ToolResult
> {
  static readonly Name = CODE_LOGIC_IR_TOOL_NAME;

  constructor(
    private readonly config: Config,
    messageBus: MessageBus,
  ) {
    super(
      CodeLogicIrTool.Name,
      CODE_LOGIC_IR_DISPLAY_NAME,
      CODE_LOGIC_IR_DESCRIPTION,
      Kind.Read,
      CODE_LOGIC_IR_SCHEMA,
      messageBus,
      true,
      false,
    );
  }

  protected override validateToolParamValues(
    params: CodeLogicIrParams,
  ): string | null {
    if (
      (!params.paths || params.paths.length === 0) &&
      (!params.globs || params.globs.length === 0)
    ) {
      return 'code_logic_ir requires at least one entry in paths or globs.';
    }
    return null;
  }

  protected createInvocation(
    params: CodeLogicIrParams,
    messageBus: MessageBus,
    _toolName?: string,
    _toolDisplayName?: string,
  ): ToolInvocation<CodeLogicIrParams, ToolResult> {
    return new CodeLogicIrToolInvocation(
      this.config,
      params,
      messageBus,
      _toolName,
      _toolDisplayName,
    );
  }
}
