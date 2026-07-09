/**
 * Container-side post_reply coordinator.
 *
 * The final step of each successful turn: instead of fire-and-forgetting a
 * `text` line, the runner emits a `request_post_reply` line to the gateway
 * and blocks on a promise. The gateway services the delivery (via deliverReply)
 * and answers with a `post_reply_result` line. The runner's stdin dispatcher
 * routes the matching result back here so the waiting `processTurn` can resume.
 *
 * The `id` field in `request_post_reply` echoes the user_message turn id so the
 * gateway can correlate the delivery to the active turn (docker.ts matches on
 * `parsed.id === id`). A single pending slot is maintained since there is at most
 * one outstanding reply per turn.
 */

import type { PostReplyResultMessage } from './protocol.js';

/** The delivery outcome as processTurn sees it. */
export type PostReplyOutcome = { ok: boolean; retry?: boolean; reason?: string };

export interface PostReplyInput {
  /** The user_message turn id — used as the request_post_reply id. */
  id: string;
  text: string;
}

/** Emits a `request_post_reply` line. Injected so the coordinator never touches stdout directly. */
export type EmitRequestPostReplyFn = (input: PostReplyInput) => void;

export class PostReplyCoordinator {
  private pending: Map<string, (outcome: PostReplyOutcome) => void> = new Map();
  private drained = false;

  constructor(private readonly emitRequest: EmitRequestPostReplyFn) {}

  requestPostReply(input: PostReplyInput): Promise<PostReplyOutcome> {
    if (this.drained) {
      return Promise.resolve({ ok: false });
    }
    return new Promise<PostReplyOutcome>((resolve) => {
      this.pending.set(input.id, resolve);
      this.emitRequest(input);
    });
  }

  handleResult(msg: PostReplyResultMessage): boolean {
    const resolve = this.pending.get(msg.id);
    if (resolve === undefined) return false;
    this.pending.delete(msg.id);
    const outcome: PostReplyOutcome = { ok: msg.ok };
    if (msg.retry !== undefined) outcome.retry = msg.retry;
    if (msg.reason !== undefined) outcome.reason = msg.reason;
    resolve(outcome);
    return true;
  }

  failAllPending(): void {
    this.drained = true;
    for (const [, resolve] of this.pending) {
      resolve({ ok: false });
    }
    this.pending.clear();
  }
}
