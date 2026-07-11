# Task: agent re-query loop — the intelligence self-corrects an over-long reply (0019 Phase 2b)

You are implementing one slice in `/Users/jedanner/workspace/slack-agent`
(worktree `../sa-wt-sonnet-reply-requery-2b`, branch `sonnet/reply-requery-2b`).
TypeScript, Node 20+, ESM, vitest, strict tsc. **Read the root `CLAUDE.md` AND
`runner/CLAUDE.md` first**, then the context below.

## What this slice is

Design 0019 Phase 2b — the behavioral payoff on top of the Phase-2a transport inversion
(already merged). Today, when a reply won't fit inline the gateway silently file-forwards
it. This slice makes the gateway **feed the size problem back to the agent so it rewrites
a shorter reply**, and only file-forwards as the terminal after a retry cap. The protocol
is already in place (`post_reply_result` carries `retry`/`reason`, defined in 2a and
NEVER set until now).

Flow (per turn): runner produces a reply → `request_post_reply` → gateway tries to
deliver → if it won't fit inline **and** retries remain, gateway answers
`{ok:false, retry:true, reason:<feedback>}` and posts a `_revising for length…_` status
→ runner **re-queries the SDK** with `reason` as the prompt → sends the shorter reply →
… → after the cap the gateway **file-forwards** (terminal, `retry:false`) so content is
never lost.

## Context — current (post-2a) code, read these

- `runner/src/main.ts` — `processTurn` (~:920). The query is built at `deps.sdkQuery({...})`
  (~:982) and consumed by `for await (const event of stream)` (~:1021-1138), capturing
  `resultText`/`turnError`/`turnErrorClass`/`currentSessionId`/`usageMsg` and emitting
  status/heartbeat/file. After the loop (~:1146-1153): `emitNewFiles` then
  `await deps.postReply({ id, text: resultText })`. `deps.postReply` returns a
  `PostReplyOutcome = { ok: boolean; retry?: boolean; reason?: string }` (from
  `runner/src/post-reply.ts`) — **today its outcome is ignored.**
- `src/runner/docker.ts:525-541` — the `request_post_reply` branch. It writes
  `post_reply_result` then `break`s unconditionally (with a NOTE that 2b makes the break
  conditional).
- `src/sessions/manager.ts` — `driveToThread` (~:830 `while(true)` loop; ~:858 the
  `post_reply` handler that calls `deliverReply` and sets `resume = { ok }`).
  `deliverReply` (~:1089) returns `DeliveryOutcome = {ok:true}|{ok:false,code}`;
  `classifyDeliveryError`/`DeliveryClass` (~:160); `SLACK_INLINE_LIMIT`=30000,
  `PREVIEW_LEN`=2000 from `responder.ts`; `tryUpdate` helper (~:820) for status lines.
- `runner/test/runner-main.test.ts` — `FakeAgentSdk` (:19) already supports MULTIPLE
  `sdkQuery` calls via `turns: TurnResult[]` indexed by `turnIndex++`, so a re-query test
  supplies `new FakeAgentSdk([[init, longResult], [shortResult]])` (1st call long, 2nd
  short). No fake change needed.
- `test/manager.test.ts` — the Phase-1 `deliverReply floor` describe block + `runTextTurn`
  helper drive delivery through the drain loop.

## CRITICAL — do not stop after exploration

Implement end to end; `npm run gate` must pass. Both `protocol.ts` copies are ALREADY
correct from 2a — **this slice needs NO protocol change** (verify the diff stays empty).

## Design decisions (DECIDED — implement exactly)

### 1. Gateway: `deliverReply` gains `allowRetry` and a richer result

Replace `DeliveryOutcome` with:
```ts
export type DeliveryResult =
  | { kind: 'delivered' }                       // posted inline, or file-forwarded
  | { kind: 'retry'; feedback: string }         // too big AND retries remain — NOT posted
  | { kind: 'gave_up'; code: DeliveryClass };    // unreachable/unknown, or file-forward failed
```
New signature: `private async deliverReply(text, placeholder, item, session, allowRetry:
boolean): Promise<DeliveryResult>`. Logic (extends Phase-1; keep transient/unreachable
handling identical):
- `placeholder === null` → `{ kind:'gave_up', code:'unreachable' }`.
- **`tooBig = Buffer.byteLength(text,'utf-8') > SLACK_INLINE_LIMIT`.**
- If NOT tooBig: `updatePlaceholder(text)`.
  - success → `{ kind:'delivered' }`.
  - throw → `classifyDeliveryError`:
    - `transient` → retry inline ONCE; success → delivered; retry throws → re-classify: if
      `content_rejected` set `tooBig=true` (fall through); else `{ kind:'gave_up', code }`.
    - `content_rejected` → set `tooBig=true` (fall through to the tooBig branch).
    - `unreachable`/`unknown` → `{ kind:'gave_up', code }`.
