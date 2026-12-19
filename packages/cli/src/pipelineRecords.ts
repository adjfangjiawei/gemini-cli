/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { lock } from 'proper-lockfile';
import { isRecord } from './utils/settingsUtils.js';

export interface Milestone {
  id: string;
  title: string;
  body: string;
}

export interface PipelineCheckpointState {
  version: 1;
  runId: string;
  outDir: string;
  traceFile: string;
  dumpDir: string;
  status: 'running' | 'paused' | 'completed' | 'failed';
  input: string;
  stage1aDone?: boolean;
  stage1aAuditRound?: number;
  stage1aConverged?: boolean;
  stage1bCompletedBatches?: number[];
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

function isPipelineCheckpoint(
  value: unknown,
): value is PipelineCheckpointState {
  if (!isRecord(value)) return false;
  const requiredStrings = [
    'runId',
    'outDir',
    'traceFile',
    'dumpDir',
    'input',
    'reviewVerdict',
    'updatedAt',
  ];
  const requiredBooleans = [
    'stage1Done',
    'stage3Done',
    'stage4Done',
    'stage5Done',
  ];
  const verifyExit = value['verifyExit'];
  return (
    value['version'] === 1 &&
    requiredStrings.every((key) => typeof value[key] === 'string') &&
    requiredBooleans.every((key) => typeof value[key] === 'boolean') &&
    ['running', 'paused', 'completed', 'failed'].includes(
      String(value['status']),
    ) &&
    Array.isArray(value['milestones']) &&
    value['milestones'].every(
      (entry) =>
        isRecord(entry) &&
        ['id', 'title', 'body'].every((key) => typeof entry[key] === 'string'),
    ) &&
    Array.isArray(value['completedMilestones']) &&
    value['completedMilestones'].every((entry) => typeof entry === 'string') &&
    Array.isArray(value['steeringLog']) &&
    value['steeringLog'].every((entry) => typeof entry === 'string') &&
    (verifyExit === null || typeof verifyExit === 'number')
  );
}

const idPattern = /^[a-zA-Z0-9_][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*$/;
/** Shared mirrors and tools write to the workspace. Resume must not run two
 * independent authors against the same files concurrently. */
export async function withPipelineLock<T>(
  root: string,
  action: () => Promise<T>,
): Promise<T> {
  const folder = path.dirname(getLatestPipelineStatePath(root));
  await fs.promises.mkdir(folder, { recursive: true });
  const release = await lock(path.join(folder, 'author'), {
    realpath: false,
    retries: 0,
    stale: 30000,
  });
  try {
    return await action();
  } finally {
    await release();
  }
}
export function getLatestPipelineStatePath(rootDir: string): string {
  return path.resolve(rootDir, '.gemini', 'pipeline', 'latest-state.json');
}

function validDirectory(parent: string, child: string) {
  return (
    path.dirname(fs.realpathSync(child)) === fs.realpathSync(parent) &&
    !fs.lstatSync(child).isSymbolicLink()
  );
}

/** Never interpret a selector as a path or silently fall back to another run. */
export function loadPipelineState(
  rootDir: string,
  selector = 'latest',
): PipelineCheckpointState | null {
  if (!idPattern.test(selector)) return null;
  const latest = getLatestPipelineStatePath(rootDir);
  const base = path.dirname(latest);
  try {
    if (
      !validDirectory(rootDir, path.dirname(base)) ||
      !validDirectory(path.dirname(base), base)
    )
      return null;
    const file =
      selector === 'latest' ? latest : path.join(base, selector, 'state.json');
    if (selector !== 'latest' && !validDirectory(base, path.dirname(file)))
      return null;
    if (!fs.lstatSync(file).isFile()) return null;
    const value: unknown = JSON.parse(
      fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''),
    );
    if (
      !isPipelineCheckpoint(value) ||
      !idPattern.test(value.runId) ||
      (selector !== 'latest' && value.runId !== selector)
    )
      return null;
    const dir = path.join(base, value.runId);
    if (path.resolve(value.outDir) !== dir || !validDirectory(base, dir))
      return null;
    for (const [location, env] of [
      [value.dumpDir, 'GEMINI_DUMP_API_DIR'],
      [value.traceFile, 'GEMINI_BENCHMARK_TRACE_FILE'],
    ]) {
      const relative = path.relative(dir, location);
      if (
        relative &&
        !relative.startsWith('..') &&
        !path.isAbsolute(relative)
      ) {
        let current = dir;
        for (const segment of relative.split(path.sep)) {
          current = path.join(current, segment);
          if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink())
            return null;
        }
      } else if (
        !process.env[env] ||
        path.resolve(process.env[env]) !== path.resolve(location)
      )
        return null;
    }
    return value;
  } catch {
    return null;
  }
}

