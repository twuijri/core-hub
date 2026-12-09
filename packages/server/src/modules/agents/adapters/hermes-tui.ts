/**
 * Hermes conversations over its TUI gateway (ADR 0013).
 *
 * `python -m tui_gateway.entry` is Hermes's own conversation surface — the one its TUI, its
 * desktop app and its dashboard chat use — spoken as newline-delimited JSON-RPC over stdio
 * (`tui_gateway/AGENTS.md`, `apps/shared/src/gateway-contract.openrpc.json` in Hermes's MIT
 * source). Unlike the API server's run surface it carries the model's reasoning, each
 * tool's arguments and result, and the questions the agent asks.
 *
 * Three kinds of frame arrive on stdout:
 *
 *   {"id": 7, "result": …}                       the answer to one of our calls
 *   {"method": "event", "params": {type, session_id, payload}}
 *   {"id": "srq-3", "method": "clarify", "params": {session_id, …}}
 *                                                 Hermes asking the person; it waits for
 *                                                 our `{"id": "srq-3", "result": …}`
 *
 * One process serves every conversation; each is a live session id inside it, and the
 * stored id (`stored_session_id`) is what continues it after a restart.
 *
 * One process also serves **every profile** (ADR 0014 stage 3). `session.create` and
 * `session.resume` take a `profile`: Hermes then binds that profile's home for the session's
 * build and for every turn — its `config.yaml` (model, providers, MCP), its `.env` over the
 * process environment, `SOUL.md`, `memories/`, skills and its own `state.db` — and a resume
 * looks the stored id up in that profile's store (adopting one left in the default store by
 * an older hub). No `profile` is the process's own home: Hermes's `default`.
 */
import { derived } from '@corehub/contracts';
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import { HubError } from '../../../lib/errors.js';
import { EventQueue } from './event-queue.js';
import {
  SubagentSignals,
  hermesLiveSubagent,
  hermesSubagentSignal,
  type LiveSubagent,
  type SubagentControl,
  type SubagentSignal,
  type SubagentTailText,
} from './subagents.js';
import type {
  AgentEvent,
  AgentSession,
  CompressOutcome,
  ContextBreakdown,
  FallbackModel,
  OneshotRequest,
  PromptInput,
} from './types.js';

type Json = Record<string, unknown>;

export interface TuiFrame {
  jsonrpc?: '2.0';
  id?: number | string;
  method?: string;
  params?: Json;
  result?: unknown;
  error?: { code?: number; message?: string } | null;
}

/** What one live session id hands the channel when it attaches. */
export interface TuiSessionHandlers {
  event(type: string, payload: Json): void;
  request(method: string, params: Json): Promise<Json>;
  /** Whether this conversation has a turn in flight (a question waiting counts). */
  busy?(): boolean;
}

/** One running `tui_gateway`, shared by every conversation. */
export interface TuiChannel {
  readonly alive: boolean;
  /** The process's id, for the Performance screen; absent for a scripted channel. */
  readonly pid?: number | null;
  /**
   * Whether closing it now would cut something short: a conversation on it has a turn in
   * flight, or a call is still waiting for its answer. The runtime asks before it recycles
   * a gateway that was started with keys that have since changed.
   */
  readonly busy: boolean;
  request(method: string, params: Json): Promise<Json>;
  /** Events and requests for one live session id. Returns the unsubscribe. */
  attach(sessionId: string, handlers: TuiSessionHandlers): () => void;
  /** Called once when the process is gone, so its sessions can stop pretending. */
  onExit(listener: (reason: string) => void): () => void;
  close(): Promise<void>;
}

