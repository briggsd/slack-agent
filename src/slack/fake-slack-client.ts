import type { SlackClientLike } from './responder.js';

/** Fake Slack client that records all calls */
export class FakeSlackClient implements SlackClientLike {
  public posts: Array<{ channel: string; thread_ts: string; text: string }> = [];
  public updates: Array<{ channel: string; ts: string; text: string }> = [];
  public uploads: Array<{ channel: string; thread_ts: string; filename: string; data: Buffer }> = [];
  /** When set, uploadFile rejects with this error for all calls (unless uploadErrors is non-empty). */
  public uploadError: Error | null = null;
  /**
   * Per-call sequence for update() outcomes: consumed one entry per call.
   * A null entry means succeed; an Error entry means throw that error.
   * When the array is exhausted, update() succeeds normally.
   */
  public updateErrors: Array<Error | null> = [];
  /**
   * Per-call sequence for uploadFile() outcomes: consumed one entry per call.
   * When non-empty, takes precedence over uploadError.
   * A null entry means succeed; an Error entry means throw that error.
   */
  public uploadErrors: Array<Error | null> = [];
  private nextTs = 1;

  async postMessage(params: {
    channel: string;
    thread_ts: string;
    text: string;
  }): Promise<{ ts: string }> {
    this.posts.push({ ...params });
    return { ts: String(this.nextTs++) };
  }

  async update(params: {
    channel: string;
    ts: string;
    text: string;
  }): Promise<void> {
    if (this.updateErrors.length > 0) {
      const err = this.updateErrors.shift()!;
      if (err !== null) throw err;
    }
    this.updates.push({ ...params });
  }

  async uploadFile(params: {
    channel: string;
    thread_ts: string;
    filename: string;
    data: Buffer;
  }): Promise<void> {
    if (this.uploadErrors.length > 0) {
      const err = this.uploadErrors.shift()!;
      if (err !== null) throw err;
    } else if (this.uploadError !== null) {
      throw this.uploadError;
    }
    this.uploads.push({ ...params });
  }
}
