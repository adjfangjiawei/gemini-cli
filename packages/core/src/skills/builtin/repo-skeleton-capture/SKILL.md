---
name: repo-skeleton-capture
description:
  Capture a complete repository symbol skeleton (directory tree, classes, structs,
  functions, exported types, and dependency edges) in a single pass before reading
  or editing code, eliminating blind multi-turn grep loops.
---

# Repository Skeleton Capture

Use this skill at the start of any medium-to-large codebase investigation when the
repository topology is not already preloaded in `<preloaded_context>`.

## Procedure

1. **Single-Turn Topology Acquisition (No Blind Grep)**
   - Call `repo_map` covering the target repository or subsystem to capture the
     directory tree, class/struct/interface/function declarations, and
     include/import/require dependency graph in ONE turn.
   - Pair it in the SAME turn with `code_logic_ir` on core modules for lossless
     logic analysis, or `read_context_bundle` (with `follow_deps_depth: 1` or `2`)
     on the exact files you are actively modifying.

2. **Strict Grep Discipline**
   - Reserve `grep_search` strictly for exact error messages, unique constants,
     or global macro lookups.
   - NEVER use repeated `grep_search` calls to explore module structure or read
     small line slices piece by piece.

3. **Full-Context Read-All-First**
   - Before editing any symbol or interface, load ALL coupled upstream/downstream
     definitions completely in one batch rather than guessing from partial snippets.