export interface Spawned {
  pid?: number | undefined;
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
  stderr?: NodeJS.ReadableStream | null;
  kill(): void;
  on(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
}

export interface StdioChannelOptions {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  /** Injected in tests. */
  spawn?: (
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    cwd?: string,
  ) => Spawned;
  /**
   * How long to wait for `gateway.ready`. Past it the child is stopped, so the next call starts
   * a fresh one instead of every later call failing on a start that was given up on.
   */
  readyTimeoutMs?: number;
  /** Told once, when `gateway.ready` arrives, how long the start took. */
  onReady?: (elapsedMs: number) => void;
  /**
   * How long, after the process exits, to wait for its last stderr lines — Node can report
   * the exit before the pipe is drained, and the line that says why is the last one.
   */
  exitGraceMs?: number;
  log?: (message: string, detail?: unknown) => void;
  /**
   * Every line of the gateway's stderr — Hermes's own log — for the Logs screen's ring
   * (`lib/log-ring.ts`), which is bounded; it still never reaches the hub's log volume.
   */
  onStderrLine?: (line: string) => void;
}

const defaultSpawn = (
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd?: string,
): Spawned =>
  nodeSpawn(command, [...args], {
    env,
    ...(cwd ? { cwd } : {}),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  }) as ChildProcess as unknown as Spawned;

/** The channel over a child's stdio. Calls made before `gateway.ready` wait for it. */
export function stdioTuiChannel(options: StdioChannelOptions): TuiChannel {
  const child = (options.spawn ?? defaultSpawn)(
    options.command,
    options.args,
    options.env,
    options.cwd,
  );
  let alive = true;
  /** The process is gone and its last stderr lines are being read: accept nothing new. */
  let exiting = false;
  let counter = 0;
  const pending = new Map<number, { resolve: (value: Json) => void; reject: (e: Error) => void }>();
  const sessions = new Map<string, TuiSessionHandlers>();
  const exitListeners = new Set<(reason: string) => void>();
  let markReady: () => void = () => {};
  let failReady: (error: Error) => void = () => {};
  const ready = new Promise<void>((resolve, reject) => {
    markReady = resolve;
    failReady = reject;
  });
  // A rejection nobody awaits yet (the process died before the first call) must not crash.
  ready.catch(() => undefined);
  const startedAt = Date.now();
  const readyTimer = setTimeout(() => {
    // A child that never said ready is given up on for good: left alive, it would be handed to
    // every later call with this rejected start, and each would fail at once until it exited.
    const reason = 'the Hermes TUI gateway did not start';
    gone(reason);
    child.kill();
  }, options.readyTimeoutMs ?? 60_000);
  readyTimer.unref?.();

  const write = (frame: TuiFrame) => {
    if (!alive || exiting) return;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
  };

  const gone = (reason: string) => {
    if (!alive) return;
    alive = false;
    clearTimeout(readyTimer);
    failReady(new Error(reason));
    for (const call of pending.values()) call.reject(new Error(reason));
    pending.clear();
    for (const listener of exitListeners) listener(reason);
  };

  // stderr is Hermes's log; kept out of the protocol and out of the hub's own log volume —
  // except the one line the gateway prints on its way out. Every exit path of
  // `tui_gateway/entry.py` is `sys.exit(0)`, so the code says nothing; the reason is the
  // `[gateway-exit] …` or `[gateway-signal] …` line it writes to stderr just before.
  const exitReasons = stderrExitReasons(child.stderr, options.onStderrLine);

  child.on('exit', (code, signal) => {
    const report = () => {
      const why = exitReasons.last();
      const status = signal ?? `code ${code ?? '?'}`;
      gone(`the Hermes TUI gateway exited (${why ? `${status}: ${why}` : status})`);
    };
    if (!alive) return;
    exiting = true;
    exitReasons.drained(options.exitGraceMs ?? 250).then(report, report);
  });
  // A write racing the exit fails with EPIPE; the exit above already says what happened.
  child.stdin.on('error', () => undefined);

  createInterface({ input: child.stdout }).on('line', (line) => {
    let frame: TuiFrame;
    try {
      frame = JSON.parse(line) as TuiFrame;
    } catch {
      return; // not a protocol line
    }
    if (frame.method === 'event') {
      const params = (frame.params ?? {}) as { type?: string; session_id?: string; payload?: Json };
      if (params.type === 'gateway.ready') {
        clearTimeout(readyTimer);
        markReady();
        options.onReady?.(Date.now() - startedAt);
        return;
      }
      const target = params.session_id ? sessions.get(params.session_id) : undefined;
      target?.event(String(params.type ?? ''), params.payload ?? {});
      return;
    }
    if (frame.method && frame.id !== undefined) {
      // Hermes asks the person something. Nobody attached means nobody can answer: say
      // so at once rather than leave the agent thread blocked until its own timeout.
      const sid = String((frame.params ?? {}).session_id ?? '');
      const target = sessions.get(sid);
      const id = frame.id;
      if (!target) {
        write({ id, error: { code: -32601, message: 'no client is attached to this session' } });
        return;
      }
      target
        .request(frame.method, frame.params ?? {})
        .then((result) => write({ id, result }))
        .catch((error: unknown) =>
          write({
            id,
            error: {
              code: -32000,
              message: error instanceof Error ? error.message : String(error),
            },
          }),
        );
      return;
    }
    if (typeof frame.id === 'number') {
      const call = pending.get(frame.id);
      if (!call) return;
      pending.delete(frame.id);
      if (frame.error)
        call.reject(new TuiError(frame.error.code ?? 0, frame.error.message ?? 'error'));
      else call.resolve((frame.result ?? {}) as Json);
    }
  });

  return {
    get alive() {
      return alive && !exiting;
    },
    get pid() {
      return child.pid ?? null;
    },
    get busy() {
      if (!alive || exiting) return false;
      if (pending.size > 0) return true;
      for (const handlers of sessions.values()) if (handlers.busy?.()) return true;
      return false;
    },
    async request(method, params) {
      await ready;
      if (!alive || exiting) throw new Error('the Hermes TUI gateway is not running');
      const id = ++counter;
      return new Promise<Json>((resolve, reject) => {
        pending.set(id, { resolve, reject });
        write({ id, method, params });
      });
    },
    attach(sessionId, handlers) {
      sessions.set(sessionId, handlers);
      return () => {
        if (sessions.get(sessionId) === handlers) sessions.delete(sessionId);
      };
    },
    onExit(listener) {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    async close() {
      gone(TUI_STOPPED);
      child.kill();
    },
  };
}

/** The reason `close()` gives: the hub stopped the gateway itself, nothing went wrong. */
export const TUI_STOPPED = 'the Hermes TUI gateway was stopped';

const EXIT_MARKER = /^\[gateway-(exit|signal)\]\s*(.*)$/;
/** Enough for "why did it stop"; a marker line is a fixed phrase, never a payload. */
const EXIT_REASONS_KEPT = 3;
const EXIT_REASON_MAX = 200;
/** A line longer than this is Hermes's log, not a marker; it is skipped, not buffered. */
const STDERR_LINE_MAX = 4096;

/**
 * Reads the gateway's stderr for its exit markers, keeping the last few, and hands every
 * line to `onLine` (the Logs screen's bounded ring) — nothing else of the stream is kept or
 * logged, and memory stays bounded however much it writes.
 */
function stderrExitReasons(
  stream: NodeJS.ReadableStream | null | undefined,
  onLine?: (line: string) => void,
): {
  last(): string | null;
  /** Resolves once stderr has ended, or after `graceMs`, whichever is first. */
  drained(graceMs: number): Promise<void>;
} {
  const reasons: string[] = [];
  let ended = !stream;
  const endWaiters: Array<() => void> = [];
  if (stream) {
    const decoder = new StringDecoder('utf8');
    let carry = '';
    let skipping = false;
    const line = (text: string) => {
      const trimmed = text.trimEnd();
      if (trimmed && onLine) {
        try {
          onLine(trimmed);
        } catch {
          // the ring is a convenience; the exit reason is not
        }
      }
      const match = EXIT_MARKER.exec(text.trim());
      if (!match) return;
      const detail = (match[2] ?? '').slice(0, EXIT_REASON_MAX);
      reasons.push(match[1] === 'signal' ? `signal ${detail}` : detail);
      if (reasons.length > EXIT_REASONS_KEPT) reasons.shift();
    };
    stream.on('data', (chunk: Buffer | string) => {
      const parts = (carry + (typeof chunk === 'string' ? chunk : decoder.write(chunk))).split(
        '\n',
      );
      carry = parts.pop() ?? '';
      for (const part of parts) {
        if (skipping) skipping = false;
        else line(part);
      }
      if (carry.length > STDERR_LINE_MAX) {
        carry = '';
        skipping = true;
      }
    });
    const finish = () => {
      if (ended) return;
      ended = true;
      if (carry && !skipping) line(carry);
      carry = '';
      for (const waiter of endWaiters.splice(0)) waiter();
    };
    stream.on('end', finish);
    stream.on('close', finish);
    stream.on('error', finish);
  }
  return {
    last: () => reasons[reasons.length - 1] ?? null,
    drained(graceMs) {
      if (ended) return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimeout(resolve, graceMs);
        timer.unref?.();
        endWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

/** An error the gateway answered with, code and all (`4090`: the session is busy elsewhere). */
export class TuiError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'TuiError';
  }
}

/** Hermes marks its suggested choice this way; the card shows it, the answer drops it. */
const RECOMMENDED = / \(Recommended\)$/i;
const MAX_OUTPUT = 64 * 1024;

/** How long the adapter waits for Hermes's `session.history` before inferring a turn's kind. */
const HISTORY_TIMEOUT_MS = 15_000;

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}

/**
 * The picture Hermes's own `image_generate` tool drew, or null. Its answer is
 * `{"success": true, "image": "<path>", …}` (Hermes's MIT source, `tools/image_generation_tool.py`
 * and `agent/image_gen_provider.py` `success_response`); a backend that saves the file — the
 * hub's `corehub-images` among them — gives an absolute path under Hermes's `cache/images/`
 * (`cache/generated/images/` from v0.21.6),
 * one that answers with a link gives a URL, which is left to the model's words.
 */
export function producedImageOf(tool: string, result: unknown): string | null {
  if (tool !== 'image_generate' || !result || typeof result !== 'object') return null;
  const answer = result as { success?: unknown; image?: unknown };
  if (answer.success !== true || typeof answer.image !== 'string') return null;
  const image = answer.image.trim();
  return image.startsWith('/') ? image : null;
}

function capped(value: string | null): string | null {
  return value && value.length > MAX_OUTPUT ? `${value.slice(0, MAX_OUTPUT)}…` : value;
}

/**
 * One conversation. `open()` creates it — or resumes the stored one this hub kept — before
 * the first turn, because the runner records `id` as soon as the session exists.
 */
export class HermesTuiSession implements AgentSession {
  private readonly queue = new EventQueue();
  private detach: () => void = () => {};
  private stopExit: () => void = () => {};
  private turn: { resolve: (stopReason: string) => void } | null = null;
  private readonly approvals = new Map<string, (choice: string) => void>();
  private readonly questions = new Map<string, (answer: string | null) => void>();
  private readonly openTools: Array<{ id: string; name: string }> = [];
  private readonly subagentSignals = new SubagentSignals();
  private counter = 0;
  private isClosed = false;
  /**
   * Hermes reports the usage of its whole live session on every `message.complete` (its
   * counters add up across turns), while a hub run is one turn. What was reported for the
   * earlier turns is kept here and subtracted, so each run records its own tokens.
   */
  private reported = { input: 0, output: 0, reasoning: 0, prompt: 0 };

  /**
   * The turn in flight, as the hub asked for it: the model and provider it named, and the
   * fallback chain (contract decision §54), so a switch Hermes makes can be said in the hub's
   * names. `notes` are Hermes's own "Model fallback" lines from this turn.
   */
  private asked: {
    model: string | null;
    provider: string | null;
    slug: string | null;
    fallbacks: readonly FallbackModel[];
    notes: FallbackNote[];
  } = { model: null, provider: null, slug: null, fallbacks: [], notes: [] };

  /** Hermes said it is compressing inside the turn in flight; `finished` is still owed. */
  private compressing = false;

  /**
   * Background delegations of the run in flight (Hermes's `delegate_task` answered
   * `{status: "dispatched", mode: "background"}`), each with its subagents still running.
   * Their results do not come back in this turn: Hermes keeps them until the session is idle and
   * then starts a turn of its own to deliver them (`tui_gateway/session_notifications.py`).
   * The run is the one that asked for them, so it stays open until that turn has answered.
   */
  private readonly background = new Map<string, BackgroundDelegation>();

  /**
   * The run's own model turn has ended (`message.complete`) with background work owed. The run is
   * not finished: what Hermes said so far is an interim note, not the answer.
   */
  private awaiting = false;

  /**
   * A turn Hermes started by itself (`message.start` while no prompt of the hub's is pending):
   * `joined` when it carries the background results of the run that is awaiting them; `orphan`
   * when no run is waiting (a `/loop` tick, a kanban note, a result whose run was stopped). An
   * orphan turn belongs to no run, so nothing of it may reach the next run's stream.
   */
  private agentTurn: 'none' | 'pending' | 'joined' | 'orphan' = 'none';

  /**
   * Frames of a turn Hermes started by itself while a run awaits (`pending`), held until Hermes
   * says what the turn was (`classify`), then replayed as the run's (`joined`) or nobody's.
   */
  private readonly held: Array<{ type: string; payload: Json }> = [];
  private classifying = false;

  /** What the delivery turn in progress carried, when Hermes said (`session.history`). */
  private carried: { delegationId: string; notice: boolean } | null = null;

  /** The last delivery turn's `message.complete`, should the run have to end on it. */
  private lastJoined: Json | null = null;

  /**
   * Every subagent of the awaiting run has ended but Hermes has not started the turn that
   * delivers them. Not a wait for the answer (that is event-driven): a ceiling for a delivery that
   * never comes, so such a run fails instead of hanging or passing as a success.
   */
  private deliveryGuard: ReturnType<typeof setTimeout> | null = null;

  /** Subagents of the run whose end was already counted (a repeated end counts once). */
  private readonly completedSubagents = new Set<string>();

  /**
   * Hermes's session totals as of the run's last `message.complete`, and what turns that were not
   * the run's (orphans while it awaited) spent since: set aside from the run's own count.
   */
  private lastSeen: UsageTotals | null = null;
  private excluded: UsageTotals = { input: 0, output: 0, reasoning: 0, prompt: 0 };

  /**
   * Hermes builds a session's agent after `session.create` has answered, and says so with
   * `session.info` (or `error` when the build failed). A one-shot lends that agent's model, so
   * it waits for this; a turn does not need to, Hermes holds the prompt until the build ends.
   */
  private built = false;
  private readonly builtWaiters = new Set<(ok: boolean) => void>();

  /** What this conversation is running on, so a turn that names something else switches. */
  private current: { model: string | null; provider: string | null; effort: string | null } = {
    model: null,
    provider: null,
    effort: null,
  };

  private constructor(
    private readonly channel: TuiChannel,
    private readonly liveId: string,
    private readonly storedId: string,
  ) {}

  /**
   * `sessionRef` is the stored id this conversation had, or `null` for a new one. A stored
   * id Hermes no longer knows starts a fresh conversation rather than failing the turn.
   */
  static async open(
    channel: TuiChannel,
    sessionRef: string | null,
    options: {
      model?: string | null;
      provider?: string | null;
      reasoningEffort?: string | null;
      /** The Hermes profile the conversation runs in; absent or `default` = the root home. */
      profile?: string | null;
      /** The conversation's working folder, where its tools run. */
      cwd?: string | null;
    } = {},
  ): Promise<HermesTuiSession> {
    const scope = profileParams(options.profile);
    let result: Json | null = null;
    let resumed = false;
    if (sessionRef) {
      try {
        result = await channel.request('session.resume', {
          session_id: sessionRef,
          omit_messages: true,
          ...scope,
        });
        resumed = !!result?.session_id;
      } catch {
        result = null;
      }
    }
    if (!result?.session_id) {
      result = await channel.request('session.create', {
        source: derived.serviceName,
        ...scope,
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.reasoningEffort && options.reasoningEffort !== 'none'
          ? { reasoning_effort: options.reasoningEffort }
          : {}),
      });
    }
    const liveId = String(result.session_id);
    const storedId = String(result.stored_session_id ?? sessionRef ?? liveId);
    if (resumed && options.cwd && workingFolderOf(result) !== options.cwd) {
      // A conversation stored before the hub named its folder (or somewhere else) runs its
      // tools where the hub keeps the session's files from now on. Best effort: a folder
      // Hermes refuses leaves the conversation where it was rather than failing the turn.
      await channel
        .request('session.cwd.set', { session_id: liveId, cwd: options.cwd })
        .catch(() => undefined);
    }
    const session = new HermesTuiSession(channel, liveId, storedId);
    session.current = {
      model: options.model ?? null,
      provider: options.provider ?? null,
      effort: options.reasoningEffort ?? null,
    };
    session.detach = channel.attach(liveId, {
      event: (type, payload) => session.onEvent(type, payload),
      request: (method, params) => session.onRequest(method, params),
      busy: () => session.turn !== null,
    });
    session.stopExit = channel.onExit((reason) => session.onExit(reason));
    return session;
  }

  get id(): string {
    return this.storedId;
  }

  get closed(): boolean {
    return this.isClosed || !this.channel.alive;
  }

  /**
   * Hermes's delegations (contract decision §56): its `subagent.*` events, and its calls to
   * list, stop, steer and read a subagent of this session. The calls name the live session,
   * which is what Hermes checks the caller's authority against.
   */
  readonly subagents: SubagentControl = {
    support: 'full',
    watch: (listener) => this.subagentSignals.watch(listener),
    list: async (): Promise<LiveSubagent[]> => {
      if (this.closed) return [];
      const result = await this.channel.request('subagent.list', { session_id: this.liveId });
      const rows = Array.isArray(result.subagents) ? result.subagents : [];
      return rows.map(hermesLiveSubagent).filter((row): row is LiveSubagent => row !== null);
    },
    interrupt: async (id) => {
      if (this.closed) return false;
      const result = await this.channel.request('subagent.interrupt', {
        session_id: this.liveId,
        subagent_id: id,
      });
      return result.found === true;
    },
    steer: async (id, note) => {
      if (this.closed) return 'rejected';
      const result = await this.channel.request('subagent.steer', {
        session_id: this.liveId,
        subagent_id: id,
        text: note,
      });
      return result.status === 'queued' ? 'queued' : 'rejected';
    },
    tail: async (id): Promise<SubagentTailText> => {
      const none = { available: false, text: '', truncated: false };
      if (this.closed) return none;
      const result = await this.channel.request('subagent.tail', {
        session_id: this.liveId,
        subagent_id: id,
      });
      if (result.available !== true) return none;
      return {
        available: true,
        text: typeof result.text === 'string' ? result.text : '',
        truncated: result.truncated === true,
      };
    },
  };

  stream(): AsyncIterable<AgentEvent> {
    return this.queue.iterator();
  }

  async send(prompt: PromptInput): Promise<{ stopReason: string }> {
    if (this.closed) throw new HubError('state_invalid', { message: 'Hermes session is closed' });
    if (this.turn) throw new HubError('already_running', { details: { session: this.storedId } });
    const done = new Promise<string>((resolve) => {
      this.turn = { resolve };
    });
    this.asked = {
      model: prompt.model ?? null,
      provider: prompt.modelProvider ?? null,
      slug: prompt.modelProviderSlug ?? null,
      fallbacks: prompt.fallbacks ?? [],
      notes: [],
    };
    try {
      await this.select(prompt);
      const text = await this.commandTurn(prompt);
      if (text === null) {
        // The command answered with output of its own: that is the whole turn.
        this.end('completed');
      } else {
        await this.channel.request('prompt.submit', { session_id: this.liveId, text });
      }
    } catch (error) {
      this.turn = null;
      throw error;
    }
    const stopReason = await done;
    return { stopReason };
  }

  /**
   * A message that starts with one of Hermes's own commands (`/goal`, `/plan`, `/learn`,
   * `/skill <name>`) is Hermes's to carry out, not text for the model (decision §57). Hermes's
   * `command.dispatch` answers with a prompt to run — the plan prompt, the skill loaded into
   * the turn — or with output of its own, which is then the turn's whole reply (`null` here).
   * Anything else goes to the model exactly as typed.
   *
   * The command is read from the message's own first text block, so the lines the hub adds
   * after it (attachments, where to write files) still reach the turn it becomes.
   */
  private async commandTurn(prompt: PromptInput): Promise<string | null> {
    const typed = prompt.blocks?.find((block) => block.type === 'text')?.text ?? prompt.text;
    const command = agentCommandOf(typed);
    if (!command) return prompt.text;
    let result: Json;
    try {
      result = await this.channel.request('command.dispatch', {
        session_id: this.liveId,
        name: command.name,
        arg: command.arg,
      });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      throw new Error(`/${command.typed}: ${why}`, { cause: error });
    }
    const kind = String(result.type ?? '');
    const message = text(result.message);
    if ((kind === 'send' || kind === 'skill') && message) {
      const after = prompt.text.startsWith(typed) ? prompt.text.slice(typed.length) : '';
      return `${message}${after}`;
    }
    const output =
      text(result.output) ?? text(result.notice) ?? text(result.display) ?? text(result.target);
    this.queue.push({ type: 'message.delta', text: output?.trim() ? output : `/${command.typed}` });
    this.queue.push({ type: 'run.completed', stopReason: 'completed' });
    return null;
  }

  /**
   * Hermes's `session.compress` (decision §57): only between turns. Its answer carries the
   * before/after estimate and the window as it now stands, which is what the meter shows.
   */
  async compress(focus: string | null): Promise<CompressOutcome> {
    if (this.closed) throw new HubError('state_invalid', { message: 'Hermes session is closed' });
    if (this.turn) throw new HubError('already_running', { details: { session: this.storedId } });
    let result: Json;
    try {
      result = await this.channel.request('session.compress', {
        session_id: this.liveId,
        ...(focus?.trim() ? { focus_topic: focus.trim() } : {}),
      });
    } catch (error) {
      if (error instanceof TuiError && error.code === 4009) {
        throw new HubError('already_running', { details: { session: this.storedId } });
      }
      throw error;
    }
    return compressOutcomeOf(result);
  }

  /**
   * Hermes's `session.context_breakdown` (decision §102): the window split by what fills it,
   * counted by Hermes without a provider call. Before Hermes has built the agent it answers
   * no categories, which is what the hub passes on.
   */
  async contextBreakdown(): Promise<ContextBreakdown | null> {
    if (this.closed) return null;
    const result = await this.channel.request('session.context_breakdown', {
      session_id: this.liveId,
    });
    return contextBreakdownOf(result);
  }

  /** Hermes's `session.steer`: read after the next tool call; the turn is not interrupted. */
  async steer(guidance: string): Promise<'queued' | 'rejected'> {
    if (this.closed || !this.turn) return 'rejected';
    try {
      const result = await this.channel.request('session.steer', {
        session_id: this.liveId,
        text: guidance,
      });
      return result.status === 'queued' ? 'queued' : 'rejected';
    } catch (error) {
      // 4010: the agent is not built yet, so there is nothing to steer — a message instead.
      if (error instanceof TuiError) return 'rejected';
      throw error;
    }
  }

  /**
   * The model and reasoning effort are per turn in the hub (the composer can change them
   * between messages). Hermes keeps them per session, so a turn that names something else
   * switches this session first — `--session`, so Hermes's own default stays as it is.
   */
  private async select(prompt: PromptInput): Promise<void> {
    const model = prompt.model ?? null;
    const provider = prompt.modelProvider ?? null;
    if (model && (model !== this.current.model || provider !== this.current.provider)) {
      await this.channel.request('config.set', {
        session_id: this.liveId,
        key: 'model',
        value: `${model}${provider ? ` --provider ${provider}` : ''} --session`,
      });
      this.current.model = model;
      this.current.provider = provider;
    }
    const effort = prompt.reasoningEffort ?? null;
    if (effort && effort !== 'none' && effort !== this.current.effort) {
      await this.channel.request('config.set', {
        session_id: this.liveId,
        key: 'reasoning',
        value: effort,
        scope: 'session',
      });
      this.current.effort = effort;
    }
  }

  /**
   * One question for this conversation's model, with no tools and no turn: Hermes's
   * `llm.oneshot` (`tui_gateway/methods_session.py`, `agent/oneshot.py` in its MIT source)
   * calls the model once with the session's provider, model and key, offers it no tools and
   * writes nothing to the conversation or to `state.db`. The session's agent has to be built
   * for its model to be lent — without it Hermes would answer on the root profile's
   * auxiliary model — so this waits for the build first. `null` when nothing usable came back.
   */
  async oneshot(request: OneshotRequest): Promise<string | null> {
    if (this.closed) throw new HubError('state_invalid', { message: 'Hermes session is closed' });
    if (!(await this.whenBuilt(request.timeoutMs))) return null;
    const result = await this.channel.request('llm.oneshot', {
      session_id: this.liveId,
      input: request.prompt,
      task: 'title_generation',
      max_tokens: request.maxTokens,
    });
    const answer = typeof result.text === 'string' ? result.text.trim() : '';
    return answer === '' ? null : answer;
  }

  private whenBuilt(timeoutMs: number): Promise<boolean> {
    if (this.built) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => settle(false), timeoutMs);
      const settle = (ok: boolean) => {
        clearTimeout(timer);
        this.builtWaiters.delete(settle);
        resolve(ok);
      };
      this.builtWaiters.add(settle);
    });
  }

  private markBuilt(ok: boolean): void {
    if (ok) this.built = true;
    for (const waiter of [...this.builtWaiters]) waiter(ok);
  }

  async respond(approvalId: string, optionId: string): Promise<void> {
    const answer = this.approvals.get(approvalId);
    if (!answer) throw new HubError('state_invalid', { details: { reason: 'unknown_approval' } });
    this.approvals.delete(approvalId);
    answer(optionId);
  }

  async answer(questionId: string, reply: string | null): Promise<void> {
    const answer = this.questions.get(questionId);
    if (!answer) throw new HubError('state_invalid', { details: { reason: 'unknown_question' } });
    this.questions.delete(questionId);
    answer(reply);
  }

  async interrupt(): Promise<void> {
    if (!this.turn || this.closed) return;
    // Waiting on background work, with no turn of the run's own running (none, or a turn Hermes
    // started that is not this run's): nothing will end the run but the hub.
    const waitingOnly = this.awaiting && this.agentTurn !== 'joined';
    await this.channel
      .request('session.interrupt', { session_id: this.liveId })
      .catch(() => undefined);
    if (!waitingOnly) return;
    // No model turn is running, so Hermes has no `message.complete` to send: the run waits only
    // on its background subagents. Stop them, and end the run as the person asked.
    for (const id of this.backgroundSubagents()) {
      await this.channel
        .request('subagent.interrupt', { session_id: this.liveId, subagent_id: id })
        .catch(() => undefined);
    }
    if (this.turn && this.awaiting && this.agentTurn !== 'joined') {
      this.queue.push({ type: 'run.completed', stopReason: 'cancelled', interrupted: true });
      this.end('cancelled');
    }
  }

  /**
   * Whatever Hermes said after the hub's last run ended belongs to no run (decision §56 note):
   * the runner calls this before it starts reading a new one.
   */
  discardStale(): void {
    this.queue.discardBuffered();
  }

  async close(): Promise<void> {
    if (this.isClosed) return;
    this.isClosed = true;
    this.markBuilt(false);
    this.subagentSignals.endAll();
    this.detach();
    this.stopExit();
    if (this.channel.alive) {
      await this.channel
        .request('session.close', { session_id: this.liveId })
        .catch(() => undefined);
    }
    this.queue.end();
  }

  // ------------------------------------------------------------ from Hermes

  private onEvent(type: string, payload: Json): void {
    if (this.awaiting) this.touchDeliveryGuard();
    if (type.startsWith('subagent.')) {
      // Not part of the turn: a subagent can outlive it (asynchronous delegation). Any word from a
      // subagent of the awaiting run (its thinking and progress too) is a sign it still works.
      const named = text(payload.delegation_id);
      if (this.awaiting && (!named || this.background.get(named)?.confirmed)) {
        this.touchDeliveryGuard();
      }
      const signal = hermesSubagentSignal(type, payload);
      if (signal) {
        this.subagentSignals.emit(signal);
        this.trackBackground(signal);
      }
      return;
    }
    if (type === 'session.info' || type === 'message.complete') this.markBuilt(true);
    if (this.holding()) {
      // One turn Hermes starts may be announced twice before it says anything (seen on
      // v2026.9.14: a second `message.start` right after the first). A start while the held turn
      // has not ended opens no new turn; a start after its end (a race, see `classify`) does.
      if (
        type === 'message.start' &&
        !this.held.some((frame) => frame.type === 'message.complete')
      ) {
        return;
      }
      // Held until Hermes has said what this turn is; nothing of it reaches a run before.
      this.held.push({ type, payload });
      if (type === 'message.complete' && !this.classifying) void this.classify();
      return;
    }
    if (type === 'message.start') {
      this.onMessageStart();
      return;
    }
    if (this.agentTurn === 'orphan') {
      // A turn Hermes started with no run of the hub's waiting for it: none of it is any run's.
      if (type === 'message.complete') this.endOrphan(payload);
      return;
    }
    switch (type) {
      case 'message.delta': {
        const delta = text(payload.text);
        if (!delta) return;
        // Once the run has background work, a turn's words are held until the turn ends: they
        // are the answer only if the run ends with that turn; otherwise they were a progress
        // note ("I'm reviewing the drafts…") and must not become part of the answer.
        if (this.holdsWords()) this.pendingWords += delta;
        else this.queue.push({ type: 'message.delta', text: delta });
        return;
      }
      case 'reasoning.delta': {
        // The model's own reasoning. `reasoning.available` is not: it is the reply's text
        // again (`_relay_thinking`), and `thinking.delta` is a decorative status line.
        const delta = text(payload.text);
        if (delta) this.queue.push({ type: 'reasoning.delta', text: delta });
        return;
      }
      case 'tool.start': {
        const id = String(payload.tool_id ?? `tool-${++this.counter}`);
        const name = String(payload.name ?? 'tool');
        this.openTools.push({ id, name });
        const preview = text(payload.context) ?? text(payload.preview);
        this.queue.push({
          type: 'tool.started',
          id,
          name,
          title: preview ?? name,
          kind: name,
          input: (payload.args as Json | null) ?? (preview ? { preview } : {}),
          raw: payload,
        });
        return;
      }
      case 'tool.complete': {
        const id = String(payload.tool_id ?? '');
        const at = this.openTools.findIndex((tool) => tool.id === id);
        if (at >= 0) this.openTools.splice(at, 1);
        const result = payload.result as Json | null | undefined;
        const failed =
          !!result &&
          typeof result === 'object' &&
          (result.success === false || (typeof result.error === 'string' && result.error !== ''));
        this.queue.push({
          type: failed ? 'tool.failed' : 'tool.completed',
          id,
          title: String(payload.name ?? 'tool'),
          output: capped(text(payload.result_text) ?? text(payload.summary) ?? text(result)),
          raw: payload,
        });
        const picture = failed ? null : producedImageOf(String(payload.name ?? ''), result);
        if (picture) this.queue.push({ type: 'file.produced', path: picture, toolId: id });
        const dispatched = failed
          ? null
          : backgroundDelegationOf(String(payload.name ?? ''), result, text(payload.result_text));
        if (dispatched && this.turn) {
          const entry = this.background.get(dispatched.id) ?? newDelegation(true);
          entry.confirmed = true;
          entry.count = dispatched.count;
          this.background.set(dispatched.id, entry);
        }
        return;
      }
      case 'status.update': {
        // Hermes says so when it moves down its `fallback_providers` (contract decision §54).
        const note = parseFallbackNote(text(payload.text));
        if (note && this.turn) this.asked.notes.push(note);
        // Hermes compressing on its own inside a turn (`_status_update`, re-tagged
        // `compacting` for auto-compaction). A manual compress says the same between turns;
        // that one is the hub's own call, reported where it is made.
        if (!this.turn) return;
        const kind = String(payload.kind ?? '');
        if (kind === 'compressing' || kind === 'compacting') {
          if (!this.compressing) {
            this.compressing = true;
            this.queue.push({ type: 'compression', phase: 'started' });
          }
        } else {
          this.compressionDone();
        }
        return;
      }
      case 'message.complete': {
        this.compressionDone();
        // A completion no run is listening for (a repeat, or one that came after its run ended)
        // must not end the next run: before §56's note it was read as that run's whole answer.
        if (!this.turn) return;
        const joined = this.agentTurn === 'joined';
        this.agentTurn = 'none';
        // Hermes delivers one background delegation per turn of its own (delegations are
        // barriers: `tools/process_registry_notifications.py` `group_process_notifications`).
        let deliveredResults = false;
        if (joined) {
          const carried = this.carried;
          deliveredResults = !carried?.notice;
          this.carried = null;
          const entry = carried ? this.background.get(carried.delegationId) : undefined;
          if (carried && entry) {
            // Hermes said what this turn carried: a notice leaves its delegation owed.
            entry.deliveries += 1;
            if (!carried.notice) entry.delivered = true;
          } else {
            const usage = (payload.usage ?? null) as Json | null;
            const live =
              typeof usage?.active_subagents === 'number' ? usage.active_subagents : null;
            deliveredResults = this.markDelivered(live) !== 'notice';
          }
          this.lastJoined = payload;
        }
        const completed = ['complete', 'completed'].includes(String(payload.status ?? 'complete'));
        if (completed && this.backgroundOwed()) {
          // The model's turn ended, the run's background work has not answered: an interim
          // note so far. Keep the run open until Hermes delivers (`message.start` → joined).
          this.awaiting = true;
          // The parent's own turn and a failure notice are progress; a delivery that carried
          // results is part of the answer even while another delegation is still owed.
          this.releaseWords(deliveredResults ? 'answer' : 'progress');
          const usage = (payload.usage ?? null) as Json | null;
          if (usage) this.lastSeen = usageTotals(usage);
          this.reportContext(payload);
          this.armDeliveryGuard();
          return;
        }
        if (joined || this.awaiting) this.awaiting = false;
        this.releaseWords('answer');
        this.finish(payload);
        return;
      }
      case 'error': {
        // An error with no turn in flight is Hermes talking about the session, not a run —
        // its agent could not be built, for one.
        if (!this.turn) {
          if (!this.built) this.markBuilt(false);
          return;
        }
        this.releaseWords('progress');
        this.queue.push({
          type: 'run.failed',
          error: text(payload.message) ?? 'Hermes reported an error',
        });
        this.end('failed');
        return;
      }
      default:
        return;
    }
  }

  /**
   * Hermes says a model turn starts (`tui_gateway/prompt_turn.py`, and its notification poller
   * before a turn of its own). With a prompt of the hub's pending it is that prompt's turn. With
   * a run awaiting background results it is their delivery, part of that run. Otherwise nobody
   * in the hub asked for it.
   */
  private onMessageStart(): void {
    if (!this.turn) {
      this.agentTurn = 'orphan';
      return;
    }
    if (this.awaiting) {
      // Hermes's poller starts delivery turns, but also `/loop`, heartbeat and kanban turns, and
      // `message.start` says which by nothing. Hold the turn; when it ends, ask Hermes.
      this.agentTurn = 'pending';
    }
  }

  /** Words of the run's current turn, held because the run has background work (see delta). */
  private pendingWords = '';
  /** The last words said as progress, should the run have to end on that turn after all. */
  private lastProgress = '';
  /** Part of the run's answer has already been said (from a delivery turn). */
  private answered = false;

  private holdsWords(): boolean {
    if (!this.turn) return false;
    for (const entry of this.background.values()) if (entry.confirmed) return true;
    return false;
  }

  /**
   * The held words of a turn that has ended: the run's answer when the run ends with it, a
   * progress note otherwise. A progress note is said on the reasoning channel, which clients
   * show apart from the reply, so it never reads as part of the answer.
   */
  private releaseWords(as: 'answer' | 'progress'): void {
    const words = this.pendingWords;
    this.pendingWords = '';
    if (!words.trim()) return;
    if (as === 'progress') {
      this.lastProgress = words;
      this.queue.push({ type: 'reasoning.delta', text: words });
      return;
    }
    // A second part of the answer (another delegation's results) starts on its own paragraph.
    this.queue.push({
      type: 'message.delta',
      text: this.answered ? `\n\n${words.trimStart()}` : words,
    });
    this.answered = true;
  }

  /** Whether frames are being held for a turn whose kind Hermes has not said yet. */
  private holding(): boolean {
    return this.classifying || this.agentTurn === 'pending';
  }

  /**
   * What the held turn was. Hermes stamps the message that opened a delivery turn with
   * `display_kind: "async_delegation_complete"` and `display_metadata` naming its
   * `delegation_id` and how many tasks it reports (`task_count`): a batch's early failure notice
   * reports one of several (`tools/async_delegation.py` `push_task_failure_notice`,
   * `tui_gateway/session_notifications.py` `_async_delegation_display_metadata`; seen from the
   * real Hermes v0.22.5). A delivery of this run's own delegation joins the run; anything else is
   * nobody's. Only when Hermes cannot be asked does the adapter fall back to inferring it.
   */
  private async classify(): Promise<void> {
    this.classifying = true;
    let decided: 'joined' | 'orphan';
    this.carried = null;
    const startsBefore = this.held.filter((frame) => frame.type === 'message.start').length;
    const read = await this.lastOpening();
    // Hermes says `message.start` on this same stream before the next turn writes its opening, so
    // a start that arrived while history was read means the latest opening may be that next
    // turn's: the answer is not this turn's, and the adapter infers instead.
    const raced = this.held.filter((frame) => frame.type === 'message.start').length > startsBefore;
    const said = raced ? undefined : read;
    if (said === undefined) {
      decided = this.deliverable() ? 'joined' : 'orphan';
    } else if (said && said.kind === 'async_delegation_complete' && said.delegationId) {
      const entry = this.background.get(said.delegationId);
      if (this.turn && entry?.confirmed && !entry.delivered) {
        const notice = entry.count > 1 && said.taskCount !== null && said.taskCount < entry.count;
        this.carried = { delegationId: said.delegationId, notice };
        decided = 'joined';
      } else {
        decided = 'orphan';
      }
    } else {
      decided = 'orphan';
    }
    this.agentTurn = this.turn ? decided : 'orphan';
    this.classifying = false;
    // Replay what was held, in order; a turn that starts in it is held again.
    const frames = this.held.splice(0);
    for (const frame of frames) {
      if (this.holding()) this.held.push(frame);
      else this.onEvent(frame.type, frame.payload);
    }
  }

  /**
   * The message that opened the latest turn, as Hermes keeps it: its `display_kind` and the
   * delegation its metadata names. `undefined` when Hermes could not be asked (the adapter then
   * infers), `null` when it has no such message.
   */
  private async lastOpening(): Promise<
    | { kind: string | null; delegationId: string | null; taskCount: number | null }
    | null
    | undefined
  > {
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const answer = await Promise.race([
        this.channel.request('session.history', { session_id: this.liveId }),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), HISTORY_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]).finally(() => clearTimeout(timer));
      if (!answer || !Array.isArray(answer.messages)) return undefined;
      const rows = answer.messages as Json[];
      const opening = [...rows].reverse().find((row) => row.role === 'user');
      if (!opening) return null;
      const meta = (opening.display_metadata ?? null) as Json | null;
      return {
        kind: text(opening.display_kind),
        delegationId: text(meta?.delegation_id),
        taskCount: typeof meta?.task_count === 'number' ? meta.task_count : null,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * An orphan turn ended. Its tokens are spent by no run: between runs they move the baseline the
   * next run counts from; inside an awaiting run they are set aside from that run's count.
   */
  private endOrphan(payload: Json): void {
    this.agentTurn = 'none';
    const usage = (payload.usage ?? null) as Json | null;
    if (!usage) return;
    const totals = usageTotals(usage);
    if (this.turn && this.lastSeen) {
      for (const key of ['input', 'output', 'reasoning', 'prompt'] as const) {
        this.excluded[key] += Math.max(0, totals[key] - this.lastSeen[key]);
      }
      this.lastSeen = totals;
    } else {
      this.reported = totals;
    }
    if (this.awaiting) this.armDeliveryGuard();
  }

  /**
   * A subagent report, as far as it concerns the background work of the run in flight. A child
   * can say it started before its `delegate_task` call has answered (Hermes schedules the worker
   * first), so a delegation is kept from its first report and only counts once its dispatch says
   * it runs in the background (`confirmed`).
   */
  private trackBackground(signal: SubagentSignal): void {
    if (!this.turn) return;
    let entry = signal.delegationId ? this.background.get(signal.delegationId) : undefined;
    if (!entry && signal.delegationId && signal.phase === 'started') {
      entry = newDelegation(false);
      this.background.set(signal.delegationId, entry);
    }
    if (!entry && !signal.delegationId) {
      // An older Hermes that does not name the delegation: with one in flight it is that one.
      const confirmed = [...this.background.values()].filter((each) => each.confirmed);
      if (confirmed.length === 1) entry = confirmed[0];
    }
    if (!entry) return;
    this.touchDeliveryGuard();
    if (signal.phase === 'started') {
      if (!entry.running.has(signal.id)) entry.started += 1;
      entry.running.add(signal.id);
      entry.settledAt = null;
      return;
    }
    if (signal.phase !== 'completed') return;
    const repeated = this.completedSubagents.has(signal.id);
    entry.running.delete(signal.id);
    this.completedSubagents.add(signal.id);
    if (repeated) return; // a repeated end changes nothing, its tokens included
    if (signal.usage) {
      // Kept with its delegation: counted for the run only if the delegation is the run's.
      const model = signal.model ?? this.current.model ?? 'unknown';
      const spent = entry.usage.get(model) ?? { input: 0, output: 0, reasoning: 0 };
      spent.input += signal.usage.inputTokens ?? 0;
      spent.output += signal.usage.outputTokens ?? 0;
      spent.reasoning += signal.usage.reasoningTokens ?? 0;
      entry.usage.set(model, spent);
    }
    const now = Date.now();
    if (signal.status === 'failed' && entry.running.size > 0) {
      // A child of a batch failed while a sibling still runs: Hermes tells the parent now, in a
      // turn of its own, before the batch's result (`delegate_tool_dispatch.py`,
      // `async_delegation.py` `push_task_failure_notice`). One more delivery turn to expect.
      entry.pending.push({ at: now, kind: 'notice' });
    }
    if (entry.running.size === 0 && !entry.finalQueued) {
      entry.finalQueued = true;
      entry.settledAt = now;
      entry.pending.push({ at: now, kind: 'final' });
    }
  }

  /** Whether any background delegation of the run in flight has not been delivered yet. */
  private backgroundOwed(): boolean {
    for (const entry of this.background.values()) {
      if (entry.confirmed && !entry.delivered) return true;
    }
    return false;
  }

  /**
   * Whether a turn Hermes starts now can be a delivery: a background delegation whose subagents
   * have all ended and that is not delivered yet — or one whose subagents Hermes never reported
   * (an older Hermes), which can only be told by its delivery.
   */
  private deliverable(): boolean {
    for (const entry of this.background.values()) {
      if (!entry.confirmed || entry.delivered) continue;
      if (entry.pending.length > 0) return true;
      if (entry.started === 0) return true;
    }
    return false;
  }

  /**
   * What a delivery turn carried. Hermes queues them in order (a failure notice when it happens,
   * the delegation's result when its last child ends), so it is the earliest queued; a delegation
   * whose children Hermes never reported can only be told by its delivery. `live` is Hermes's
   * count of background units still running (`usage.active_subagents`), when it says: none left
   * means whatever was owed has been delivered, so a turn taken for a notice was the result.
   */
  private markDelivered(live: number | null): 'notice' | 'final' | null {
    const owed = [...this.background.values()].filter(
      (entry) => entry.confirmed && !entry.delivered,
    );
    const queued = owed
      .filter((entry) => entry.pending.length > 0)
      .sort((a, b) => (a.pending[0]?.at ?? 0) - (b.pending[0]?.at ?? 0));
    const entry = queued[0] ?? owed.find((each) => each.started === 0);
    if (!entry) return null;
    entry.deliveries += 1;
    const carried = entry.pending.shift();
    if (!carried || carried.kind === 'final' || live === 0) {
      entry.delivered = true;
      entry.pending.length = 0;
      return 'final';
    }
    return 'notice';
  }

  /** The background subagents of the run in flight that are still running. */
  private backgroundSubagents(): string[] {
    return [...this.background.values()]
      .filter((entry) => entry.confirmed)
      .flatMap((entry) => [...entry.running]);
  }

  /**
   * While the run awaits, Hermes says nothing on the run's own stream, so the engine's silence
   * timeout is paused for it (`awaitingBackground`). This is the bound instead: the run fails
   * when its background work has made no sign of progress — no subagent report, no delivery —
   * for a whole ceiling. Any report restarts it. Not a wait for the answer, which is
   * event-driven; a ceiling for work that stopped without a word.
   */
  private armDeliveryGuard(): void {
    // One ceiling for the whole wait, through Hermes's own turns too (Codex review,
    // 2026-11-28: a turn that started and never ended used to clear it, and the engine's timeout
    // is paused while the run waits, so the run could hang). Every frame from Hermes restarts it.
    if (this.deliveryGuard || !this.turn || !this.awaiting) return;
    this.deliveryGuard = setTimeout(() => {
      this.deliveryGuard = null;
      if (!this.turn || !this.awaiting) return;
      const stalledTurn = this.agentTurn !== 'none';
      this.releaseWords('progress');
      const owed = [...this.background.values()].filter((e) => e.confirmed && !e.delivered);
      if (
        !stalledTurn &&
        this.lastJoined &&
        owed.every((e) => e.deliveries > 0 && e.running.size === 0)
      ) {
        // Each owed delegation has had a delivery and nothing of it runs: what was still
        // expected was a failure notice Hermes did not send. The last delivery was the answer.
        for (const e of owed) e.delivered = true;
        this.awaiting = false;
        // The last delivery was the answer: its words go out as the reply after all.
        if (!this.answered && this.lastProgress.trim()) {
          this.queue.push({ type: 'message.delta', text: this.lastProgress });
        }
        this.finish(this.lastJoined);
        return;
      }
      this.queue.push({
        type: 'run.failed',
        error: stalledTurn
          ? 'a turn Hermes started while the run waited stopped without finishing'
          : this.backgroundSubagents().length > 0
            ? 'background subagents stopped reporting before they delivered a result'
            : 'Hermes ended the turn with background work still owed and never delivered its result',
      });
      this.end('failed');
    }, HermesTuiSession.deliveryCeilingMs);
    this.deliveryGuard.unref?.();
  }

  /** A sign of progress from the run's background work: the ceiling starts over. */
  private touchDeliveryGuard(): void {
    if (!this.deliveryGuard) return;
    this.clearDeliveryGuard();
    this.armDeliveryGuard();
  }

  private clearDeliveryGuard(): void {
    if (this.deliveryGuard) clearTimeout(this.deliveryGuard);
    this.deliveryGuard = null;
  }

  /**
   * Whether the run in flight is waiting only on its background work (no model turn running):
   * the engine pauses its silence timeout for it, and this adapter's own ceiling bounds it.
   */
  get awaitingBackground(): boolean {
    // While the run awaits, the adapter's own ceiling bounds it in every state (see the guard).
    return this.turn !== null && this.awaiting;
  }

  /**
   * How long an awaiting run may go without a sign of progress from its background work. The
   * engine's own default silence timeout, so nothing waits longer than before without a word.
   * A static so a test can shorten it.
   */
  static deliveryCeilingMs = 10 * 60 * 1000;

  /** The window Hermes reports with a `message.complete`, without ending the run. */
  private reportContext(payload: Json): void {
    const usage = (payload.usage ?? null) as Json | null;
    const window = usage ? contextOf(usage) : null;
    if (window) this.queue.push({ type: 'context', ...window });
  }

  private compressionDone(): void {
    if (!this.compressing) return;
    this.compressing = false;
    this.queue.push({ type: 'compression', phase: 'finished' });
  }

  private finish(payload: Json): void {
    const usage = (payload.usage ?? null) as Json | null;
    const fallback = this.fallbackOf(text(usage?.model));
    if (fallback) this.queue.push(fallback);
    const window = usage ? contextOf(usage) : null;
    if (window) this.queue.push({ type: 'context', ...window });
    if (usage) {
      const number = (value: unknown) => (typeof value === 'number' ? value : undefined);
      const input = number(usage.input) || number(usage.prompt);
      const output = number(usage.output) || number(usage.completion);
      const reasoning = number(usage.reasoning);
      const seen = usageTotals(usage);
      // Turns that were not this run's (orphans while it awaited) are taken out of its count.
      const total = {
        input: seen.input - this.excluded.input,
        output: seen.output - this.excluded.output,
        reasoning: seen.reasoning - this.excluded.reasoning,
        prompt: seen.prompt - this.excluded.prompt,
      };
      // A counter that went down means Hermes started the session's agent afresh (a model
      // switch, a restart): its totals are this turn's alone.
      const reset =
        total.input < this.reported.input ||
        total.output < this.reported.output ||
        total.reasoning < this.reported.reasoning ||
        total.prompt < this.reported.prompt;
      const base = reset ? { input: 0, output: 0, reasoning: 0, prompt: 0 } : this.reported;
      this.reported = seen;
      // Hermes's `input` is the uncached part only; its `prompt` is input + cache read + cache
      // write (`tui_gateway/server.py` `_get_usage`, CanonicalUsage.prompt_tokens). What the
      // prompt had beyond the uncached input came from (or went to) the provider's cache. Codex
      // reports no cache writes, so on that route it is the cache read.
      const cached =
        number(usage.prompt) !== undefined && number(usage.input) !== undefined
          ? total.prompt - base.prompt - (total.input - base.input)
          : undefined;
      this.queue.push({
        type: 'usage',
        modelLabel: text(usage.model),
        providerId: null,
        ...(input !== undefined ? { inputTokens: total.input - base.input } : {}),
        ...(output !== undefined ? { outputTokens: total.output - base.output } : {}),
        ...(reasoning ? { reasoningTokens: total.reasoning - base.reasoning } : {}),
        ...(cached !== undefined && cached > 0 ? { cacheReadTokens: cached } : {}),
      });
    }
    // The run's background subagents spent their own tokens in their own sessions: recorded
    // apart, under a label of their own, never added into the parent turn's counters.
    const subagentUsage = new Map<string, { input: number; output: number; reasoning: number }>();
    for (const entry of this.background.values()) {
      if (!entry.confirmed) continue; // a child whose dispatch was never this run's
      for (const [model, spent] of entry.usage) {
        const sum = subagentUsage.get(model) ?? { input: 0, output: 0, reasoning: 0 };
        sum.input += spent.input;
        sum.output += spent.output;
        sum.reasoning += spent.reasoning;
        subagentUsage.set(model, sum);
      }
    }
    for (const [model, spent] of subagentUsage) {
      this.queue.push({
        type: 'usage',
        modelLabel: `${model}${SUBAGENT_USAGE_SUFFIX}`,
        providerId: null,
        inputTokens: spent.input,
        outputTokens: spent.output,
        ...(spent.reasoning ? { reasoningTokens: spent.reasoning } : {}),
      });
    }
    const status = String(payload.status ?? 'complete');
    if (status === 'complete' || status === 'completed') {
      this.queue.push({ type: 'run.completed', stopReason: 'completed' });
      this.end('completed');
    } else if (status === 'interrupted' || status === 'cancelled') {
      this.queue.push({ type: 'run.completed', stopReason: 'cancelled', interrupted: true });
      this.end('cancelled');
    } else {
      this.queue.push({
        type: 'run.failed',
        error: text(payload.failure_reason) ?? text(payload.error) ?? `the turn ended ${status}`,
      });
      this.end('failed');
    }
  }

  /**
   * Whether Hermes answered this turn on another model than the one asked for, said in the
   * hub's names (contract decision §54). Hermes's own notes say what failed and why; without
   * them, a model in the usage that is not the one asked for says it all the same.
   */
  private fallbackOf(reported: string | null): AgentEvent | null {
    const { model, provider, slug, fallbacks, notes } = this.asked;
    const slugOf = (runtime: string | null, name: string | null): string | null => {
      if (runtime !== null && runtime === provider) return slug;
      const member =
        fallbacks.find((each) => each.model === name && (!runtime || each.provider === runtime)) ??
        null;
      return member?.slug ?? null;
    };
    if (notes.length > 0) {
      const last = notes[notes.length - 1] as FallbackNote;
      return {
        type: 'model.fallback',
        failed: notes.map((note) => ({
          model: note.from,
          provider: slugOf(note.fromProvider, note.from),
          code: null,
          error: note.reason,
        })),
        answered: { model: last.to, provider: slugOf(last.toProvider, last.to) },
      };
    }
    if (!reported || !model || reported === model) return null;
    return {
      type: 'model.fallback',
      failed: [{ model, provider: slug, code: null, error: null }],
      answered: { model: reported, provider: slugOf(null, reported) },
    };
  }

  private async onRequest(method: string, params: Json): Promise<Json> {
    if (
      (method === 'approval' || method === 'clarify') &&
      (!this.turn || this.agentTurn === 'orphan' || this.agentTurn === 'pending')
    ) {
      // A turn no run of the hub's is reading: its question would surface in whichever run
      // came next. Refuse it, as for any request the hub cannot answer.
      throw new Error(`the hub has no run to ask "${method}" in`);
    }
    if (method === 'approval') {
      const id = String(params.request_id ?? `approval-${++this.counter}`);
      const offered = Array.isArray(params.choices)
        ? params.choices.filter((c): c is string => typeof c === 'string')
        : ['once', 'deny'];
      const last = this.openTools[this.openTools.length - 1];
      const choice = new Promise<string>((resolve) => this.approvals.set(id, resolve));
      this.queue.push({
        type: 'approval.requested',
        id,
        title: text(params.description) || text(params.command) || 'Hermes needs your approval',
        description: text(params.description),
        command: text(params.command),
        toolId: last?.id ?? null,
        options: offered.map((value) => ({ id: value, label: value, kind: value })),
      });
      return { choice: await choice };
    }
    if (method === 'clarify') {
      const asking = [...this.openTools].reverse().find((tool) => tool.name === 'clarify');
      const ask = async (question: string, choices: string[]): Promise<string> => {
        const id = `question-${++this.counter}`;
        const reply = new Promise<string | null>((resolve) => this.questions.set(id, resolve));
        this.queue.push({
          type: 'question.asked',
          id,
          question,
          choices,
          toolId: asking?.id ?? null,
        });
        const answer = await reply;
        // Hermes defines skip as the empty answer; a chosen label loses the "(Recommended)"
        // mark Hermes itself added to it.
        return answer === null ? '' : answer.replace(RECOMMENDED, '');
      };
      // A batch (`questions`, what Hermes's clarify tool advertises to the model) is put to
      // the person one question at a time, and Hermes gets the whole set back as `answers`
      // keyed by `qid` — the single form's `{answer}` would read as "cancel all" there.
      if (Array.isArray(params.questions)) {
        const answers: Record<string, string> = {};
        for (const entry of params.questions) {
          if (this.isClosed) break;
          if (!entry || typeof entry !== 'object') continue;
          const item = entry as Json;
          const qid = text(item.qid);
          if (!qid) continue;
          answers[qid] = await ask(text(item.question) ?? '', strings(item.choices));
        }
        return { answers };
      }
      return { answer: await ask(text(params.question) ?? '', strings(params.choices)) };
    }
    // Secrets, sudo, the desktop's own bridges: nothing in the hub can answer them, and
    // an unanswered request blocks the agent until its timeout. Refuse at once.
    throw new Error(`the hub cannot answer "${method}"`);
  }

  private onExit(reason: string): void {
    this.subagentSignals.endAll(reason);
    this.releaseWords('progress');
    if (this.turn) this.queue.push({ type: 'run.failed', error: reason });
    this.end('failed');
    this.isClosed = true;
    for (const answer of this.questions.values()) answer(null);
    this.questions.clear();
  }

  private end(stopReason: string): void {
    const turn = this.turn;
    this.turn = null;
    this.compressing = false;
    this.openTools.length = 0;
    // The run is over however it ended: its background bookkeeping goes with it. A delivery
    // turn that still comes for it is an orphan, never the next run's answer.
    this.background.clear();
    this.awaiting = false;
    if (this.agentTurn === 'joined') this.agentTurn = 'orphan';
    this.carried = null;
    this.lastJoined = null;
    this.pendingWords = '';
    this.lastProgress = '';
    this.answered = false;
    this.completedSubagents.clear();
    this.lastSeen = null;
    this.excluded = { input: 0, output: 0, reasoning: 0, prompt: 0 };
    this.clearDeliveryGuard();
    turn?.resolve(stopReason);
  }
}

