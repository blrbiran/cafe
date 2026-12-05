# Cafe Client SSE Framing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Share the four identical wire framing mechanisms without changing stream policy.

**Architecture:** A dependency-free parser per connection yields frames for each incoming byte chunk; callers retain byte source, JSON parsing, await/exit and error handling.

**Tech Stack:** TypeScript, Node `TextDecoder`, workspace protocol package, Vitest and esbuild.

**Spec:** [Client framing](../specs/2026-12-05-sse-framing-consolidation-design.md)

## Global Constraints

- No daemon or wire changes, no parser EOF flush, no broadened delimiter/field grammar, no changes to caller permissions or cancellation.
- A Connector call on the installed SDK must not need an external `@cafe/protocol/sse` runtime package.

## Review Focus

- Split UTF-8 and split LF delimiters survive every byte boundary.
- First field, empty field, missing field, comments and an unterminated final payload remain distinguishable.
- A named frame still reaches caller logic, including the original data validation.
- Connector yields a good frame before a bad frame in the same chunk throws; no eager decoding.
- Follow retains reader cancellation, MCP consumes only the close chunk, tail reconnects with the right cursor and a clean decoder.

---

### Task 1: Shared decoder and the four consumers

**Files:** Create `packages/protocol/src/sse.ts`, `tests/sse-framing.test.ts`; modify `packages/protocol/package.json`, four consumers `packages/cli/src/{follow,main,mcp}.ts`, `packages/connector/src/client.ts` and release validation as needed.

**Interfaces:** `CafeSseDecoder.push(chunk: Uint8Array): IterableIterator<{ event?: string; id?: string; data?: string }>`; drain a chunk before pushing the next. Each caller still parses `data` if and only if it is not `undefined`.

- [ ] Test split frames using every two-piece partition of encoded `data: 中🙂\n\n`; assert complete ordered frames, first exact `event: `, `id: ` and `data: ` values, empty data/ID versus absence, non-CRLF delimiter behavior, final remainder not emitted. Run `npm test -- --maxWorkers=1 tests/sse-framing.test.ts`; RED confirms the missing decoder seam.
- [ ] Implement the helper and export `./sse`; rerun parser tests. For each caller replace only its local decoder and frame loop. For tail keep `if (id !== undefined) lastId = id`. Follow keeps `reader.next()` and `return()`. MCP checks close after its inner frame loop. Connector parses before each individual yield.
- [ ] Add controlled consumer coverage: tail reconnection after ID-only and empty ID; Connector good then malformed same chunk; MCP close then same-chunk reply (but not subsequent block); preserve follow stuck-reader and filtered exact-turn tests. Preserve real daemon Connector and MCP test paths. Run focused tests, root and Web typecheck and full suite. Expected: no behavior changes or new failures.
- [ ] Build and smoke an isolated offline-installed tarball; import `@cafe/connector/client` and consume local synthetic SSE through its packaged client without workspace resolution. Check diff, independent code review and commit.
