/**
 * RealReadIssueService — the real ReadIssueService implementation.
 *
 * Mints a READ lease per request, hits the host's issue API, caps the body,
 * then revokes the lease in a finally. The credential never enters the agent env.
 * Never throws — outcomes are returned as data.
 */

import type {
  ReadIssueOutcome,
  ReadIssueService,
  ReadIssueServiceRequest,
} from '../runner/read-issue-service.js';
import type { CredentialBroker, CredentialLease } from '../broker/types.js';
import type { FetchFn } from './git-host.js';
import { providerFor } from './git-host.js';
import { isSafeRepoSlug } from './parse.js';

/** Maximum issue body length returned to the agent (untrusted external text). */
export const READ_ISSUE_BODY_MAX = 16_384;

/**
 * Maximum number of comments returned per issue read. We keep the NEWEST ones:
 * GitHub returns comments oldest-first, and the most recent comment is the one
 * the agent most needs (e.g. the CI review-factory's summary is posted last), so
 * within the fetched page we drop the oldest entries, not the newest.
 *
 * Caveat (bounded): getIssueComments fetches a single per_page=100 page, so on a
 * thread with MORE than 100 comments that page holds the oldest 100 and the truly
 * newest comment is not fetched at all. That edge (>100 comments on one issue/PR)
 * is out of scope for this slice; last-page Link pagination is tracked as a
 * follow-up. Realistic bot-read threads are far under 100.
 */
export const READ_ISSUE_COMMENTS_MAX = 30;

function isSafeOwnerRepoSlug(repo: string): boolean {
  return repo.split('/').length === 2 && isSafeRepoSlug(repo);
}

function safeReasonFrom(err: unknown): string {
  if (err instanceof Error) {
    // Trim to a short, token-free reason. Never embed the full error chain.
    return err.message.slice(0, 200);
  }
  return 'unknown error';
}

/** Cap untrusted external text at READ_ISSUE_BODY_MAX. */
function capBody(body: string): string {
  return body.length > READ_ISSUE_BODY_MAX ? body.slice(0, READ_ISSUE_BODY_MAX) : body;
}

export class RealReadIssueService implements ReadIssueService {
  constructor(
    private readonly broker: CredentialBroker,
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  async readIssue(req: ReadIssueServiceRequest): Promise<ReadIssueOutcome> {
    if (!isSafeOwnerRepoSlug(req.repo) || !Number.isInteger(req.number) || req.number <= 0) {
      return { ok: false, reason: 'invalid repo or issue number' };
    }

    let lease: CredentialLease;
    try {
      lease = await this.broker.lease({
        host: req.host,
        repo: req.repo,
        taskId: `read-issue:${req.repo}#${req.number}`,
      });
    } catch {
      return { ok: false, reason: 'credential lease failed' };
    }

    try {
      const provider = providerFor(lease.host);
      // The issue and its comments are independent reads under the same lease —
      // fetch them concurrently so the gateway-serviced tool blocks the agent
      // turn for one round-trip, not two. A failure in either rejects the
      // Promise.all and falls into the catch below (comments errors fail the read
      // rather than silently dropping review feedback).
      const [raw, rawComments] = await Promise.all([
        provider.getIssue({
          repo: req.repo,
          number: req.number,
          token: lease.token,
          fetchFn: this.fetchFn,
        }),
        provider.getIssueComments({
          repo: req.repo,
          number: req.number,
          token: lease.token,
          fetchFn: this.fetchFn,
        }),
      ]);

      // The PR-only review endpoints 404 on a plain issue, and this service is deliberately
      // fail-closed (a sub-fetch rejection fails the whole read). So we only fire them when
      // getIssue's `pull_request` discriminator says this number IS a PR — costing one extra
      // round trip for PRs only, and zero extra HTTP calls on the plain-issue path.
      let rawReviewComments: Array<{ author: string; body: string; path: string; line: number }> = [];
      let rawReviews: Array<{ author: string; body: string; state: string }> = [];
      if (raw.isPullRequest) {
        [rawReviewComments, rawReviews] = await Promise.all([
          provider.getPullReviewComments({
            repo: req.repo,
            number: req.number,
            token: lease.token,
            fetchFn: this.fetchFn,
          }),
          provider.getPullReviews({
            repo: req.repo,
            number: req.number,
            token: lease.token,
            fetchFn: this.fetchFn,
          }),
        ]);
      }

      const body = capBody(raw.body);
      // Keep the newest READ_ISSUE_COMMENTS_MAX of the fetched page (GitHub returns
      // oldest-first). See READ_ISSUE_COMMENTS_MAX for the >100-comment caveat.
      const comments = rawComments.slice(-READ_ISSUE_COMMENTS_MAX).map((c) => ({
        author: c.author,
        body: capBody(c.body),
      }));
      const reviewComments = rawReviewComments.slice(-READ_ISSUE_COMMENTS_MAX).map((c) => ({
        author: c.author,
        body: capBody(c.body),
        path: c.path,
        line: c.line,
      }));
      // GitHub wraps each batch of inline comments in an empty COMMENTED review; it carries no
      // information of its own (its content IS the inline comments), so drop it as noise. An
      // empty-bodied APPROVED/CHANGES_REQUESTED review is kept — there the state IS the
      // information.
      const reviews = rawReviews
        .filter((r) => !(r.body === '' && r.state === 'COMMENTED'))
        .slice(-READ_ISSUE_COMMENTS_MAX)
        .map((r) => ({
          author: r.author,
          body: capBody(r.body),
          state: r.state,
        }));

      return { ok: true, issue: { ...raw, body, comments, reviewComments, reviews } };
    } catch (err) {
      return { ok: false, reason: safeReasonFrom(err) };
    } finally {
      await lease.revoke();
    }
  }
}