/** The label a run's subagent usage is recorded under, after the model's own name. */
export const SUBAGENT_USAGE_SUFFIX = ' · subagents';

/** One background delegation of the run in flight. */
interface BackgroundDelegation {
  /** Its `delegate_task` answered that it runs in the background (else: only reports so far). */
  confirmed: boolean;
  /** Delivery turns Hermes has queued for it and not yet run: failure notices, then its result. */
  pending: Array<{ at: number; kind: 'notice' | 'final' }>;
  /** Its result has been queued (its last child ended). */
  finalQueued: boolean;
  /** Delivery turns that carried it so far. */
  deliveries: number;
  /** How many tasks it runs (the dispatch's `count`; 1 when not said). */
  count: number;
  /** What its children spent, by model. */
  usage: Map<string, { input: number; output: number; reasoning: number }>;
  /** Its subagents that have started and not ended. */
  running: Set<string>;
  /** How many of its subagents have started. */
  started: number;
  /** When its last running subagent ended; `null` while one runs or none has started. */
  settledAt: number | null;
  /** Hermes has run the turn that delivered it. */
  delivered: boolean;
}

function newDelegation(confirmed: boolean): BackgroundDelegation {
  return {
    confirmed,
    pending: [],
    finalQueued: false,
    deliveries: 0,
    count: 1,
    usage: new Map(),
    running: new Set(),
    started: 0,
    settledAt: null,
    delivered: false,
  };
}

