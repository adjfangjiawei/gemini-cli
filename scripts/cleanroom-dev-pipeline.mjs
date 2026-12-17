#!/usr/bin/env node
/**
 * 5-Stage Clean-Room Formalized Software Development & Verification Pipeline
 *
 * Enforces strict separation of duties, zero context pollution, zero memory loss,
 * and zero self-biased ("always-green") author-written tests:
 *
 *   Stage 1 (Spec AI — ZERO CODE):
 *     Input : ONLY full user task requirements (no existing source code!).
 *     Output: External Formal Specification & Formal-Tool Requirements Contract
 *             (stage1-formal-spec.md).
 *
 *   Stage 2 (Author AI — STRICTLY FORBIDDEN FROM WRITING TESTS):
 *     Input : User requirements + Stage 1 Formal Spec + BEFORE compressed IR + target files.
 *     Action: Implements production code only (GEMINI_AUTHOR_NO_TESTS=1 physical guard).
 *             (Skippable via --skip-author when reviewing/verifying an already-edited worktree!)
 *
 *   Snapshot:
 *     Builds BEFORE (git HEAD or --before-dir) and AFTER (working tree) AI-Native
 *     Ultra-Dense Logic IR snapshots (before-dense-ir.md, after-dense-ir.md).
 *
 *   Stage 3 (Clean-Room Reviewer AI — ALL PRIOR CHAT STRIPPED):
 *     Input : ONLY full requirements + Stage 1 Formal Spec + BEFORE compressed IR
 *             + AFTER compressed IR.
 *     Output: Adversarial Non-Compliance & Missing-Requirement Report
 *             (stage3-review-report.md).
 *
 *   Stage 4 (Clean-Room Formal-Verifier Spec AI — ALL PRIOR CHAT STRIPPED):
 *     Input : ONLY full requirements + Stage 1 Formal Spec + AFTER compressed IR.
 *     Output: Compressed Formal Verification Logic IR (stage4-formal-verify-ir.md)
 *             covering invariants, counterexamples, negative-path proofs, boundary
 *             assertions, and external formal-tool checks.
 *
 *   Stage 5 (Clean-Room Formal-Verifier Codegen & Execution AI — ALL PRIOR CHAT STRIPPED):
 *     Input : ONLY Stage 4 Compressed Formal Verification IR + target verification
 *             entrypoints/paths.
 *     Action: Materializes complete runnable formal verification code in an isolated
 *             verification directory and EXECUTES the real formal verification suite!
 *     Output: Runnable formal verification code + real execution log & PASS/FAIL verdict.
 *
 * Every single stage runs in a brand-new, zero-history API call / CLI process and
 * dumps 100% verbatim request + response + token telemetry to disk under --out-dir!
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { glob } from 'glob';

function parseArgs(argv) {
  const opts = {
    root: process.cwd(),
    reqFile: '',
    targetGlobs: [],
    outDir: '',
    verifyDir: '',
    model: process.env.GEMINI_MODEL || 'gemini-4-carbon',
    thinkingLevel: process.env.GEMINI_THINKING_LEVEL || 'HIGH',
    skipAuthor: false,
    beforeRef: 'HEAD',
    verifyLang: 'python',
    extraVerifyContext: '',
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root' && argv[i + 1]) opts.root = path.resolve(argv[++i]);
    else if (a === '--req-file' && argv[i + 1])
      opts.reqFile = path.resolve(argv[++i]);
    else if (a === '--target-globs' && argv[i + 1])
      opts.targetGlobs.push(
        ...argv[++i]
          .split(/[;,]/)
          .map((s) => s.trim())
          .filter(Boolean),
      );
    else if (a === '--out-dir' && argv[i + 1])
      opts.outDir = path.resolve(argv[++i]);
    else if (a === '--verify-dir' && argv[i + 1])
      opts.verifyDir = path.resolve(argv[++i]);
    else if (a === '--model' && argv[i + 1]) opts.model = argv[++i];
    else if (a === '--thinking' && argv[i + 1])
      opts.thinkingLevel = argv[++i].toUpperCase();
    else if (a === '--skip-author') opts.skipAuthor = true;
    else if (a === '--before-ref' && argv[i + 1]) opts.beforeRef = argv[++i];
    else if (a === '--verify-lang' && argv[i + 1]) opts.verifyLang = argv[++i];
    else if (a === '--extra-verify-context' && argv[i + 1])
      opts.extraVerifyContext = argv[++i];
  }
  return opts;
}

// Lightweight deterministic Logic IR compressor (reuses .gemini/dense-nl-cache/<sha256>.md
// automatically when present!) so BEFORE & AFTER snapshots are ultra-dense and lossless.
async function compressOneFile(rootDir, relPath, raw) {
  const sha = crypto.createHash('sha256').update(raw).digest('hex');
  const densePath = path.join(rootDir, '.gemini', 'dense-nl-cache', `${sha}.md`);
  try {
    const cached = await fs.readFile(densePath, 'utf8');
    if (cached.trim()) return cached.trim();
  } catch {
    // deterministic fallback below
  }

  const ext = path.extname(relPath).toLowerCase();
  const lines = raw.split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    let t = line.trim();
    if (!t) continue;
    if (ext === '.yaml' || ext === '.yml' || ext === '.py') {
      if (t.startsWith('#')) continue;
      const ind = Math.min((line.match(/^(\s*)/)?.[1].length ?? 0), 10);
      out.push(`${' '.repeat(ind)}${t}`);
    } else if (ext === '.lua') {
      if (t.startsWith('--')) continue;
      t = t.replace(/(^|\s)--(?![^\n]*["']).*$/, '').trim();
      if (t) out.push(t.replace(/\s+/g, ' '));
    } else {
      if (t.startsWith('//')) continue;
      out.push(t.replace(/\s+/g, ' '));
    }
  }
  return `@${relPath}(${lines.length}L)\n${out.join('\n')}`;
}

async function buildBeforeAfterSnapshots(rootDir, targetGlobs, beforeRef) {
  // Collect AFTER files from working tree
  const afterAbs = new Set();
  for (const g of targetGlobs) {
    const matches = await glob(g.replaceAll('\\', '/'), {
      cwd: rootDir,
      nodir: true,
      absolute: true,
      windowsPathsNoEscape: true,
      ignore: ['**/node_modules/**', '**/.git/**', '**/.gemini/**'],
    });
    for (const m of matches.sort()) afterAbs.add(m);
  }

  // Collect BEFORE file list from git ls-tree under matching prefixes
  const prefixes = new Set();
  for (const g of targetGlobs) {
    const prefix = g
      .replaceAll('\\', '/')
      .replace(/\/?\*\*.*$/, '')
      .replace(/\/?\*.*$/, '')
      .replace(/\/+$/, '');
    if (prefix) prefixes.add(prefix);
  }

  const beforeRelFiles = new Set();
  for (const pref of prefixes) {
    try {
      const out = execFileSync(
        'git',
        ['ls-tree', '-r', '--name-only', beforeRef, '--', pref],
        { cwd: rootDir, encoding: 'utf8' },
      );
      for (const l of out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
        beforeRelFiles.add(l);
      }
    } catch {
      // prefix may be newly added
    }
  }

  // Compress BEFORE files
  const beforeBlocks = [];
  let beforeRawBytes = 0;
  let beforeIrBytes = 0;
  for (const rel of Array.from(beforeRelFiles).sort()) {
    try {
      const raw = execFileSync('git', ['show', `${beforeRef}:${rel}`], {
        cwd: rootDir,
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
      });
      if (raw.includes('\0')) continue;
      beforeRawBytes += Buffer.byteLength(raw, 'utf8');
      const ir = await compressOneFile(rootDir, rel, raw);
      beforeIrBytes += Buffer.byteLength(ir, 'utf8');
      beforeBlocks.push(ir);
    } catch {
      // ignore binary/missing
    }
  }

  // Compress AFTER files (with identical-sibling folding for pure boilerplate files)
  const afterItems = [];
  let afterRawBytes = 0;
  for (const abs of Array.from(afterAbs).sort()) {
    const raw = await fs.readFile(abs, 'utf8');
    if (raw.includes('\0')) continue;
    const rel = path.relative(rootDir, abs).replaceAll('\\', '/');
    const sha = crypto.createHash('sha256').update(raw).digest('hex');
    afterRawBytes += Buffer.byteLength(raw, 'utf8');
    afterItems.push({ rel, raw, sha });
  }

  const bySha = new Map();
  for (const it of afterItems) {
    const list = bySha.get(it.sha) ?? [];
    list.push(it.rel);
    bySha.set(it.sha, list);
  }

  const afterBlocks = [];
  const emittedSha = new Set();
  let afterIrBytes = 0;
  for (const it of afterItems) {
    if (emittedSha.has(it.sha)) continue;
    emittedSha.add(it.sha);
    const group = bySha.get(it.sha);
    const ir = await compressOneFile(rootDir, it.rel, it.raw);
    const dupHeader =
      group.length > 1
        ? `[IDENTICAL_IN ${group.length}: ${group.join(', ')}]\n`
        : '';
    const block = dupHeader + ir;
    afterIrBytes += Buffer.byteLength(block, 'utf8');
    afterBlocks.push(block);
  }

  const beforeText =
    `# BEFORE-EDIT COMPRESSED LOGIC (${beforeRef}: ${beforeBlocks.length} files, ${(beforeRawBytes / 1024).toFixed(1)}KB -> ${(beforeIrBytes / 1024).toFixed(1)}KB)\n\n` +
    beforeBlocks.join('\n\n');
  const afterText =
    `# AFTER-EDIT COMPRESSED LOGIC (worktree: ${afterItems.length} files, ${afterBlocks.length} unique, ${(afterRawBytes / 1024).toFixed(1)}KB -> ${(afterIrBytes / 1024).toFixed(1)}KB)\n\n` +
    afterBlocks.join('\n\n');

  return { beforeText, afterText, beforeCount: beforeBlocks.length, afterCount: afterItems.length };
}

/**
 * Fires ONE clean-room zero-history streaming long call to Gemini API and dumps
 * complete request + response + JSONL trace entry to disk.
 */
