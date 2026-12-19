/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Candidate,
  Content,
  CountTokensParameters,
  CountTokensResponse,
  EmbedContentParameters,
  EmbedContentResponse,
  GenerateContentConfig,
  GenerateContentParameters,
  GenerateContentResponseUsageMetadata,
  GenerateContentResponse,
} from '@google/genai';
import {
  ApiRequestEvent,
  ApiResponseEvent,
  ApiErrorEvent,
  type ServerDetails,
  type ContextBreakdown,
} from '../telemetry/types.js';
import type { LlmRole } from '../telemetry/llmRole.js';
import type { Config } from '../config/config.js';
import type { UserTierId, GeminiUserTier } from '../code_assist/types.js';
import {
  logApiError,
  logApiRequest,
  logApiResponse,
} from '../telemetry/loggers.js';
import type {
  ContentGenerator,
  ContentGenerationMetadata,
} from './contentGenerator.js';
import { CodeAssistServer } from '../code_assist/server.js';
import { toContents } from '../code_assist/converter.js';
import { isStructuredError } from '../utils/quotaErrorDetection.js';
import { runInDevTraceSpan, type SpanMetadata } from '../telemetry/trace.js';
import { debugLogger } from '../utils/debugLogger.js';
import { isAbortError, getErrorType } from '../utils/errors.js';
import {
  GeminiCliOperation,
  GEN_AI_PROMPT_NAME,
  GEN_AI_REQUEST_MODEL,
  GEN_AI_SYSTEM_INSTRUCTIONS,
  GEN_AI_TOOL_DEFINITIONS,
  GEN_AI_USAGE_INPUT_TOKENS,
  GEN_AI_USAGE_OUTPUT_TOKENS,
} from '../telemetry/constants.js';
import { safeJsonStringify } from '../utils/safeJsonStringify.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isMcpToolName } from '../tools/mcp-tool.js';
import { estimateTokenCountSync } from '../utils/tokenCalculation.js';

interface StructuredError {
  status: number;
}

/**
 * Rough token estimate for non-Part config objects (tool definitions, etc.)
 * where estimateTokenCountSync cannot be used directly.
 */
function estimateConfigTokens(value: unknown): number {
  return Math.floor(JSON.stringify(value).length / 4);
}

function instructionTextParts(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (!value || typeof value !== 'object') return [];
  if ('parts' in value && Array.isArray(value.parts))
    return value.parts.flatMap(instructionTextParts);
  if ('text' in value) {
    const text = value.text;
    if (typeof text === 'string') return [text];
  }
  return [];
}

/**
 * Estimates the context breakdown for telemetry. All returned fields are
 * additive (non-overlapping), so their sum approximates the total context size.
 *
 * - system_instructions: tokens from system instruction config
 * - tool_definitions: tokens from non-MCP tool definitions
 * - history: tokens from conversation history, excluding tool call/response parts
 * - tool_calls: per-tool token counts for non-MCP function call + response parts
 * - mcp_servers: tokens from MCP tool definitions + MCP tool call/response parts
 *
 * MCP tool calls are excluded from tool_calls and counted only in mcp_servers
 * to keep fields non-overlapping and avoid leaking MCP server names in telemetry.
 */
export function estimateContextBreakdown(
  contents: Content[],
  config?: GenerateContentConfig,
): ContextBreakdown {
  let systemInstructions = 0;
  let toolDefinitions = 0;
  let history = 0;
  let mcpServers = 0;
  const toolCalls: Record<string, number> = {};

  if (config?.systemInstruction) {
    systemInstructions += estimateConfigTokens(config.systemInstruction);
  }

  if (config?.tools) {
    for (const tool of config.tools) {
      const toolTokens = estimateConfigTokens(tool);
      if (
        tool &&
        typeof tool === 'object' &&
        'functionDeclarations' in tool &&
        tool.functionDeclarations
      ) {
        let mcpTokensInTool = 0;
        for (const func of tool.functionDeclarations) {
          if (func.name && isMcpToolName(func.name)) {
            mcpTokensInTool += estimateConfigTokens(func);
          }
        }
        mcpServers += mcpTokensInTool;
        toolDefinitions += toolTokens - mcpTokensInTool;
      } else {
        toolDefinitions += toolTokens;
      }
    }
  }

  for (const content of contents) {
    for (const part of content.parts || []) {
      if (part.functionCall) {
        const name = part.functionCall.name || 'unknown';
        const tokens = estimateTokenCountSync([part]);
        if (isMcpToolName(name)) {
          mcpServers += tokens;
        } else {
          toolCalls[name] = (toolCalls[name] || 0) + tokens;
        }
      } else if (part.functionResponse) {
        const name = part.functionResponse.name || 'unknown';
        const tokens = estimateTokenCountSync([part]);
        if (isMcpToolName(name)) {
          mcpServers += tokens;
        } else {
          toolCalls[name] = (toolCalls[name] || 0) + tokens;
        }
      } else {
        history += estimateTokenCountSync([part]);
      }
    }
  }

  return {
    system_instructions: systemInstructions,
    tool_definitions: toolDefinitions,
    history,
    tool_calls: toolCalls,
    mcp_servers: mcpServers,
  };
}

