/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import type { Content, Part } from '@google/genai';
import { isRecord } from './utils/settingsUtils.js';

export interface InterruptedAuthorRequest {
  history: Content[];
  pendingParts: Part[];
  requestFile: string;
  callSeq: number;
  deepThinkPhases: number;
  deepThinkPhase: number;
}

interface RequestEnvelope extends Record<string, unknown> {
  promptId: string;
}

function isRequestEnvelope(value: unknown): value is RequestEnvelope {
  if (!isRecord(value)) return false;
  const promptId = value['promptId'];
  return typeof promptId === 'string';
}

export function recoverAuthorPhase(contents: readonly Content[]): {
  deepThinkPhases: number;
  deepThinkPhase: number;
} {
  for (let index = contents.length - 1; index >= 0; index--) {
    const content = contents[index];
    if (content.role !== 'user') continue;
    const text = (content.parts ?? [])
      .map((part) => part.text ?? '')
      .join('\n');
    if (text.includes('[EXECUTION PHASE'))
      return { deepThinkPhases: 0, deepThinkPhase: 0 };
    const phase = /\[DEEP-THINK (?:CONTINUATION )?PHASE (\d+)\/(\d+)/.exec(
      text,
    );
    if (phase)
      return {
        deepThinkPhases: Number(phase[2]),
        deepThinkPhase: Number(phase[1]),
      };
  }
  return { deepThinkPhases: 0, deepThinkPhase: 0 };
}

function isContent(value: unknown): value is Content {
  return (
    isRecord(value) &&
    (value['role'] === 'user' || value['role'] === 'model') &&
    Array.isArray(value['parts']) &&
    value['parts'].every(isRecord)
  );
}

/** Restores a request that never reached the API logger's terminal checkpoint. */
export async function loadInterruptedAuthorRequest(options: {
  dumpDir: string;
  passId: string;
  provider: string;
  model: string;
  thinkingLevel?: string;
}): Promise<InterruptedAuthorRequest | undefined> {
  let names: string[];
  try {
    names = await fs.readdir(options.dumpDir);
  } catch (error) {
    if (isRecord(error) && error['code'] === 'ENOENT') return undefined;
    throw error;
  }
  const requests = names
    .flatMap((name) => {
      const match = /^call-(\d+)-main-stream-request\.json$/.exec(name);
      return match ? [{ name, callSeq: Number(match[1]) }] : [];
    })
    .sort((left, right) => right.callSeq - left.callSeq);
  for (const candidate of requests) {
    const requestFile = path.join(options.dumpDir, candidate.name);
    let value: unknown;
    try {
      value = JSON.parse(await fs.readFile(requestFile, 'utf8'));
    } catch {
      // A partially written dump has no reliable request boundary.
      return undefined;
    }
    if (!isRequestEnvelope(value)) continue;
    if (!value['promptId'].endsWith(`-${options.passId}`)) continue;
    // A completed logger dump is written before tool scheduling. Never replay
    // a completed request whose external tool effects may already have run.
    const responseName = candidate.name.replace(
      '-request.json',
      '-response.json',
    );
    if (names.includes(responseName)) {
      let response: unknown;
      try {
        response = JSON.parse(
          await fs.readFile(path.join(options.dumpDir, responseName), 'utf8'),
        );
      } catch {
        return undefined;
      }
      if (
        !isRecord(response) ||
        !isRecord(response['error']) ||
        !String(response['error']['message']).startsWith('OPENAI_CACHE_GUARD:')
      )
        return undefined;
    }
    if (
      value['provider'] !== options.provider ||
      value['model'] !== options.model ||
      value['thinkingLevel'] !== options.thinkingLevel
    )
      return undefined;
    const contents = value['contents'];
    if (
      !Array.isArray(contents) ||
      !contents.length ||
      !contents.every(isContent)
    )
      return undefined;
    const last = contents.at(-1);
    if (last?.role !== 'user' || !last.parts?.length) return undefined;
    return {
      history: contents.slice(0, -1),
      pendingParts: last.parts,
      requestFile,
      callSeq: candidate.callSeq,
      ...recoverAuthorPhase(contents),
    };
  }
  return undefined;
}
