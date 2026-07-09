# Task: invert the reply transport — `request_post_reply`/`post_reply_result` serviced pair, behavior-preserving (0019 Phase 2a)

You are implementing one slice in `/Users/jedanner/workspace/slack-agent`
(worktree `../sa-wt-sonnet-reply-inversion-2a`, branch `sonnet/reply-inversion-2a`).
TypeScript, Node 20+, ESM, vitest, strict tsc. **Read the root `CLAUDE.md` AND
`runner/CLAUDE.md` first** (gate, invariants — especially the byte-identical
`protocol.ts` rule — and the toolshed pattern), then the context below.

## What this slice is (and is NOT)

Design 0019 makes the Slack reply a **gateway-serviced request/result** instead of a
fire-and-forget `text` event. This is **Phase 2a: the STRUCTURAL inversion only.**
Delivery behavior stays **identical to today** — the gateway still posts via the existing
`deliverReply` floor (shipped in Phase 1). The ONLY change is the transport: the runner
now emits `request_post_reply` and blocks on a `post_reply_result` ack, replacing the
`text` event.

**NOT in this slice (Phase 2b, do NOT build):** the agent re-query loop, the retry cap,
the `_revising…_` status, moving the file-forward behind a re-query, the
`runQuery` refactor of `processTurn`, and the system-prompt nudge. You DO define the full
`post_reply_result` wire shape now (`ok` + optional `retry`/`reason`) so 2b needs no
protocol change — but in 2a the gateway NEVER sets `retry`, so the runner NEVER
re-queries. Verifiable acceptance: **same delivery behavior as before, new transport.**

## The pattern to mirror — `run_build` (read these first)

`request_build`/`build_result` is the exact template: a runner request the gateway
services **via the drain loop** (because it needs gateway/Slack state DockerRunner can't
touch), feeding the result back through `iterator.next(resume)`. Read all of:

- `src/runner/protocol.ts` **and** `runner/src/protocol.ts` — the two BYTE-IDENTICAL
  copies. `RequestBuildMessage` (runner→gateway) and `BuildResultMessage`
  (gateway→runner) show the pair shape. `TextMessage` (`type: 'text'`, in
  `RunnerToGatewayMessage`) is what you REPLACE.
- `src/runner/docker.ts:571-600` — the `request_build` branch of the `send()` generator:
  validate → `const resume = yield { type: 'run_build', repo } as RunnerEvent` → build
  `build_result` → `self.child.stdin.write(... + '\n')`. Compare the `text` branch at
  `:524-526` (`yield {type:'text'} ; break`) — that's what you replace.
- `src/runner/types.ts:8` — the `RunnerEvent` union (`text` at ~:11, `run_build` at ~:47)
  and `RunnerStream` (:109, the resume-type union you extend).
- `runner/src/read-issue.ts` — a `RequestCoordinator`-composed coordinator (the shape for
  the new `PostReplyCoordinator`); `runner/src/request-coordinator.ts` — the base.
- `runner/src/main.ts` — `processTurn` (:920) creates the query and, at :1124, emits
  `emit({ type: 'text', id, text: resultText })` after `emitNewFiles` — the site you
  replace. The stdin dispatcher (:811 `read_issue_result → readIssueCoordinator`) — mirror
  for `post_reply_result`. Coordinators are instantiated + `failAllPending()`'d near the
  read-issue wiring (~:704, ~:833).
- `runner/src/approval.ts` — `parseInbound` (:197) + `InboundParsed` (:179): the
  `build_result` case (:242-258) is the shape for a new `post_reply_result` case.
- `src/sessions/manager.ts` — `driveToThread` (:779): the `run_build` event handler
  (`:876 resume = await this.runBuild(...)`) is the model for the new `post_reply` handler.
  The current `text` handler (`:855` area) calls `this.deliverReply(...)` — that call
  MOVES into the `post_reply` handler. `deliverReply` itself (Phase 1) is UNCHANGED.

## CRITICAL — ground the protocol + do not stop after exploration

Edit BOTH `protocol.ts` copies identically (verify `diff` empty). Do NOT pause until the
slice is implemented AND `npm run gate` passes. Implement end to end.

## Design decisions (DECIDED — implement exactly)

### 1. Protocol pair (BOTH byte-identical copies)