interface UsageTotals {
  input: number;
  output: number;
  reasoning: number;
  prompt: number;
}

/** Hermes's running session totals from a `message.complete`'s `usage`. */
function usageTotals(usage: Json): UsageTotals {
  const number = (value: unknown) => (typeof value === 'number' ? value : 0);
  return {
    input: number(usage.input) || number(usage.prompt),
    output: number(usage.output) || number(usage.completion),
    reasoning: number(usage.reasoning),
    prompt: number(usage.prompt),
  };
}

/**
 * The delegation id a `delegate_task` result names when Hermes ran it in the background
 * (`{"status": "dispatched", "mode": "background", "delegation_id": …}`, the tool's own answer —
 * seen on the owner's hub, 2026-11-27). `null` for a delegation that answered in the turn.
 */
export function backgroundDelegationOf(
  tool: string,
  result: unknown,
  resultText: string | null,
): { id: string; count: number } | null {
  if (tool !== 'delegate_task') return null;
  let answer: unknown = result;
  if (typeof answer === 'string') answer = parseJson(answer);
  if ((!answer || typeof answer !== 'object') && resultText) answer = parseJson(resultText);
  if (!answer || typeof answer !== 'object') return null;
  const row = answer as Json;
  // `mode` is what the owner's hub showed (2026-11-27); a dispatch handle without it is still one
  // (Hermes's `tools/async_delegation.py` documents `{status: "dispatched", delegation_id}`).
  if (row.status !== 'dispatched' || (row.mode !== undefined && row.mode !== 'background')) {
    return null;
  }
  if (typeof row.delegation_id !== 'string' || row.delegation_id === '') return null;
  const count = typeof row.count === 'number' && row.count >= 1 ? Math.trunc(row.count) : 1;
  return { id: row.delegation_id, count };
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/**
 * The `profile` a session call carries. Hermes's `default` is the process's own home, so it
 * is sent as nothing at all — the wire a hub without profiles always spoke.
 */
function profileParams(profile: string | null | undefined): Json {
  const name = profile?.trim();
  return name && name !== 'default' ? { profile: name } : {};
}

/** The folder Hermes says a resumed session works in (`info.cwd`), when it says one. */
function workingFolderOf(result: Json): string | null {
  const info = result.info;
  if (!info || typeof info !== 'object') return null;
  const cwd = (info as Json).cwd;
  return typeof cwd === 'string' ? cwd : null;
}

/** The strings in a list Hermes sent, or none. */
function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

/** One of Hermes's "Model fallback" status lines, read back into its parts. */
export interface FallbackNote {
  from: string;
  fromProvider: string;
  reason: string | null;
  to: string;
  toProvider: string;
}

/**
 * Hermes's line when it moves down `fallback_providers` (MIT source
 * `agent/chat_completion_helpers.py` §try_activate_fallback):
 * `⚠️ Model fallback: <model> via <provider> unavailable (<reason>); using <model> via <provider>.`
 * `null` for every other status line.
 */
export function parseFallbackNote(line: string | null): FallbackNote | null {
  if (!line) return null;
  const match =
    /Model fallback:\s+(\S+)\s+via\s+(\S+)\s+unavailable\s+\((.*?)\);\s+using\s+(\S+)\s+via\s+(\S+?)\.?(?:\s|$)/.exec(
      line,
    );
  if (!match) return null;
  const [, from, fromProvider, reason, to, toProvider] = match as unknown as string[];
  return {
    from: from as string,
    fromProvider: fromProvider as string,
    reason: reason ? reason : null,
    to: to as string,
    toProvider: toProvider as string,
  };
}

/** The commands Hermes carries out itself, by the word after `/` (decision §57). */
export const HERMES_COMMANDS = ['goal', 'plan', 'learn', 'skill'] as const;
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;

/**
 * `/plan build it` → `{name: 'plan', arg: 'build it'}`; `/skill review the diff` → the skill's
 * own name, `{name: 'review', arg: 'the diff'}`, which is how Hermes invokes a skill. Anything
 * else — another `/word`, a `/skill` without a name, plain text — is `null`: a message.
 */
export function agentCommandOf(
  message: string,
): { name: string; arg: string; typed: string } | null {
  const match = /^\/([a-z]+)(?:[ \t]+([\s\S]*))?$/.exec(message.trim());
  if (!match) return null;
  const word = match[1] as string;
  const arg = (match[2] ?? '').trim();
  if (!(HERMES_COMMANDS as readonly string[]).includes(word)) return null;
  if (word !== 'skill') return { name: word, arg, typed: word };
  const [skill = ''] = arg.split(/\s+/);
  if (!SKILL_NAME.test(skill)) return null;
  const name = skillCommandName(skill);
  if (!name) return null;
  return { name, arg: arg.slice(skill.length).trim(), typed: `skill ${skill}` };
}

/**
 * The command Hermes registers a skill under (`agent/skill_commands.py` §slugify_skill_name):
 * lower case, spaces and underscores as hyphens, anything but word characters and hyphens
 * dropped, hyphens not doubled nor at the ends. The hub lists a skill by its folder, which is
 * usually its name already; this makes `Code_Review` and `code-review` the same command.
 */
export function skillCommandName(name: string): string {
  return name
    .toLowerCase()
    .replace(/ /g, '-')
    .replace(/_/g, '-')
    .replace(/[^\p{L}\p{N}_-]/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** The window Hermes reports with its usage (`context_used` of `context_max`), when it does. */
export function contextOf(usage: Json): {
  usedTokens: number;
  windowTokens: number | null;
  estimated: boolean;
  cacheWarmUntil?: number;
} | null {
  const used = usage.context_used;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return null;
  const max = usage.context_max;
  // From v0.23.6 (`tui_gateway/contracts/common.py` §Usage): when the prompt cache goes cold,
  // epoch seconds, a past value (0 included) meaning cold now; absent when Hermes does not
  // know (decision §158).
  const warm = usage.cache_warm_until;
  return {
    usedTokens: Math.round(used),
    windowTokens: typeof max === 'number' && max > 0 ? Math.round(max) : null,
    estimated: usage.context_estimated === true,
    ...(typeof warm === 'number' && Number.isFinite(warm) && warm >= 0
      ? { cacheWarmUntil: Math.round(warm * 1000) }
      : {}),
  };
}

/**
 * Hermes's `session.context_breakdown` answer in the hub's terms (decision §102): its
 * `categories` (`id`, `label`, `tokens`; the `color` is Hermes's own CSS and is dropped),
 * `context_used` of `context_max`, and `context_estimated`. `null` when it is not that shape.
 */
export function contextBreakdownOf(result: Json): ContextBreakdown | null {
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
  const used = count(result.context_used);
  if (used === null || !Array.isArray(result.categories)) return null;
  const max = count(result.context_max);
  const categories: ContextBreakdown['categories'] = [];
  for (const entry of result.categories as unknown[]) {
    if (!entry || typeof entry !== 'object') continue;
    const category = entry as Json;
    const id = text(category.id)?.trim();
    const tokens = count(category.tokens);
    if (!id || tokens === null || tokens === 0) continue;
    categories.push({
      id: id.slice(0, 60),
      label: (text(category.label)?.trim() || id).slice(0, 120),
      tokens,
    });
    if (categories.length === 32) break;
  }
  return {
    usedTokens: used,
    windowTokens: max && max > 0 ? max : null,
    estimated: result.context_estimated === true,
    categories,
  };
}

/** Hermes's `session.compress` answer in the contract's terms. */
export function compressOutcomeOf(result: Json): CompressOutcome {
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
  const summary = (result.summary ?? null) as Json | null;
  const words = [summary?.headline, summary?.token_line, summary?.note, result.message]
    .map((value) => text(value)?.trim() ?? '')
    .filter((value) => value !== '');
  const usage = (result.usage ?? (result.info as Json | undefined)?.usage ?? null) as Json | null;
  let status: CompressOutcome['status'];
  if (result.lock_held === true || result.compressed === false) status = 'skipped';
  else if (
    result.status === 'aborted' ||
    summary?.noop === true ||
    summary?.aborted === true ||
    count(result.removed) === 0
  )
    status = 'unchanged';
  else status = 'compressed';
  return {
    status,
    beforeTokens: count(result.before_tokens),
    afterTokens: count(result.after_tokens),
    beforeMessages: count(result.before_messages),
    afterMessages: count(result.after_messages),
    context: usage ? contextOf(usage) : null,
    message: words.length > 0 ? [...new Set(words)].join('\n') : null,
  };
}
