# Task: extend `read_issue` to return PR review threads (inline review comments + review summaries)

You are implementing one slice in `/Users/jedanner/workspace/sa-wt-sonnet-pr-review-threads`
(a git worktree of slack-agent — TypeScript, Node 20+, ESM, vitest, strict tsc). **Read the root
`CLAUDE.md` first** (gate, invariants, conventions), then `docs/toolshed.md` (the gateway-serviced
tool pattern), then the context below. You are on branch `sonnet/pr-review-threads`.

## Context — read before writing code

This closes part (2) of tracker item `0c62a5`. Part (1) shipped in PR #92: `read_issue` already
returns up to 30 **general** comments (`issues/{n}/comments`), which covers the CI review-factory's
PR summary comment. What's still missing is the **inline review threads** — the per-file, per-line
comments a reviewer leaves on a PR (`pulls/{n}/comments`) and the review verdicts that wrap them
(`pulls/{n}/reviews`).

The motivating bug, observed live: the bot opened a PR autonomously, was asked to address the
code-reviewer's comments, and correctly reported it *couldn't* — it can post a comment, edit the PR,
and read issues, but it cannot read a PR's review threads. So the agent can **ship** a PR but can't
**iterate on review feedback**. The ship → read-review → fix → push loop is broken without a human
relaying comments. This slice closes it.

`read_issue` is a **gateway-serviced tool**: the agent's tool call emits a protocol line, the gateway
mints a credential lease, calls the GitHub API, and returns the data. The token never enters the
container. Everything returned is untrusted data — cap it, coerce it, never execute it.

### The five places a serviced tool lives (`docs/toolshed.md:60-68`) — all five are in play

| # | Layer | File |
|---|---|---|
| 1 | Tool surface | `runner/src/main.ts` — zod schema, `tool()` def, outcome→text render |
| 2 | Coordinator | `runner/src/read-issue.ts` — composes `RequestCoordinator` |
| 3 | Protocol | `src/runner/protocol.ts` **≡** `runner/src/protocol.ts` + inbound parse in `runner/src/approval.ts` |
| 4 | Gateway dispatch | `src/runner/docker.ts` — a `serviceDispatch` entry |
| 5 | Gateway service | `src/runner/read-issue-service.ts` (interface) + `src/oneshot/read-issue-service.ts` (`Real*` impl) |

## CRITICAL — do not stop after exploration

Do NOT pause, summarize, or yield until the task is fully implemented AND `npm run gate` passes.
Make every edit, add tests, run the gate, fix failures, then stop. Yielding after only exploring
(zero file changes) is a failure — implement end to end in this run.

## CRITICAL — the design decision, already made. Do not re-litigate it.

