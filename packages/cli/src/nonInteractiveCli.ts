/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  Config,
  ToolCallRequestInfo,
  CompletedToolCall,
  ResumedSessionData,
  UserFeedbackPayload,
} from '@google/gemini-cli-core';
import { isSlashCommand } from './ui/utils/commandUtils.js';
import type { LoadedSettings } from './config/settings.js';
import {
  convertSessionToClientHistory,
  GeminiEventType,
  FatalInputError,
  FatalCancellationError,
  promptIdContext,
  OutputFormat,
  JsonFormatter,
  StreamJsonFormatter,
  JsonStreamEventType,
  uiTelemetryService,
  debugLogger,
  coreEvents,
  CoreEvent,
  createWorkingStdio,
  recordToolCallInteractions,
  ToolErrorType,
  Scheduler,
  ROOT_SCHEDULER_ID,
  THINKING_ONLY_COMPRESS_SUGGESTION,
  MAX_TOKENS_EXCEEDED_SUGGESTION,
  SAFETY_BLOCKED_MESSAGE,
  RECITATION_BLOCKED_MESSAGE,
  OTHER_BLOCKED_MESSAGE,
  TRUE_EMPTY_RESPONSE_MESSAGE,
  normalizeError,
  StreamingIncrementalMaterializer,
} from '@google/gemini-cli-core';

import type { Content, Part } from '@google/genai';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import stripAnsi from 'strip-ansi';

import { handleSlashCommand } from './nonInteractiveCliCommands.js';
import { ConsolePatcher } from './ui/utils/ConsolePatcher.js';
import { handleAtCommand } from './ui/hooks/atCommandProcessor.js';
import {
  handleError,
  handleToolError,
  handleCancellationError,
  handleMaxTurnsExceededError,
  isFatalCancellationError,
} from './utils/errors.js';
import { TextOutput } from './ui/utils/textOutput.js';
import { runNonInteractive as runNonInteractiveAgentSession } from './nonInteractiveCliAgentSession.js';
import { runExitCleanup } from './utils/cleanup.js';

interface RunNonInteractiveParams {
  config: Config;
  settings: LoadedSettings;
  input: string;
  prompt_id: string;
  resumedSessionData?: ResumedSessionData;
  externalAbortSignal?: AbortSignal;
  deepThinkPhasesOverride?: number;
  prependParts?: Part[];
  canEarlyExitOnCleanTools?: () => Promise<boolean>;
  onEarlyExitToolResponses?: (parts: Part[]) => void;
  inputParts?: Part[];
  initialDeepThinkPhase?: number;
}

/**
 * Runs the non-interactive CLI loop.
 *
 * Programmatic output formats (JSON, STREAM_JSON) use lenient sanitization
 * by stripping ANSI escape sequences from messages to ensure clean,
 * parseable output for downstream consumers.
 */
