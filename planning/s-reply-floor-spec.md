# Task: reply delivery floor — 3-bucket classification so a reply is never silently dropped or dead-ended (0019 Phase 1)

You are implementing one slice in `/Users/jedanner/workspace/slack-agent`
(this worktree is `../sa-wt-sonnet-reply-floor`, branch `sonnet/reply-floor`).
TypeScript, Node 20+, ESM, vitest, strict tsc. **Read the root `CLAUDE.md` first**
(gate, invariants, conventions), then the context below.

## Context — read before writing code

This is **Phase 1 of design 0019** (reply-path inversion). Phase 1 does NOT touch the
protocol, the runner, or the turn model — it hardens the gateway's reply-delivery
*floor* so a reply is never silently dropped (today) or dead-ended with "try a narrower
question" (#90). The full inversion (a `request_post_reply` serviced tool + the agent
re-query loop) is Phase 2 and is explicitly OUT OF SCOPE here.

The whole change lives in the gateway drain loop. Files:

- `src/sessions/manager.ts` — `driveToThread` (starts line ~779). Today the final reply
  is handled inline at the `event.type === 'text'` branch (~847-852):
  ```ts
  } else if (event.type === 'text') {
    if (session.pendingApproval?.kind === 'build_spec') {
      await tryUpdateOrFile(formatBuildSpecApprovalPrompt(session.pendingApproval.prompt, event.text), 'response.md');
    } else {
      await tryUpdateOrFile(event.text, 'response.md');
    }
  }
  ```
  `tryUpdateOrFile` (~794-817) posts inline if `text.length <= SLACK_INLINE_LIMIT`
  (30000), else posts a 2000-char preview + uploads the full text as a file. It already
  catches *upload* errors (logs, swallows) but does NOT classify *update* failures —
  those propagate to the outer catch (~1320) which shows #90's dead-end message via
  `isSlackMsgTooLong` (~152-161, reads `err.data.error === 'msg_too_long'` on the error
  and its `.cause`).
- `src/slack/responder.ts` — `updatePlaceholder` (bounds text to `SLACK_TEXT_LIMIT`
  =39000 via `boundSlackText`), `SLACK_INLINE_LIMIT`=30000, `PREVIEW_LEN`=2000,
  `SlackClientLike` (`postMessage`/`update`/`uploadFile`).
