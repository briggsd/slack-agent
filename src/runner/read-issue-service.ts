/**
 * ReadIssueService interface — the gateway-side seam for reading a repository issue
 * on behalf of the agent (the credential never enters the agent env).
 *
 * The interface lives in src/runner/ so docker.ts can import it without a circular dep.
 * The real implementation (RealReadIssueService) lives in src/oneshot/.
 */

import type { GitHost } from '../broker/types.js';

export interface ReadIssueServiceRequest {
  host: GitHost;
  repo: string;
  number: number;
}

export interface IssueComment {
  author: string;  // commenter login, '' if absent
  body: string;    // capped at READ_ISSUE_BODY_MAX
}

/** An inline (per-file, per-line) PR review comment. Empty on a plain issue. */
export interface ReviewComment {
  author: string;  // reviewer login, '' if absent
  body: string;    // capped at READ_ISSUE_BODY_MAX
  path: string;    // the file the comment is on, '' if absent
  line: number;    // 0 when GitHub's line is null (outdated comment)
}

/** A PR review verdict (the summary a reviewer leaves). Empty on a plain issue. */
export interface Review {
  author: string;  // reviewer login, '' if absent
  body: string;    // capped at READ_ISSUE_BODY_MAX; often '' for an APPROVED review
  state: string;   // coerced string, not narrowed — GitHub can add states
}

export interface IssueData {
  title: string;
  body: string;
  state: 'open' | 'closed';
  author: string;
  isPullRequest: boolean;
  comments: IssueComment[];
  reviewComments: ReviewComment[];
  reviews: Review[];
}

export type ReadIssueOutcome =
  | { ok: true; issue: IssueData }
  | { ok: false; reason: string };

export interface ReadIssueService {
  readIssue(req: ReadIssueServiceRequest): Promise<ReadIssueOutcome>;
}