- If `tooBig`:
  - **`allowRetry` → `{ kind:'retry', feedback: buildReplyFeedback(byteLen) }` — post NOTHING.**
  - else → file-forward terminal (preview `updatePlaceholder` + `uploadFile('response.md')`,
    same as Phase 1, incl. the upload transient-retry-once): success → `{ kind:'delivered' }`;
    give-up → `{ kind:'gave_up', code }`.
- `buildReplyFeedback(byteLen)` (exported, unit-tested) returns a token-free instruction,
  e.g.: `Your last reply was ${byteLen} bytes; Slack shows messages up to ~40000 and posts
  longer ones as a file attachment instead of inline. Rewrite it to fit a chat message —
  lead with the answer and move detail into a short summary.` Never include reply content.

### 2. Gateway: drain-loop `post_reply` handler — cap + `_revising` + retry signal

Add `POST_REPLY_MAX_RETRIES = 2` (module const). In `driveToThread`, declare
`let postReplyAttempts = 0;` BEFORE the `while(true)` loop (per-turn). Replace the
`post_reply` handler:
```ts
} else if (event.type === 'post_reply') {
  postReplyAttempts++;
  const finalText = session.pendingApproval?.kind === 'build_spec'
    ? formatBuildSpecApprovalPrompt(session.pendingApproval.prompt, event.text)
    : event.text;
  const allowRetry = postReplyAttempts <= POST_REPLY_MAX_RETRIES; // attempts 1,2 may retry; 3rd is terminal
  const result = await this.deliverReply(finalText, placeholder, item, session, allowRetry);
  if (result.kind === 'retry') {
    await tryUpdate('_revising for length…_');
    resume = { ok: false, retry: true, reason: result.feedback };
  } else {
    if (result.kind === 'gave_up') console.error(`[session] reply delivery gave up ${session.key}: ${result.code}`);
    resume = { ok: result.kind === 'delivered' };
  }
}
```
The cap GUARANTEES termination: on attempt 3 `allowRetry=false`, so a still-too-big reply
is file-forwarded and `retry` is never set — the runner loop then ends. (`resume` type
already includes `PostReplyOutcome` with optional `retry`/`reason`.)

### 3. Runner: extract `runQuery`, then loop with **hang-avoidance**

- **Extract** the sdkQuery-build + `for await` stream loop (~:982-1138) into a helper
  `runQuery(prompt, sessionId, id, deps, turnStartMs, now)` returning
  `{ resultText, turnError, turnErrorClass, sessionId, usageMsg }` and emitting
  status/heartbeat/file exactly as today (heartbeat throttle state stays local to
  `runQuery`). The `sdkQuery` options are unchanged except the system prompt gains the
  nudge (decision 4); `options.resume = sessionId`.
- `processTurn` runs `runQuery(text, currentSessionId, …)` once, emits its `usageMsg`,
  handles `turnError`/no-result exactly as today. On a reply, `emitNewFiles` once, then:
  ```ts
  let replyText = qr.resultText;
  while (true) {
    const outcome = await deps.postReply({ id, text: replyText });
    if (outcome.ok || outcome.retry !== true) break;      // delivered or terminal
    // Gateway invited a shorter reply. Re-query with its feedback as the prompt.
    const rq = await runQuery(outcome.reason ?? DEFAULT_SHORTEN_PROMPT, currentSessionId, id, deps, turnStartMs, now);
    currentSessionId = rq.sessionId ?? currentSessionId;
    if (rq.usageMsg !== null) emit(rq.usageMsg);
    // HANG-AVOIDANCE: only adopt a good re-query result; otherwise re-send the SAME text.
    // Either way the loop MUST send another request_post_reply so the gateway can terminate
    // (its cap file-forwards on the final attempt). Never break here without delivering.
    if (rq.turnError === null && rq.resultText !== null) replyText = rq.resultText;
  }
  ```
  `DEFAULT_SHORTEN_PROMPT` is a const fallback (used only if the gateway somehow omitted a
  reason). Do NOT re-scan files on re-queries (reply-shortening writes none).