**`GET /repos/{o}/{r}/pulls/{n}/comments` 404s when `{n}` is a plain issue, not a PR.** The service
today is deliberately **fail-closed**: any sub-fetch rejection fails the *whole* read
(`src/oneshot/read-issue-service.ts:77-90` — *"comments errors fail the read rather than silently
dropping review feedback"*). So firing the PR endpoints unconditionally in the existing `Promise.all`
would **break `read_issue` for every non-PR issue**. Do not do that. Do not "fix" it by swallowing
404s either — that would conflate "not a PR" with a real API failure and erode the fail-closed
stance.

**The decided approach — key off the real signal.** GitHub's `issues/{n}` response includes a
`pull_request` object **iff** the number is a PR. So:

1. Fetch `getIssue` + `getIssueComments` in parallel, exactly as today (one round trip).
2. `getIssue` now also reports `isPullRequest: boolean`, derived from whether the raw payload has a
   `pull_request` key.
3. **Only if `isPullRequest`**, do a second parallel fetch of `getPullReviewComments` +
   `getPullReviews` — under the **same lease**, still revoked once in the `finally`.
4. For a plain issue, `reviewComments` and `reviews` come back as empty arrays and **zero** extra
   HTTP calls are made.

This costs one extra round trip for PRs only, preserves fail-closed semantics (a 404 on `pulls/…`
when we *know* it's a PR is a genuine error and should fail the read), and adds no HTTP cost to the
plain-issue path.

## CRITICAL — ground the API, don't recall it

These are the GitHub REST fields this slice depends on. Code **defensively** against them — coerce
every field the way `GithubProvider` already does (missing string → `''`, non-array → `[]`); never
assume a field is present.

- `GET /repos/{o}/{r}/issues/{n}` → PR discriminator is the presence of a **`pull_request`** object.
- `GET /repos/{o}/{r}/pulls/{n}/comments?per_page=100` → inline review comments. Fields used:
  `user.login`, `body`, `path` (the file), `line` (**nullable** — null on outdated comments whose
  hunk no longer exists).
- `GET /repos/{o}/{r}/pulls/{n}/reviews?per_page=100` → review summaries. Fields used: `user.login`,
  `body` (often empty for an APPROVED review — that's normal), `state` (`APPROVED` /
  `CHANGES_REQUESTED` / `COMMENTED` / `DISMISSED` / `PENDING`).

If the real API differs from the above, follow the real API and say so in your report.

## The shape

Add three fields to the issue payload. All three are **required** (not optional) — a plain issue gets
`isPullRequest: false` and two empty arrays. Required-not-optional is deliberate: it makes every
re-declaration site a compile error until you update it, which is the forcing function that keeps the
five copies in sync.

```ts
issue?: {
  title: string;
  body: string;
  state: 'open' | 'closed';
  author: string;
  isPullRequest: boolean;
  comments: { author: string; body: string }[];
  reviewComments: { author: string; body: string; path: string; line: number }[];
  reviews: { author: string; body: string; state: string }[];
};
```

- `line: number` — a plain number, **not** nullable. GitHub's `null` (outdated comment) coerces to
  `0`, matching the codebase's existing defensive style (`author: ''` when absent). The renderer
  omits the line suffix when it's `0`.
- `state: string` on a review — a plain coerced string, not a union. Do not narrow it; GitHub can add
  states and an unknown one must not fail the parse.
- Do **not** include `diff_hunk` on inline comments. It's large, and the agent can read the file
  itself. `path` + `line` is enough to act on.

**This shape is re-declared in five places and they must all agree.** Both `protocol.ts` copies
(line ~199), `src/runner/read-issue-service.ts:17-28` (`IssueData` / `IssueComment`),
`runner/src/read-issue.ts:14` (`ReadIssueOutcome`), and the default in
`src/runner/fake-read-issue-service.ts:16-23`.

## The three landmines — read these before you touch a file

1. **`runner/src/approval.ts:374-417` is the highest-risk site in this change.** The inbound parse
   builds `issueTyped` by **explicit field enumeration** from `Record<string, unknown>` casts — *not*
   a spread. A new protocol field that you add everywhere else but forget here is **silently dropped
   at runtime with no type error**: the tool would render empty sections and the gate would stay
   green. You must add `isPullRequest`, `reviewComments`, and `reviews` to that enumeration with the
   same defensive coercion the existing `comments` mapping uses (`Array.isArray` guard → `[]`;
   per-field `typeof === 'string' ? x : ''`). **Add a test that would catch this exact omission** —
   a `parseInbound` test asserting a `read_issue_result` line carrying review threads round-trips
   with them intact.

2. **`test/read-issue-service.test.ts` — every `fakeFetch` stub discriminates on
   `String(url).includes('/comments')`, which will now ALSO match `pulls/{n}/comments`.** That
   predicate is a pre-existing landmine and it silently returns issue-comment payloads for the new
   calls. **Fix the discriminator first**, in every existing stub, before adding cases — match on
   `/issues/` vs `/pulls/` and on `/reviews` explicitly.

3. **`test/docker-read-issue.test.ts:131` `toEqual`-asserts the whole `read_issue_result` JSON.** It
   *will* fail once the shape grows — that's by design (it's the wiring proof). Update the fixture;
   don't weaken the assertion to `toMatchObject`.

## What to change, file by file

**Protocol (both copies, byte-identical — `diff` them when done; the boundaries gate does NOT catch
drift):**
- `src/runner/protocol.ts` ≡ `runner/src/protocol.ts` — widen the `issue` shape on
  `ReadIssueResultMessage` (~line 199). Update the doc comment above it to mention review threads.

**Gateway service:**
- `src/oneshot/git-host.ts` — `GitHostProvider` interface (~:79-92): `getIssue` gains
  `isPullRequest: boolean` in its return; add `getPullReviewComments` and `getPullReviews` with the
  same `{ repo, number, token, fetchFn }` request shape. Implement both on `GithubProvider` (mirror
  `getIssueComments` at `:325-355` exactly — same headers, same `safeReason(res)` non-ok throw, same
  non-array throw, same null-safe field mapping). `providerFor`'s GitLab branch throws before any new
  method is reached, so GitLab costs nothing.
- `src/runner/read-issue-service.ts` — widen `IssueData`; add `ReviewComment` / `Review` interfaces
  beside `IssueComment`.
- `src/oneshot/read-issue-service.ts` — the conditional second fetch (see the design decision above).
  Reuse the existing `READ_ISSUE_BODY_MAX` (16_384) to cap every body, and the existing
  `READ_ISSUE_COMMENTS_MAX` (30) — via the same `slice(-N)` newest-kept idiom — for each of the three
  lists. Do not add new cap constants.
  - **One filter**: drop reviews whose `body` is empty **and** whose `state` is `COMMENTED`. GitHub
    creates an empty `COMMENTED` review wrapper around each batch of inline comments; it carries no
    information (its content *is* the inline comments) and would be pure noise to the model. Keep
    empty-bodied `APPROVED` / `CHANGES_REQUESTED` reviews — there the state *is* the information.
- `src/runner/fake-read-issue-service.ts` — update the default issue (~:14-23) with the three new
  fields.

**Gateway dispatch:**
- `src/runner/docker.ts` — **no edit expected.** Its `toResult` passes `outcome.issue` through
  structurally. If `tsc` complains here, the shapes have drifted — fix the drift, not this line.

**Runner:**
- `runner/src/read-issue.ts:14` — widen `ReadIssueOutcome`'s issue shape to match.
- `runner/src/approval.ts:374-417` — landmine #1 above.
- `runner/src/main.ts`:
  - `runReadIssue` (`:491-523`) — the render. Follow the existing `--- COMMENTS (n) ---` +
    `[i] author:` precedent. Header becomes `PR #42` when `isPullRequest`, else `ISSUE #42` as today.
    **Emit the two new sections ONLY when `isPullRequest` is true** — on a plain issue the output
    must stay byte-identical to today's (an always-present `--- REVIEWS (0) ---` on every issue is
    noise). Suggested:
    ```
    --- REVIEWS (n) ---

    [1] alice (CHANGES_REQUESTED):
    <body>

    --- INLINE REVIEW COMMENTS (n) ---

    [1] alice — src/foo.ts:42:
    <body>
    ```
    Omit the `:42` when `line` is `0`. Say `No reviews.` / `No inline review comments.` when a
    section is empty (mirroring the existing `No comments.`).
  - The `read_issue` tool description (`:1571-1574`) — mention that on a PR it also returns review
    summaries and inline review comments. It currently hardcodes "30" and "16384"; keep that style.

