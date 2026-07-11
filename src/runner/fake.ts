import type { RunnerEvent, RunnerStream, SessionRunner, RunnerFactory, RunnerSendOptions, PostReplyOutcome } from './types.js';
import type { Profile } from '../profiles/registry.js';

export type ScriptedEvent = RunnerEvent;

/**
 * A scripted turn: either a static list of events, or a factory
 * that returns a Promise (so tests can block a turn until they resolve it).
 */
export type TurnScript =
  | ScriptedEvent[]
  | (() => Promise<ScriptedEvent[]>);

export class FakeRunner implements SessionRunner {
  readonly sessionKey: string;
  private script: TurnScript[];
  private turnIndex = 0;
  public disposed = false;
  public sends: string[] = [];
  public sendOptions: Array<RunnerSendOptions | undefined> = [];

  constructor(sessionKey: string, script: TurnScript[] = []) {
    this.sessionKey = sessionKey;
    this.script = script;
  }

  send(message: string, opts?: RunnerSendOptions): RunnerStream {
    this.sends.push(message);
    this.sendOptions.push(opts);
    const idx = this.turnIndex++;
    const turn = this.script[idx];

    // Default behaviour (no script): emit one status, then usage, then final post_reply
    const defaultEvents: RunnerEvent[] = [
      { type: 'status', text: 'processing…' },
      {
        type: 'usage',
        costMicroUsd: 1000,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      },
      { type: 'post_reply', text: `Echo: ${message}` },
    ];

    async function* gen(): RunnerStream {
      const events: RunnerEvent[] =
        turn === undefined
          ? defaultEvents
          : Array.isArray(turn)
            ? turn
            : await turn();
      let lastPostReply: RunnerEvent | undefined;
      for (const e of events) {
        if (e.type === 'post_reply') {
          lastPostReply = e;
        }
        const resume = yield e;
        // If the gateway asked for a retry (reply too long), re-send the same post_reply
        // so that the gateway's cap can eventually file-forward it terminally. This mirrors
        // what the real runner's re-query loop does when it re-sends text.
        if (e.type === 'post_reply' && lastPostReply !== undefined) {
          let currentResume = resume as PostReplyOutcome | undefined;
          while (currentResume?.retry === true) {
            currentResume = (yield lastPostReply) as PostReplyOutcome | undefined;
          }
        }
      }
    }
    return gen();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

export class FakeRunnerFactory implements RunnerFactory {
  public creates: string[] = [];
  /** The profile passed to each create() call, in order. */
  public profiles: Profile[] = [];
  /** The nameSuffix (or undefined) passed to each create() call, in order. */
  public suffixes: (string | undefined)[] = [];
  private script: TurnScript[];
  public runners: FakeRunner[] = [];

  constructor(script: TurnScript[] = []) {
    this.script = script;
  }

  async create(sessionKey: string, profile: Profile, opts?: { nameSuffix?: string }): Promise<SessionRunner> {
    this.creates.push(sessionKey);
    this.profiles.push(profile);
    this.suffixes.push(opts?.nameSuffix);
    const runner = new FakeRunner(sessionKey, this.script);
    this.runners.push(runner);
    return runner;
  }
}