- Keep `currentSessionId` returned at the end unchanged.

### 4. Runner: qualitative reply-conciseness system-prompt nudge (folds in stopgap caa00f)

Add `REPLY_SYSTEM_PROMPT_ADDITION` (a const, next to the other `*_SYSTEM_PROMPT_ADDITION`s)
with qualitative guidance only — NOT a hardcoded char budget, e.g.: `When you reply in
Slack, lead with the answer and keep it concise — Slack is a chat surface. If a full
answer would be very long, give a short summary and offer detail or attach it as a file
rather than pasting it all inline.` Append it to the `systemPrompt.append` chain used in
`runQuery`'s `sdkQuery` options.

### 5. `src/runner/docker.ts` — make the `break` conditional

In the `request_post_reply` branch, after writing `result` to stdin, replace the
unconditional `break` with:
```ts
if (result.retry === true) {
  idleDeadline = self.now() + turnTimeoutMs; // the re-query is fresh gateway-invited work
  // do NOT break — keep reading the re-query's events and the next request_post_reply
} else {
  break; // delivered or terminal — the turn ends
}
```
(The malformed-`text` fallback branch keeps its unconditional `break`.)

## Acceptance criteria

1. `npm run gate` passes (both packages, boundaries clean). `protocol.ts` copies untouched
   & byte-identical.
2. `buildReplyFeedback` returns a token-free, content-free instruction containing the byte
   count; unit-tested.
3. `deliverReply(..., allowRetry)`:
   - not-too-big happy → `delivered` (one update, no upload);
   - too-big + `allowRetry=true` → `retry` with feedback, **nothing posted** (no update, no
     upload);
   - too-big + `allowRetry=false` → file-forward `delivered` (preview + `response.md`);
   - inline `msg_too_long` + `allowRetry=true` → `retry`; + `allowRetry=false` → file;
   - `is_archived` → `gave_up`; transient → retried once. Unit-tested via `FakeSlackClient`.
4. Gateway drain loop: a too-big reply yields `retry:true` for attempts 1–2 (with a
   `_revising for length…_` status posted) and a terminal file-forward on attempt 3
   (`retry` unset). Test drives ≥3 `post_reply` events in one turn and asserts the
   sequence + that `response.md` is uploaded exactly once at the cap.
5. Runner re-query loop (via `FakeAgentSdk` multi-turn + a `FakeSlackClient`-style postReply
   seam): a `retry:true` result triggers a second `sdkQuery` whose `prompt` is the
   gateway's `reason`, and the shorter reply is re-sent; a `retry:true` followed by a
   re-query error still sends another `request_post_reply` (hang-avoidance — no infinite
   wait, delivery still terminates).
6. The runner emits the re-query's `usage`; the initial-turn behavior (single query, no
   retry) is unchanged for the common case (existing tests pass).

## Hard constraints (do NOT violate)

- Gate passes; paste the tail. No protocol change (both copies stay byte-identical).
- No `any`, no `@ts-ignore`; NodeNext ESM. Inject deps; offline tests only.
- **Never log reply/message content** — session key + `DeliveryClass`/byte-count only (the
  byte count is a size, not content).
- Gateway never imports the SDK/`runner/`; `@slack/bolt` only in `index.ts`; DockerRunner
  never posts to Slack.
- **No infinite loops / hangs:** every `retry:true` from the gateway MUST be followed by
  another `request_post_reply` from the runner, and the gateway's cap MUST return a
  non-retry result by attempt `POST_REPLY_MAX_RETRIES + 1`. Prove both with tests.
- Do NOT commit. Do NOT touch this spec file.

## Out of scope

- Any protocol/`post_reply_result` shape change (done in 2a).
- Splitting a reply into multiple Slack messages; per-message read receipts.
- Re-scanning workspace files on a re-query.

## When done — report precisely (REAL output)

- File-by-file summary (one line each).
- Tail of `npm run gate` + test count + `diff src/runner/protocol.ts
  runner/src/protocol.ts` (empty).
- How you proved no-hang (the test that exercises retry→re-query-error→still-delivers).
- Any deviation from this spec and why.
- Anything a unit test can't catch that you verified another way.
