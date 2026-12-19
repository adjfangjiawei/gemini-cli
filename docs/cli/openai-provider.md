# Use OpenAI and GPT models

Gemini CLI can use the OpenAI Responses API while retaining its Gemini, Vertex
AI, and Google sign-in providers. The OpenAI adapter translates requests,
streams, and function calls through the existing CLI and autonomous pipeline.

## Configure your provider

Set your credentials in your environment. Keep real keys out of source files,
command examples, API dumps, and Git commits.

```powershell
$env:OPENAI_API_KEY = '<your API key>'
$env:OPENAI_BASE_URL = 'https://api.codekey.ai/v1'
$env:OPENAI_MODEL = 'gpt-6.3-astra'
$env:OPENAI_REASONING_EFFORT = 'persistent'
$env:OPENAI_PERSISTENT_MODE = 'codex'
$env:GEMINI_CLI_PROVIDER = 'openai'

node F:\SoftwareDevelop\gemini-cli\bundle\gemini.js --provider openai `
  --model gpt-6.3-astra --reasoning-effort persistent
```

Your endpoint must implement `/responses`. A root base URL gains `/v1`. A URL
ending in `/responses` is normalized to its parent base URL. Authentication uses
the `Authorization` bearer header. Redirects fail without forwarding
credentials.

The provider selection follows this order.

1. `--provider` sets `GEMINI_CLI_PROVIDER` for the process.
2. `GEMINI_CLI_PROVIDER` overrides the saved authentication selection.
3. The saved authentication selection applies when no provider is explicit.
4. Existing Google environment detection applies, with `OPENAI_API_KEY` as an
   additional option when no Google provider is selected.

Administrative authentication enforcement still applies. Select
`--provider gemini` to use your existing Gemini configuration while retaining
the OpenAI environment variables for later use.

## Understand Persistent mode

Persistent is a selected execution mode with a provider-specific wire mapping.
The adapter records the selected mode and the actual outgoing reasoning fields
separately. It never retries with a lower selected reasoning mode.

The default `codex` profile matches a request captured from the locally
installed Codex CLI 0.179.0-alpha.5.1 on December 18, 2026. With
`model_reasoning_effort="persistent"`, that client sends
`reasoning.effort="disabled"`, includes Persistent execution instructions, and
records `reasoning_effort="persistent"` in its turn metadata. Gemini CLI follows
that explicit mapping and includes a stable Persistent execution instruction.

The available profiles are listed below. Profile selection is explicit. A server
error does not change it.

| `OPENAI_PERSISTENT_MODE` | Outgoing Persistent configuration                                              |
| ------------------------ | ------------------------------------------------------------------------------ |
| `codex`                  | `reasoning.effort="disabled"` with Persistent instructions and turn metadata   |
| `native`                 | `reasoning.experimental.persistent.deadline="24h"` and the hosted `clock` tool |
| `effort`                 | Literal `reasoning.effort="persistent"` for compatible gateways                |

The configured CodeKey API accepted the `codex` profile in a completed live
request. Its API endpoint rejected the hosted `clock` tool in the `native`
profile. The literal `effort` profile also failed the initial compatibility
probes. These observations describe those probes and do not establish support
across every gateway route or future server version.

`OPENAI_REASONING_EFFORT` applies to every OpenAI generation request, including
helper calls and clean-room stages. Gemini-specific internal helper model names
resolve to the selected GPT model while the OpenAI provider is active.

## Review the environment settings

The adapter reads the following optional settings alongside `OPENAI_API_KEY`.

| Variable                   | Behavior                                      |
| -------------------------- | --------------------------------------------- |
| `OPENAI_BASE_URL`          | Defaults to the OpenAI `/v1` endpoint         |
| `OPENAI_MODEL`             | Selects the primary GPT model                 |
| `OPENAI_REASONING_EFFORT`  | Defaults to `high` when no mode is configured |
| `OPENAI_PERSISTENT_MODE`   | Defaults to the captured `codex` profile      |
| `OPENAI_MAX_OUTPUT_TOKENS` | Sends an explicit positive output budget      |
| `GEMINI_CLI_PROVIDER`      | Selects `openai` or `gemini`                  |

The Gemini pipeline's generic 1,048,576-token output request is omitted from
OpenAI requests. The upstream model applies its own output capacity. Explicit
smaller per-call budgets and `OPENAI_MAX_OUTPUT_TOKENS` remain available. No
unsupported GPT output capacity is advertised by the model catalog.

OpenAI HTTP transport supports the configured proxy. Its headers and body
timeouts are disabled for long streams. The logging wrapper also disables its
default idle watchdog in Persistent mode. Set `GEMINI_BODY_IDLE_TIMEOUT_MS` to a
positive value when you want an idle watchdog, or to `0` to disable it.

## Inspect requests, cache usage, and recovery

Set `GEMINI_DUMP_API_DIR` to retain normalized CLI dumps and separate
`openai-wire-*` request, event, response, and error files. Wire dumps contain
the actual Responses payload without authentication headers. They also retain
the opaque replay items needed to reproduce provider history, so protect the
dump directory as application data.

The request dump records the selected reasoning mode, outgoing reasoning fields,
and the SHA-256 of the first input item. A deterministic `prompt_cache_key` uses
the model, instructions, tool definitions, and first input item. This gives
matching prefixes a stable cache hint across process restarts. Cache
availability and retention remain upstream behavior.

The adapter retains native output items, item order, message phases, call IDs,
and encrypted reasoning in provider metadata attached to conversation parts.
Readable text remains a derived view. When you select Gemini again, OpenAI
metadata is removed from outgoing Google requests while the stored conversation
remains available locally.

Function calls become executable only after their complete arguments parse as an
object. Repeated completion data produces one tool invocation. Tool results
reference the original `call_id`, including when the existing pipeline prefixes
its internal tool identifiers.

A stream must produce a valid terminal event. HTTP 200 with `response.failed`,
transport EOF without completion, and malformed function arguments fail
explicitly. `response.incomplete` remains incomplete. Clean-room continuation
appends recovery instructions while preserving every previously sent turn.
Exhausting continuations leaves partial dumps and fails the stage.

Usage fields retain their accounting relationships.

| Shared field              | Responses usage                          |
| ------------------------- | ---------------------------------------- |
| `promptTokenCount`        | `input_tokens`                           |
| `cachedContentTokenCount` | `input_tokens_details.cached_tokens`     |
| `thoughtsTokenCount`      | `output_tokens_details.reasoning_tokens` |
| `candidatesTokenCount`    | `output_tokens` minus reasoning tokens   |
| `totalTokenCount`         | `total_tokens`                           |

## Know the remaining boundaries

Local token counts are estimates. Embedding requests fail with a capability
message because a separate embedding model needs explicit configuration. Inline
images and PDF inputs have conversion paths. Other inline media types and
Gemini-only hosted tools fail explicitly.

Deduplicating stream events prevents duplicate calls within one received
response. A process crash after a tool changes external state still requires
reconciliation. The adapter does not claim exactly-once external side effects or
recovery of reasoning items that the upstream never finished sending.

## Resume an autonomous pipeline

Run the normal checkpoint command from your target workspace. Existing completed
milestones remain recorded, and the next incomplete milestone starts with the
selected provider.

```powershell
node F:\SoftwareDevelop\gemini-cli\bundle\gemini.js --provider openai `
  --model gpt-6.3-astra --reasoning-effort persistent --resume-pipeline
```

Review `.gemini/LIVE_STATUS.md`, the checkpoint, the readable stage artifacts,
and the raw wire data together when validating a provider switch.
