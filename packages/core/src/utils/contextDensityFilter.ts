/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Ingestion-time Context Density Filter.
 *
 * Strips low-information-density noise (ANSI escape codes, carriage-return
 * progress spinners, repetitive passing compiler progress lines, consecutive
 * duplicate lines) BEFORE tool outputs enter conversation history.
 *
 * Doing this at ingestion time accomplishes two goals simultaneously:
 *   1. Prevents low-signal noise from polluting the model's attention window.
 *   2. Keeps conversation history immutable afterwards so Gemini KV Prefix
 *      Caching stays 100% intact on subsequent turns.
 */

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g;

const HIGH_SIGNAL_LINE_RE =
  /\b(error|fatal|fail(?:ed|ure)?|warn(?:ing)?|exception|traceback|assert|undefined reference|unresolved|cannot find|no such file|permission denied|pass(?:ed)?|ok|summary|total|installed|built|audit|violation|leak|exit code)\b|:\d+:\d+:|^\s*FAIL:|^\s*ERROR:|^\s*=== /i;

const LOW_SIGNAL_PROGRESS_RE =
  /^\s*(?:\[\s*\d+\s*\/\s*\d+\s*\]|(?:compiling|building|scanning|extracting|unpacking|downloading|fetching|copying|linking\s+object)\b|CC\s+|CXX\s+|AR\s+|RANLIB\s+|MKDIR\s+)/i;

function normalizeLineEndingsAndSpinners(raw: string): string {
  const noAnsi = raw.replace(ANSI_ESCAPE_RE, '');
  const lines = noAnsi.split('\n');
  const cleaned: string[] = [];
  for (const line of lines) {
    // Keep only the final overwritten state when progress bars use \r
    if (line.includes('\r')) {
      const segments = line.split('\r').filter((s) => s.length > 0);
      cleaned.push(segments.length > 0 ? segments[segments.length - 1] : '');
    } else {
      cleaned.push(line);
    }
  }
  return cleaned.join('\n');
}

function collapseConsecutiveDuplicates(lines: string[]): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const cur = lines[i];
    let run = 1;
    while (i + run < lines.length && lines[i + run] === cur) {
      run++;
    }
    if (run >= 4) {
      out.push(cur);
      out.push(`[... identical line repeated ${run - 1} more times ...]`);
    } else {
      for (let k = 0; k < run; k++) out.push(cur);
    }
    i += run;
  }
  return out;
}

export function filterCommandOutputForContext(
  raw: string,
  exitCode: number | null,
  maxChars: number = 250_000,
): string {
  if (!raw) return '';
  const normalized = normalizeLineEndingsAndSpinners(raw);
  const rawLines = collapseConsecutiveDuplicates(normalized.split('\n'));

  const isSuccess = exitCode === 0;
  const joined = rawLines.join('\n');

  // If output is already concise, return cleaned version verbatim.
  if (joined.length <= (isSuccess ? 24_000 : 80_000)) {
    return joined;
  }

  if (isSuccess) {
    // Passing command with large output: keep head, tail, and ALL high-signal lines;
    // collapse repetitive low-signal compiler/unpack progress lines in the middle.
    const headCount = Math.min(80, rawLines.length);
    const tailCount = Math.min(120, Math.max(0, rawLines.length - headCount));
    const midEnd = rawLines.length - tailCount;

    const kept: string[] = [];
    for (let i = 0; i < headCount; i++) kept.push(rawLines[i]);

    let collapsedProgress = 0;
    let collapsedOther = 0;
    const flushCollapsed = () => {
      if (collapsedProgress + collapsedOther > 0) {
        kept.push(
          `[... filtered ${collapsedProgress + collapsedOther} low-density passing log lines (${collapsedProgress} progress, ${collapsedOther} verbose) ...]`,
        );
        collapsedProgress = 0;
        collapsedOther = 0;
      }
    };

    for (let i = headCount; i < midEnd; i++) {
      const line = rawLines[i];
      if (HIGH_SIGNAL_LINE_RE.test(line)) {
        flushCollapsed();
        kept.push(line);
      } else if (LOW_SIGNAL_PROGRESS_RE.test(line)) {
        collapsedProgress++;
      } else {
        collapsedOther++;
      }
    }
    flushCollapsed();

    for (let i = midEnd; i < rawLines.length; i++) kept.push(rawLines[i]);
    const filtered = kept.join('\n');
    if (filtered.length <= maxChars) return filtered;
    const half = Math.floor(maxChars / 2);
    return (
      filtered.slice(0, half) +
      `\n[... truncated ${filtered.length - maxChars} chars ...]\n` +
      filtered.slice(filtered.length - half)
    );
  }

  // Failing command: NEVER drop error lines! Keep head + every error/warning line
  // with +/- 4 lines of surrounding context + generous tail.
  const keepIdx = new Set<number>();
  const headCount = Math.min(60, rawLines.length);
  const tailStart = Math.max(headCount, rawLines.length - 200);
  for (let i = 0; i < headCount; i++) keepIdx.add(i);
  for (let i = tailStart; i < rawLines.length; i++) keepIdx.add(i);

  for (let i = headCount; i < tailStart; i++) {
    if (HIGH_SIGNAL_LINE_RE.test(rawLines[i])) {
      for (
        let k = Math.max(headCount, i - 4);
        k <= Math.min(tailStart - 1, i + 4);
        k++
      ) {
        keepIdx.add(k);
      }
    }
  }

  const kept: string[] = [];
  let skipped = 0;
  for (let i = 0; i < rawLines.length; i++) {
    if (keepIdx.has(i)) {
      if (skipped > 0) {
        kept.push(`[... skipped ${skipped} non-error log lines ...]`);
        skipped = 0;
      }
      kept.push(rawLines[i]);
    } else {
      skipped++;
    }
  }
  const filtered = kept.join('\n');
  if (filtered.length <= maxChars) return filtered;
  return (
    filtered.slice(0, Math.floor(maxChars * 0.25)) +
    `\n[... truncated ${filtered.length - maxChars} chars ...]\n` +
    filtered.slice(filtered.length - Math.floor(maxChars * 0.75))
  );
}