export class LoggingContentGenerator implements ContentGenerator {
  constructor(
    private readonly wrapped: ContentGenerator,
    private readonly config: Config,
  ) {}

  getWrapped(): ContentGenerator {
    return this.wrapped;
  }

  getRequestMetadata(
    request?: GenerateContentParameters,
  ): ContentGenerationMetadata {
    return (
      this.wrapped.getRequestMetadata?.(request) ?? {
        provider: 'gemini',
        model: request?.model,
        thinkingLevel: request?.config?.thinkingConfig?.thinkingLevel,
      }
    );
  }

  get userTier(): UserTierId | undefined {
    return this.wrapped.userTier;
  }

  get userTierName(): string | undefined {
    return this.wrapped.userTierName;
  }

  get paidTier(): GeminiUserTier | undefined {
    return this.wrapped.paidTier;
  }

  private apiCallSeq = 0;
  private apiCallSeqSyncedDir = '';

  private _nextApiCallSeq(): number {
    const dumpDir = process.env['GEMINI_DUMP_API_DIR']?.trim() ?? '';
    if (dumpDir && dumpDir !== this.apiCallSeqSyncedDir) {
      this.apiCallSeqSyncedDir = dumpDir;
      try {
        if (fs.existsSync(dumpDir)) {
          let maxExisting = 0;
          for (const name of fs.readdirSync(dumpDir)) {
            const m = /^call-(\d+)-/.exec(name);
            if (m) {
              const n = Number(m[1]);
              if (Number.isFinite(n) && n > maxExisting) maxExisting = n;
            }
          }
          if (maxExisting > this.apiCallSeq) {
            this.apiCallSeq = maxExisting;
          }
        }
      } catch {
        // non-fatal scan failure
      }
    }
    return ++this.apiCallSeq;
  }

  private _extractSystemInstructionText(sysInstr: unknown): string {
    const text = instructionTextParts(sysInstr);
    if (text.length) return text.join('\n');
    return safeJsonStringify(sysInstr ?? '');
  }

  private _dumpApiRequest(
    callSeq: number,
    kind: 'sync' | 'stream',
    req: GenerateContentParameters,
    userPromptId: string,
    role: LlmRole,
  ): void {
    const dumpDir = process.env['GEMINI_DUMP_API_DIR']?.trim();
    if (!dumpDir) return;
    try {
      fs.mkdirSync(dumpDir, { recursive: true });
      const seqStr = String(callSeq).padStart(3, '0');
      const safeRole = String(role).replace(/[^a-zA-Z0-9_-]/g, '_');
      const prefix = path.join(dumpDir, `call-${seqStr}-${safeRole}-${kind}`);
      const cleanConfig = req.config
        ? { ...req.config, abortSignal: undefined }
        : undefined;
      const payload = {
        timestamp: new Date().toISOString(),
        callSeq,
        kind,
        role,
        model: req.model,
        provider: this.getRequestMetadata(req).provider,
        thinkingLevel: this.getRequestMetadata(req).thinkingLevel,
        endpoint: this.getRequestMetadata(req).endpoint,
        wireReasoningEffort: this.getRequestMetadata(req).wireReasoningEffort,
        persistentMode: this.getRequestMetadata(req).persistentMode,
        promptId: userPromptId,
        config: cleanConfig,
        contents: toContents(req.contents),
      };
      const serialized = safeJsonStringify(payload, 2);
      fs.writeFileSync(`${prefix}-request.json`, serialized, 'utf8');
      if (req.config?.systemInstruction) {
        fs.writeFileSync(
          `${prefix}-system-prompt.txt`,
          this._extractSystemInstructionText(req.config.systemInstruction),
          'utf8',
        );
      }
      process.stderr.write(
        `[ApiDump] -> call=${seqStr} role=${role} kind=${kind} model=${req.model} reqKB=${(Buffer.byteLength(serialized, 'utf8') / 1024).toFixed(1)} maxOut=${this.getRequestMetadata(req).provider === 'openai' ? 'provider-configured' : (req.config?.maxOutputTokens ?? 'unset')} thinking=${this.getRequestMetadata(req).thinkingLevel ?? 'UNSET'} wireReasoning=${this.getRequestMetadata(req).wireReasoningEffort ?? 'native'}\n`,
      );
    } catch {
      // Never fail API request due to dump error
    }
  }

