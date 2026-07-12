import { describe, it, expect } from 'vitest';
import { GithubProvider } from '../src/oneshot/git-host.js';

function makeResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as unknown as Response;
}

describe('GithubProvider — PR mutation APIs', () => {
  const provider = new GithubProvider();

  it('getChangeRequestByHead GETs pulls filtered by owner:branch and returns the first open PR', async () => {
    const fetchCalls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      fetchCalls.push({ url: String(url), init: init ?? {} });
      return Promise.resolve(makeResponse([
        { html_url: 'https://github.com/owner/repo/pull/7', number: 7, head: { sha: 'head-7' } },
        { html_url: 'https://github.com/owner/repo/pull/8', number: 8, head: { sha: 'head-8' } },
      ]));
    };

    const result = await provider.getChangeRequestByHead({
      repo: 'owner/repo',
      head: 'slackbot/oneshot-task',
      token: 'tok-head',
      fetchFn: fakeFetch as typeof fetch,
    });

    expect(result).toEqual({
      url: 'https://github.com/owner/repo/pull/7',
      number: 7,
      headSha: 'head-7',
    });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toBe(
      'https://api.github.com/repos/owner/repo/pulls?head=owner%3Aslackbot%2Foneshot-task&state=open',
    );
    const headers = fetchCalls[0]?.init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer tok-head');
    expect(headers['Accept']).toBe('application/vnd.github+json');
    expect(headers['User-Agent']).toBe('slack-agent');
  });

  it('getChangeRequestByHead returns null for an empty list', async () => {
    const fakeFetch = (): Promise<Response> => Promise.resolve(makeResponse([]));

    await expect(provider.getChangeRequestByHead({
      repo: 'owner/repo',
      head: 'branch',
      token: 'tok',
      fetchFn: fakeFetch as typeof fetch,
    })).resolves.toBeNull();
  });

  it('getChangeRequestByHead throws on non-2xx without leaking the token', async () => {
    const token = 'secret-head-token';
    const fakeFetch = (): Promise<Response> =>
      Promise.resolve(makeResponse({ message: 'Bad credentials' }, 401));

    await expect(provider.getChangeRequestByHead({
      repo: 'owner/repo',
      head: 'branch',
      token,
      fetchFn: fakeFetch as typeof fetch,
    })).rejects.toThrow('GitHub API error 401');

    await provider.getChangeRequestByHead({
      repo: 'owner/repo',
      head: 'branch',
      token,
      fetchFn: fakeFetch as typeof fetch,
    }).catch((err: unknown) => {
      if (err instanceof Error) {
        expect(err.message).not.toContain(token);
      }
    });
  });

  it('editChangeRequest PATCHes only the provided fields', async () => {
    const fetchCalls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      fetchCalls.push({ url: String(url), init: init ?? {} });
      return Promise.resolve(makeResponse({ html_url: 'https://github.com/owner/repo/pull/9' }));
    };

    const result = await provider.editChangeRequest({
      repo: 'owner/repo',
      number: 9,
      token: 'tok-edit',
      fetchFn: fakeFetch as typeof fetch,
      body: 'Updated body only',
    });

    expect(result).toEqual({ url: 'https://github.com/owner/repo/pull/9' });
    expect(fetchCalls[0]?.url).toBe('https://api.github.com/repos/owner/repo/pulls/9');
    expect(fetchCalls[0]?.init.method).toBe('PATCH');
    const body = JSON.parse((fetchCalls[0]?.init.body as string) ?? '{}') as Record<string, unknown>;
    expect(body).toEqual({ body: 'Updated body only' });
  });

  it('getIssue GETs the issue and parses title/body/state/author', async () => {
    const fetchCalls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      fetchCalls.push({ url: String(url), init: init ?? {} });
      return Promise.resolve(makeResponse({
        title: 'Fix the bug',
        body: 'This is the body',
        state: 'open',
        user: { login: 'octocat' },
      }));
    };

    const result = await provider.getIssue({
      repo: 'owner/repo',
      number: 42,
      token: 'tok-issue',
      fetchFn: fakeFetch as typeof fetch,
    });

    expect(result).toEqual({
      title: 'Fix the bug',
      body: 'This is the body',
      state: 'open',
      author: 'octocat',
      isPullRequest: false,
    });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toBe('https://api.github.com/repos/owner/repo/issues/42');
    const headers = fetchCalls[0]?.init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer tok-issue');
    expect(headers['Accept']).toBe('application/vnd.github+json');
    expect(headers['User-Agent']).toBe('slack-agent');
  });

  it('getIssue reports isPullRequest true when the payload carries a pull_request key', async () => {
    const fakeFetch = (): Promise<Response> =>
      Promise.resolve(makeResponse({
        title: 'Add feature',
        body: 'PR body',
        state: 'open',
        user: { login: 'contributor' },
        pull_request: { url: 'https://api.github.com/repos/owner/repo/pulls/42' },
      }));

    const result = await provider.getIssue({
      repo: 'owner/repo',
      number: 42,
      token: 'tok',
      fetchFn: fakeFetch as typeof fetch,
    });

    expect(result.isPullRequest).toBe(true);
  });

  it('getIssue reports isPullRequest false when pull_request is absent or null', async () => {
    const fakeFetchAbsent = (): Promise<Response> =>
      Promise.resolve(makeResponse({ title: 't', body: 'b', state: 'open', user: { login: 'u' } }));
    const fakeFetchNull = (): Promise<Response> =>
      Promise.resolve(makeResponse({ title: 't', body: 'b', state: 'open', user: { login: 'u' }, pull_request: null }));

    const resultAbsent = await provider.getIssue({
      repo: 'owner/repo',
      number: 1,
      token: 'tok',
      fetchFn: fakeFetchAbsent as typeof fetch,
    });
    const resultNull = await provider.getIssue({
      repo: 'owner/repo',
      number: 1,
      token: 'tok',
      fetchFn: fakeFetchNull as typeof fetch,
    });

    expect(resultAbsent.isPullRequest).toBe(false);
    expect(resultNull.isPullRequest).toBe(false);
  });

  it('getIssue maps null body to empty string', async () => {
    const fakeFetch = (): Promise<Response> =>
      Promise.resolve(makeResponse({
        title: 'No body issue',
        body: null,
        state: 'open',
        user: { login: 'author1' },
      }));

    const result = await provider.getIssue({
      repo: 'owner/repo',
      number: 1,
      token: 'tok',
      fetchFn: fakeFetch as typeof fetch,
    });

    expect(result.body).toBe('');
    expect(result.title).toBe('No body issue');
    expect(result.author).toBe('author1');
  });

  it('getIssue maps closed state to closed', async () => {
    const fakeFetch = (): Promise<Response> =>
      Promise.resolve(makeResponse({
        title: 'Closed issue',
        body: 'done',
        state: 'closed',
        user: { login: 'closer' },
      }));

    const result = await provider.getIssue({
      repo: 'owner/repo',
      number: 2,
      token: 'tok',
      fetchFn: fakeFetch as typeof fetch,
    });

    expect(result.state).toBe('closed');
  });

  it('getIssue throws with safeReason message on non-ok response and does not leak token', async () => {
    const token = 'secret-issue-token';
    const fakeFetch = (): Promise<Response> =>
      Promise.resolve(makeResponse({ message: 'Not Found' }, 404));

    await expect(provider.getIssue({
      repo: 'owner/repo',
      number: 999,
      token,
      fetchFn: fakeFetch as typeof fetch,
    })).rejects.toThrow('GitHub API error 404 fetching issue — Not Found');

    await provider.getIssue({
      repo: 'owner/repo',
      number: 999,
      token,
      fetchFn: fakeFetch as typeof fetch,
    }).catch((err: unknown) => {
      if (err instanceof Error) {
        expect(err.message).not.toContain(token);
      }
    });
  });

  it('getIssueComments GETs comments with per_page=100 and parses author+body', async () => {
    const fetchCalls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      fetchCalls.push({ url: String(url), init: init ?? {} });
      return Promise.resolve(makeResponse([
        { body: 'First comment', user: { login: 'alice' } },
        { body: 'Second comment', user: { login: 'bob' } },
      ]));
    };

    const result = await provider.getIssueComments({
      repo: 'owner/repo',
      number: 42,
      token: 'tok-comments',
      fetchFn: fakeFetch as typeof fetch,
    });

    expect(result).toEqual([
      { author: 'alice', body: 'First comment' },
      { author: 'bob', body: 'Second comment' },
    ]);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toBe('https://api.github.com/repos/owner/repo/issues/42/comments?per_page=100');
    const headers = fetchCalls[0]?.init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer tok-comments');
    expect(headers['Accept']).toBe('application/vnd.github+json');
    expect(headers['User-Agent']).toBe('slack-agent');
  });

  it('getIssueComments maps null body to empty string', async () => {
    const fakeFetch = (): Promise<Response> =>
      Promise.resolve(makeResponse([
        { body: null, user: { login: 'author1' } },
        { body: undefined, user: { login: 'author2' } },
      ]));

    const result = await provider.getIssueComments({
      repo: 'owner/repo',
      number: 1,
      token: 'tok',
      fetchFn: fakeFetch as typeof fetch,
    });

    expect(result[0]?.body).toBe('');
    expect(result[0]?.author).toBe('author1');
    expect(result[1]?.body).toBe('');
    expect(result[1]?.author).toBe('author2');
  });

  it('getIssueComments throws on non-ok response without leaking the token', async () => {
    const token = 'secret-comments-token';
    const fakeFetch = (): Promise<Response> =>
      Promise.resolve(makeResponse({ message: 'Forbidden' }, 403));

    await expect(provider.getIssueComments({
      repo: 'owner/repo',
      number: 42,
      token,
      fetchFn: fakeFetch as typeof fetch,
    })).rejects.toThrow('GitHub API error 403 fetching issue comments');

    await provider.getIssueComments({
      repo: 'owner/repo',
      number: 42,
      token,
      fetchFn: fakeFetch as typeof fetch,
    }).catch((err: unknown) => {
      if (err instanceof Error) {
        expect(err.message).not.toContain(token);
      }
    });
  });

  it('getIssueComments throws when the response body is not an array', async () => {
    const fakeFetch = (): Promise<Response> =>
      Promise.resolve(makeResponse({ message: 'unexpected object' }));

    await expect(provider.getIssueComments({
      repo: 'owner/repo',
      number: 42,
      token: 'tok',
      fetchFn: fakeFetch as typeof fetch,
    })).rejects.toThrow('GitHub API returned a non-array issue comments list');
  });

  it('addChangeRequestComment POSTs an issue comment body', async () => {
    const fetchCalls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      fetchCalls.push({ url: String(url), init: init ?? {} });
      return Promise.resolve(makeResponse({ html_url: 'https://github.com/owner/repo/pull/9#issuecomment-1' }));
    };

    const result = await provider.addChangeRequestComment({
      repo: 'owner/repo',
      number: 9,
      token: 'tok-comment',
      fetchFn: fakeFetch as typeof fetch,
      comment: 'Please re-run checks.',
    });

    expect(result).toEqual({ url: 'https://github.com/owner/repo/pull/9#issuecomment-1' });
    expect(fetchCalls[0]?.url).toBe('https://api.github.com/repos/owner/repo/issues/9/comments');
    expect(fetchCalls[0]?.init.method).toBe('POST');
    expect(JSON.parse((fetchCalls[0]?.init.body as string) ?? '{}')).toEqual({
      body: 'Please re-run checks.',
    });
  });

  it('getPullReviewComments GETs pulls/comments with per_page=100 and parses author+body+path+line', async () => {
    const fetchCalls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      fetchCalls.push({ url: String(url), init: init ?? {} });
      return Promise.resolve(makeResponse([
        { body: 'Please fix this', user: { login: 'alice' }, path: 'src/foo.ts', line: 42 },
        { body: 'Nit', user: { login: 'bob' }, path: 'src/bar.ts', line: 7 },
      ]));
    };

    const result = await provider.getPullReviewComments({
      repo: 'owner/repo',
      number: 42,
      token: 'tok-review-comments',
      fetchFn: fakeFetch as typeof fetch,
    });

    expect(result).toEqual([
      { author: 'alice', body: 'Please fix this', path: 'src/foo.ts', line: 42 },
      { author: 'bob', body: 'Nit', path: 'src/bar.ts', line: 7 },
    ]);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toBe('https://api.github.com/repos/owner/repo/pulls/42/comments?per_page=100');
    const headers = fetchCalls[0]?.init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer tok-review-comments');
    expect(headers['Accept']).toBe('application/vnd.github+json');
    expect(headers['User-Agent']).toBe('slack-agent');
  });

  it('getPullReviewComments maps null body to empty string and null line to 0', async () => {
    const fakeFetch = (): Promise<Response> =>
      Promise.resolve(makeResponse([
        { body: null, user: { login: 'author1' }, path: 'src/foo.ts', line: null },
        { body: undefined, user: { login: 'author2' }, line: undefined },
      ]));

    const result = await provider.getPullReviewComments({
      repo: 'owner/repo',
      number: 1,
      token: 'tok',
      fetchFn: fakeFetch as typeof fetch,
    });

    expect(result[0]).toEqual({ author: 'author1', body: '', path: 'src/foo.ts', line: 0 });
    expect(result[1]).toEqual({ author: 'author2', body: '', path: '', line: 0 });
  });

  it('getPullReviewComments throws on non-ok response without leaking the token', async () => {
    const token = 'secret-review-comments-token';
    const fakeFetch = (): Promise<Response> =>
      Promise.resolve(makeResponse({ message: 'Not Found' }, 404));

    await expect(provider.getPullReviewComments({
      repo: 'owner/repo',
      number: 999,
      token,
      fetchFn: fakeFetch as typeof fetch,
    })).rejects.toThrow('GitHub API error 404 fetching pull request review comments — Not Found');

    await provider.getPullReviewComments({
      repo: 'owner/repo',
      number: 999,
      token,
      fetchFn: fakeFetch as typeof fetch,
    }).catch((err: unknown) => {
      if (err instanceof Error) {
        expect(err.message).not.toContain(token);
      }
    });
  });

  it('getPullReviewComments throws when the response body is not an array', async () => {
    const fakeFetch = (): Promise<Response> =>
      Promise.resolve(makeResponse({ message: 'unexpected object' }));

    await expect(provider.getPullReviewComments({
      repo: 'owner/repo',
      number: 42,
      token: 'tok',
      fetchFn: fakeFetch as typeof fetch,
    })).rejects.toThrow('GitHub API returned a non-array pull request review comments list');
  });

  it('getPullReviews GETs pulls/reviews with per_page=100 and parses author+body+state', async () => {
    const fetchCalls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      fetchCalls.push({ url: String(url), init: init ?? {} });
      return Promise.resolve(makeResponse([
        { body: 'LGTM overall', user: { login: 'alice' }, state: 'APPROVED' },
        { body: '', user: { login: 'bob' }, state: 'CHANGES_REQUESTED' },
      ]));
    };

    const result = await provider.getPullReviews({
      repo: 'owner/repo',
      number: 42,
      token: 'tok-reviews',
      fetchFn: fakeFetch as typeof fetch,
    });

    expect(result).toEqual([
      { author: 'alice', body: 'LGTM overall', state: 'APPROVED' },
      { author: 'bob', body: '', state: 'CHANGES_REQUESTED' },
    ]);
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]?.url).toBe('https://api.github.com/repos/owner/repo/pulls/42/reviews?per_page=100');
    const headers = fetchCalls[0]?.init.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer tok-reviews');
    expect(headers['Accept']).toBe('application/vnd.github+json');
    expect(headers['User-Agent']).toBe('slack-agent');
  });

  it('getPullReviews preserves an unknown state string without narrowing', async () => {
    const fakeFetch = (): Promise<Response> =>
      Promise.resolve(makeResponse([
        { body: 'weird', user: { login: 'carol' }, state: 'SOME_FUTURE_STATE' },
      ]));

    const result = await provider.getPullReviews({
      repo: 'owner/repo',
      number: 1,
      token: 'tok',
      fetchFn: fakeFetch as typeof fetch,
    });

    expect(result[0]?.state).toBe('SOME_FUTURE_STATE');
  });

  it('getPullReviews throws on non-ok response without leaking the token', async () => {
    const token = 'secret-reviews-token';
    const fakeFetch = (): Promise<Response> =>
      Promise.resolve(makeResponse({ message: 'Not Found' }, 404));

    await expect(provider.getPullReviews({
      repo: 'owner/repo',
      number: 999,
      token,
      fetchFn: fakeFetch as typeof fetch,
    })).rejects.toThrow('GitHub API error 404 fetching pull request reviews — Not Found');

    await provider.getPullReviews({
      repo: 'owner/repo',
      number: 999,
      token,
      fetchFn: fakeFetch as typeof fetch,
    }).catch((err: unknown) => {
      if (err instanceof Error) {
        expect(err.message).not.toContain(token);
      }
    });
  });

  it('getPullReviews throws when the response body is not an array', async () => {
    const fakeFetch = (): Promise<Response> =>
      Promise.resolve(makeResponse({ message: 'unexpected object' }));

    await expect(provider.getPullReviews({
      repo: 'owner/repo',
      number: 42,
      token: 'tok',
      fetchFn: fakeFetch as typeof fetch,
    })).rejects.toThrow('GitHub API returned a non-array pull request reviews list');
  });
});