export function loadLatestPipelineState(rootDir: string) {
  return loadPipelineState(rootDir);
}

export function listPipelines(rootDir: string) {
  const base = path.dirname(getLatestPipelineStatePath(rootDir));
  if (!fs.existsSync(base)) return [];
  return fs
    .readdirSync(base, { withFileTypes: true })
    .flatMap((entry) => {
      if (
        !entry.isDirectory() ||
        !idPattern.test(entry.name) ||
        entry.name === 'latest'
      )
        return [];
      const run = loadPipelineState(rootDir, entry.name);
      return run
        ? [
            {
              runId: run.runId,
              status: run.status,
              completed: run.completedMilestones.length,
              total: run.milestones.length,
              updatedAt: run.updatedAt,
              next: run.milestones.find(
                (m) => !run.completedMilestones.includes(m.id),
              )?.id,
            },
          ]
        : [];
    })
    .sort(
      (a, b) =>
        b.updatedAt.localeCompare(a.updatedAt) ||
        b.runId.localeCompare(a.runId),
    );
}

export function formatPipelines(rootDir: string) {
  const runs = listPipelines(rootDir);
  if (!runs.length) return 'No saved autonomous pipelines in this workspace.';
  return [
    'Run ID    Saved status    Progress    Next milestone    Updated',
    ...runs.map((r) =>
      [
        r.runId,
        r.status,
        r.completed + '/' + r.total,
        r.next ?? '-',
        r.updatedAt,
      ].join('    '),
    ),
  ].join('\n');
}

// Keep existing free-form steering. Non-timestamp IDs can use explicit --id.
export function parsePipelineCommand(text: string) {
  const args = /^\/resume\s+pipeline(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!args) return undefined;
  const rest = args[1]?.trim() ?? '';
  if (rest === '--list' || rest === 'list')
    return { list: true, selector: 'latest', steer: '' };
  const match =
    /^(?:--id(?:\s+|=)(\S+)|(\d{4}-\d{2}-\d{2}T\S+|latest))(?:\s+([\s\S]*))?$/i.exec(
      rest,
    );
  if (!match && /^--id(?:\s|=|$)/.test(rest))
    return { list: false, selector: '', steer: '' };
  return {
    list: false,
    selector: match ? match[1] || match[2] : 'latest',
    steer: match ? (match[3]?.trim() ?? '') : rest,
  };
}

export async function savePipelineState(
  rootDir: string,
  state: PipelineCheckpointState,
): Promise<void> {
  state.updatedAt = new Date().toISOString();
  const payload = JSON.stringify(state, null, 2);
  await fs.promises.mkdir(state.outDir, { recursive: true });
  for (const dest of [
    path.join(state.outDir, 'state.json'),
    getLatestPipelineStatePath(rootDir),
  ]) {
    const tmp = dest + '.tmp.' + randomUUID();
    try {
      await fs.promises.writeFile(tmp, payload, {
        encoding: 'utf8',
        flag: 'wx',
      });
      await fs.promises.rename(tmp, dest);
    } finally {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
    }
  }
}