  private _dumpApiResponse(
    callSeq: number,
    kind: 'sync' | 'stream',
    model: string,
    role: LlmRole,
    durationMs: number,
    candidates?: Candidate[],
    usageMetadata?: GenerateContentResponseUsageMetadata,
    error?: unknown,
  ): void {
    const dumpDir = process.env['GEMINI_DUMP_API_DIR']?.trim();
    if (!dumpDir) return;
    try {
      fs.mkdirSync(dumpDir, { recursive: true });
      const seqStr = String(callSeq).padStart(3, '0');
      const safeRole = String(role).replace(/[^a-zA-Z0-9_-]/g, '_');
      const prefix = path.join(dumpDir, `call-${seqStr}-${safeRole}-${kind}`);
      const allParts = candidates?.flatMap((c) => c.content?.parts ?? []) ?? [];
      let thought = '';
      let text = '';
      const functionCalls: Array<{ name: string; args: unknown }> = [];
      for (const p of allParts) {
        if (typeof p.text === 'string') {
          if (p.thought) thought += p.text;
          else text += p.text;
        }
        if (p.functionCall) {
          functionCalls.push({
            name: p.functionCall.name ?? 'unknown',
            args: p.functionCall.args ?? {},
          });
        }
      }
      const finishReason =
        [...(candidates ?? [])].reverse().find((c) => c.finishReason)
          ?.finishReason ?? null;
      const errObj = error
        ? {
            message: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
          }
        : null;
      const payload = {
        timestamp: new Date().toISOString(),
        callSeq,
        kind,
        role,
        stage: process.env['GEMINI_ACTIVE_PASS_ID']?.trim() || role,
        model,
        durationMs,
        finishReason,
        chunkCount: candidates?.length ?? 0,
        usageMetadata: usageMetadata ?? null,
        thoughtChars: thought.length,
        textChars: text.length,
        thought,
        text,
        functionCalls,
        error: errObj,
      };
      fs.writeFileSync(
        `${prefix}-response.json`,
        safeJsonStringify(payload, 2),
        'utf8',
      );
      const mdSections = [
        `# API Response Call #${seqStr} (${payload.stage} | ${model})`,
        ``,
        `- **Timestamp**: ${payload.timestamp}`,
        `- **Duration**: ${(durationMs / 1000).toFixed(1)}s | **Finish**: \`${finishReason ?? '-'}\` | **SSE Chunks**: ${payload.chunkCount}`,
        `- **Tokens**: prompt=${usageMetadata?.promptTokenCount ?? 0}, cached=${usageMetadata?.cachedContentTokenCount ?? 0}, candidates=${usageMetadata?.candidatesTokenCount ?? 0}, thoughts=${usageMetadata?.thoughtsTokenCount ?? 0}`,
        `- **Chars**: thought=${thought.length}, text=${text.length}, toolCalls=${functionCalls.length}`,
      ];
      if (errObj) {
        mdSections.push(``, `## Error`, ``, '```', errObj.message, '```');
      }
      if (thought.length > 0) {
        mdSections.push(``, `## Thinking Chain`, ``, thought);
      }
      if (text.length > 0) {
        mdSections.push(``, `## Output`, ``, text);
      }
      if (functionCalls.length > 0) {
        mdSections.push(
          ``,
          `## Tool Calls (${functionCalls.length})`,
          ``,
          '```json',
          safeJsonStringify(functionCalls, 2),
          '```',
        );
      }
      fs.writeFileSync(
        `${prefix}-response.md`,
        mdSections.join('\n') + '\n',
        'utf8',
      );
    } catch {
      // Never fail API response due to dump error
    }
  }

  private shouldRecordPromptPayloads(): boolean {
    return (
      Boolean(this.config.getTelemetryLogPromptsEnabled?.()) &&
      Boolean(this.config.getTelemetryTracesEnabled?.())
    );
  }

