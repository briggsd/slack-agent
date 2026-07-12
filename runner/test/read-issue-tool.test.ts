import { describe, it, expect } from 'vitest';
import { runReadIssue } from '../src/main.js';
import type { ReadIssueInput, ReadIssueOutcome } from '../src/read-issue.js';

function recorder(outcome: ReadIssueOutcome): {
  calls: ReadIssueInput[];
  readIssue: (input: ReadIssueInput) => Promise<ReadIssueOutcome>;
} {
  const calls: ReadIssueInput[] = [];
  return {
    calls,
    readIssue: async (input) => {
      calls.push(input);
      return outcome;
    },
  };
}

describe('runReadIssue', () => {
  it('returns formatted issue text on success with no comments', async () => {
    const r = recorder({
      ok: true,
      issue: {
        title: 'Fix the bug',
        body: 'Steps to reproduce.',
        state: 'open',
        author: 'reporter',
        isPullRequest: false,
        comments: [],
        reviewComments: [],
        reviews: [],
      },
    });

    const text = await runReadIssue({ host: 'github', repo: 'owner/repo', number: 42 }, r.readIssue);

    expect(r.calls).toEqual([{ host: 'github', repo: 'owner/repo', number: 42 }]);
    expect(text).toContain('ISSUE #42');
    expect(text).toContain('open');
    expect(text).toContain('Fix the bug');
    expect(text).toContain('Author: reporter');
    expect(text).toContain('Steps to reproduce.');
    expect(text).toContain('--- COMMENTS (0) ---');
    expect(text).toContain('No comments.');
  });

  it('a plain issue never renders REVIEWS or INLINE REVIEW COMMENTS sections (byte-identical to pre-slice output)', async () => {
    const r = recorder({
      ok: true,
      issue: {
        title: 'Fix the bug',
        body: 'Steps to reproduce.',
        state: 'open',
        author: 'reporter',
        isPullRequest: false,
        comments: [],
        reviewComments: [],
        reviews: [],
      },
    });

    const text = await runReadIssue({ host: 'github', repo: 'owner/repo', number: 42 }, r.readIssue);

    expect(text).not.toContain('REVIEWS');
    expect(text).not.toContain('INLINE REVIEW COMMENTS');
    expect(text).toBe(
      [
        'ISSUE #42 (open) — Fix the bug',
        'Author: reporter',
        '',
        'Steps to reproduce.',
        '',
        '--- COMMENTS (0) ---',
        '',
        'No comments.',
      ].join('\n'),
    );
  });

  it('returns the failure reason text on failure', async () => {
    const r = recorder({ ok: false, reason: 'Not Found' });

    const text = await runReadIssue({ host: 'github', repo: 'owner/repo', number: 999 }, r.readIssue);

    expect(r.calls).toEqual([{ host: 'github', repo: 'owner/repo', number: 999 }]);
    expect(text).toContain('READ ISSUE DID NOT COMPLETE: Not Found');
  });

  it('returns the closed state in the formatted output', async () => {
    const r = recorder({
      ok: true,
      issue: {
        title: 'Old issue',
        body: '',
        state: 'closed',
        author: 'closer',
        isPullRequest: false,
        comments: [],
        reviewComments: [],
        reviews: [],
      },
    });

    const text = await runReadIssue({ host: 'github', repo: 'owner/repo', number: 1 }, r.readIssue);

    expect(text).toContain('closed');
    expect(text).toContain('Author: closer');
  });

  it('renders comments section with numbered entries', async () => {
    const r = recorder({
      ok: true,
      issue: {
        title: 'Reviewed PR',
        body: 'PR body.',
        state: 'open',
        author: 'author1',
        isPullRequest: false,
        comments: [
          { author: 'alice', body: 'LGTM!' },
          { author: 'bob', body: 'Please add tests.' },
        ],
        reviewComments: [],
        reviews: [],
      },
    });

    const text = await runReadIssue({ host: 'github', repo: 'owner/repo', number: 10 }, r.readIssue);

    expect(text).toContain('--- COMMENTS (2) ---');
    expect(text).toContain('[1] alice:');
    expect(text).toContain('LGTM!');
    expect(text).toContain('[2] bob:');
    expect(text).toContain('Please add tests.');
    expect(text).not.toContain('No comments.');
  });

  it('empty thread shows header and No comments. sentinel', async () => {
    const r = recorder({
      ok: true,
      issue: {
        title: 'Empty thread',
        body: 'No discussion yet.',
        state: 'open',
        author: 'op',
        isPullRequest: false,
        comments: [],
        reviewComments: [],
        reviews: [],
      },
    });

    const text = await runReadIssue({ host: 'github', repo: 'owner/repo', number: 5 }, r.readIssue);

    expect(text).toContain('--- COMMENTS (0) ---');
    expect(text).toContain('No comments.');
  });

  it('renders PR header, reviews, and inline review comments (with file:line)', async () => {
    const r = recorder({
      ok: true,
      issue: {
        title: 'Add feature',
        body: 'PR body.',
        state: 'open',
        author: 'author1',
        isPullRequest: true,
        comments: [{ author: 'ci-bot', body: 'CI summary comment.' }],
        reviewComments: [
          { author: 'alice', body: 'Please fix this.', path: 'src/foo.ts', line: 42 },
          { author: 'bob', body: 'Outdated comment.', path: 'src/bar.ts', line: 0 },
        ],
        reviews: [
          { author: 'alice', body: 'Needs work.', state: 'CHANGES_REQUESTED' },
          { author: 'carol', body: '', state: 'APPROVED' },
        ],
      },
    });

    const text = await runReadIssue({ host: 'github', repo: 'owner/repo', number: 7 }, r.readIssue);

    expect(r.calls).toEqual([{ host: 'github', repo: 'owner/repo', number: 7 }]);
    expect(text).toContain('PR #7');
    expect(text).not.toContain('ISSUE #7');
    expect(text).toContain('--- COMMENTS (1) ---');
    expect(text).toContain('[1] ci-bot:');

    expect(text).toContain('--- REVIEWS (2) ---');
    expect(text).toContain('[1] alice (CHANGES_REQUESTED):');
    expect(text).toContain('Needs work.');
    expect(text).toContain('[2] carol (APPROVED):');

    expect(text).toContain('--- INLINE REVIEW COMMENTS (2) ---');
    expect(text).toContain('[1] alice — src/foo.ts:42:');
    expect(text).toContain('Please fix this.');
    // line 0 (outdated comment) omits the :line suffix
    expect(text).toContain('[2] bob — src/bar.ts:');
    expect(text).not.toContain('src/bar.ts:0');
  });

  it('renders "No reviews." and "No inline review comments." on a PR with none', async () => {
    const r = recorder({
      ok: true,
      issue: {
        title: 'Fresh PR',
        body: 'Just opened.',
        state: 'open',
        author: 'author1',
        isPullRequest: true,
        comments: [],
        reviewComments: [],
        reviews: [],
      },
    });

    const text = await runReadIssue({ host: 'github', repo: 'owner/repo', number: 8 }, r.readIssue);

    expect(text).toContain('PR #8');
    expect(text).toContain('--- REVIEWS (0) ---');
    expect(text).toContain('No reviews.');
    expect(text).toContain('--- INLINE REVIEW COMMENTS (0) ---');
    expect(text).toContain('No inline review comments.');
  });
});