## Acceptance criteria

1. `npm run gate` passes (all existing tests keep passing, plus new ones), and the test count rises.
2. Reading a **PR** number returns its review summaries and inline review comments (with file path
   and line), in addition to the general comments it already returned.
3. Reading a **plain issue** number makes **zero** calls to any `pulls/…` endpoint, returns
   `isPullRequest: false` with both new arrays empty, and produces **byte-identical** rendered tool
   text to today's.
4. A failure of either PR-endpoint fetch (on a number known to be a PR) fails the whole read with
   `{ ok: false, reason }` — fail-closed, no partial data — and the lease is still revoked.
5. Both `protocol.ts` copies are byte-identical (`diff` them and say so in your report).
6. `runner/src/approval.ts`'s `parseInbound` preserves the new fields, with a test that fails if they
   were dropped from the enumeration (landmine #1).
7. Bodies are capped at `READ_ISSUE_BODY_MAX`; each of the three lists is capped at
   `READ_ISSUE_COMMENTS_MAX`, newest-kept.
8. New tests at each seam, using the **existing** fakes — no new test infra, no network:
   - `test/git-host.test.ts` — the two new provider methods (inline `fetchFn` stub); mirror the
     `getIssueComments` tests at `:202-286`.
   - `test/read-issue-service.test.ts` — PR path (4 fetches), issue path (2 fetches, **assert no
     `pulls/` URL was ever requested**), PR-fetch-fails → whole read fails + lease revoked, the
     empty-`COMMENTED`-review filter, the caps. Uses `FakeBroker` + injected `fetchFn`. **Fix the
     `/comments` discriminator in the existing stubs first** (landmine #2).
   - `test/docker-read-issue.test.ts` — update the strict `toEqual` fixture (landmine #3).
   - `runner/test/read-issue-tool.test.ts` — the rendered text for a PR (both new sections) and the
     unchanged render for a plain issue.
   - A `parseInbound` test per criterion 6.

## Hard constraints (do NOT violate)

- `npm run gate` must pass; **paste the real tail of its output** when done.
- No `any`, no `@ts-ignore`. `NodeNext` ESM (`.js` import specifiers). `strict`,
  `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` are on.
- `protocol.ts` is **two byte-identical copies** — edit both in lockstep.
- Everything from the GitHub API is **untrusted data**: validate/coerce types before use; a malformed
  payload yields a failure result or a coerced default, never a throw that kills the turn.
- **Never log message contents or tokens.** The failure `reason` must stay short and token-free.
- The gateway never runs agent code; the container is the permission boundary.
- Inject external dependencies (`fetchFn`, the broker) — tests stay offline: no Slack, no Docker, no
  network.
- Add no new dependencies.
- **Do NOT commit, and do NOT touch this spec file.** Leave the working tree for review.

## Out of scope (do NOT build)

- **Pagination past one 100-item page** — tracked separately as `7ac06c`. Keep the single
  `per_page=100` page + newest-kept `slice(-30)` idiom for the new lists too, exactly as
  `getIssueComments` does.
- **Threading/replies** — `in_reply_to_id` grouping of inline comments into conversation threads. Flat
  newest-kept list is fine for this slice.
- **A separate `read_pr_comments` tool.** We are extending `read_issue`, not adding a sibling — GitHub
  treats PRs as issues, and one tool with a PR-aware payload is the smaller surface.
- **GitLab.** `providerFor` throws for it today; leave that.
- **Auditing the read.** `read_issue` deliberately opts out (`docker.ts` — *"no toEvent — a read is
  not audited as an action in this slice"*). Keep it that way.

## When done — report precisely (with REAL command output)

- What changed, file by file (one line each).
- The **real** tail of `npm run gate` (pass/fail counts included — not paraphrased).
- Confirmation that the two `protocol.ts` copies `diff` clean.
- Any deviation from this spec and why.
- Anything a unit test can't catch that you verified another way (or couldn't).