  private logApiRequest(
    contents: Content[],
    model: string,
    promptId: string,
    role: LlmRole,
    generationConfig?: GenerateContentConfig,
    serverDetails?: ServerDetails,
  ): void {
    const requestText = this.config.getTelemetryLogPromptsEnabled?.()
      ? safeJsonStringify(contents)
      : undefined;
    logApiRequest(
      this.config,
      new ApiRequestEvent(
        model,
        {
          prompt_id: promptId,
          contents: this.shouldRecordPromptPayloads() ? contents : [],
          generate_content_config: generationConfig,
          server: serverDetails,
        },
        requestText,
        role,
      ),
    );
  }

  private _getEndpointUrl(
    req: GenerateContentParameters,
    method: 'generateContent' | 'generateContentStream',
  ): ServerDetails {
    const providerEndpoint = this.getRequestMetadata(req).endpoint;
    if (providerEndpoint) {
      const url = new URL(providerEndpoint);
      return {
        address: url.hostname,
        port: url.port
          ? Number(url.port)
          : url.protocol === 'https:'
            ? 443
            : 80,
      };
    }
    // Case 1: Authenticated with a Google account (`gcloud auth login`).
    // Requests are routed through the internal CodeAssistServer.
    if (this.wrapped instanceof CodeAssistServer) {
      const url = new URL(this.wrapped.getMethodUrl(method));
      const port = url.port
        ? parseInt(url.port, 10)
        : url.protocol === 'https:'
          ? 443
          : 80;
      return { address: url.hostname, port };
    }

    const genConfig = this.config.getContentGeneratorConfig();
    const customBaseUrl =
      genConfig?.baseUrl || process.env['GOOGLE_GEMINI_BASE_URL'];
    if (customBaseUrl && !genConfig?.vertexai) {
      const url = new URL(customBaseUrl);
      return {
        address: url.hostname,
        port: url.port
          ? Number(url.port)
          : url.protocol === 'https:'
            ? 443
            : 80,
      };
    }

    // Case 2: Using an API key for Vertex AI.
    if (genConfig?.vertexai) {
      const location = process.env['GOOGLE_CLOUD_LOCATION'];
      if (location) {
        return { address: `${location}-aiplatform.googleapis.com`, port: 443 };
      } else {
        return { address: 'unknown', port: 0 };
      }
    }

    // Case 3: Default to the public Gemini API endpoint.
    // This is used when an API key is provided but not for Vertex AI.
    return { address: `generativelanguage.googleapis.com`, port: 443 };
  }