export async function runNonInteractive(
  params: RunNonInteractiveParams,
): Promise<void> {
  const useAgentSession = params.config.getAgentSessionNoninteractiveEnabled();
  if (useAgentSession) {
    debugLogger.debug(
      '[ADK] Running non-interactive mode with ADK agent session',
    );
    return runNonInteractiveAgentSession(params);
  }

  const {
    config,
    settings,
    input,
    prompt_id,
    resumedSessionData,
    externalAbortSignal,
    deepThinkPhasesOverride,
    prependParts,
    canEarlyExitOnCleanTools,
    onEarlyExitToolResponses,
    inputParts,
    initialDeepThinkPhase,
  } = params;
  const isEmbeddedOrchestratorCall = Boolean(externalAbortSignal);

  return promptIdContext.run(prompt_id, async () => {
    const consolePatcher = new ConsolePatcher({
      stderr: true,
      interactive: false,
      debugMode: config.getDebugMode(),
      onNewMessage: (msg) => {
        coreEvents.emitConsoleLog(msg.type, msg.content);
      },
    });

    if (process.env['GEMINI_CLI_ACTIVITY_LOG_TARGET']) {
      const { setupInitialActivityLogger } = await import(
        './utils/devtoolsService.js'
      );
      setupInitialActivityLogger(config);
    }

    const { stdout: workingStdout } = createWorkingStdio();
    const textOutput = new TextOutput(workingStdout);

    const handleUserFeedback = (payload: UserFeedbackPayload) => {
      const prefix = payload.severity.toUpperCase();
      process.stderr.write(`[${prefix}] ${payload.message}\n`);
      if (payload.error && config.getDebugMode()) {
        const errorToLog =
          payload.error instanceof Error
            ? payload.error.stack || payload.error.message
            : String(payload.error);
        process.stderr.write(`${errorToLog}\n`);
      }
    };

    const startTime = Date.now();
    const streamFormatter =
      config.getOutputFormat() === OutputFormat.STREAM_JSON
        ? new StreamJsonFormatter()
        : null;

    const abortController = new AbortController();
    const handleExternalAbort = () => {
      if (!abortController.signal.aborted) {
        abortController.abort(externalAbortSignal?.reason);
      }
    };
    if (externalAbortSignal) {
      if (externalAbortSignal.aborted) {
        handleExternalAbort();
      } else {
        externalAbortSignal.addEventListener('abort', handleExternalAbort, {
          once: true,
        });
      }
    }

    // Track cancellation state
    let isAborting = false;
    let cancelMessageTimer: NodeJS.Timeout | null = null;

    // Setup stdin listener for Ctrl+C detection and process signal handlers
    let stdinWasRaw = false;
    let rl: readline.Interface | null = null;
    let keypressHandler:
      | ((str: string, key: { name?: string; ctrl?: boolean }) => void)
      | null = null;

    const handleStdoutError = (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE') {
        // Exit gracefully if the pipe is closed.
        cleanupCancellation();
        consolePatcher.cleanup();
        process.exit(0);
      }
      throw err;
    };

    let abortExitCode = 130;
    const triggerAbort = (signal?: NodeJS.Signals) => {
      if (signal === 'SIGTERM') {
        abortExitCode = 143;
      } else if (signal === 'SIGHUP') {
        abortExitCode = 129;
      } else {
        abortExitCode = 130;
      }

      // If already aborting, force exit immediately on repeated signal
      if (isAborting) {
        process.exit(abortExitCode);
      }

      isAborting = true;

      // Only show message if cancellation takes longer than 200ms
      // This reduces verbosity for fast cancellations
      cancelMessageTimer = setTimeout(() => {
        process.stderr.write('\nCancelling...\n');
      }, 200);

      abortController.abort();
      // Note: Don't exit here - let the abort flow through the system
      // and trigger handleCancellationError() which will exit with proper code
    };

    const handleSigInt = () => triggerAbort('SIGINT');
    const handleSigTerm = () => triggerAbort('SIGTERM');
    const handleSigHup = () => triggerAbort('SIGHUP');

    const setupCancellation = () => {
      if (isEmbeddedOrchestratorCall) {
        return;
      }
      process.on('SIGINT', handleSigInt);
      process.on('SIGTERM', handleSigTerm);
      process.on('SIGHUP', handleSigHup);

      // Only setup if stdin is a TTY (user can interact)
      if (!process.stdin?.isTTY) {
        return;
      }

      // Save original raw mode state
      stdinWasRaw = process.stdin.isRaw || false;

      // Enable raw mode to capture individual keypresses
      process.stdin.setRawMode(true);
      process.stdin.resume();

      // Setup readline to emit keypress events
      rl = readline.createInterface({
        input: process.stdin,
        escapeCodeTimeout: 0,
      });
      readline.emitKeypressEvents(process.stdin, rl);

      // Listen for Ctrl+C
      keypressHandler = (
        str: string,
        key: { name?: string; ctrl?: boolean },
      ) => {
        // Detect Ctrl+C: either ctrl+c key combo or raw character code 3
        if ((key && key.ctrl && key.name === 'c') || str === '\u0003') {
          triggerAbort('SIGINT');
        }
      };

      process.stdin.on('keypress', keypressHandler);
    };

    const cleanupCancellation = () => {
      if (externalAbortSignal) {
        externalAbortSignal.removeEventListener('abort', handleExternalAbort);
      }
      if (isEmbeddedOrchestratorCall) {
        return;
      }
      process.off('SIGINT', handleSigInt);
      process.off('SIGTERM', handleSigTerm);
      process.off('SIGHUP', handleSigHup);
      process.stdout.off('error', handleStdoutError);

      // Clear any pending cancel message timer
      if (cancelMessageTimer) {
        clearTimeout(cancelMessageTimer);
        cancelMessageTimer = null;
      }

      // Cleanup readline and stdin listeners
      if (rl) {
        rl.close();
        rl = null;
      }

      // Remove keypress listener
      if (keypressHandler && process.stdin) {
        process.stdin.off('keypress', keypressHandler);
        keypressHandler = null;
      }

      // Restore stdin to original state
      if (process.stdin?.isTTY) {
        process.stdin.setRawMode(stdinWasRaw);
        process.stdin.pause();
      }
    };

    let errorToHandle: unknown | undefined;
    let scheduler: Scheduler | undefined;
    const originalThinkingLevel = process.env['GEMINI_THINKING_LEVEL'];
    try {
      consolePatcher.patch();

      if (
        config.getRawOutput() &&
        !config.getAcceptRawOutputRisk() &&
        config.getOutputFormat() === OutputFormat.TEXT
      ) {
        process.stderr.write(
          '[WARNING] --raw-output is enabled. Model output is not sanitized and may contain harmful ANSI sequences (e.g. for phishing or command injection). Use --accept-raw-output-risk to suppress this warning.\n',
        );
      }

      // Setup cancellation listeners
      setupCancellation();

      coreEvents.on(CoreEvent.UserFeedback, handleUserFeedback);
      coreEvents.drainBacklogs();

      // Handle EPIPE errors when the output is piped to a command that closes early.
      process.stdout.on('error', handleStdoutError);

      const geminiClient = config.getGeminiClient();
      scheduler = new Scheduler({
        context: config,
        messageBus: config.getMessageBus(),
        getPreferredEditor: () => undefined,
        schedulerId: ROOT_SCHEDULER_ID,
      });

      // Initialize chat.  Resume if resume data is passed.
      if (resumedSessionData) {
        await geminiClient.resumeChat(
          convertSessionToClientHistory(
            resumedSessionData.conversation.messages,
          ),
          resumedSessionData,
        );
      }

      // Emit init event for streaming JSON
      if (streamFormatter) {
        streamFormatter.emitEvent({
          type: JsonStreamEventType.INIT,
          timestamp: new Date().toISOString(),
          session_id: config.getSessionId(),
          model: config.getModel(),
        });
      }

      let query: Part[] | undefined = inputParts;

      if (!query && isSlashCommand(input)) {
        const slashCommandResult = await handleSlashCommand(
          input,
          abortController,
          config,
          settings,
        );
        // If a slash command is found and returns a prompt, use it.
        // Otherwise, slashCommandResult falls through to the default prompt
        // handling.
        if (slashCommandResult) {
          // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
          query = slashCommandResult as Part[];
        }
      }

      if (!query) {
        if (isEmbeddedOrchestratorCall) {
          // Programmatic pipeline prompts embed L1 compressed logic IR containing
          // `@Lstart-Lend` line anchors and `@rel/path` headers. Never run user
          // `@file` glob expansion on them (which would silently attach raw repo
          // files, destroy L1 compression, bloat contents[0] into dozens of parts,
          // and break implicit KV Prefix Caching).
          query = [{ text: input }];
        } else {
          const { processedQuery, error } = await handleAtCommand({
            query: input,
            config,
            addItem: (_item, _timestamp) => 0,
            onDebugMessage: () => {},
            messageId: Date.now(),
            signal: abortController.signal,
            escapePastedAtSymbols: false,
          });
          if (error || !processedQuery) {
            // An error occurred during @include processing (e.g., file not found).
            // The error message is already logged by handleAtCommand.
            throw new FatalInputError(
              error || 'Exiting due to an error processing the @ command.',
            );
          }
          // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion
          query = processedQuery as Part[];
        }
      }

      // Emit user message event for streaming JSON
      if (streamFormatter) {
        streamFormatter.emitEvent({
          type: JsonStreamEventType.MESSAGE,
          timestamp: new Date().toISOString(),
          role: 'user',
          content: input,
        });
      }

      const totalDeepThinkPhases =
        deepThinkPhasesOverride !== undefined
          ? Math.max(0, deepThinkPhasesOverride)
          : Math.max(
              0,
              Number(process.env['GEMINI_DEEP_THINK_PHASES'] || '0') || 0,
            );
      let currentDeepThinkPhase =
        initialDeepThinkPhase ?? (totalDeepThinkPhases > 0 ? 1 : 0);
      const hasPreloadedCtx = input.includes('<preloaded_context>');
      if (totalDeepThinkPhases > 0 && initialDeepThinkPhase === undefined) {
        process.stderr.write(
          `[DeepThink] Multi-phase Think-Before-Act enabled (${totalDeepThinkPhases} HIGH thinking phase(s) -> Execution phase, KV prefix preserved)\n`,
        );
        const phase1ReadRule = hasPreloadedCtx
          ? '**ZERO EXPLORATORY TOOL CALLS IN PHASE 1:** All environment facts, formal specifications, and current codebase logic IR are ALREADY preloaded in `<preloaded_context>` above. DO NOT issue ANY `batch_ops` / `read_file` / shell probe calls in Phase 1—immediately output your COMPLETE, EXHAUSTIVE Bottom-Up Engineering Design Blueprint & Proof in this single turn!'
          : '**STRICT ANTI-SHORT-CALL DISCIPLINE:** You may issue **AT MOST ONE** comprehensive read-only `batch_ops({ reads: [...], commands: [...] })` call if any exact raw lines or repo reference checks are still needed—pack EVERY single read and inspection command into that ONE batch, then immediately output your COMPLETE, EXHAUSTIVE Bottom-Up Engineering Design Blueprint & Proof.';
        query = [
          ...query,
          {
            text: `\n\n[DEEP-THINK PHASE 1/${totalDeepThinkPhases} — DEDICATED EXHAUSTIVE PER-FILE ENGINEERING BLUEPRINT (NO CODE YET)]\nDo NOT write, edit, or delete any files in this phase.\n${phase1ReadRule}\nBefore writing a single line of code, produce an EXHAUSTIVE, FILE-BY-FILE ENGINEERING DETAIL PLAN for EVERY SINGLE FILE in this unit:\n1. **Module Interfaces & Dependency DAG:** Exact permanent files to create/modify in strict bottom-up order (ZERO demo stubs, ZERO throwaway entry points/build scripts) and their exact contracts with existing layers.\n2. **Dedicated Per-File Deep Detail Plan (REQUIRED FOR EVERY INDIVIDUAL FILE):** For EACH file, explicitly specify:\n   - **Complete Production Capability Inventory:** Every real operational mode, configuration/policy knob, and lifecycle transition expected of a battle-tested production component (strictly forbid thin textbook wrappers or happy-path sketches).\n   - **Internal Data Structures & State Machines:** Exact representations, ownership/lifetime rules, growth/shrinking/reclamation/eviction policies, and hot-path vs. cold-path separation.\n   - **Concurrency, Isolation & Contention Strategy:** Exact synchronization, ordering, and isolation mechanisms (never defaulting to naive coarse global locking where real production components isolate hot paths).\n   - **Observability, Invariants & Diagnostics:** Counters, statistics, self-checks, and state validation hooks.\n   - **Adversarial Failure-Mode & Boundary Matrix:** EVERY boundary condition, malformed/degenerate input, arithmetic/capacity limit, partial failure, resource exhaustion/backpressure, interruption/retry, cleanup/teardown, and recovery hazard that MUST be handled at full production depth inside this file.\n3. **Real Build Verification Command:** Exact command to build/verify this component's permanent target.\nThen stop without calling write tools so Phase 2 / Execution continues cleanly on the exact same KV-cached prefix.`,
          },
        ];
      }

      if (prependParts && prependParts.length > 0) {
        query = [...prependParts, ...query];
      }

      let currentMessages: Content[] = [{ role: 'user', parts: query }];

      let turnCount = 0;
      let phase1ReadBatches = 0;
      let consecutiveShortTurns = 0;
      let streamDropRecoveries = 0;
      const MAX_STREAM_DROP_RECOVERIES = 8;
      const flushedAcrossRecoveries: string[] = [];
      let hadMutationToolInPass = false;
      let partialDeepThinkText = '';
      let queryCommittedInPass = false;
      let invalidStreamError: string | undefined;
      let fatalLoopOrLimitError: string | undefined;
      const warnings: string[] = [];
      while (true) {
        turnCount++;
        if (
          config.getMaxSessionTurns() >= 0 &&
          turnCount > config.getMaxSessionTurns()
        ) {
          handleMaxTurnsExceededError(config);
        }
        const toolCallRequests: ToolCallRequestInfo[] = [];

        const responseStream = geminiClient.sendMessageStream(
          currentMessages[0]?.parts || [],
          abortController.signal,
          prompt_id,
          undefined,
          turnCount === 1 ? input : undefined,
        );

        let responseText = '';
        let turnReadableText = '';
        const inExecutionPhase =
          currentDeepThinkPhase === 0 ||
          currentDeepThinkPhase > totalDeepThinkPhases;
        const liveMaterializer = inExecutionPhase
          ? new StreamingIncrementalMaterializer(config.getTargetDir())
          : null;
        invalidStreamError = undefined;

        for await (const event of responseStream) {
          if (abortController.signal.aborted) {
            if (isEmbeddedOrchestratorCall) {
              throw (
                abortController.signal.reason ??
                new Error('Operation cancelled.')
              );
            }
            handleCancellationError(config, abortExitCode);
          }

          if (event.type === GeminiEventType.Content) {
            if (event.value && liveMaterializer) {
              const newlyFlushed = liveMaterializer.feed(event.value);
              for (const f of newlyFlushed) {
                flushedAcrossRecoveries.push(f.relPath);
                process.stderr.write(
                  `[StreamingFileMaterializer:LIVE] Flushed ${f.relPath} (${f.lines}L)\n`,
                );
              }
            }
            const isRaw =
              config.getRawOutput() || config.getAcceptRawOutputRisk();
            const output = isRaw ? event.value : stripAnsi(event.value);
            if (output) {
              turnReadableText += output;
            }
            if (streamFormatter) {
              streamFormatter.emitEvent({
                type: JsonStreamEventType.MESSAGE,
                timestamp: new Date().toISOString(),
                role: 'assistant',
                content: output,
                delta: true,
              });
            } else if (config.getOutputFormat() === OutputFormat.JSON) {
              responseText += output;
            } else {
              if (event.value) {
                textOutput.write(output);
              }
            }
          } else if (event.type === GeminiEventType.ToolCallRequest) {
            if (streamFormatter) {
              streamFormatter.emitEvent({
                type: JsonStreamEventType.TOOL_USE,
                timestamp: new Date().toISOString(),
                tool_name: event.value.name,
                tool_id: event.value.callId,
                parameters: event.value.args,
              });
            }
            toolCallRequests.push(event.value);
          } else if (event.type === GeminiEventType.LoopDetected) {
            const message = 'Loop detected, stopping execution';
            process.stderr.write(`[FATAL] ${message}\n`);
            fatalLoopOrLimitError = message;
            if (streamFormatter) {
              streamFormatter.emitEvent({
                type: JsonStreamEventType.ERROR,
                timestamp: new Date().toISOString(),
                severity: 'error',
                message,
              });
            }
            warnings.push(message);
          } else if (event.type === GeminiEventType.MaxSessionTurns) {
            const message = 'Maximum session turns exceeded';
            process.stderr.write(`[FATAL] ${message}\n`);
            fatalLoopOrLimitError = message;
            if (streamFormatter) {
              streamFormatter.emitEvent({
                type: JsonStreamEventType.ERROR,
                timestamp: new Date().toISOString(),
                severity: 'error',
                message,
              });
            }
            warnings.push(message);
          } else if (event.type === GeminiEventType.Error) {
            const normalized = normalizeError(event.value?.error);
            const code =
              normalized.code ??
              (typeof normalized.status === 'string'
                ? normalized.status
                : undefined);
            const err = Object.assign(
              new Error(
                normalized.message,
                normalized.originalError !== undefined
                  ? { cause: normalized.originalError }
                  : undefined,
              ),
              {
                ...(typeof normalized.status === 'number'
                  ? { status: normalized.status }
                  : {}),
                ...(code !== undefined ? { code } : {}),
                ...(normalized.details !== undefined
                  ? { details: normalized.details }
                  : {}),
              },
            );
            throw err;
          } else if (event.type === GeminiEventType.AgentExecutionStopped) {
            const stopMessage = `Agent execution stopped: ${event.value.systemMessage?.trim() || event.value.reason}`;
            if (config.getOutputFormat() === OutputFormat.TEXT) {
              process.stderr.write(`${stopMessage}\n`);
            }
            // Emit final result event for streaming JSON if needed
            if (streamFormatter) {
              const metrics = uiTelemetryService.getMetrics();
              const durationMs = Date.now() - startTime;
              streamFormatter.emitEvent({
                type: JsonStreamEventType.RESULT,
                timestamp: new Date().toISOString(),
                status: 'success',
                stats: streamFormatter.convertToStreamStats(
                  metrics,
                  durationMs,
                ),
              });
            } else if (config.getOutputFormat() === OutputFormat.JSON) {
              const formatter = new JsonFormatter();
              const stats = uiTelemetryService.getMetrics();
              textOutput.write(
                formatter.format(
                  config.getSessionId(),
                  responseText,
                  stats,
                  undefined,
                  [...warnings, stopMessage],
                ),
              );
            } else {
              textOutput.ensureTrailingNewline(); // Ensure a final newline
            }
            return;
          } else if (event.type === GeminiEventType.UserCancelled) {
            throw new FatalCancellationError('Operation cancelled.');
          } else if (event.type === GeminiEventType.AgentExecutionBlocked) {
            const blockMessage = `Agent execution blocked: ${event.value.systemMessage?.trim() || event.value.reason}`;
            if (config.getOutputFormat() === OutputFormat.TEXT) {
              process.stderr.write(`[WARNING] ${blockMessage}\n`);
            } else if (streamFormatter) {
              streamFormatter.emitEvent({
                type: JsonStreamEventType.ERROR,
                timestamp: new Date().toISOString(),
                severity: 'warning',
                message: stripAnsi(blockMessage),
              });
            }
            warnings.push(blockMessage);
          } else if (event.type === GeminiEventType.InvalidStream) {
            const eventValue = event.value;
            if (eventValue?.type === 'NO_RESPONSE_TEXT') {
              invalidStreamError = TRUE_EMPTY_RESPONSE_MESSAGE;
            } else if (eventValue?.type === 'THINKING_ONLY_RESPONSE') {
              invalidStreamError = THINKING_ONLY_COMPRESS_SUGGESTION;
            } else if (eventValue?.type === 'MAX_TOKENS_EXCEEDED') {
              invalidStreamError = MAX_TOKENS_EXCEEDED_SUGGESTION;
            } else if (eventValue?.type === 'SAFETY_BLOCKED') {
              invalidStreamError = SAFETY_BLOCKED_MESSAGE;
            } else if (eventValue?.type === 'RECITATION_BLOCKED') {
              invalidStreamError = RECITATION_BLOCKED_MESSAGE;
            } else if (eventValue?.type === 'OTHER_BLOCKED') {
              invalidStreamError = OTHER_BLOCKED_MESSAGE;
            } else {
              invalidStreamError =
                eventValue?.message?.trim() ||
                'Invalid stream: The model returned an empty response or malformed tool call.';
            }

            // Log semantic error telemetry without double-counting requests
            uiTelemetryService.recordSemanticValidationError(
              geminiClient.getCurrentSequenceModel() ?? config.getModel(),
              eventValue?.type || 'INVALID_STREAM',
            );

            if (streamFormatter) {
              streamFormatter.emitEvent({
                type: JsonStreamEventType.ERROR,
                timestamp: new Date().toISOString(),
                severity: 'error',
                message: invalidStreamError,
              });
            } else if (config.getOutputFormat() === OutputFormat.TEXT) {
              process.stderr.write(`[ERROR] ${invalidStreamError}\n`);
            }
            toolCallRequests.length = 0;
            break;
          }
        }

        const streamMat = liveMaterializer
          ? liveMaterializer.finalize()
          : { written: [], rejected: [], hasUnclosedBlock: false };
        if (streamMat.written.length > 0 || streamMat.rejected.length > 0) {
          const totalLoc = streamMat.written.reduce((a, f) => a + f.lines, 0);
          process.stderr.write(
            `[StreamingFileMaterializer] Turn total: ${streamMat.written.length} file(s) (${totalLoc} LOC)${streamMat.rejected.length > 0 ? `, rejected=${streamMat.rejected.length}` : ''}${streamMat.hasUnclosedBlock ? `, UNCLOSED=${streamMat.unclosedPath}` : ''}\n`,
          );
        }

        const readableDir = process.env['GEMINI_READABLE_TRACE_DIR'];
        if (readableDir) {
          try {
            const passId = (
              process.env['GEMINI_ACTIVE_PASS_ID'] || 'session'
            ).replace(/[^A-Za-z0-9_.-]/g, '_');
            const phaseTag =
              currentDeepThinkPhase === 1
                ? 'phase1-per-file-plan'
                : currentDeepThinkPhase > 1 &&
                    currentDeepThinkPhase <= totalDeepThinkPhases
                  ? `phase${currentDeepThinkPhase}-anti-demo-critique`
                  : 'execution';
            const outName = `${passId}-turn${String(turnCount).padStart(2, '0')}-${phaseTag}.md`;
            const outPath = path.join(readableDir, outName);
            const header = [
              `# Readable Trace: ${passId} | Turn ${turnCount} | ${phaseTag}`,
              `- Timestamp: ${new Date().toISOString()}`,
              `- Tool calls: ${toolCallRequests.length > 0 ? toolCallRequests.map((t) => t.name).join(', ') : 'none'}`,
              `- Files flushed: ${streamMat.written.length > 0 ? streamMat.written.map((f) => `${f.relPath}(${f.lines}L)`).join(', ') : 'none'}`,
              invalidStreamError ? `- Stream note: ${invalidStreamError}` : '',
              '',
              '---',
              '',
            ]
              .filter(Boolean)
              .join('\n');
            await fs.mkdir(readableDir, { recursive: true });
            await fs.writeFile(outPath, header + turnReadableText, 'utf8');
            process.stderr.write(
              `[ReadableTrace] Saved readable/${outName} (${turnReadableText.length} chars)\n`,
            );
          } catch {
            // non-fatal observability write
          }
        }

        // Automatic mid-stream 502 / transient drop recovery across ALL phases
        // (DeepThink Phase 1/2 planning AND Execution file streaming!) WITH 100%
        // KV PREFIX CACHE PRESERVATION:
        // - NEVER mutate contents[0] (or the dropped user turn) by appending recovery text!
        //   Mutating contents[0] destroys the 166K+ implicit KV prefix cache!
        // - Instead, if partial text/files were emitted before the drop, commit the EXACT
        //   original user turn verbatim + the salvaged partial model turn into chat history,
        //   and send a compact continuation turn as the next user message (100% append-only!).
        // - If ZERO visible output arrived before the drop, resend the EXACT unmodified user turn!
        if (
          invalidStreamError &&
          streamDropRecoveries < MAX_STREAM_DROP_RECOVERIES
        ) {
          streamDropRecoveries++;
          const needReattachQuery = !queryCommittedInPass;
          const droppedUserTurn: Content = needReattachQuery
            ? { role: 'user', parts: query }
            : (currentMessages[0] ?? { role: 'user', parts: query });

          if (!inExecutionPhase) {
            const newVisible = turnReadableText.trim();
            if (newVisible.length > 0) {
              partialDeepThinkText = partialDeepThinkText
                ? `${partialDeepThinkText}\n${newVisible}`
                : newVisible;
            }
            process.stderr.write(
              `[DeepThink:RECOVER ${streamDropRecoveries}/${MAX_STREAM_DROP_RECOVERIES}] Recovering from mid-stream drop during DeepThink phase ${currentDeepThinkPhase}/${totalDeepThinkPhases} (${invalidStreamError}); preserving ${partialDeepThinkText.length} streamed chars (KV prefix immutable).\n`,
            );
            invalidStreamError = undefined;
            if (newVisible.length > 0) {
              // Commit EXACT original user turn + salvaged partial model text (append-only, contents[0] 100% immutable!)
              geminiClient.getChat().addHistory(droppedUserTurn);
              geminiClient.getChat().addHistory({
                role: 'model',
                parts: [{ text: newVisible }],
              });
              queryCommittedInPass = true;
              const continueMsg = [
                `[STREAM DROP CONTINUATION ${streamDropRecoveries}/${MAX_STREAM_DROP_RECOVERIES} — DEEP-THINK PHASE ${currentDeepThinkPhase}/${totalDeepThinkPhases}]`,
                `A transient upstream network drop interrupted your previous response right after the text above. Do NOT repeat any already emitted text and DO NOT call any tools. Immediately continue verbatim from the exact cutoff point and finish the remainder of your Phase ${currentDeepThinkPhase}/${totalDeepThinkPhases} per-file detail blueprint as visible Markdown text (still do NOT write code files yet).`,
              ].join('\n');
              currentMessages = [
                { role: 'user', parts: [{ text: continueMsg }] },
              ];
            } else {
              // Zero visible text arrived before drop: resend EXACT original user turn unmodified so contents[0] hash stays 100% identical!
              currentMessages = [droppedUserTurn];
            }
            continue;
          }

          const alreadyDone = Array.from(new Set(flushedAcrossRecoveries));
          process.stderr.write(
            `[StreamingFileMaterializer:RECOVER ${streamDropRecoveries}/${MAX_STREAM_DROP_RECOVERIES}] Recovering from mid-stream drop (${invalidStreamError}); ${alreadyDone.length} file(s) already safely on disk (KV prefix immutable).\n`,
          );
          const inlinedParts: string[] = [];
          let inlinedBytes = 0;
          const MAX_INLINE_BYTES = 240_000;
          for (const rel of alreadyDone) {
            try {
              const abs = path.join(config.getTargetDir(), rel);
              const content = await fs.readFile(abs, 'utf8');
              const bytes = Buffer.byteLength(content, 'utf8');
              if (inlinedBytes + bytes <= MAX_INLINE_BYTES) {
                inlinedParts.push(
                  `<<<ALREADY_FLUSHED_FILE: ${rel} >>>\n${content}\n<<<END_ALREADY_FLUSHED_FILE: ${rel} >>>`,
                );
                inlinedBytes += bytes;
              }
            } catch {
              // ignore unreadable
            }
          }
          const resumeMsg = [
            `[STREAM DROP RECOVERY ${streamDropRecoveries}/${MAX_STREAM_DROP_RECOVERIES}]`,
            `A transient upstream network/502 error interrupted your previous stream.`,
            alreadyDone.length > 0
              ? `These completed files are ALREADY safely flushed on disk (DO NOT re-emit them and DO NOT waste a turn calling read tools on them—their exact verbatim contents are inlined below for immediate symbol continuity): ${alreadyDone.join(', ')}`
              : `No files were completed before the drop.`,
            inlinedParts.length > 0 ? `\n${inlinedParts.join('\n\n')}\n` : '',
            streamMat.hasUnclosedBlock
              ? `Your stream was cut off mid-file inside \`<<<WRITE_FILE: ${streamMat.unclosedPath} >>>\`. Immediately emit the COMPLETE \`<<<WRITE_FILE: ${streamMat.unclosedPath} >>>\` block and all remaining files for this unit RIGHT NOW (zero exploratory tool calls!), then run the real build verification command via \`batch_ops({ commands: [...] })\`.`
              : `Immediately continue emitting all remaining files for this unit via \`<<<WRITE_FILE: ... >>>\` blocks RIGHT NOW (zero exploratory tool calls!), then run the real build verification command via \`batch_ops({ commands: [...] })\`.`,
          ]
            .filter(Boolean)
            .join('\n');
          invalidStreamError = undefined;
          const partialExecText = turnReadableText.trim();
          if (partialExecText.length > 0 || alreadyDone.length > 0) {
            // Preserve dropped user turn verbatim so prefix hash stays 100% immutable!
            geminiClient.getChat().addHistory(droppedUserTurn);
            geminiClient.getChat().addHistory({
              role: 'model',
              parts: [
                {
                  text:
                    partialExecText.length > 0
                      ? partialExecText.slice(0, 4000)
                      : `[Interrupted mid-stream after flushing: ${alreadyDone.join(', ')}]`,
                },
              ],
            });
            queryCommittedInPass = true;
            currentMessages = [{ role: 'user', parts: [{ text: resumeMsg }] }];
          } else {
            // Zero output before drop: resend exact original user turn unmodified!
            currentMessages = [droppedUserTurn];
          }
          continue;
        }

        if (!invalidStreamError) {
          queryCommittedInPass = true;
        }

        if (toolCallRequests.length > 0) {
          if (abortController.signal.aborted) {
            throw new FatalCancellationError(
              'Operation cancelled.',
              abortExitCode,
            );
          }
          textOutput.ensureTrailingNewline();
          let completedToolCalls: CompletedToolCall[];
          try {
            completedToolCalls = await scheduler.schedule(
              toolCallRequests,
              abortController.signal,
            );
          } catch (scheduleError) {
            if (abortController.signal.aborted) {
              throw new FatalCancellationError(
                'Operation cancelled.',
                abortExitCode,
              );
            }
            throw scheduleError;
          }
          const toolResponseParts: Part[] = [];

          for (const completedToolCall of completedToolCalls) {
            const toolResponse = completedToolCall.response;
            const requestInfo = completedToolCall.request;

            if (streamFormatter) {
              streamFormatter.emitEvent({
                type: JsonStreamEventType.TOOL_RESULT,
                timestamp: new Date().toISOString(),
                tool_id: requestInfo.callId,
                status:
                  completedToolCall.status === 'error' ? 'error' : 'success',
                output:
                  typeof toolResponse.resultDisplay === 'string'
                    ? toolResponse.resultDisplay
                    : undefined,
                error: toolResponse.error
                  ? {
                      type: toolResponse.errorType || 'TOOL_EXECUTION_ERROR',
                      message: toolResponse.error.message,
                    }
                  : undefined,
              });
            }

            if (toolResponse.error) {
              handleToolError(
                requestInfo.name,
                toolResponse.error,
                config,
                toolResponse.errorType || 'TOOL_EXECUTION_ERROR',
                typeof toolResponse.resultDisplay === 'string'
                  ? toolResponse.resultDisplay
                  : undefined,
              );
            }

            if (toolResponse.responseParts) {
              toolResponseParts.push(...toolResponse.responseParts);
            }
          }

          // Record tool calls with full metadata before sending responses to Gemini
          try {
            const currentModel =
              geminiClient.getCurrentSequenceModel() ?? config.getModel();
            geminiClient
              .getChat()
              .recordCompletedToolCalls(currentModel, completedToolCalls);

            await recordToolCallInteractions(config, completedToolCalls);
          } catch (error) {
            debugLogger.error(
              `Error recording completed tool call information: ${error}`,
            );
          }

          // Check if any tool requested to stop execution immediately
          const stopExecutionTool = completedToolCalls.find(
            (tc) => tc.response.errorType === ToolErrorType.STOP_EXECUTION,
          );

          if (stopExecutionTool && stopExecutionTool.response.error) {
            const stopMessage = `Agent execution stopped: ${stopExecutionTool.response.error.message}`;

            if (config.getOutputFormat() === OutputFormat.TEXT) {
              process.stderr.write(`${stopMessage}\n`);
            }

            // Emit final result event for streaming JSON
            if (streamFormatter) {
              const metrics = uiTelemetryService.getMetrics();
              const durationMs = Date.now() - startTime;
              streamFormatter.emitEvent({
                type: JsonStreamEventType.RESULT,
                timestamp: new Date().toISOString(),
                status: 'success',
                stats: streamFormatter.convertToStreamStats(
                  metrics,
                  durationMs,
                ),
              });
            } else if (config.getOutputFormat() === OutputFormat.JSON) {
              const formatter = new JsonFormatter();
              const stats = uiTelemetryService.getMetrics();
              textOutput.write(
                formatter.format(
                  config.getSessionId(),
                  responseText,
                  stats,
                  undefined,
                  warnings,
                ),
              );
            } else {
              textOutput.ensureTrailingNewline(); // Ensure a final newline
            }
            return;
          }

          if (abortController.signal.aborted) {
            throw new FatalCancellationError(
              'Operation cancelled.',
              abortExitCode,
            );
          }

          for (const tc of completedToolCalls) {
            const writes = tc.request.args?.['writes'];
            if (
              tc.request.name === 'replace' ||
              tc.request.name === 'write_file' ||
              (tc.request.name === 'batch_ops' &&
                Array.isArray(writes) &&
                writes.length > 0)
            ) {
              hadMutationToolInPass = true;
            }
          }

          // Zero-Waste Clean-Build Early Exit Gate:
          // When in Execution phase, files have been materialized/fixed, ALL executed
          // build/verification commands exited 0 cleanly with zero errors, and the caller's
          // deterministic completion gate confirms all target files & build artifacts exist,
          // return immediately and hand toolResponseParts to the caller so the NEXT pass on
          // the same Epoch fuses them into its user turn (100% valid Gemini protocol & 100%
          // KV prefix cache continuity, eliminating a wasted 200K-500K-token summary call!).
          if (
            inExecutionPhase &&
            canEarlyExitOnCleanTools &&
            onEarlyExitToolResponses &&
            !streamMat.hasUnclosedBlock &&
            streamMat.rejected.length === 0 &&
            (flushedAcrossRecoveries.length > 0 || hadMutationToolInPass) &&
            completedToolCalls.length > 0 &&
            toolResponseParts.length > 0
          ) {
            let sawCleanBuildCmd = false;
            let anyToolError = false;
            for (const tc of completedToolCalls) {
              if (tc.status === 'error' || tc.response.error) {
                anyToolError = true;
                break;
              }
              const partsText = (tc.response.responseParts ?? [])
                .map((p) => {
                  const r = p.functionResponse?.response;
                  return typeof r?.['output'] === 'string'
                    ? r['output']
                    : typeof r?.['result'] === 'string'
                      ? r['result']
                      : '';
                })
                .join('\n');
              if (tc.request.name === 'batch_ops') {
                const cmdMatches = [
                  ...partsText.matchAll(
                    /=== CMD \[\d+\/\d+\] \(exit=([^,)]+),([^)]*)\):/g,
                  ),
                ];
                if (cmdMatches.length > 0) {
                  const allZero = cmdMatches.every(
                    (m) => m[1].trim() === '0' && !m[2].includes('TIMED_OUT'),
                  );
                  if (allZero) {
                    sawCleanBuildCmd = true;
                  } else {
                    anyToolError = true;
                    break;
                  }
                }
              } else if (tc.request.name === 'run_shell_command') {
                if (
                  /Exit Code:\s*[1-9-]/i.test(partsText) ||
                  /TIMED_OUT/i.test(partsText)
                ) {
                  anyToolError = true;
                  break;
                }
                sawCleanBuildCmd = true;
              }
            }

            if (sawCleanBuildCmd && !anyToolError) {
              let gateOk = false;
              try {
                gateOk = await canEarlyExitOnCleanTools();
              } catch {
                gateOk = false;
              }
              if (gateOk) {
                onEarlyExitToolResponses(toolResponseParts);
                process.stderr.write(
                  `[ZeroWasteGate] Clean build & target verification passed (exit=0, ${flushedAcrossRecoveries.length} streamed file(s)) -> skipping redundant trailing summary API call (KV prefix preserved for next pass).\n`,
                );
                return;
              }
            }
          }

          // Anti-Short-Call Structural Guard:
          // 1. In Deep-Think Phase 1, after 1 read/lookup batch, force immediate blueprint output.
          // 2. Across any phase, detect consecutive tiny trickle tool turns and inject a hard intervention.
          const totalCallArgChars = toolCallRequests.reduce(
            (acc, tc) => acc + JSON.stringify(tc.args ?? {}).length,
            0,
          );
          const isTinyTurn =
            toolCallRequests.length <= 2 &&
            totalCallArgChars < 1800 &&
            turnReadableText.length < 1500 &&
            streamMat.written.length === 0;
          consecutiveShortTurns = isTinyTurn ? consecutiveShortTurns + 1 : 0;

          if (currentDeepThinkPhase === 1) {
            phase1ReadBatches++;
            if (phase1ReadBatches >= 1) {
              toolResponseParts.push({
                text: '\n[SYSTEM MANDATE — ZERO SHORT CALLS]: Your single allowed Phase-1 read/lookup batch is now complete. DO NOT issue another small read or shell lookup turn! Think deeply over everything in context and output your COMPLETE, EXHAUSTIVE Engineering Blueprint & Proof RIGHT NOW.',
              });
            }
          } else if (consecutiveShortTurns >= 2) {
            toolResponseParts.push({
              text: '\n[SYSTEM ANTI-SHORT-CALL INTERVENTION]: You just emitted 2+ consecutive short trickle turns. Short calls are ABSOLUTELY UNACCEPTABLE. Stop probing one tiny item per turn—batch ALL remaining reads, ALL file fixes, and ALL verification commands into ONE single comprehensive high-density turn RIGHT NOW.',
            });
          }

          currentMessages = [{ role: 'user', parts: toolResponseParts }];
        } else if (
          !invalidStreamError &&
          currentDeepThinkPhase > 0 &&
          currentDeepThinkPhase <= totalDeepThinkPhases
        ) {
          partialDeepThinkText = '';
          currentDeepThinkPhase++;
          if (currentDeepThinkPhase <= totalDeepThinkPhases) {
            process.stderr.write(
              `[DeepThink] Advancing to continued adversarial thinking phase ${currentDeepThinkPhase}/${totalDeepThinkPhases} (thinkingLevel=HIGH, KV prefix preserved)\n`,
            );
            currentMessages = [
              {
                role: 'user',
                parts: [
                  {
                    text: `[DEEP-THINK CONTINUATION PHASE ${currentDeepThinkPhase}/${totalDeepThinkPhases} — ADVERSARIAL ANTI-DEMO CRITIQUE & PER-FILE BLUEPRINT EXPANSION]\nStill do NOT write files yet. Assume a ruthless principal systems engineer just REJECTED your Phase-1 blueprint as **"still too close to a shallow textbook demo / minimal homework sketch."**\nGo through **EVERY SINGLE PLANNED FILE** one by one and ruthlessly expose:\n1. Where did you oversimplify a real production mechanism into a naive happy-path or toy wrapper?\n2. Which real-world lifecycle, reclamation, caching/fast-path, growth/backpressure, concurrency/isolation, crash/error recovery, observability, or degenerate-input paths did you omit or hand-wave?\n3. Where did you lazily collapse distinct responsibilities or skip hard operational modes instead of engineering them completely?\nNow EXPAND and LOCK the upgraded, production-complete **Per-File Detail Blueprint** incorporating EVERY missing mechanism, data structure, state transition, invariant, and boundary guard—with ZERO demo shortcuts remaining—so Execution can implement it verbatim.\nMANDATORY VISIBLE OUTPUT: You MUST emit this complete upgraded Markdown critique and locked Per-File Blueprint directly as visible response text in THIS turn (NEVER end your turn with only internal thoughts or an empty/whitespace response).`,
                  },
                ],
              },
            ];
            continue;
          } else {
            const execThinkingLevel =
              process.env['GEMINI_EXEC_THINKING_LEVEL']?.trim().toUpperCase() ||
              'HIGH';
            process.env['GEMINI_THINKING_LEVEL'] = execThinkingLevel;
            process.stderr.write(
              `[DeepThink] All ${totalDeepThinkPhases} thinking phase(s) complete -> entering EXECUTION phase (thinkingLevel=${execThinkingLevel}, KV prefix preserved)\n`,
            );
            currentMessages = [
              {
                role: 'user',
                parts: [
                  {
                    text: `[EXECUTION PHASE — EXPANDED PER-FILE BLUEPRINT LOCKED (ZERO COMPRESSION, PACED 1–2 FILES/TURN)]\nYour expanded per-file production blueprint above is approved and locked. Implement **100% of EVERY planned mechanism, data structure, fast/slow path, lifecycle/reclamation policy, concurrency protocol, diagnostic hook, and boundary guard**—STRICTLY FORBIDDEN from silently simplifying, summarizing away, or compressing the locked design back into a minimal demo while coding!\n1. **PACED HIGH-DEPTH STREAMING EMISSION (AT MOST 1–2 PRIMARY FILES PER TURN — NEVER RUSH OR DUMP TOO MANY FILES AT ONCE!):**\n   - Do NOT cram 3+ heavy implementation files into one generation turn (that causes shallow demo compression and gateway timeouts!).\n   - Emit **AT MOST 1–2 primary source files in this turn** (e.g., 1 single complex file, or 1 paired interface + implementation, plus any tiny build-registration update if needed) using exact plain-text fences:\n<<<WRITE_FILE: relative/path/to/file >>>\n...complete verbatim uncompressed production file implementing 100% of the expanded locked blueprint (ZERO stubs/TODOs, ZERO silent simplification)...\n<<<END_WRITE_FILE: relative/path/to/file >>>\n   - NEVER stuff large files into \`batch_ops({ writes: [...] })\` JSON! Our CLI flushes every \`<<<WRITE_FILE>>>\` block LIVE to disk during streaming and immediately resumes you on the SAME warm KV-cached session if additional files remain for this unit.\n2. **CONSOLIDATED REAL BUILD & CLEANLINESS GATE (ONE SINGLE CALL!):** Once ALL files for this unit are on disk, chain ALL build compilation AND static cleanliness checks (e.g., build + zero-TODO check) into **ONE single \`batch_ops({ commands: [...] })\` call**—NEVER waste a separate follow-up turn just to run a tiny grep or build re-check! If real build output reveals ANY errors, NEVER debug them 1 tiny command per turn—batch ALL diagnostic reads, ALL surgical fixes (prefer targeted \`replace\` edits for localized compiler fixes; use \`<<<WRITE_FILE>>>\` only when rewriting a full file), and ALL re-verification commands into **ONE consolidated turn** until 100% green.\n3. Once your consolidated build & check command exits 0 cleanly, the unit is complete.`,
                  },
                  ...(process.env['GEMINI_AUTHOR_BATCH_MODE'] === '1'
                    ? [
                        {
                          text: 'Author batch mode is active. Use batch_ops.reads for raw reads, batch_ops.replacements with file_path/old_string/new_string for surgical edits, and batch_ops.commands for real build and verification. Put all known edits and their commands in one batch. Standalone read, shell, replace, and task-title tools are unavailable. Report status as ordinary text. Do not call a tool only to announce the next action.',
                        },
                      ]
                    : []),
                ],
              },
            ];
            continue;
          }
        } else if (
          !invalidStreamError &&
          !fatalLoopOrLimitError &&
          inExecutionPhase &&
          (streamMat.hasUnclosedBlock ||
            streamMat.written.length > 0 ||
            streamMat.rejected.length > 0)
        ) {
          const totalLoc = streamMat.written.reduce((a, f) => a + f.lines, 0);
          const writtenSummary =
            streamMat.written.length > 0
              ? `Materialized ${streamMat.written.length} file(s) (${totalLoc} LOC): ${streamMat.written.map((f) => `${f.relPath}(${f.lines}L)`).join(', ')}`
              : 'No complete files materialized yet.';
          const rejectedSummary =
            streamMat.rejected.length > 0
              ? `\nRejected files:\n${streamMat.rejected.map((r) => `- ${r.relPath}: ${r.reason}`).join('\n')}`
              : '';
          const nextInstruction = streamMat.hasUnclosedBlock
            ? `Your previous streaming turn cut off mid-file inside \`<<<WRITE_FILE: ${streamMat.unclosedPath} >>>\`. Re-emit the complete \`<<<WRITE_FILE: ${streamMat.unclosedPath} >>>\` block (plus at most 1 more tightly paired file—NEVER dump too many files in one turn; do NOT repeat already materialized files). Once all files of this unit are on disk, run the real build verification command via \`batch_ops({ commands: [...] })\`.`
            : `All ${streamMat.written.length} streamed file(s) are now safely on disk. If more files remain for this unit, stream ONLY the NEXT 1–2 complete full-depth files now via \`<<<WRITE_FILE: ... >>>\` blocks (NEVER rush or pack too many files into one turn—your warm KV-cached prefix is preserved!); otherwise, if all files for this unit are now on disk, run the real compilation/build verification command RIGHT NOW via \`batch_ops({ commands: [...] })\` and fix any compiler errors in one consolidated batch.`;
          currentMessages = [
            {
              role: 'user',
              parts: [
                {
                  text: `[StreamingFileMaterializer]\n${writtenSummary}${rejectedSummary}\n\n${nextInstruction}`,
                },
              ],
            },
          ];
          continue;
        } else {
          if (fatalLoopOrLimitError) {
            throw new Error(
              `Non-interactive turn aborted: ${fatalLoopOrLimitError}`,
            );
          }
          if (invalidStreamError) {
            throw new Error(
              `Non-interactive turn failed with unrecovered stream error: ${invalidStreamError}`,
            );
          }
          // Emit final result event for streaming JSON
          if (streamFormatter) {
            const metrics = uiTelemetryService.getMetrics();
            const durationMs = Date.now() - startTime;
            streamFormatter.emitEvent({
              type: JsonStreamEventType.RESULT,
              timestamp: new Date().toISOString(),
              status: invalidStreamError ? 'error' : 'success',
              stats: streamFormatter.convertToStreamStats(metrics, durationMs),
            });
          } else if (config.getOutputFormat() === OutputFormat.JSON) {
            const formatter = new JsonFormatter();
            const stats = uiTelemetryService.getMetrics();
            textOutput.write(
              formatter.format(
                config.getSessionId(),
                responseText,
                stats,
                invalidStreamError
                  ? { type: 'INVALID_STREAM', message: invalidStreamError }
                  : undefined,
                warnings,
              ),
            );
          } else {
            textOutput.ensureTrailingNewline(); // Ensure a final newline
          }
          return;
        }
      }
    } catch (error) {
      errorToHandle = error;
    } finally {
      // Restore GEMINI_THINKING_LEVEL unconditionally (even on abort or exception)
      if (originalThinkingLevel === undefined) {
        delete process.env['GEMINI_THINKING_LEVEL'];
      } else {
        process.env['GEMINI_THINKING_LEVEL'] = originalThinkingLevel;
      }
      // Cleanup cancellation listeners before other cleanup
      cleanupCancellation();

      scheduler?.dispose();
      consolePatcher.cleanup();
      coreEvents.off(CoreEvent.UserFeedback, handleUserFeedback);

      if (!isEmbeddedOrchestratorCall) {
        await runExitCleanup();
      }
    }

    if (
      abortController.signal.aborted ||
      isFatalCancellationError(errorToHandle)
    ) {
      if (isEmbeddedOrchestratorCall) {
        throw (
          externalAbortSignal?.reason ??
          abortController.signal.reason ??
          errorToHandle ??
          new Error('Operation cancelled.')
        );
      }
      const exitCode = isFatalCancellationError(errorToHandle)
        ? errorToHandle.exitCode
        : abortExitCode;
      handleCancellationError(config, exitCode);
    }

    if (errorToHandle) {
      if (isEmbeddedOrchestratorCall) {
        throw errorToHandle;
      }
      handleError(errorToHandle, config);
    }
  });
}