- `src/slack/fake-slack-client.ts` — `FakeSlackClient`. Records calls; only `uploadFile`
  can currently be scripted to reject (`uploadError`). You will extend it so `update()`
  can be scripted to reject (see Acceptance #5).

Motivating bug: the live bot showed #90's "response was too long — try a narrower
question" dead-end. In theory it shouldn't (both post paths bound/ file-forward), so a
post path is throwing `msg_too_long` to the outer catch. This slice makes the reply path
own delivery end-to-end with a classified floor, so it never dead-ends and never reaches
the outer catch. (You do not need to find the exact original leak — routing all reply
delivery through the classified floor subsumes it. If you *do* spot the bypass while
working, note it in your report.)

## CRITICAL — do not stop after exploration

Do NOT pause or yield until the slice is fully implemented AND `npm run gate` passes.
Make every edit, add/extend tests, run the gate, fix failures, then stop.

## Design decisions (DECIDED — implement exactly; do not re-litigate or expand)

### 1. A `classifyDeliveryError` helper (pure, exported, unit-tested)

Add to `src/sessions/manager.ts` (next to `isSlackMsgTooLong`, which reads the same
`err.data.error`). Read the Slack error code from BOTH `err` and `err.cause`
(mirror `isSlackMsgTooLong`'s loop). Signature:

```ts
export type DeliveryClass = 'transient' | 'content_rejected' | 'unreachable' | 'unknown';
export function classifyDeliveryError(err: unknown): DeliveryClass;
```

Classification (by `data.error` code):
- **`transient`**: `rate_limited`, `service_unavailable`, `internal_error`, `fatal_error`.
- **`content_rejected`**: `msg_too_long`, `msg_blocks_too_long`, `invalid_blocks`.
- **`unreachable`**: `channel_not_found`, `not_in_channel`, `is_archived`,
  `account_inactive`, `restricted_action`.
- **`unknown`**: anything else (including a non-Slack error with no `data.error`).

Keep `isSlackMsgTooLong` and its existing tests as-is (still a valid util); this slice
just stops the outer catch from depending on it (decision 3).

### 2. A `deliverReply` method with the 3-bucket floor

Replace the inline `tryUpdateOrFile` reply logic with a private method on
`SessionManager`. It NEVER throws (all failures handled internally) and returns a small
outcome for logging/audit:

```ts
type DeliveryOutcome = { ok: true } | { ok: false; code: DeliveryClass };
private async deliverReply(
  text: string, placeholder: Placeholder | null, item: QueueItem, session: Session,
): Promise<DeliveryOutcome>
```

Behavior (the floor):
- `placeholder === null` → `{ ok: false, code: 'unreachable' }` (nowhere to post); no throw.
- **Inline path** (`text.length <= SLACK_INLINE_LIMIT`): `updatePlaceholder(text)`.
  - success → `{ ok: true }`.
  - throws → `classifyDeliveryError`:
    - `transient` → retry the SAME `updatePlaceholder` ONCE (no timer/backoff — the Slack
      web client already backs off rate limits internally; this is a thin extra attempt).
      success → `{ ok: true }`; still throws → log + `{ ok: false, code: 'transient' }`.
    - `content_rejected` → fall through to the **file path** below.
    - `unreachable` / `unknown` → log the code + `{ ok: false, code }`. Do NOT retry.
- **File path** (`text.length > SLACK_INLINE_LIMIT`, or a `content_rejected` fallthrough):
  post the preview (`text.slice(0, PREVIEW_LEN)` + the existing "full text attached"
  note) via `updatePlaceholder`, then `uploadFile(filename='response.md', data=Buffer)`.
  - upload success → `{ ok: true }`.
  - upload throws → `classifyDeliveryError`: `transient` → retry upload ONCE; else log +
    `{ ok: false, code }`. (A `content_rejected` on a file is not expected; treat as give-up.)
  - Keep the existing preview-post best-effort (if the preview update itself throws,
    classify + give up; do not crash).

Preserve the existing user-facing preview text and the `response.md` filename exactly.
Never log message/reply content — log only the session key + the `DeliveryClass` code
(follow `gatewayErrorMeta`/the redaction discipline already in this file).

### 3. Route the reply through `deliverReply`; retire #90's dead-end message

- In `driveToThread`, the `event.type === 'text'` branch now computes the final text
  (keep the `formatBuildSpecApprovalPrompt` wrapping when `session.pendingApproval?.kind
  === 'build_spec'`, exactly as today) and calls `await this.deliverReply(finalText,
  placeholder, item, session)`. Log a give-up outcome (`!ok`) with its code; a give-up is
  not an error to the user (the floor already did its best), so do NOT post an extra error
  line for it.
- In the outer catch (~1320-1332), REMOVE the `isSlackMsgTooLong` special-case so it no
  longer produces #90's "try a narrower question" message. The catch now always uses the
  generic `:x: Unexpected error: …` branch. Rationale: delivery is now fully owned by
  `deliverReply` (which never throws), so a `msg_too_long` can no longer reach this catch
  from the reply path; the catch is for genuine *turn* errors only.

### 4. `tryUpdateOrFile` disposition

`deliverReply` supersedes `tryUpdateOrFile` for the reply path. Remove `tryUpdateOrFile`
if the reply branch was its only caller (grep first). Keep `tryUpdate` (used by status /
approval / abandoned branches) untouched. Do not change the `file` event handler.

## Acceptance criteria

1. `npm run gate` passes (all existing tests keep passing + new ones). Boundaries clean.
   No protocol/runner/`docker.ts`/`types.ts` changes (this is gateway-only). Both
   `protocol.ts` copies remain byte-identical (you shouldn't touch them —
   `diff src/runner/protocol.ts runner/src/protocol.ts` empty).
2. `classifyDeliveryError` maps each listed code to the right bucket and defaults unknown
   codes (and non-Slack errors) to `'unknown'`. Unit-tested directly, including reading
   the code off `err.cause`.
3. `deliverReply` behavior, unit-tested via `SessionManager` + `FakeSlackClient`:
   - happy inline (≤30k) → one `update`, no upload;
   - large reply (>30k) → preview `update` + `response.md` upload;
   - inline `update` throws `msg_too_long` (content_rejected) → falls through to preview +
     file upload (content delivered, no throw, no dead-end message);
   - `update` throws `rate_limited` (transient) → retried once, succeeds → delivered;
   - `update` throws `is_archived` (unreachable) → gives up, logs code, no throw, no upload;
   - upload throws → handled per bucket (transient retried once; else give up), never throws.
4. The outer catch no longer emits #90's "try a narrower question" text for any input
   (assert the message string is gone / a `msg_too_long`-shaped *turn* error now yields the
   generic unexpected-error message). Keep `isSlackMsgTooLong`'s own unit tests passing.
5. Extend `FakeSlackClient` so `update()` can be scripted to reject — enough to drive the
   above: support a *sequence* of update outcomes (e.g. `updateErrors: Array<Error|null>`
   consumed per call, or an equivalent "throw once then succeed" mechanism) so the
   transient-retry case is testable. Keep the existing `uploadError` behavior; add an
   analogous per-call option if needed for the upload-retry test. Mirror the existing
   field style; no `any`.

## Hard constraints (do NOT violate)

- Gate must pass; paste the tail of its output when done.
- No `any`, no `@ts-ignore`; NodeNext ESM (`.js` specifiers); inject deps (tests use
  `FakeSlackClient`, no real Slack/network).
- **Never log reply/message content** — session key + `DeliveryClass` code only.
- `@slack/bolt` stays out of these files (it's only in `src/index.ts`); the gateway does
  not import the runner package or the Agent SDK.
- Do NOT commit. Do NOT touch this spec file. Leave the tree for review.

## Out of scope (do NOT build — these are 0019 Phase 2 / stopgap)

- The `request_post_reply` / `post_reply_result` protocol pair, any `runner/` or
  `docker.ts` / `src/runner/types.ts` change, the runner re-query loop — **all Phase 2.**
- The qualitative system-prompt "keep replies concise" nudge — that's the separate stopgap.
- Exponential backoff / timers for the transient bucket — a single retry is the whole
  Phase-1 transient story.
- Splitting a reply into multiple Slack messages.

## When done — report precisely (with REAL command output)

- What changed, file by file (one line each).
- The tail of `npm run gate` (real, not paraphrased) with the test count.
- Whether you found the original `msg_too_long` bypass path (if so, where).
- Any deviation from this spec and why.
- Anything a unit test can't catch that you verified another way.