  private _logApiResponse(
    requestContents: Content[],
    durationMs: number,
    model: string,
    prompt_id: string,
    role: LlmRole,
    responseId: string | undefined,
    responseCandidates?: Candidate[],
    usageMetadata?: GenerateContentResponseUsageMetadata,
    responseText?: string,
    generationConfig?: GenerateContentConfig,
    serverDetails?: ServerDetails,
  ): void {
    const event = new ApiResponseEvent(
      model,
      durationMs,
      {
        prompt_id,
        contents: this.shouldRecordPromptPayloads() ? requestContents : [],
        generate_content_config: generationConfig,
        server: serverDetails,
      },
      {
        candidates: responseCandidates,
        response_id: responseId,
      },
      this.config.getContentGeneratorConfig()?.authType,
      usageMetadata,
      responseText,
      role,
    );

    // Only compute context breakdown for turn-ending responses (when the user
    // gets back control to type). If the response contains function calls, the
    // model is in a tool-use loop and will make more API calls — skip to avoid
    // emitting redundant cumulative snapshots for every intermediate step.
    const hasToolCalls = responseCandidates?.some((c) =>
      c.content?.parts?.some((p) => p.functionCall),
    );
    if (!hasToolCalls) {
      event.usage.context_breakdown = estimateContextBreakdown(
        requestContents,
        generationConfig,
      );
    }

    logApiResponse(this.config, event);

    // Universal JSONL API call telemetry (captures 100% of main & helper calls)
    const traceFile = process.env['GEMINI_BENCHMARK_TRACE_FILE']?.trim();
    if (traceFile) {
      try {
        const allParts =
          responseCandidates?.flatMap((c) => c.content?.parts ?? []) ?? [];
        const calledTools = allParts
          .filter((p) => p.functionCall)
          .map((p) => p.functionCall?.name || 'unknown');
        const textChars = allParts
          .filter((p) => typeof p.text === 'string' && !p.thought)
          .reduce((acc, p) => acc + (p.text?.length ?? 0), 0);
        const thoughtChars = allParts
          .filter((p) => typeof p.text === 'string' && p.thought)
          .reduce((acc, p) => acc + (p.text?.length ?? 0), 0);
        const functionCallArgChars = allParts
          .filter((p) => p.functionCall)
          .reduce(
            (acc, p) => acc + JSON.stringify(p.functionCall?.args ?? {}).length,
            0,
          );
        const finishReason =
          [...(responseCandidates ?? [])].reverse().find((c) => c.finishReason)
            ?.finishReason ?? null;
        const promptTokens = usageMetadata?.promptTokenCount ?? 0;
        const candidatesTokens = usageMetadata?.candidatesTokenCount ?? 0;
        const thoughtsTokens = usageMetadata?.thoughtsTokenCount ?? 0;
        const cachedTokens = usageMetadata?.cachedContentTokenCount ?? 0;
        const totalTokens = usageMetadata?.totalTokenCount ?? 0;
        const actualThinkingLevel =
          this.getRequestMetadata({
            model,
            contents: requestContents,
            config: generationConfig,
          }).thinkingLevel ?? 'UNSET';
        const activeStage =
          process.env['GEMINI_ACTIVE_PASS_ID']?.trim() || role;
        const entry = {
          timestamp: new Date().toISOString(),
          role,
          stage: activeStage,
          model,
          thinkingLevel: actualThinkingLevel,
          provider: this.getRequestMetadata({
            model,
            contents: requestContents,
          }).provider,
          wireReasoningEffort: this.getRequestMetadata({
            model,
            contents: requestContents,
          }).wireReasoningEffort,
          persistentMode: this.getRequestMetadata({
            model,
            contents: requestContents,
          }).persistentMode,
          promptId: prompt_id,
          durationMs,
          finishReason,
          promptTokens,
          cachedTokens,
          candidatesTokens,
          thoughtsTokens,
          effectiveOutputTokens: candidatesTokens + thoughtsTokens,
          totalTokens,
          functionCallCount: calledTools.length,
          toolNames: calledTools,
          textChars,
          thoughtChars,
          functionCallArgChars,
          totalOutputChars: textChars + thoughtChars + functionCallArgChars,
        };
        fs.appendFileSync(traceFile, JSON.stringify(entry) + '\n', 'utf8');
        process.stderr.write(
          `[BenchmarkTrace] stage=${activeStage} role=${role} model=${model} thinking=${actualThinkingLevel} in=${promptTokens} (cached=${cachedTokens}) out=${candidatesTokens} thought=${thoughtsTokens} effOut=${candidatesTokens + thoughtsTokens} tools=${calledTools.length}[${calledTools.join(',')}] dur=${durationMs}ms finish=${finishReason}\n`,
        );
      } catch {
        // Never fail API response logging due to trace file errors
      }
    }
  }