async function cleanRoomCall({
  stageName,
  baseUrl,
  apiKey,
  model,
  thinkingLevel,
  systemPrompt,
  userPrompt,
  outDir,
  traceFile,
  maxContinuations = 3,
}) {
  let fullText = '';
  let fullThought = '';
  let totalDurationMs = 0;
  let lastUsage = {};
  let finishReason = null;

  for (let attempt = 0; attempt <= maxContinuations; attempt++) {
    const isCont = attempt > 0;
    const subStage = isCont ? `${stageName}-cont${attempt}` : stageName;
    const t0 = Date.now();
    const contents = isCont
      ? [
          { role: 'user', parts: [{ text: userPrompt }] },
          { role: 'model', parts: [{ text: fullText }] },
          {
            role: 'user',
            parts: [
              {
                text: `Your previous output hit MAX_TOKENS mid-stream. Continue VERBATIM from the exact next character after:\n<<<TAIL_ANCHOR>>>\n${fullText.slice(-1500)}\n<<<END_TAIL_ANCHOR>>>\nDo NOT repeat already emitted text, do NOT add greetings or markdown wrappers, finish all remaining lines and closing file fences cleanly.`,
              },
            ],
          },
        ]
      : [{ role: 'user', parts: [{ text: userPrompt }] }];

    const payload = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      generationConfig: {
        maxOutputTokens: 1_048_576,
        thinkingConfig: {
          includeThoughts: true,
          thinkingLevel: isCont ? 'LOW' : thinkingLevel,
        },
      },
    };

    const dumpPrefix = path.join(outDir, subStage);
    await fs.writeFile(
      `${dumpPrefix}-request.json`,
      JSON.stringify(payload, null, 2),
      'utf8',
    );
    const reqKB = (
      Buffer.byteLength(JSON.stringify(payload), 'utf8') / 1024
    ).toFixed(1);
    console.log(
      `[CleanRoom:${subStage}] -> model=${model} thinking=${isCont ? 'LOW' : thinkingLevel} reqKB=${reqKB}`,
    );

    const url = `${baseUrl.replace(/\/$/, '')}/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const errBody = await res.text();
      throw new Error(
        `[CleanRoom:${subStage}] HTTP ${res.status}: ${errBody.slice(0, 500)}`,
      );
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let text = '';
    let thought = '';
    let usage = {};
    finishReason = null;
    let chunks = 0;
    let lastLog = t0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const rawJson = line.slice(5).trim();
        if (!rawJson || rawJson === '[DONE]') continue;
        let obj;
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
          console.log(
            `[CleanRoom:${subStage}] streaming chunks=${chunks} thoughtChars=${thought.length} textChars=${text.length} elapsed=${Math.round((now - t0) / 1000)}s`,
          );
        }
      }
    }

    const durationMs = Date.now() - t0;
    totalDurationMs += durationMs;
    lastUsage = usage;
    fullText += text;
    fullThought += thought;

    const responseDump = {
      timestamp: new Date().toISOString(),
      stageName: subStage,
      model,
      thinkingLevel: isCont ? 'LOW' : thinkingLevel,
      durationMs,
      finishReason,
      usageMetadata: usage,
      thoughtChars: thought.length,
      textChars: text.length,
      thought,
      text,
    };
    await fs.writeFile(
      `${dumpPrefix}-response.json`,
      JSON.stringify(responseDump, null, 2),
      'utf8',
    );

    const traceEntry = {
      timestamp: new Date().toISOString(),
      stage: subStage,
      model,
      thinkingLevel: isCont ? 'LOW' : thinkingLevel,
      durationMs,
      finishReason,
      promptTokens: usage.promptTokenCount ?? 0,
      cachedTokens: usage.cachedContentTokenCount ?? 0,
      candidatesTokens: usage.candidatesTokenCount ?? 0,
      thoughtsTokens: usage.thoughtsTokenCount ?? 0,
      totalTokens: usage.totalTokenCount ?? 0,
      thoughtChars: thought.length,
      textChars: text.length,
    };
    await fs.appendFile(traceFile, JSON.stringify(traceEntry) + '\n', 'utf8');
    console.log(
      `[CleanRoom:${subStage}] DONE dur=${Math.round(durationMs / 1000)}s in=${traceEntry.promptTokens} (cached=${traceEntry.cachedTokens}) out=${traceEntry.candidatesTokens} thoughtChars=${thought.length} textChars=${text.length} finish=${finishReason}`,
    );

    if (finishReason !== 'MAX_TOKENS') break;
  }

  await fs.writeFile(path.join(outDir, `${stageName}.md`), fullText, 'utf8');
  return {
    text: fullText,
    thought: fullThought,
    usage: lastUsage,
    durationMs: totalDurationMs,
    finishReason,
  };
}

function extractCodeBlocks(markdown) {
  const files = [];
  const re = /<<<VERIFY_FILE_START:\s*([^\s>]+)\s*>>>([\s\S]*?)<<<VERIFY_FILE_END:\s*\1\s*>>>/g;
  let m;
  while ((m = re.exec(markdown)) !== null) {
    files.push({ relPath: m[1].trim(), content: m[2].replace(/^\r?\n/, '') });
  }
  return files;
}

async function main() {
  const opts = parseArgs(process.argv);
  const baseUrl =
    process.env.GOOGLE_GEMINI_BASE_URL ||
    'https://generativelanguage.googleapis.com';
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.error('Missing GEMINI_API_KEY environment variable.');
    process.exit(1);
  }
  if (!opts.reqFile || opts.targetGlobs.length === 0 || !opts.outDir) {
    console.error(
      'Required flags: --req-file <file> --target-globs "<glob1,glob2>" --out-dir <dir> [--verify-dir <dir>] [--skip-author]',
    );
    process.exit(1);
  }

  await fs.mkdir(opts.outDir, { recursive: true });
  const verifyDir = opts.verifyDir || path.join(opts.outDir, 'formal-verify');
  await fs.mkdir(verifyDir, { recursive: true });
  const traceFile = path.join(opts.outDir, 'cleanroom_trace.jsonl');
  await fs.rm(traceFile, { force: true });

  const requirements = await fs.readFile(opts.reqFile, 'utf8');

  // =========================================================================
  // STAGE 1: Pure Requirements -> Formal Specification & External Formal-Tool
  //          Requirements Contract (ZERO EXISTING CODE IN CONTEXT!)
  // =========================================================================
  const stage1 = await cleanRoomCall({
    stageName: 'stage1-formal-spec',
    baseUrl,
    apiKey,
    model: opts.model,
    thinkingLevel: opts.thinkingLevel,
    outDir: opts.outDir,
    traceFile,
    systemPrompt: `You are a Clean-Room Formal Specification Architect.
You are deliberately given ZERO existing implementation code—ONLY the raw task requirements.
Your mission: translate the requirements into an exhaustive, unambiguous, implementation-independent **External Formal Specification & External Formal-Tool Verification Contract**.

You MUST specify:
1. **Formal Functional & Structural Invariants (I1..In)**: Exact mathematical/structural properties that MUST hold on the deliverable (e.g., exact partition/conservation laws, DAG acyclicity, zero-leak constraints, schema/interface contracts, macro/portability contracts).
2. **Prohibitions & Hard Boundaries (P1..Pn)**: Everything explicitly forbidden (e.g., zero static data in Lua, zero coarse buckets, zero examples, zero absolute host path leaks, zero mocked/tautological verification).
3. **External Formal-Tool Oracles & Checkable Properties (O1..On)**: Every concrete property an external formal verification harness (static AST/YAML/Lua/DAG analyzer + compiler/linker/binary/symbol/ABI/relocatability prover + negative/counterexample checks) MUST independently verify without trusting the author's claims.
4. **Failure Modes & Counterexample Triggers**: Explicit adversarial scenarios that a naive or buggy implementation would fail on.

Write compact, ultra-dense, zero-fluff formal engineering specification.`,
    userPrompt: `=== COMPLETE TASK REQUIREMENTS (ZERO CODE PROVIDED) ===\n${requirements}`,
  });

  // =========================================================================
  // STAGE 2: Optional Author Execution (GEMINI_AUTHOR_NO_TESTS=1 ENFORCED!)
  // =========================================================================
  if (!opts.skipAuthor) {
    console.log(
      '[CleanRoom:stage2-author] Launching isolated Author AI with GEMINI_AUTHOR_NO_TESTS=1...',
    );
    const geminiBundle = path.resolve(
      path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Z]:)/i, '$1')),
      '..',
      'bundle',
      'gemini.js',
    );
    const authorPrompt = [
      'You are the Stage-2 Implementation Author AI.',
      'STRICT RULE: You are PHYSICALLY FORBIDDEN from authoring or modifying any test or formal verification files (an independent clean-room Verifier AI owns all verification). Focus 100% on production code and existing build gates.',
      '',
      '=== ORIGINAL REQUIREMENTS ===',
      requirements,
      '',
      '=== STAGE-1 FORMAL SPECIFICATION CONTRACT (MUST SATISFY 100%) ===',
      stage1.text,
    ].join('\n');
    const authorRes = spawnSync(
      process.execPath,
      [
        geminiBundle,
        '-m',
        opts.model,
        '--yolo',
        '--skip-trust',
        '-p',
        'Execute the Stage-2 production implementation provided on stdin without writing any tests.',
      ],
      {
        cwd: opts.root,
        input: authorPrompt,
        encoding: 'utf8',
        env: {
          ...process.env,
          GEMINI_CLI_TRUST_WORKSPACE: 'true',
          GEMINI_AUTHOR_NO_TESTS: '1',
          GEMINI_DISABLE_AUTO_COMPRESS: '1',
          GEMINI_DEEP_THINK_PHASES: '1',
          GEMINI_BENCHMARK_TRACE_FILE: traceFile,
          GEMINI_DUMP_API_DIR: path.join(opts.outDir, 'stage2-author-dumps'),
        },
        stdio: ['pipe', 'inherit', 'inherit'],
      },
    );
    if (authorRes.status !== 0) {
      console.warn(
        `[CleanRoom:stage2-author] Author exited with code ${authorRes.status}; proceeding to Stage-3 differential review to diagnose gaps.`,
      );
    }
  } else {
    console.log(
      '[CleanRoom:stage2-author] Skipped (--skip-author); using current working tree as AFTER snapshot.',
    );
  }

  // =========================================================================
  // SNAPSHOT: Build BEFORE & AFTER Ultra-Dense Compressed Logic IR
  // =========================================================================
  console.log('[CleanRoom:snapshot] Building BEFORE and AFTER compressed logic IR...');
  const { beforeText, afterText, beforeCount, afterCount } =
    await buildBeforeAfterSnapshots(opts.root, opts.targetGlobs, opts.beforeRef);
  await fs.writeFile(path.join(opts.outDir, 'before-dense-ir.md'), beforeText, 'utf8');
  await fs.writeFile(path.join(opts.outDir, 'after-dense-ir.md'), afterText, 'utf8');
  console.log(
    `[CleanRoom:snapshot] BEFORE=${beforeCount} files (${(Buffer.byteLength(beforeText) / 1024).toFixed(1)}KB), AFTER=${afterCount} files (${(Buffer.byteLength(afterText) / 1024).toFixed(1)}KB)`,
  );

  // =========================================================================
  // STAGE 3: Clean-Room BEFORE vs AFTER Differential Requirement Review
  //          (100% ALL PRIOR CHAT STRIPPED!)
  // =========================================================================
  const stage3 = await cleanRoomCall({
    stageName: 'stage3-cleanroom-review',
    baseUrl,
    apiKey,
    model: opts.model,
    thinkingLevel: opts.thinkingLevel,
    outDir: opts.outDir,
    traceFile,
    systemPrompt: `You are an Adversarial Clean-Room Requirement Reviewer.
ALL prior author chat messages have been completely stripped. You see ONLY:
  1. The full original task requirements + Stage-1 Formal Specification Contract;
  2. The BEFORE-edit compressed code representation;
  3. The AFTER-edit compressed code representation.

Your ONLY job is to find EVERY SINGLE place where AFTER fails to satisfy ANY requirement, invariant (I1..In), prohibition (P1..Pn), or edge case—including subtle regressions relative to BEFORE, missing dependencies, wrong symbols, macro/portability omissions, schema mismatches, static-data leaks, or incomplete cleanup.
DO NOT flatter or rubber-stamp. For every finding, cite exact file paths and exact violated requirement/invariant IDs. End with a strict structured verdict:
  - \`REVIEW_VERDICT: PASS\` (ONLY if 0 critical/major gaps exist), OR
  - \`REVIEW_VERDICT: FAIL (N critical, M major, K minor)\` with exact minimal remediation list.`,
    userPrompt: [
      '=== 1. FULL TASK REQUIREMENTS ===',
      requirements,
      '',
      '=== 2. STAGE-1 EXTERNAL FORMAL SPECIFICATION CONTRACT ===',
      stage1.text,
      '',
      '=== 3. BEFORE-EDIT COMPRESSED LOGIC REPRESENTATION ===',
      beforeText,
      '',
      '=== 4. AFTER-EDIT COMPRESSED LOGIC REPRESENTATION ===',
      afterText,
    ].join('\n'),
  });

  // =========================================================================
  // STAGE 4: Clean-Room Formal Verification Spec in Ultra-Dense Compressed
  //          Logic Language (ALL PRIOR CHAT STRIPPED! ONLY AFTER + SPEC!)
  // =========================================================================
  const stage4 = await cleanRoomCall({
    stageName: 'stage4-formal-verify-ir',
    baseUrl,
    apiKey,
    model: opts.model,
    thinkingLevel: opts.thinkingLevel,
    outDir: opts.outDir,
    traceFile,
    systemPrompt: `You are an Independent Clean-Room Formal Verification Architect.
ALL prior author chat messages and review chatter have been stripped. You are given ONLY the requirements, the Stage-1 Formal Specification Contract, and the AFTER-edit compressed code representation.

Your mission: design a **rigorous, non-tautological Formal Verification Specification** written in **ultra-dense AI-native compressed logic language** (symbolic invariants, exact mathematical/graph theorems, static AST/YAML/Lua proofs, binary/ABI/symbol/relocatability proofs, AND negative/counterexample mutation proofs so a broken implementation MUST fail!).

STRICT RULES:
1. NEVER design trivial "always-green" checks that merely echo the code back to itself.
2. Every single invariant I1..In, prohibition P1..Pn, and oracle O1..On from Stage 1 MUST map to a concrete executable formal proof check.
3. Include **counterexample / negative proofs** (e.g., verify DAG cycle detector catches an injected cycle, verify every single C source file in upstream is conserved with partition bijection = 1:1, verify strict C99 Clang compilation without implicit-function-declaration, verify standalone atom archive symbols + shared lib exported ABI + zero absolute path leaks).
4. Express the entire verification suite in ultra-dense formal logic IR (compact symbols ∈ ∉ ∀ ∃ ⇒ ↦, exact file paths, exact commands, exact mathematical assertions) so Stage 5 can materialize it 1-to-1 into executable verification code with ZERO ambiguity.`,
    userPrompt: [
      '=== 1. FULL TASK REQUIREMENTS ===',
      requirements,
      '',
      '=== 2. STAGE-1 EXTERNAL FORMAL SPECIFICATION CONTRACT ===',
      stage1.text,
      '',
      '=== 3. AFTER-EDIT COMPRESSED LOGIC REPRESENTATION ===',
      afterText,
      opts.extraVerifyContext
        ? `\n=== 4. VERIFICATION ENVIRONMENT FACTS ===\n${opts.extraVerifyContext}`
        : '',
    ].join('\n'),
  });

  // =========================================================================
  // STAGE 5: Clean-Room Formal Verification Code Materialization & Live Run
  //          (ALL PRIOR CHAT STRIPPED! ONLY STAGE-4 COMPRESSED VERIFY IR!)
  // =========================================================================
  const stage5 = await cleanRoomCall({
    stageName: 'stage5-formal-verify-codegen',
    baseUrl,
    apiKey,
    model: opts.model,
    thinkingLevel: 'MEDIUM',
    outDir: opts.outDir,
    traceFile,
    systemPrompt: `You are a Clean-Room Formal Verification Compiler.
You receive ONLY the Stage-4 Compressed Formal Verification Logic IR and target environment paths.
Materialize EVERY SINGLE proof check, invariant theorem, static AST/YAML/Lua verifier, DAG/partition bijection prover, real build/symbol/ABI/relocatability prover, and counterexample test from Stage 4 into **complete, self-contained, immediately runnable verification code** (no placeholders, no TODOs, no skipped checks!).

Output your files STRICTLY wrapped in these delimiters (relative to the verification output directory, with a main runner named \`run_formal_verify.py\`):
<<<VERIFY_FILE_START: run_formal_verify.py >>>
...complete runnable Python 3 script (standard library + pyyaml if available, fallback safe parser if needed; exits 0 ONLY when 100% of formal proofs pass, exits non-zero with exact counterexample details on ANY failure)...
<<<VERIFY_FILE_END: run_formal_verify.py >>>

If you also emit any helper script (e.g., C99 probe or bash helper), wrap each file in its own \`<<<VERIFY_FILE_START: name >>> ... <<<VERIFY_FILE_END: name >>>\` block.`,
    userPrompt: [
      `Target Workspace Root: ${opts.root}`,
      `Verification Output Directory: ${verifyDir}`,
      opts.extraVerifyContext
        ? `Environment Facts:\n${opts.extraVerifyContext}`
        : '',
      '',
      '=== STAGE-4 COMPRESSED FORMAL VERIFICATION LOGIC IR ===',
      stage4.text,
    ].join('\n'),
  });

  const materialized = extractCodeBlocks(stage5.text);
  if (materialized.length === 0) {
    throw new Error(
      '[CleanRoom:stage5] No <<<VERIFY_FILE_START: ...>>> blocks produced by Stage 5!',
    );
  }
  for (const f of materialized) {
    const absOut = path.resolve(verifyDir, f.relPath);
    await fs.mkdir(path.dirname(absOut), { recursive: true });
    await fs.writeFile(absOut, f.content, 'utf8');
    console.log(
      `[CleanRoom:stage5] Materialized ${absOut} (${f.content.split('\n').length} lines)`,
    );
  }

  // Execute the materialized formal verification suite!
  const runnerPath = path.join(verifyDir, 'run_formal_verify.py');
  console.log(`[CleanRoom:stage5-exec] Executing real formal verification: python ${runnerPath}`);
  const execRes = spawnSync('python', [runnerPath], {
    cwd: opts.root,
    encoding: 'utf8',
    timeout: 300_000,
    maxBuffer: 16 * 1024 * 1024,
  });

  const execLog = [
    `=== FORMAL VERIFICATION EXECUTION (exit=${execRes.status ?? 'null'}) ===`,
    execRes.stdout || '',
    execRes.stderr ? `[stderr]\n${execRes.stderr}` : '',
  ].join('\n');
  await fs.writeFile(
    path.join(opts.outDir, 'stage5-verify-execution.log'),
    execLog,
    'utf8',
  );
  console.log(execLog);

  // Print final consolidated summary
  const reviewVerdict =
    stage3.text.match(/REVIEW_VERDICT:[^\n]*/)?.[0] || 'REVIEW_VERDICT: (see report)';
  console.log('\n============================================================');
  console.log(`STAGE-3 CLEAN-ROOM REVIEW : ${reviewVerdict}`);
  console.log(
    `STAGE-5 FORMAL VERIFY RUN : ${execRes.status === 0 ? 'PASS (exit 0)' : `FAIL (exit ${execRes.status})`}`,
  );
  console.log(`ARTIFACTS & FULL API DUMPS: ${opts.outDir}`);
  console.log('============================================================');

  if (execRes.status !== 0) {
    process.exit(execRes.status ?? 1);
  }
}

main().catch((err) => {
  console.error('[CleanRoom] Fatal:', err);
  process.exit(1);
});
