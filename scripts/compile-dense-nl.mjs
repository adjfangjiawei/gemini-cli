#!/usr/bin/env node
/**
 * Offline / Incremental Batched Code-to-High-Density-Natural-Language Compiler.
 *
 * Packs many source files into each SINGLE long API call (zero short calls!),
 * rewrites each file into 1-to-1 logic-faithful high-density Chinese/identifier
 * natural language with exact `[L起-L止]` line anchors, and caches each file
 * permanently by exact raw SHA256 under `<root>/.gemini/dense-nl-cache/<sha256>.md`.
 *
 * `code_logic_ir` in gemini-cli automatically loads these cached natural-language
 * logic specs with zero runtime latency and zero extra API calls!
 *
 * Usage:
 *   GOOGLE_GEMINI_BASE_URL=https://your-gateway.example GEMINI_API_KEY=... \
 *   node scripts/compile-dense-nl.mjs --root <dir> --globs "src/a.c,src/b.h" [--model gemini-4-hydrogen] [--batch-bytes 180000]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { glob } from 'glob';

function parseArgs(argv) {
  const opts = {
    root: process.cwd(),
    globs: [],
    model: process.env.GEMINI_HELPER_MODEL || 'gemini-4-hydrogen',
    batchBytes: 180_000,
    maxOutputTokens: 65536,
    force: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root' && argv[i + 1]) opts.root = path.resolve(argv[++i]);
    else if (a === '--globs' && argv[i + 1])
      opts.globs.push(...argv[++i].split(/[;,]/).map((s) => s.trim()).filter(Boolean));
    else if (a === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (a === '--batch-bytes' && argv[i + 1])
      opts.batchBytes = Number(argv[++i]);
    else if (a === '--force') opts.force = true;
  }
  return opts;
}

const SYSTEM_PROMPT = `你是“源代码 → 极致紧凑 AI 专用无损逻辑表示”编译器。
产出内容**只给 AI 推理用，不需要照顾人类阅读习惯**——彻底剔除 Markdown 装饰（禁止 **加粗**、禁止 ## 标题、禁止废话连接词和完整散文句式），自由混用极简中文关键词、原样英文标识符、数学/逻辑符号（∈ ∉ ⇒ ↦ ∀ | ;）与紧凑规则行，在**零逻辑细节丢失**的前提下把 BPE token 压到物理极限（目标 8x–15x 压缩）。

硬性铁律：
1. **100% 逻辑无损**：严禁模糊概括！必须完整保留每一条 if/switch/loop/early-return/#if/#ifdef 条件、精确常数/边界值、错误码、状态写入、锁/内存/IO 副作用与调用链。
2. **极限提炼重复与胶水壳**：把重复循环框架、分发表、薄胶水封装、布尔或/与链提炼为单行代数/声明式规则或紧凑映射行。
3. **100% 剥离语法与数据噪音**：删掉版权头、注释、排版空白、无语义修饰符；大静态查表压为 1 项 \`TBL name[dim](KB)\`。
4. **精确回溯锚点**：每个文件/结构体/函数/宏分支必须保留 \`@L起-L止\` 与原样符号名，确保编辑时 O(1) 回溯原文。
5. **显式标出非对称特例与陷阱**（如某分支不过滤注释、某宏未定义导致编译失败等）。
6. **严格定界输出格式**（禁止多余解释）：
<<<FILE_SPEC_START: <FILE_ID> >>>
@<relPath>(<N>L)<dep1,dep2>
...极致紧凑无损逻辑...
<<<FILE_SPEC_END: <FILE_ID> >>>`;

async function callBatch(baseUrl, apiKey, model, maxOutputTokens, batch) {
  const userText = batch
    .map((f, idx) => {
      const id = `F${idx + 1}`;
      const numbered = f.raw
        .split(/\r?\n/)
        .map((l, i) => `${i + 1}|${l}`)
        .join('\n');
      return `=== INPUT FILE ${id}: ${f.rel} (${f.lines} lines) ===\n${numbered}\n=== END INPUT ${id} ===`;
    })
    .join('\n\n');

  const url = `${baseUrl.replace(/\/$/, '')}/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: userText }] }],
      generationConfig: {
        maxOutputTokens,
        temperature: 0.1,
      },
    }),
  });
  const body = await res.json();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${JSON.stringify(body).slice(0, 400)}`);
  }
  const text = (body.candidates?.[0]?.content?.parts || [])
    .filter((p) => typeof p.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('\n');
  return { text, usage: body.usageMetadata || {} };
}

async function main() {
  const opts = parseArgs(process.argv);
  const baseUrl = process.env.GOOGLE_GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com';
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.error('Missing GEMINI_API_KEY environment variable.');
    process.exit(1);
  }
  if (opts.globs.length === 0) {
    console.error('Specify at least one --globs pattern.');
    process.exit(1);
  }

  const cacheDir = path.join(opts.root, '.gemini', 'dense-nl-cache');
  await fs.mkdir(cacheDir, { recursive: true });

  const fileSet = new Set();
  for (const g of opts.globs) {
    const matches = await glob(g.replaceAll('\\', '/'), {
      cwd: opts.root,
      nodir: true,
      absolute: true,
      windowsPathsNoEscape: true,
      ignore: ['**/node_modules/**', '**/.git/**', '**/.gemini/**'],
    });
    for (const m of matches.sort()) fileSet.add(m);
  }

  const pending = [];
  let cachedHits = 0;
  for (const abs of fileSet) {
    const raw = await fs.readFile(abs, 'utf8');
    if (raw.includes('\0') || raw.length > 500_000) continue;
    const sha = crypto.createHash('sha256').update(raw).digest('hex');
    const outPath = path.join(cacheDir, `${sha}.md`);
    if (!opts.force) {
      try {
        await fs.access(outPath);
        cachedHits++;
        continue;
      } catch {
        // needs compile
      }
    }
    pending.push({
      abs,
      rel: path.relative(opts.root, abs).replaceAll('\\', '/'),
      raw,
      bytes: Buffer.byteLength(raw, 'utf8'),
      lines: raw.split(/\r?\n/).length,
      sha,
      outPath,
    });
  }

  console.log(
    `[DenseNL] Discovered ${fileSet.size} files (${cachedHits} SHA256 cache hits, ${pending.length} to compile).`,
  );
  if (pending.length === 0) return;

  // Pack pending files into large batches (zero short calls!)
  const batches = [];
  let cur = [];
  let curBytes = 0;
  for (const item of pending) {
    if (cur.length > 0 && curBytes + item.bytes > opts.batchBytes) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(item);
    curBytes += item.bytes;
  }
  if (cur.length > 0) batches.push(cur);

  let totalRaw = 0;
  let totalNl = 0;
  for (let b = 0; b < batches.length; b++) {
    const batch = batches[b];
    const batchRaw = batch.reduce((a, f) => a + f.bytes, 0);
    console.log(
      `[DenseNL] Batch ${b + 1}/${batches.length}: ${batch.length} files (${(batchRaw / 1024).toFixed(1)} KB) -> ${opts.model}`,
    );
    const { text, usage } = await callBatch(
      baseUrl,
      apiKey,
      opts.model,
      opts.maxOutputTokens,
      batch,
    );
    console.log(
      `[DenseNL] Batch ${b + 1} usage: in=${usage.promptTokenCount ?? 0} out=${usage.candidatesTokenCount ?? 0}`,
    );

    let saved = 0;
    for (let i = 0; i < batch.length; i++) {
      const id = `F${i + 1}`;
      const re = new RegExp(
        `<<<FILE_SPEC_START:\\s*${id}\\s*>>>([\\s\\S]*?)<<<FILE_SPEC_END:\\s*${id}\\s*>>>`,
      );
      const m = text.match(re);
      if (m && m[1].trim()) {
        const spec = m[1].trim();
        await fs.writeFile(batch[i].outPath, spec + '\n', 'utf8');
        totalRaw += batch[i].bytes;
        totalNl += Buffer.byteLength(spec, 'utf8');
        saved++;
      } else {
        console.warn(`[DenseNL] Missing spec block for ${id} (${batch[i].rel})`);
      }
    }
    console.log(`[DenseNL] Batch ${b + 1} saved ${saved}/${batch.length} specs.`);
  }

  if (totalNl > 0) {
    console.log(
      `[DenseNL] Total compression: ${(totalRaw / 1024).toFixed(1)} KB -> ${(totalNl / 1024).toFixed(1)} KB (${(totalRaw / totalNl).toFixed(2)}x)`,
    );
  }
}

main().catch((err) => {
  console.error('[DenseNL] Fatal:', err);
  process.exit(1);
});