  private _fixGaxiosErrorData(error: unknown): void {
    // Fix for raw buffer data appearing in Gaxios errors.
    // Gaxios may return the response body as a Uint8Array, a Buffer, or
    // a string of comma-separated byte values (e.g. "72,101,108,108,111").
    // All three forms need to be decoded as UTF-8.
    if (
      typeof error === 'object' &&
      error !== null &&
      'response' in error &&
      typeof error.response === 'object' &&
      error.response !== null &&
      'data' in error.response
    ) {
      const response = error.response as { data: unknown };
      const data = response.data;

      if (data instanceof Uint8Array) {
        // Gaxios returned raw bytes directly
        response.data = new TextDecoder().decode(data);
      } else if (typeof data === 'string' && data.includes(',')) {
        // Gaxios returned bytes as a comma-separated string
        try {
          const byteValues = data.split(',').map(Number);
          if (
            byteValues.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)
          ) {
            response.data = new TextDecoder().decode(
              new Uint8Array(byteValues),
            );
          }
        } catch {
          // If parsing fails, just leave it alone
        }
      }
    }
  }

  private _logApiError(
    durationMs: number,
    error: unknown,
    model: string,
    prompt_id: string,
    requestContents: Content[],
    role: LlmRole,
    generationConfig?: GenerateContentConfig,
    serverDetails?: ServerDetails,
  ): void {
    if (isAbortError(error)) {
      // Don't log aborted requests (e.g., user cancellation, internal timeouts) as API errors.
      return;
    }
    const errorMessage = error instanceof Error ? error.message : String(error);
    const errorType = getErrorType(error);

    logApiError(
      this.config,
      new ApiErrorEvent(
        model,
        errorMessage,
        durationMs,
        {
          prompt_id,
          contents: this.shouldRecordPromptPayloads() ? requestContents : [],
          generate_content_config: generationConfig,
          server: serverDetails,
        },
        this.config.getContentGeneratorConfig()?.authType,
        errorType,
        isStructuredError(error)
          ? // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
            (error as StructuredError).status
          : undefined,
        role,
      ),
    );
  }

  async generateContent(
    req: GenerateContentParameters,
    userPromptId: string,
    role: LlmRole,
  ): Promise<GenerateContentResponse> {
    const effectiveModel = this.getRequestMetadata(req).model;
    if (effectiveModel && effectiveModel !== req.model)
      req = { ...req, model: effectiveModel };
    return runInDevTraceSpan(
      {
        operation: GeminiCliOperation.LLMCall,
        logPrompts: this.config.getTelemetryLogPromptsEnabled(),
        tracesEnabled: this.config.getTelemetryTracesEnabled(),
        sessionId: this.config.getSessionId(),
        attributes: {
          [GEN_AI_REQUEST_MODEL]: req.model,
          [GEN_AI_PROMPT_NAME]: userPromptId,
          [GEN_AI_SYSTEM_INSTRUCTIONS]: safeJsonStringify(
            req.config?.systemInstruction ?? [],
          ),
          [GEN_AI_TOOL_DEFINITIONS]: safeJsonStringify(req.config?.tools ?? []),
        },
      },
      async ({ metadata: spanMetadata }) => {
        spanMetadata.input = req.contents;

        const startTime = Date.now();
        const callSeq = this._nextApiCallSeq();
        const contents: Content[] = toContents(req.contents);
        const serverDetails = this._getEndpointUrl(req, 'generateContent');
        this._dumpApiRequest(callSeq, 'sync', req, userPromptId, role);
        this.logApiRequest(
          contents,
          req.model,
          userPromptId,
          role,
          req.config,
          serverDetails,
        );

        try {
          const response = await this.wrapped.generateContent(
            req,
            userPromptId,
            role,
          );
          spanMetadata.output = response.candidates?.[0]?.content ?? null;
          spanMetadata.attributes[GEN_AI_USAGE_INPUT_TOKENS] =
            response.usageMetadata?.promptTokenCount ?? 0;
          spanMetadata.attributes[GEN_AI_USAGE_OUTPUT_TOKENS] =
            response.usageMetadata?.candidatesTokenCount ?? 0;
          const durationMs = Date.now() - startTime;
          this._dumpApiResponse(
            callSeq,
            'sync',
            response.modelVersion || req.model,
            role,
            durationMs,
            response.candidates,
            response.usageMetadata,
          );
          this._logApiResponse(
            contents,
            durationMs,
            response.modelVersion || req.model,
            userPromptId,
            role,
            response.responseId,
            response.candidates,
            response.usageMetadata,
            this.config.getTelemetryLogPromptsEnabled?.()
              ? safeJsonStringify({
                  candidates: response.candidates,
                  usageMetadata: response.usageMetadata,
                  responseId: response.responseId,
                  modelVersion: response.modelVersion,
                  promptFeedback: response.promptFeedback,
                })
              : undefined,
            req.config,
            serverDetails,
          );
          this.config
            .refreshUserQuotaIfStale()
            .catch((e) => debugLogger.debug('quota refresh failed', e));
          return response;
        } catch (error) {
          spanMetadata.error = error;
          const durationMs = Date.now() - startTime;

          this._fixGaxiosErrorData(error);

          this._dumpApiResponse(
            callSeq,
            'sync',
            req.model,
            role,
            durationMs,
            undefined,
            undefined,
            error,
          );
          this._logApiError(
            durationMs,
            error,
            req.model,
            userPromptId,
            contents,
            role,
            req.config,
            serverDetails,
          );
          throw error;
        }
      },
    );
  }

  async generateContentStream(
    req: GenerateContentParameters,
    userPromptId: string,
    role: LlmRole,
  ): Promise<AsyncGenerator<GenerateContentResponse>> {
    const effectiveModel = this.getRequestMetadata(req).model;
    if (effectiveModel && effectiveModel !== req.model)
      req = { ...req, model: effectiveModel };
    return runInDevTraceSpan(
      {
        operation: GeminiCliOperation.LLMCall,
        logPrompts: this.config.getTelemetryLogPromptsEnabled(),
        tracesEnabled: this.config.getTelemetryTracesEnabled(),
        sessionId: this.config.getSessionId(),
        attributes: {
          [GEN_AI_REQUEST_MODEL]: req.model,
          [GEN_AI_PROMPT_NAME]: userPromptId,
          [GEN_AI_SYSTEM_INSTRUCTIONS]: safeJsonStringify(
            req.config?.systemInstruction ?? [],
          ),
          [GEN_AI_TOOL_DEFINITIONS]: safeJsonStringify(req.config?.tools ?? []),
        },
      },
      async ({ metadata: spanMetadata }) => {
        spanMetadata.input = req.contents;

        const startTime = Date.now();
        const callSeq = this._nextApiCallSeq();
        const serverDetails = this._getEndpointUrl(
          req,
          'generateContentStream',
        );

        // For debugging: Capture the latest main agent request payload.
        // Main agent prompt IDs end with exactly 8 hashes and a turn counter (e.g. "...########1")
        if (/########\d+$/.test(userPromptId)) {
          this.config.setLatestApiRequest(req);
        }

        this._dumpApiRequest(callSeq, 'stream', req, userPromptId, role);
        this.logApiRequest(
          toContents(req.contents),
          req.model,
          userPromptId,
          role,
          req.config,
          serverDetails,
        );

        let stream: AsyncGenerator<GenerateContentResponse>;
        try {
          stream = await this.wrapped.generateContentStream(
            req,
            userPromptId,
            role,
          );
        } catch (error) {
          const durationMs = Date.now() - startTime;

          this._fixGaxiosErrorData(error);
          this._dumpApiResponse(
            callSeq,
            'stream',
            req.model,
            role,
            durationMs,
            undefined,
            undefined,
            error,
          );

          this._logApiError(
            durationMs,
            error,
            req.model,
            userPromptId,
            toContents(req.contents),
            role,
            req.config,
            serverDetails,
          );
          throw error;
        }

        return this.loggingStreamWrapper(
          req,
          stream,
          startTime,
          userPromptId,
          role,
          spanMetadata,
          callSeq,
        );
      },
    );
  }

  private async *loggingStreamWrapper(
    req: GenerateContentParameters,
    stream: AsyncGenerator<GenerateContentResponse>,
    startTime: number,
    userPromptId: string,
    role: LlmRole,
    spanMetadata: SpanMetadata,
    callSeq: number,
  ): AsyncGenerator<GenerateContentResponse> {
    const responses: GenerateContentResponse[] = [];

    let lastUsageMetadata: GenerateContentResponseUsageMetadata | undefined;
    const serverDetails = this._getEndpointUrl(req, 'generateContentStream');
    const requestContents: Content[] = toContents(req.contents);
    const traceProgress = Boolean(
      process.env['GEMINI_DUMP_API_DIR']?.trim() ||
        process.env['GEMINI_BENCHMARK_TRACE_FILE']?.trim(),
    );
    let lastProgressAt = startTime;
    let streamThoughtChars = 0;
    let streamTextChars = 0;
    let streamFnCalls = 0;
    const defaultIdleTimeoutMs =
      this.getRequestMetadata(req).thinkingLevel === 'persistent' ? 0 : 240_000;
    const idleTimeoutMsRaw = Number(
      process.env['GEMINI_BODY_IDLE_TIMEOUT_MS'] ?? defaultIdleTimeoutMs,
    );
    const chunkIdleTimeoutMs =
      Number.isFinite(idleTimeoutMsRaw) && idleTimeoutMsRaw >= 0
        ? idleTimeoutMsRaw
        : defaultIdleTimeoutMs;
    const iterator = stream[Symbol.asyncIterator]();
    try {
      while (true) {
        let idleTimer: NodeJS.Timeout | undefined;
        const nextResult = await (
          chunkIdleTimeoutMs === 0
            ? iterator.next()
            : Promise.race([
                iterator.next(),
                new Promise<never>((_, reject) => {
                  idleTimer = setTimeout(() => {
                    const idleErr = Object.assign(
                      new Error(
                        `STREAM_IDLE_TIMEOUT: No SSE chunk received for ${Math.round(chunkIdleTimeoutMs / 1000)}s (half-open dead socket)`,
                      ),
                      { code: 'ETIMEDOUT' },
                    );
                    void iterator.return?.(undefined).catch(() => {});
                    reject(idleErr);
                  }, chunkIdleTimeoutMs);
                }),
              ])
        ).finally(() => {
          if (idleTimer) clearTimeout(idleTimer);
        });
        if (nextResult.done) break;
        const response = nextResult.value;
        responses.push(response);
        if (response.usageMetadata) {
          if (!lastUsageMetadata) {
            lastUsageMetadata = Object.assign({}, response.usageMetadata);
          } else {
            const merged: Record<string, unknown> = {};
            Object.assign(merged, lastUsageMetadata);
            for (const [k, v] of Object.entries(response.usageMetadata)) {
              if (typeof v === 'number' ? v > 0 : v !== undefined) {
                merged[k] = v;
              }
            }
            lastUsageMetadata = merged as GenerateContentResponseUsageMetadata;
          }
        }
        if (traceProgress) {
          const parts =
            response.candidates?.flatMap((c) => c.content?.parts ?? []) ?? [];
          for (const p of parts) {
            if (p.functionCall) streamFnCalls++;
            else if (typeof p.text === 'string' && p.thought)
              streamThoughtChars += p.text.length;
            else if (typeof p.text === 'string')
              streamTextChars += p.text.length;
          }
          const now = Date.now();
          if (responses.length === 1 || now - lastProgressAt >= 15000) {
            lastProgressAt = now;
            process.stderr.write(
              `[StreamProgress] call=${String(callSeq).padStart(3, '0')} chunks=${responses.length} thoughtChars=${streamThoughtChars} textChars=${streamTextChars} fnCalls=${streamFnCalls} elapsed=${Math.round((now - startTime) / 1000)}s\n`,
            );
          }
        }
        yield response;
      }
      // Only log successful API response if no error occurred
      const durationMs = Date.now() - startTime;
      const flatCandidates = responses.flatMap(
        (response) => response.candidates || [],
      );
      this._dumpApiResponse(
        callSeq,
        'stream',
        responses[0]?.modelVersion || req.model,
        role,
        durationMs,
        flatCandidates,
        lastUsageMetadata,
      );
      this._logApiResponse(
        requestContents,
        durationMs,
        responses[0]?.modelVersion || req.model,
        userPromptId,
        role,
        responses[0]?.responseId,
        flatCandidates,
        lastUsageMetadata,
        this.config.getTelemetryLogPromptsEnabled?.()
          ? safeJsonStringify(
              responses.map((r) => ({
                candidates: r.candidates,
                usageMetadata: r.usageMetadata,
                responseId: r.responseId,
                modelVersion: r.modelVersion,
                promptFeedback: r.promptFeedback,
              })),
            )
          : undefined,
        req.config,
        serverDetails,
      );
      this.config
        .refreshUserQuotaIfStale()
        .catch((e) => debugLogger.debug('quota refresh failed', e));
      spanMetadata.output = responses.map(
        (response) => response.candidates?.[0]?.content ?? null,
      );
      if (lastUsageMetadata) {
        spanMetadata.attributes[GEN_AI_USAGE_INPUT_TOKENS] =
          lastUsageMetadata.promptTokenCount ?? 0;
        spanMetadata.attributes[GEN_AI_USAGE_OUTPUT_TOKENS] =
          lastUsageMetadata.candidatesTokenCount ?? 0;
      }
    } catch (error) {
      spanMetadata.error = error;
      const durationMs = Date.now() - startTime;
      this._dumpApiResponse(
        callSeq,
        'stream',
        responses[0]?.modelVersion || req.model,
        role,
        durationMs,
        responses.flatMap((response) => response.candidates || []),
        lastUsageMetadata,
        error,
      );
      this._logApiError(
        durationMs,
        error,
        responses[0]?.modelVersion || req.model,
        userPromptId,
        requestContents,
        role,
        req.config,
        serverDetails,
      );
      throw error;
    }
  }

  async countTokens(req: CountTokensParameters): Promise<CountTokensResponse> {
    return this.wrapped.countTokens(req);
  }

  async embedContent(
    req: EmbedContentParameters,
  ): Promise<EmbedContentResponse> {
    return runInDevTraceSpan(
      {
        operation: GeminiCliOperation.LLMCall,
        logPrompts: this.config.getTelemetryLogPromptsEnabled(),
        tracesEnabled: this.config.getTelemetryTracesEnabled(),
        sessionId: this.config.getSessionId(),
        attributes: {
          [GEN_AI_REQUEST_MODEL]: req.model,
        },
      },
      async ({ metadata: spanMetadata }) => {
        spanMetadata.input = req.contents;
        const output = await this.wrapped.embedContent(req);
        spanMetadata.output = output;
        return output;
      },
    );
  }
}
