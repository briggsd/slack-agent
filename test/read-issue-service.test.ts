/**
 * Unit tests for RealReadIssueService (src/oneshot/read-issue-service.ts).
 *
 * Uses FakeBroker and an injected fetchFn so no Docker or network is needed.
 */

import { describe, it, expect } from 'vitest';
import { FakeBroker } from '../src/broker/fake.js';
import { RealReadIssueService, READ_ISSUE_BODY_MAX, READ_ISSUE_COMMENTS_MAX } from '../src/oneshot/read-issue-service.js';

function makeResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as unknown as Response;
}

// `/pulls/{n}/comments` (inline review comments) would ALSO match a naive `.includes('/comments')`
// check against `/issues/{n}/comments` (general comments) — landmine #2. Discriminate on
// `/issues/` vs `/pulls/`, and on `/reviews` explicitly, so each stub only answers its own endpoint.
function isIssueComments(url: string): boolean {
  return url.includes('/issues/') && url.includes('/comments');
}
function isPullComments(url: string): boolean {
  return url.includes('/pulls/') && url.includes('/comments');
}
function isPullReviews(url: string): boolean {
  return url.includes('/pulls/') && url.includes('/reviews');
}

describe('RealReadIssueService', () => {
  it('rejects an invalid repo slug before leasing', async () => {
    const broker = new FakeBroker();
    const svc = new RealReadIssueService(broker);

    for (const bad of ['../etc/passwd', 'owner', 'owner/repo/extra', 'owner/re po', '']) {
      const outcome = await svc.readIssue({ host: 'github', repo: bad, number: 1 });
      expect(outcome.ok).toBe(false);
    }

    expect(broker.leases).toHaveLength(0);
  });

  it('rejects an invalid issue number before leasing', async () => {
    const broker = new FakeBroker();
    const svc = new RealReadIssueService(broker);

    const outcome1 = await svc.readIssue({ host: 'github', repo: 'owner/repo', number: 0 });
    expect(outcome1.ok).toBe(false);

    const outcome2 = await svc.readIssue({ host: 'github', repo: 'owner/repo', number: -5 });
    expect(outcome2.ok).toBe(false);

    const outcome3 = await svc.readIssue({ host: 'github', repo: 'owner/repo', number: 1.5 });
    expect(outcome3.ok).toBe(false);

    expect(broker.leases).toHaveLength(0);
  });

  it('happy path (plain issue): leases, fetches issue and comments, revokes, returns issue data with comments', async () => {
    const broker = new FakeBroker('test-gh-token');
    let callCount = 0;
    const fakeFetch = (url: string | URL | Request): Promise<Response> => {
      callCount++;
      const u = String(url);
      if (isIssueComments(u)) {
        return Promise.resolve(makeResponse([
          { body: 'First comment', user: { login: 'commenter1' } },
        ]));
      }
      return Promise.resolve(makeResponse({
        title: 'Bug: NPE in login',
        body: 'Steps to reproduce...',
        state: 'open',
        user: { login: 'reporter' },
      }));
    };

    const svc = new RealReadIssueService(broker, fakeFetch as typeof fetch);

    const outcome = await svc.readIssue({ host: 'github', repo: 'owner/repo', number: 7 });

    expect(outcome).toEqual({
      ok: true,
      issue: {
        title: 'Bug: NPE in login',
        body: 'Steps to reproduce...',
        state: 'open',
        author: 'reporter',
        isPullRequest: false,
        comments: [{ author: 'commenter1', body: 'First comment' }],
        reviewComments: [],
        reviews: [],
      },
    });
    expect(callCount).toBe(2);
    expect(broker.leases).toHaveLength(1);
    expect(broker.leases[0]).toMatchObject({ host: 'github', repo: 'owner/repo' });
    expect(broker.revokes).toHaveLength(1);
  });

  it('happy path (PR): fetches issue, comments, review comments, and reviews (4 calls), returns them all', async () => {
    const broker = new FakeBroker('test-gh-token');
    const fetchCalls: string[] = [];
    const fakeFetch = (url: string | URL | Request): Promise<Response> => {
      const u = String(url);
      fetchCalls.push(u);
      if (isPullReviews(u)) {
        return Promise.resolve(makeResponse([
          { body: 'LGTM', user: { login: 'reviewer1' }, state: 'APPROVED' },
        ]));
      }
      if (isPullComments(u)) {
        return Promise.resolve(makeResponse([
          { body: 'Please fix this', user: { login: 'reviewer2' }, path: 'src/foo.ts', line: 10 },
        ]));
      }
      if (isIssueComments(u)) {
        return Promise.resolve(makeResponse([
          { body: 'General comment', user: { login: 'commenter1' } },
        ]));
      }
      return Promise.resolve(makeResponse({
        title: 'Add feature',
        body: 'PR body',
        state: 'open',
        user: { login: 'author1' },
        pull_request: { url: 'https://api.github.com/repos/owner/repo/pulls/7' },
      }));
    };

    const svc = new RealReadIssueService(broker, fakeFetch as typeof fetch);
    const outcome = await svc.readIssue({ host: 'github', repo: 'owner/repo', number: 7 });

    expect(outcome).toEqual({
      ok: true,
      issue: {
        title: 'Add feature',
        body: 'PR body',
        state: 'open',
        author: 'author1',
        isPullRequest: true,
        comments: [{ author: 'commenter1', body: 'General comment' }],
        reviewComments: [{ author: 'reviewer2', body: 'Please fix this', path: 'src/foo.ts', line: 10 }],
        reviews: [{ author: 'reviewer1', body: 'LGTM', state: 'APPROVED' }],
      },
    });
    expect(fetchCalls).toHaveLength(4);
    expect(broker.revokes).toHaveLength(1);
  });

  it('plain issue makes zero calls to any pulls/ endpoint', async () => {
    const broker = new FakeBroker();
    const fetchCalls: string[] = [];
    const fakeFetch = (url: string | URL | Request): Promise<Response> => {
      const u = String(url);
      fetchCalls.push(u);
      if (isIssueComments(u)) {
        return Promise.resolve(makeResponse([]));
      }
      return Promise.resolve(makeResponse({
        title: 'Plain issue',
        body: 'body',
        state: 'open',
        user: { login: 'reporter' },
      }));
    };

    const svc = new RealReadIssueService(broker, fakeFetch as typeof fetch);
    const outcome = await svc.readIssue({ host: 'github', repo: 'owner/repo', number: 8 });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.issue.isPullRequest).toBe(false);
      expect(outcome.issue.reviewComments).toEqual([]);
      expect(outcome.issue.reviews).toEqual([]);
    }
    expect(fetchCalls).toHaveLength(2);
    expect(fetchCalls.some((u) => u.includes('/pulls/'))).toBe(false);
  });

  it('a failure fetching PR review comments fails the whole read (fail-closed) and still revokes the lease', async () => {
    const broker = new FakeBroker();
    const fakeFetch = (url: string | URL | Request): Promise<Response> => {
      const u = String(url);
      if (isPullComments(u)) {
        return Promise.resolve(makeResponse({ message: 'Forbidden' }, 403));
      }
      if (isPullReviews(u)) {
        return Promise.resolve(makeResponse([]));
      }
      if (isIssueComments(u)) {
        return Promise.resolve(makeResponse([]));
      }
      return Promise.resolve(makeResponse({
        title: 'PR',
        body: 'body',
        state: 'open',
        user: { login: 'author' },
        pull_request: { url: 'x' },
      }));
    };

    const svc = new RealReadIssueService(broker, fakeFetch as typeof fetch);
    const outcome = await svc.readIssue({ host: 'github', repo: 'owner/repo', number: 9 });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toContain('403');
    }
    expect(broker.revokes).toHaveLength(1);
  });

  it('a failure fetching PR reviews fails the whole read (fail-closed) and still revokes the lease', async () => {
    const broker = new FakeBroker();
    const fakeFetch = (url: string | URL | Request): Promise<Response> => {
      const u = String(url);
      if (isPullReviews(u)) {
        return Promise.resolve(makeResponse({ message: 'Forbidden' }, 403));
      }
      if (isPullComments(u)) {
        return Promise.resolve(makeResponse([]));
      }
      if (isIssueComments(u)) {
        return Promise.resolve(makeResponse([]));
      }
      return Promise.resolve(makeResponse({
        title: 'PR',
        body: 'body',
        state: 'open',
        user: { login: 'author' },
        pull_request: { url: 'x' },
      }));
    };

    const svc = new RealReadIssueService(broker, fakeFetch as typeof fetch);
    const outcome = await svc.readIssue({ host: 'github', repo: 'owner/repo', number: 10 });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toContain('403');
    }
    expect(broker.revokes).toHaveLength(1);
  });

  it('drops an empty-bodied COMMENTED review as noise but keeps empty-bodied APPROVED/CHANGES_REQUESTED reviews', async () => {
    const broker = new FakeBroker();
    const fakeFetch = (url: string | URL | Request): Promise<Response> => {
      const u = String(url);
      if (isPullReviews(u)) {
        return Promise.resolve(makeResponse([
          { body: '', user: { login: 'wrapper' }, state: 'COMMENTED' },
          { body: '', user: { login: 'approver' }, state: 'APPROVED' },
          { body: '', user: { login: 'blocker' }, state: 'CHANGES_REQUESTED' },
          { body: 'has content', user: { login: 'commenter' }, state: 'COMMENTED' },
        ]));
      }
      if (isPullComments(u)) {
        return Promise.resolve(makeResponse([]));
      }
      if (isIssueComments(u)) {
        return Promise.resolve(makeResponse([]));
      }
      return Promise.resolve(makeResponse({
        title: 'PR',
        body: 'body',
        state: 'open',
        user: { login: 'author' },
        pull_request: { url: 'x' },
      }));
    };

    const svc = new RealReadIssueService(broker, fakeFetch as typeof fetch);
    const outcome = await svc.readIssue({ host: 'github', repo: 'owner/repo', number: 11 });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.issue.reviews).toEqual([
        { author: 'approver', body: '', state: 'APPROVED' },
        { author: 'blocker', body: '', state: 'CHANGES_REQUESTED' },
        { author: 'commenter', body: 'has content', state: 'COMMENTED' },
      ]);
    }
  });

  it('caps review comments and reviews at READ_ISSUE_COMMENTS_MAX (newest-kept)', async () => {
    const broker = new FakeBroker();
    const manyReviewComments = Array.from({ length: READ_ISSUE_COMMENTS_MAX + 5 }, (_, i) => ({
      body: `review comment ${i}`,
      user: { login: `reviewer${i}` },
      path: 'src/foo.ts',
      line: i,
    }));
    const manyReviews = Array.from({ length: READ_ISSUE_COMMENTS_MAX + 5 }, (_, i) => ({
      body: `review ${i}`,
      user: { login: `approver${i}` },
      state: 'APPROVED',
    }));
    const fakeFetch = (url: string | URL | Request): Promise<Response> => {
      const u = String(url);
      if (isPullComments(u)) {
        return Promise.resolve(makeResponse(manyReviewComments));
      }
      if (isPullReviews(u)) {
        return Promise.resolve(makeResponse(manyReviews));
      }
      if (isIssueComments(u)) {
        return Promise.resolve(makeResponse([]));
      }
      return Promise.resolve(makeResponse({
        title: 'PR',
        body: 'body',
        state: 'open',
        user: { login: 'author' },
        pull_request: { url: 'x' },
      }));
    };

    const svc = new RealReadIssueService(broker, fakeFetch as typeof fetch);
    const outcome = await svc.readIssue({ host: 'github', repo: 'owner/repo', number: 12 });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.issue.reviewComments).toHaveLength(READ_ISSUE_COMMENTS_MAX);
      expect(outcome.issue.reviewComments[0]).toEqual({ author: 'reviewer5', body: 'review comment 5', path: 'src/foo.ts', line: 5 });
      expect(outcome.issue.reviews).toHaveLength(READ_ISSUE_COMMENTS_MAX);
      expect(outcome.issue.reviews[0]).toEqual({ author: 'approver5', body: 'review 5', state: 'APPROVED' });
    }
  });

  it('caps a review comment body and a review body at READ_ISSUE_BODY_MAX', async () => {
    const broker = new FakeBroker();
    const longBody = 'z'.repeat(READ_ISSUE_BODY_MAX + 500);
    const fakeFetch = (url: string | URL | Request): Promise<Response> => {
      const u = String(url);
      if (isPullComments(u)) {
        return Promise.resolve(makeResponse([{ body: longBody, user: { login: 'reviewer' }, path: 'x', line: 1 }]));
      }
      if (isPullReviews(u)) {
        return Promise.resolve(makeResponse([{ body: longBody, user: { login: 'reviewer' }, state: 'CHANGES_REQUESTED' }]));
      }
      if (isIssueComments(u)) {
        return Promise.resolve(makeResponse([]));
      }
      return Promise.resolve(makeResponse({
        title: 'PR',
        body: 'body',
        state: 'open',
        user: { login: 'author' },
        pull_request: { url: 'x' },
      }));
    };

    const svc = new RealReadIssueService(broker, fakeFetch as typeof fetch);
    const outcome = await svc.readIssue({ host: 'github', repo: 'owner/repo', number: 13 });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.issue.reviewComments[0]?.body.length).toBe(READ_ISSUE_BODY_MAX);
      expect(outcome.issue.reviews[0]?.body.length).toBe(READ_ISSUE_BODY_MAX);
    }
  });

  it('caps an oversized body at READ_ISSUE_BODY_MAX', async () => {
    const broker = new FakeBroker();
    const oversizedBody = 'x'.repeat(READ_ISSUE_BODY_MAX + 1000);
    const fakeFetch = (url: string | URL | Request): Promise<Response> => {
      if (isIssueComments(String(url))) {
        return Promise.resolve(makeResponse([]));
      }
      return Promise.resolve(makeResponse({
        title: 'Big issue',
        body: oversizedBody,
        state: 'open',
        user: { login: 'author' },
      }));
    };

    const svc = new RealReadIssueService(broker, fakeFetch as typeof fetch);
    const outcome = await svc.readIssue({ host: 'github', repo: 'owner/repo', number: 1 });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.issue.body.length).toBe(READ_ISSUE_BODY_MAX);
    }
    // Lease is still revoked
    expect(broker.revokes).toHaveLength(1);
  });

  it('returns ok:false with reason on fetch error and still revokes the lease', async () => {
    const broker = new FakeBroker();
    const fakeFetch = (): Promise<Response> =>
      Promise.resolve(makeResponse({ message: 'Not Found' }, 404));

    const svc = new RealReadIssueService(broker, fakeFetch as typeof fetch);
    const outcome = await svc.readIssue({ host: 'github', repo: 'owner/repo', number: 999 });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toContain('404');
      // Token must never appear in the reason
      expect(outcome.reason).not.toContain('fake-token');
    }
    // Lease revoked even on error
    expect(broker.revokes).toHaveLength(1);
  });

  it('returns ok:false on broker throw and does not revoke (no lease acquired)', async () => {
    const broker = new FakeBroker();
    broker.lease = async () => { throw new Error('broker failed'); };
    const fakeFetch = (): Promise<Response> => Promise.resolve(makeResponse({}));
    const svc = new RealReadIssueService(broker, fakeFetch as typeof fetch);

    const outcome = await svc.readIssue({ host: 'github', repo: 'owner/repo', number: 1 });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toBe('credential lease failed');
    }
    // No revoke since we never got a lease
    expect(broker.revokes).toHaveLength(0);
  });

  it('returns comments capped at READ_ISSUE_COMMENTS_MAX (count cap)', async () => {
    const broker = new FakeBroker();
    const manyComments = Array.from({ length: READ_ISSUE_COMMENTS_MAX + 5 }, (_, i) => ({
      body: `comment ${i}`,
      user: { login: `user${i}` },
    }));
    const fakeFetch = (url: string | URL | Request): Promise<Response> => {
      if (isIssueComments(String(url))) {
        return Promise.resolve(makeResponse(manyComments));
      }
      return Promise.resolve(makeResponse({
        title: 'Issue with many comments',
        body: 'body',
        state: 'open',
        user: { login: 'op' },
      }));
    };

    const svc = new RealReadIssueService(broker, fakeFetch as typeof fetch);
    const outcome = await svc.readIssue({ host: 'github', repo: 'owner/repo', number: 2 });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      // Keeps the NEWEST 30 (GitHub returns oldest-first): comments 5..34 survive,
      // the oldest five are dropped, and the most recent comment is last.
      expect(outcome.issue.comments).toHaveLength(READ_ISSUE_COMMENTS_MAX);
      expect(outcome.issue.comments[0]).toEqual({ author: 'user5', body: 'comment 5' });
      expect(outcome.issue.comments[READ_ISSUE_COMMENTS_MAX - 1]).toEqual({
        author: `user${READ_ISSUE_COMMENTS_MAX + 4}`,
        body: `comment ${READ_ISSUE_COMMENTS_MAX + 4}`,
      });
    }
    expect(broker.revokes).toHaveLength(1);
  });

  it('caps each comment body at READ_ISSUE_BODY_MAX', async () => {
    const broker = new FakeBroker();
    const longBody = 'y'.repeat(READ_ISSUE_BODY_MAX + 500);
    const fakeFetch = (url: string | URL | Request): Promise<Response> => {
      if (isIssueComments(String(url))) {
        return Promise.resolve(makeResponse([
          { body: longBody, user: { login: 'verbose' } },
        ]));
      }
      return Promise.resolve(makeResponse({
        title: 'Issue',
        body: 'short body',
        state: 'open',
        user: { login: 'op' },
      }));
    };

    const svc = new RealReadIssueService(broker, fakeFetch as typeof fetch);
    const outcome = await svc.readIssue({ host: 'github', repo: 'owner/repo', number: 3 });

    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.issue.comments).toHaveLength(1);
      expect(outcome.issue.comments[0]?.body.length).toBe(READ_ISSUE_BODY_MAX);
    }
    expect(broker.revokes).toHaveLength(1);
  });

  it('returns ok:false when comments fetch fails and still revokes the lease', async () => {
    const broker = new FakeBroker();
    const fakeFetch = (url: string | URL | Request): Promise<Response> => {
      if (isIssueComments(String(url))) {
        return Promise.resolve(makeResponse({ message: 'Forbidden' }, 403));
      }
      return Promise.resolve(makeResponse({
        title: 'Issue',
        body: 'body',
        state: 'open',
        user: { login: 'op' },
      }));
    };

    const svc = new RealReadIssueService(broker, fakeFetch as typeof fetch);
    const outcome = await svc.readIssue({ host: 'github', repo: 'owner/repo', number: 4 });

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.reason).toContain('403');
    }
    // Lease must still be revoked even though comments fetch failed
    expect(broker.revokes).toHaveLength(1);
  });
});
