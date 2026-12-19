/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { it, describe, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  savePipelineState,
  loadPipelineState,
  loadLatestPipelineState,
  listPipelines,
  parsePipelineCommand,
  formatPipelines,
  withPipelineLock,
  type PipelineCheckpointState,
} from './pipelineRecords.js';

describe('pipeline records in one workspace', () => {
  let root: string;
  const a = '2026-12-17T13-52-59-805Z';
  const b = '2026-12-18T07-26-10-001Z';
  function state(runId: string): PipelineCheckpointState {
    const outDir = path.join(root, '.gemini', 'pipeline', runId);
    return {
      version: 1,
      runId,
      outDir,
      dumpDir: path.join(outDir, 'api-dumps'),
      traceFile: path.join(outDir, 'pipeline_trace.jsonl'),
      status: 'paused',
      input: 'hidden user request ' + runId,
      stage1Done: true,
      milestones: [
        { id: 'M1', title: 'first', body: 'work' },
        { id: 'M2', title: 'second', body: 'work' },
      ],
      completedMilestones: runId === a ? ['M1'] : [],
      stage3Done: false,
      reviewVerdict: 'PENDING',
      stage4Done: false,
      stage5Done: false,
      verifyExit: null,
      steeringLog: [],
      updatedAt: '',
    };
  }
  beforeEach(async () => {
    vi.stubEnv('GEMINI_DUMP_API_DIR', '');
    vi.stubEnv('GEMINI_BENCHMARK_TRACE_FILE', '');
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeline-records-'));
    await savePipelineState(root, state(a));
    await savePipelineState(root, state(b));
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });
  it('lists both runs without including prompt text and loads the exact older checkpoint', () => {
    expect(listPipelines(root)).toHaveLength(2);
    expect(formatPipelines(root)).not.toContain('hidden');
    expect(loadLatestPipelineState(root)?.runId).toBe(b);
    expect(loadPipelineState(root, a)?.completedMilestones).toEqual(['M1']);
    expect(loadLatestPipelineState(root)?.runId).toBe(b);
  });
  it('does not use latest on an unknown, malformed or path-like selector', () => {
    for (const id of [
      'missing',
      '',
      a.slice(0, -2),
      '../' + a,
      '..',
      a + '/../' + b,
      'D:\\nonlocal',
      'a/b',
      'a\\b',
    ])
      expect(loadPipelineState(root, id)).toBeNull();
  });
  it('rejects a corrupt or redirected checkpoint while retaining other runs', async () => {
    const broken = state(a);
    const target = path.join(broken.outDir, 'state.json');
    for (const body of [
      'bad',
      JSON.stringify({ ...broken, runId: b }),
      JSON.stringify({ ...broken, dumpDir: root }),
      JSON.stringify({ ...broken, outDir: state(b).outDir }),
    ]) {
      await fs.writeFile(target, body);
      expect(loadPipelineState(root, a)).toBeNull();
      expect(listPipelines(root)).toHaveLength(1);
    }
  });
  it('does not start a competing writer or prevent listing while the workspace is active', async () => {
    const competing = vi.fn(async () => true);
    await withPipelineLock(root, async () => {
      expect(listPipelines(root)).toHaveLength(2);
      await expect(withPipelineLock(root, competing)).rejects.toMatchObject({
        code: 'ELOCKED',
      });
      expect(competing).not.toHaveBeenCalled();
    });
    await expect(withPipelineLock(root, competing)).resolves.toBe(true);
  });
  it('preserves freeform steering and supports explicit and timestamp selectors in the TUI', () => {
    expect(parsePipelineCommand('/resume pipeline')).toEqual({
      list: false,
      selector: 'latest',
      steer: '',
    });
    expect(
      parsePipelineCommand('/resume pipeline fix the next file')?.steer,
    ).toBe('fix the next file');
    expect(
      parsePipelineCommand('/resume pipeline ' + a + ' continue safely'),
    ).toEqual({ list: false, selector: a, steer: 'continue safely' });
    expect(
      parsePipelineCommand('/resume pipeline --id custom-run')?.selector,
    ).toBe('custom-run');
    expect(parsePipelineCommand('/resume pipeline --id')?.selector).toBe('');
    expect(parsePipelineCommand('/resume pipeline --list')?.list).toBe(true);
    expect(parsePipelineCommand('/resume other')).toBeUndefined();
  });
});
