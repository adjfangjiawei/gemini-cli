---
name: code-to-dense-logic
description:
  Compile verbose source code into an AI-native ultra-dense, 100% lossless logic
  representation with exact source line anchors (`@Lstart-Lend`) for full-codebase
  reasoning, reverting to raw source code only for targeted edits or verification.
---

# Code-to-Dense-Logic Lossless Representation

Use this skill when analyzing large codebases or compiling compressed logic
snapshots for clean-room review and verification.

## Core Principles (AI-Native Maximum Information Density)

1. **Optimize Purely for AI Information Entropy (Not Human Prose)**
   - Strip copyright headers, formatting whitespace/newlines, decorative Markdown,
     redundant prose connectors, and giant static lookup tables (replace with
     `[DATA_TABLE: <summary>]`).
   - Compress repetitive boolean chains (`x === a || x === b || ...` -> `x ∈ {a,b,...}`),
     repetitive loop/switch ladders, and boilerplate glue wrappers into compact
     declarative rule tables (even using concise logical notation not supported
     by imperative programming languages).

2. **100% Lossless Logic Invariants (Zero Summarization Shortcuts)**
   - NEVER omit any branch condition, boundary threshold, preprocessor/feature
     guard, error code, concurrency/lock ordering rule, resource lifecycle/cleanup
     path, state mutation, or asymmetric edge-case trap.
   - Preserve all exact identifiers, symbol names, constants, and public API
     signatures verbatim.

3. **Exact O(1) Source Backtracking Anchors**
   - Attach exact `@Lstart-Lend` line anchors to every function, state machine,
     and non-trivial rule block.
   - Conduct global analysis, root-cause tracing, and clean-room review on the
     compressed logic representation; jump directly to raw source via
     `read_context_bundle` / `batch_ops` ONLY when editing or verifying exact bytes.