Add to `RunnerToGatewayMessage`:
```ts
/** The runner asks the gateway to deliver `text` as this turn's reply. Serviced by the
 *  drain loop (posts to Slack via the deliverReply floor) which answers with a
 *  {@link PostReplyResultMessage} bearing the same id. Replaces the old fire-and-forget
 *  `text` message. */
export type RequestPostReplyMessage = {
  type: 'request_post_reply';
  id: string;    // echoes the user_message turn id
  text: string;  // the reply text (raw agent output; gateway applies any presentation)
};
```
Add to `GatewayToRunnerMessage`:
```ts
/** The gateway's delivery result for a {@link RequestPostReplyMessage}. `ok` = delivered
 *  (inline or file-forwarded). `retry`/`reason` are RESERVED for 0019 Phase 2b (the agent
 *  re-query loop) and are never set in Phase 2a. */
export type PostReplyResultMessage = {
  type: 'post_reply_result';
  id: string;
  ok: boolean;
  retry?: boolean;   // Phase 2b: gateway invites a shorter reply
  reason?: string;   // Phase 2b: the feedback/instruction for the re-query
};
```
**REMOVE `TextMessage`** and its entry in `RunnerToGatewayMessage` (grep the whole repo
for `'text'` protocol usage / `TextMessage` first; the only emitter is `main.ts:1124` and
the only gateway consumer is `docker.ts:524`). Keep both copies byte-identical.

### 2. `src/runner/types.ts`

- Define `export type PostReplyOutcome = { ok: boolean; retry?: boolean; reason?: string };`
- In `RunnerEvent`: REMOVE `{ type: 'text'; text: string }`; ADD (gateway-internal, doc it
  like `run_build` — never crosses the container boundary as-is; the drain loop services it
  and feeds a `PostReplyOutcome` back via `next()`):
  `| { type: 'post_reply'; text: string }`
- Extend `RunnerStream`'s resume-type union (:109) to include `PostReplyOutcome`:
  `AsyncGenerator<RunnerEvent, void, GateResume | BuildOutcome | ExecOutcome | PostReplyOutcome | undefined>`

### 3. `src/runner/docker.ts` — replace the `text` branch

Delete the `:524-526` `text` branch. Add a `request_post_reply` branch (mirror
`request_build`):
```ts
} else if (parsed.type === 'request_post_reply' && parsed.id === id) {
  if (typeof parsed.text !== 'string') {
    const fallback: GatewayToRunnerMessage = { type: 'post_reply_result', id, ok: false };
    if (self.child.stdin?.writable) self.child.stdin.write(JSON.stringify(fallback) + '\n');
    break; // reply is terminal for the turn (Phase 2a)
  }
  const resume = yield { type: 'post_reply', text: parsed.text } as RunnerEvent;
  const outcome = resume as PostReplyOutcome | undefined;
  const result: GatewayToRunnerMessage = {
    type: 'post_reply_result', id,
    ok: outcome?.ok ?? false,
    ...(outcome?.retry !== undefined ? { retry: outcome.retry } : {}),
    ...(outcome?.reason !== undefined ? { reason: outcome.reason } : {}),
  };
  if (self.child.stdin?.writable) self.child.stdin.write(JSON.stringify(result) + '\n');
  break; // Phase 2a: post_reply is the terminal event of the turn (replaces `text`).
  // NOTE for 2b: this `break` becomes conditional (do NOT break when result.retry).
}
```

### 4. Runner — `runner/src/post-reply.ts` (new) + `main.ts` wiring

- New `PostReplyCoordinator` composing `RequestCoordinator` (mirror `read-issue.ts`):
  input `{ text: string }`, result `PostReplyResultMessage`, outcome `PostReplyOutcome`.
  `fromMessage(msg) => ({ ok: msg.ok, ...(msg.retry !== undefined && { retry: msg.retry }),
  ...(msg.reason !== undefined && { reason: msg.reason }) })`; shutdown outcome
  `{ ok: false }`.
- `main.ts`: instantiate `postReplyCoordinator` alongside `readIssueCoordinator`, its
  emit writing `{ type: 'request_post_reply', id, text }`; route inbound
  `post_reply_result` to `postReplyCoordinator.handleResult` in the dispatcher; call
  `postReplyCoordinator.failAllPending()` where the others are drained.
- `processTurn`: add `postReply: (input: { text: string }) => Promise<PostReplyOutcome>`
  to `deps`; bind it in `main()` to `(input) => postReplyCoordinator.requestPostReply(input)`.
  At the emit site (:1121-1124), replace
  `emit({ type: 'text', id, text: resultText })` with:
  ```ts
  await emitNewFiles(id, turnStartMs, deps.listFiles, deps.readBinaryFile);
  await deps.postReply({ text: resultText });   // Phase 2a: deliver + await ack; ignore outcome (no re-query yet)
  ```
  (The turn ends when this resolves.) Keep the `turnError`/`no result` branches as-is.

### 5. `runner/src/approval.ts` — parse `post_reply_result`

Add to `InboundParsed`: `| { kind: 'post_reply_result'; msg: PostReplyResultMessage }`.
In `parseInbound`, add a case (mirror `build_result`): require `id: string`, `ok: boolean`;
accept optional `retry: boolean` and `reason: string` (drop them if wrong-typed); return
`{ kind: 'post_reply_result', msg }`.

### 6. `src/sessions/manager.ts` — the `post_reply` drain-loop handler

- Remove the `event.type === 'text'` branch.
- Add `event.type === 'post_reply'`: compute `finalText` with the SAME build_spec approval
  wrapping the old `text` branch used (`session.pendingApproval?.kind === 'build_spec'
  ? formatBuildSpecApprovalPrompt(session.pendingApproval.prompt, event.text) : event.text`),
  then:
  ```ts
  const deliveryOutcome = await this.deliverReply(finalText, placeholder, item, session);
  if (!deliveryOutcome.ok) console.error(`[session] reply delivery gave up ${session.key}: ${deliveryOutcome.code}`);
  resume = { ok: deliveryOutcome.ok };   // PostReplyOutcome fed back to the runner (2a: no retry)
  ```
- Add `PostReplyOutcome` to the `resume` variable's type union (~:819).
- `deliverReply` itself is UNCHANGED (behavior-preserving).

### 7. Tests — migrate the `text` transport to `post_reply` (behavior assertions unchanged)

The reply's transport changed, so tests that drive a turn to a final reply must emit
`post_reply` (and let the drain loop feed back the outcome) instead of `text`; runner
tests that asserted a `text` protocol emit now assert `request_post_reply` + feed a
`post_reply_result`. Delivery assertions (FakeSlackClient `updates`/`uploads`, the
`deliverReply` floor tests from Phase 1) are UNCHANGED — behavior is preserved.

- **Find the shared seams first.** If a test helper (e.g. a `runTextTurn`-style helper in
  `test/manager.test.ts`, or the `FakeRunner`/`FakeAgentSdk` harness) centralizes emitting
  the final `text`, update THAT one place so most tests migrate at once. Grep
  `type: 'text'` / `'text'` across `test/` and `runner/test/` and migrate every site.
- `FakeRunner` (`src/runner/fake.ts`) is a `RunnerStream`: yielding `{ type: 'post_reply',
  text }` must accept the `PostReplyOutcome` resume (the generator's `yield` return value)
  — mirror how it handles `run_build`/`await_approval` resumes if it does; otherwise the
  yield return can be ignored by tests that don't care.
- Add/keep a runner-side test proving `processTurn` now emits `request_post_reply` (not
  `text`) and completes the turn when a `post_reply_result{ok:true}` is delivered.

## Acceptance criteria

1. `npm run gate` passes (both packages typecheck, vitest, boundaries clean). The two
   `protocol.ts` copies are BYTE-IDENTICAL (`diff src/runner/protocol.ts
   runner/src/protocol.ts` → empty). No `TextMessage` / `type: 'text'` protocol references
   remain (grep clean in `src/` and `runner/src/`).
2. The runner emits `request_post_reply{ id, text }` as the terminal step of a successful
   turn (instead of `text`) and blocks until `post_reply_result` arrives; unit-tested.
3. The gateway drain loop services `post_reply` by calling the unchanged `deliverReply`
   and feeds `{ ok }` back via `next()`; the container receives `post_reply_result` and
   the turn ends. Delivery behavior (inline / file-forward / 3-bucket floor) is unchanged —
   the Phase-1 `deliverReply` tests still pass without modification.
4. `parseInbound` accepts `post_reply_result` (id+ok required; retry/reason optional) and
   rejects malformed shapes; unit-tested (mirror the `build_result` parse tests).
5. `retry`/`reason` are wired end-to-end as optional but NEVER set by the gateway in this
   slice (Phase 2b territory) — a test may assert the gateway sends `{ ok }` with no
   `retry`.

## Hard constraints (do NOT violate)

- Gate passes; paste the tail. BOTH `protocol.ts` copies byte-identical.
- No `any`, no `@ts-ignore`; NodeNext ESM (`.js` specifiers). Inject deps; offline tests
  (`FakeSlackClient`/`FakeRunner`/`FakeAgentSdk`), no real Slack/Docker/network.
- **The gateway never imports the Agent SDK or the `runner/` package; `@slack/bolt` only in
  `src/index.ts`.** DockerRunner must NOT post to Slack — it only translates the protocol
  and yields `post_reply` to the drain loop (the manager owns Slack).
- Never log reply/message content — session key + codes only.
- Do NOT commit. Do NOT touch this spec file. Leave the tree for review.

## Out of scope (Phase 2b / stopgap — do NOT build)

- The re-query loop, the `runQuery` extraction from `processTurn`, the retry cap, the
  `_revising…_` status, moving file-forward behind a re-query, the system-prompt nudge.
- Any change to `deliverReply`'s own logic (it stays exactly as Phase 1 shipped it).

## When done — report precisely (with REAL command output)

- File-by-file summary (one line each).
- Tail of `npm run gate` (real) + test count + `diff src/runner/protocol.ts
  runner/src/protocol.ts` (must be empty).
- How you migrated the test transport (the shared seam you changed).
- Any deviation from this spec and why.
- Anything a unit test can't catch that you verified another way.
