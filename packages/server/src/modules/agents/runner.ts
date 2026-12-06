/**
 * `AgentRunner` — the `sessions` port (`start`, `stream`, `send`, `interrupt`) on top of
 * the adapters (ADR 0002).
 *
 * One hub session maps to one live `AgentSession` (an ACP child process, or a Hermes
 * conversation keyed by its `session_id`); one hub run maps to one turn of it. The
 * sessions engine runs a session's turns strictly one after another, so a turn can read
 * the session's shared event stream until its own terminal event and leave nothing
 * behind for the next.
 *
 * The runner also owns the translation from an adapter's coarse events
 * (`adapters/types.ts`) to the sessions module's (`ports.ts`), which is what the engine
 * folds into the contract's `/rt/sessions` events. That translation is a pure function
 * (`toRunnerEvent`) so a test can assert it frame by frame.
 *
 * Approvals: an adapter names its choices in the agent's words (`once`, `allow_always`,
 * …); the runner exposes them to the contract as `approve_once` / `approve_session` /
 * `approve_always` / `deny` and remembers, per approval, which agent option each decision
 * stands for, so `send()` can hand the agent exactly the option it offered.
 */
import { derived } from '@corehub/contracts';
import type { FastifyBaseLogger } from 'fastify';
import {
  constants as fsConstants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';
import { HubError, agentUnavailable } from '../../lib/errors.js';
import type { AdapterSet } from './adapters/index.js';
import { SUBAGENT_USAGE_SUFFIX } from './adapters/hermes-tui.js';
import {
  OneshotUnavailable,
  type AgentEvent,
  type AgentSession,
  type ApprovalOption,
  type PromptInput as RunnerPromptInput,
} from './adapters/types.js';
import type {
  AgentRunnerPort,
  RunnerAskRequest,
  RunnerApprovalKind,
  RunnerChoice,
  RunnerCompressRequest,
  RunnerCompressResult,
  RunnerContextBreakdown,
  RunnerDecision,
  RunnerEvent,
  RunnerFileExchange,
  RunnerPromptBlock,
  RunnerRunAccepted,
  RunnerRunInput,
  RunnerRunRequest,
  RunnerSubagentControl,
  RunnerFallbackAttempt,
  RunnerSubagentSignal,
  RunnerToolKind,
} from './ports.js';
import type { AgentGatewayGrant, AgentGatewayQuotaFailure, AgentGatewayUsage } from './ports.js';
import type { AgentsService } from './service.js';
import type { RunLeases } from './hub-tools/leases.js';

/**
 * How long a question waits for the person (owner decision, 2026-09-23: five minutes, as in
 * Ekko). The card shows it counting down; at zero the hub answers Hermes with a skip.
 */
export const QUESTION_WAIT_MS = 5 * 60_000;

/**
 * The ceiling for a one-shot's answer. A title is a handful of tokens; the rest is room for a
 * model that reasons before it answers and counts that against the same limit.
 */
export const ASK_MAX_TOKENS = 512;

/** How a hub decision maps onto the options an agent offered, per approval. */
type DecisionMap = Map<RunnerDecision, string>;

interface LiveSession {
  session: AgentSession;
  adapterKind: string;
  /** The registry row it runs, so an update can retire the sessions of that agent. */
  agentId: string;
  /** Set when the agent was updated under a running turn: closed as soon as it ends. */
  retire?: boolean;
  /** The hub session the agent session serves; the map key, kept for logging. */
  sessionId: string;
  /** Stops forwarding its subagent reports (§56). */
  unwatch: () => void;
  /** Where its model calls go (ADR 0029): chosen when the process started, for its life. */
  modelSource: 'hub' | 'agent' | null;
  /** Its model gateway token, when `modelSource` is `hub`. */
  gateway: AgentGatewayGrant | null;
}

interface LiveRun {
  runId: string;
  sessionId: string;
  live: LiveSession;
  queue: RunnerEvent[];
  waiting: ((result: IteratorResult<RunnerEvent>) => void)[];
  ended: boolean;
  /** Whether a reader took this run's stream (see `unread`). */
  read: boolean;
  interruptRequested: boolean;
  decisions: Map<string, DecisionMap>;
  /** Questions the agent asked in this run and still waits on (`question.asked`). */
  questions: Set<string>;
  /** Tools in flight, by id, so an end can be matched to what started. */
  tools: Map<string, { name: string; input: unknown }>;
  /**
   * The turn runs on the hub's own models (ADR 0029): the model gateway reports every call it
   * serves — a subagent's too — to this run, so the agent's own subagent rollup would count them
   * twice and is left out.
   */
  viaGateway?: boolean;
  /** Where files for the person go this turn (`sessions`' output folder), if anywhere. */
  outputDir: string | null;
  /** The copies `handOver` made into `outputDir` this turn, settled as the turn ends. */
  handedOver: string[];
  /** Stops this turn's reading of the session's events (`pump`), once the turn has ended. */
  release?: () => void;
  /** The gateway said the turn's model is out of quota (ADR 0029): how the run fails, said plainly. */
  quota?: AgentGatewayQuotaFailure;
  /** Ends a turn whose agent keeps retrying a spent quota (`QUOTA_GRACE_MS`). */
  quotaTimer?: NodeJS.Timeout;
  /** The models the gateway moved this turn past, in order (`model_fallback`). */
  fallenBack?: RunnerFallbackAttempt[];
}

/**
 * How long a turn whose provider said its quota is spent is left to end on its own. Claude Code,
 * Codex, Gemini CLI and Grok Build stop at once on the gateway's answer; OpenCode and Qwen Code
 * retry it with a backoff of their own for minutes (measured 2026-09-30), so the hub stops the
 * turn itself.
 */
const QUOTA_GRACE_MS = 8_000;
/** How many ended-but-never-read runs keep their last words (see `AgentRunner.unread`). */
const UNREAD_RUNS_KEPT = 64;

/** An agent's words for "I have no key or sign-in of my own". */
const NEEDS_OWN_ACCOUNT =
  /auth|sign ?in|log ?in|api[ _-]?key|credential|unauthori[sz]ed|\b401\b|OPENAI_API_KEY|GEMINI_API_KEY/i;

export interface AgentRunnerDeps {
  service: AgentsService;
  adapters: AdapterSet;
  log: FastifyBaseLogger;
  /** Who each live run acts for, for the hub's own tools (`hub-tools/leases.ts`). */
  leases?: RunLeases;
}

export class AgentRunner implements AgentRunnerPort {
  private readonly sessions = new Map<string, LiveSession>();
  private readonly runs = new Map<string, LiveRun>();
  /**
   * What a run still had to say when it ended before anyone read it. A prompt the agent refuses
   * at once (Hermes is still busy with an earlier turn: `already_running`) fails the run before
   * the engine starts reading; without this the engine met an empty stream and reported
   * "stream ended unexpectedly" in place of the reason (owner, 2026-12-01). Read once, and
   * bounded so a run nobody reads cannot pile up.
   */
  private readonly unread = new Map<string, RunnerEvent[]>();
  private readonly subagentListeners = new Set<
    (sessionId: string, signal: RunnerSubagentSignal) => void
  >();

  constructor(private readonly deps: AgentRunnerDeps) {}

  async start(request: RunnerRunRequest): Promise<RunnerRunAccepted> {
    const { service } = this.deps;
    const row = await this.readyRow(request.agentId);
    if (row.installState !== 'installed') {
      throw agentUnavailable({ agent_id: row.id, status: row.installState });
    }

    // Resolved every turn, not only when the conversation opens. The composer can change
    // the model between turns, and a live Hermes session is deliberately never evicted —
    // so a selection read once at `start()` would pin the conversation to its first model
    // for the life of the process (the defect of 2026-09-22).
    const selection = service.selectionFor(row, request.workspace, {
      model: request.model,
      provider: request.provider,
    });

    const live = await this.open(row, request, selection);

    const run: LiveRun = {
      runId: request.runId,
      sessionId: request.sessionId,
      live,
      queue: [],
      waiting: [],
      ended: false,
      read: false,
      interruptRequested: false,
      decisions: new Map(),
      questions: new Set(),
      tools: new Map(),
      outputDir: request.files?.outputDir ?? null,
      handedOver: [],
    };
    this.runs.set(request.runId, run);
    // From here until the run ends, a call to the hub's own tools from this profile may act
    // for the run's owner (contract decision §67).
    this.deps.leases?.open({
      runId: request.runId,
      sessionId: request.sessionId,
      workspaceId: request.workspace,
      userId: request.userId ?? null,
      // Hermes's session id: inside its gateway, the hub's hook reports this conversation's turns
      // under it, and they are this run's, not a channel's (`hub-tools/leases.ts`).
      agentSessionId: live.session.id,
    });

    // On the hub's models (ADR 0029) the agent names an alias; the gateway serves this turn's
    // choice, and hands back each call's usage for the run's ledger.
    const fallbacks = service.fallbacksFor(request.workspace, selection);
    if (live.gateway && selection.providerId && selection.model) {
      run.viaGateway = true;
      const workspace = request.workspace;
      live.gateway.setTurn({
        runId: run.runId,
        providerId: selection.providerId,
        model: selection.model,
        report: (usage) => this.gatewayUsage(run, usage),
        // A spent quota moves the turn down the profile's chain, as a Hermes turn does (§54).
        fallbacks: fallbacks.map((member) => ({
          providerId: member.providerId,
          model: member.model,
        })),
        exhausted: (failure) => {
          run.quota = failure;
          if (run.quotaTimer || run.ended) return;
          run.quotaTimer = setTimeout(() => {
            if (run.ended) return;
            this.deps.log.info(
              { runId: run.runId, agent: live.agentId },
              'agents: the provider is out of quota and the agent is still retrying; the turn ends',
            );
            void live.session.interrupt().catch(() => undefined);
            this.push(run, { type: 'failed', code: 'rate_limited', message: 'quota' });
          }, QUOTA_GRACE_MS);
          run.quotaTimer.unref?.();
        },
        fellBack: (move) => {
          const slug = (providerId: string, model: string) =>
            service.providerSlugOf(workspace, { providerId, model, provider: null });
          // Every model the turn went past, in order: the chosen one first (a second move
          // reported alone read as if the turn had started on the chain's first model). Its
          // "why" is the hub's sentence alone — never a vendor's raw answer (owner, 2026-10-01);
          // the provider's words are in the hub's log, and in `Run.error.details` if the run fails.
          run.fallenBack = [
            ...(run.fallenBack ?? []),
            {
              model: move.failed.model,
              provider: slug(move.failed.providerId, move.failed.model),
              code: 'rate_limited',
              error: limitWords(move.failed),
            },
          ];
          this.deps.log.info(
            { runId: run.runId, model: move.failed.model, said: move.failed.said },
            'agents: the gateway moved the turn on; the provider said',
          );
          this.push(run, {
            type: 'model_fallback',
            failed: run.fallenBack.map((attempt) => ({ ...attempt })),
            answered: {
              model: move.answered.model,
              provider: slug(move.answered.providerId, move.answered.model),
            },
          });
          // While the next model thinks, the chat says which one it is.
          this.push(run, {
            type: 'model_status',
            phase: 'trying',
            provider: move.answered.providerLabel ?? move.failed.providerLabel,
            model: move.answered.modelLabel,
            seconds: null,
            reason: move.failed.reason ?? 'quota_exhausted',
          });
        },
        waiting: (wait) => {
          this.push(run, {
            type: 'model_status',
            phase: 'waiting',
            provider: wait.providerLabel,
            model: wait.modelLabel,
            seconds: wait.seconds,
            reason: wait.reason,
          });
        },
      });
    }

    // Anything the agent said after its last turn ended is that turn's, not this one's.
    live.session.discardStale?.();
    // The turn: events are pumped from the session stream while `send()` drives the agent.
    // Neither is awaited here — the engine consumes `stream()` and `send()` resolves on the
    // agent's own terms.
    void this.pump(run);
    const prompt: RunnerPromptInput = {
      text: promptText(request.prompt, request.files),
      // The same turn, unflattened, for an adapter that carries the bytes itself
      // instead of pointing an agent at a path (`adapters/direct.ts`).
      blocks: request.prompt,
      model: selection.model,
      modelProvider: selection.provider,
      modelProviderId: selection.providerId,
      modelProviderSlug: service.providerSlugOf(request.workspace, selection),
      fallbacks,
      reasoningEffort: request.reasoningEffort,
    };
    void live.session.send(prompt).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'the agent refused the turn';
      const code = error instanceof HubError ? error.code : 'agent_error';
      this.push(run, {
        type: 'failed',
        // A refusal that is really "nothing is configured" says so, whichever side of the
        // wire noticed it: Hermes answers 4xx here and streams the same text there.
        code: code === 'agent_error' ? failureCode(message) : code,
        message,
      });
    });

    return { agentSessionRef: live.session.id, agentRunRef: null };
  }

  /**
   * The conversation's live agent session, opened (or reopened by its stored ref) when there
   * is none. A run and a compression of the same hub session share it.
   */
  private async open(
    row: ReturnType<AgentsService['loadAgent']>,
    request: Pick<
      RunnerRunRequest,
      | 'sessionId'
      | 'workspace'
      | 'agentSessionRef'
      | 'workingDir'
      | 'model'
      | 'provider'
      | 'reasoningEffort'
    > & { userId?: string | null },
    selection?: ReturnType<AgentsService['selectionFor']>,
  ): Promise<LiveSession> {
    const { service, adapters } = this.deps;
    let live = this.sessions.get(request.sessionId);
    if (live && isClosed(live.session)) {
      // Its process went away between turns — a Hermes TUI gateway retired after a key
      // change and closed once idle: reopen by the stored ref rather than hand the turn to
      // a session that can only refuse it ("Hermes session is closed").
      this.drop(live);
      live = undefined;
    }
    // Where this process's model calls go is fixed when it starts (its environment says so):
    // a turn that should go elsewhere — the person switched the agent between the hub's models
    // and its own, or the hub now has a model to give it — reopens it by its stored ref.
    const chosen = selection ?? service.selectionFor(row, request.workspace, request);
    const source = service.modelSourceFor(row, request.workspace, chosen);
    if (live && live.modelSource !== source && live.adapterKind === 'acp') {
      this.drop(live);
      void live.session.close().catch(() => undefined);
      live = undefined;
    }
    // Every coding agent reaches its model through the hub's gateway, with no path to its own
    // account (the owner, 2026-09-30, DECISIONS §144): a turn the hub has no model for fails
    // here, saying what to fix, rather than running on whatever the agent has of its own.
    if (source === 'hub') {
      const miss = service.gatewayMiss(row, request.workspace, chosen);
      if (miss) throw new HubError('provider_not_configured', { message: miss });
    }
    if (!live) {
      let gateway: AgentGatewayGrant | null = null;
      // The process's own session, once it exists: what the token's `alive` asks about.
      const started: { live?: LiveSession } = {};
      if (source === 'hub') {
        try {
          gateway = await service.openGateway(row, request.workspace, {
            sessionId: request.sessionId,
            userId: request.userId ?? null,
            // The token dies with the process.
            alive: () => !started.live || !isClosed(started.live.session),
          });
        } catch (error) {
          this.deps.log.warn(
            { err: error, agent: row.slug },
            'agents: the model gateway could not start',
          );
          throw new HubError('provider_not_configured', {
            message: `${row.name} cannot run: Core Hub's model gateway could not start, and agents reach models only through it. The hub's log says why.`,
          });
        }
      }
      const target = service.targetFor(row, request.workspace, {
        sessionRef: request.agentSessionRef ?? mintSessionRef(row.adapterKind, request.sessionId),
        cwd: request.workingDir,
        model: request.model,
        provider: request.provider,
        reasoningEffort: request.reasoningEffort,
        gateway,
        userId: request.userId ?? null,
      });
      let session: AgentSession;
      try {
        session = await adapters.byKind(row.adapterKind).start(target);
      } catch (error) {
        gateway?.revoke();
        const said = error instanceof Error ? error.message : String(error);
        // An agent wired to the gateway that still asks for its own key or sign-in when it starts
        // (owner, 2026-10-01: Codex on «Default · gemini-3.8-flash-high» said "Authentication
        // required"): the log keeps its words and its wiring's shape, the chat says it plainly.
        if (gateway && NEEDS_OWN_ACCOUNT.test(said)) {
          this.deps.log.warn(
            {
              agent: row.slug,
              err: error,
              model: chosen.model,
              providerId: chosen.providerId,
              wired: Object.keys(target.env ?? {}).sort(),
            },
            'agents: the agent asked for its own sign-in although it was started on the model gateway',
          );
          throw new HubError('provider_not_configured', {
            message: `${row.name} did not take Core Hub's model gateway when it started and asked for its own sign-in (it said: ${said}). The hub's log has the details.`,
          });
        }
        throw error;
      }
      const sessionId = request.sessionId;
      // A subagent's reports are the conversation's, not the turn's: forwarded as they come,
      // between turns too (Hermes's asynchronous delegation).
      const unwatch =
        session.subagents?.watch((signal) => {
          for (const listener of this.subagentListeners) listener(sessionId, signal);
        }) ?? (() => undefined);
      started.live = {
        session,
        adapterKind: row.adapterKind,
        agentId: row.id,
        sessionId,
        unwatch,
        modelSource: source,
        gateway,
      };
      live = started.live;
      this.sessions.set(request.sessionId, live);
    }
    return live;
  }

  /** Forgets a live session: no more subagent reports, and its gateway token stops working. */
  private drop(live: LiveSession): void {
    live.unwatch();
    live.gateway?.revoke();
    if (this.sessions.get(live.sessionId) === live) this.sessions.delete(live.sessionId);
  }

  /** A call through the model gateway ended: the turn's totals for that model, into the run. */
  private gatewayUsage(run: LiveRun, usage: AgentGatewayUsage): void {
    if (run.ended) return;
    const event = toRunnerEvent(
      {
        type: 'usage',
        modelLabel: usage.modelLabel,
        providerId: usage.providerId,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
        reasoningTokens: usage.reasoningTokens,
        ...(usage.costMicroUsd === undefined ? {} : { costMicroUsd: usage.costMicroUsd }),
        costSource: usage.costSource,
      },
      { interruptRequested: run.interruptRequested },
    );
    if (event) this.push(run, event);
  }

  /**
   * Compress the conversation's context between turns (decision §57). The agent session is
   * the one the next run would use, so what is compressed is what the next turn reads.
   */
  async compress(request: RunnerCompressRequest): Promise<RunnerCompressResult> {
    const row = this.deps.service.loadAgent(request.agentId);
    if (row.installState !== 'installed') {
      throw agentUnavailable({ agent_id: row.id, status: row.installState });
    }
    if (!row.capabilities.includes('compress')) throw commandUnsupported('compress', row.id);
    const live = await this.open(row, request);
    if (!live.session.compress) throw commandUnsupported('compress', row.id);
    const outcome = await live.session.compress(request.focus);
    return { agentSessionRef: live.session.id, ...outcome };
  }

  /**
   * What fills the window of a conversation the agent already has open (decision §102). It
   * never opens one: starting an agent process to draw a popover would cost more than the
   * answer is worth, so a conversation not open here answers `null`.
   */
  async contextBreakdown(sessionId: string): Promise<RunnerContextBreakdown | null> {
    const live = this.sessions.get(sessionId);
    if (!live || isClosed(live.session) || !live.session.contextBreakdown) return null;
    try {
      return await live.session.contextBreakdown();
    } catch (error) {
      this.deps.log.warn({ err: error, sessionId }, 'agents: the context breakdown failed');
      return null;
    }
  }

  /** Guidance into the run in flight (`sessions.steerRun`); the run is not interrupted. */
  async steer(runId: string, text: string): Promise<'queued' | 'rejected'> {
    const run = this.runs.get(runId);
    if (!run || run.ended) {
      throw new HubError('state_invalid', { details: { reason: 'run_not_live', runId } });
    }
    if (!run.live.session.steer) throw commandUnsupported('steer', run.live.adapterKind);
    return run.live.session.steer(text);
  }

  /**
   * Whether any turn is in flight. The `models` module asks before recycling the agent
   * runtime: a restart mid-turn kills the run the person is watching, and a provider
   * change can wait the few seconds a turn takes (ADR 0010 §Consequences).
   */
  get busy(): boolean {
    return this.runs.size > 0;
  }

  /**
   * Whether a turn of this kind of agent is in flight (`hermes`): recycling Hermes after a change
   * waits for Hermes's own turns, not for a coding agent's, which the restart does not touch.
   */
  busyWith(adapterKind: string): boolean {
    for (const run of this.runs.values()) {
      if (run.live.adapterKind === adapterKind) return true;
    }
    return false;
  }

  /**
   * Whether a turn of this agent is in flight. The update policy asks before an
   * auto-update: it never replaces an agent's CLI under a running turn
   * (`update-policy.ts`).
   */
  busyFor(agentId: string): boolean {
    for (const run of this.runs.values()) {
      if (run.live.agentId === agentId) return true;
    }
    return false;
  }

  /**
   * After an agent was installed again or updated: its open sessions still run the old
   * process, so each idle one is closed now and each busy one as soon as its turn ends.
   * The next turn opens a fresh session on the new CLI, resuming the conversation by
   * its stored ref.
   */
  retireSessionsOf(agentId: string): void {
    const busy = new Set([...this.runs.values()].map((run) => run.live));
    for (const [sessionId, live] of [...this.sessions.entries()]) {
      if (live.agentId !== agentId) continue;
      if (busy.has(live)) {
        live.retire = true;
        continue;
      }
      this.drop(live);
      void live.session.close().catch((error: unknown) => {
        this.deps.log.warn({ err: error, sessionId }, 'agents: close after update failed');
      });
    }
  }

  /**
   * The agent's row, once it can run: a turn asked for while the agent is being updated
   * waits for the update to end instead of starting on a CLI that is being replaced
   * (`AgentsService.settled`, bounded by `HOLD_FOR_UPDATE_MS`).
   */
  private async readyRow(agentId: string) {
    const { service } = this.deps;
    const row = service.loadAgent(agentId);
    if (row.installState !== 'updating') return row;
    await service.settled(row.id);
    return service.loadAgent(agentId);
  }

  /** Whether the run is waiting only on background work its agent started (see the port). */
  awaitingBackground(runId: string): boolean {
    const run = this.runs.get(runId);
    return !!run && !run.ended && run.live.session.awaitingBackground === true;
  }

  stream(runId: string): AsyncIterable<RunnerEvent> {
    const run = this.runs.get(runId);
    const left = run ? undefined : this.unread.get(runId);
    if (left) this.unread.delete(runId);
    if (run) run.read = true;
    const next = (): Promise<IteratorResult<RunnerEvent>> => {
      if (!run) {
        const event = left?.shift();
        return Promise.resolve(
          event ? { value: event, done: false } : { value: undefined as never, done: true },
        );
      }
      const buffered = run.queue.shift();
      if (buffered) return Promise.resolve({ value: buffered, done: false });
      if (run.ended) return Promise.resolve({ value: undefined as never, done: true });
      return new Promise((resolve) => run.waiting.push(resolve));
    };
    return { [Symbol.asyncIterator]: () => ({ next }) };
  }

  async send(runId: string, input: RunnerRunInput): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) throw new HubError('state_invalid', { details: { reason: 'run_not_live', runId } });
    if (run.questions.has(input.approvalRef)) {
      // A question: the person's words, or nothing when they skipped it. Skip is "deny"
      // on the wire, because the contract's decisions are the one way to say "no answer".
      const answer = run.live.session.answer;
      if (!answer) {
        throw new HubError('state_invalid', {
          details: { reason: 'answer_not_supported', adapter: run.live.adapterKind },
        });
      }
      run.questions.delete(input.approvalRef);
      const text = input.decision === 'deny' ? null : (input.answer ?? null);
      await answer.call(run.live.session, input.approvalRef, text);
      return;
    }
    const options = run.decisions.get(input.approvalRef);
    if (!options) {
      throw new HubError('state_invalid', {
        details: { reason: 'unknown_approval', approval_ref: input.approvalRef },
      });
    }
    if (!input.decision) {
      // Free-text answers need an agent surface that asks questions; neither ACP's
      // permission request nor Hermes's run approval takes text.
      throw new HubError('state_invalid', {
        details: { reason: 'answer_not_supported', adapter: run.live.adapterKind },
      });
    }
    const optionId = options.get(input.decision) ?? fallbackOption(options, input.decision);
    if (!optionId) {
      throw new HubError('state_invalid', {
        details: { reason: 'decision_not_offered', decision: input.decision },
      });
    }
    await run.live.session.respond(input.approvalRef, optionId);
  }

  async interrupt(runId: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) return;
    run.interruptRequested = true;
    await run.live.session.interrupt();
  }

  /**
   * One question answered by the model alone (`RunnerAskRequest`): the hub names a session
   * with it. It is never a turn of an agent that has tools — a title is not worth the risk of
   * a model writing a file or sending a message on its way to six words (the defect of
   * 2026-09-26: every profile tool was offered to the naming request). In order:
   *
   * 1. The agent's own tool-free one-shot on the model of the conversation being named: the
   *    live conversation lends its model when it is open (Hermes: `llm.oneshot` with its
   *    session), else the adapter opens a throwaway one in the same profile and model.
   * 2. Otherwise the conversation's model directly, through the provider the hub knows (the
   *    `builtin` adapter, which offers no tools), when the selection names one.
   * 3. Otherwise `null`, and the caller names the session from its first message.
   *
   * Nothing here produces a `LiveRun`, so `busy` stays false; nothing is put in
   * `this.sessions`; and it is bounded by `timeoutMs` — past it the caller gets `null`.
   */
  async ask(request: RunnerAskRequest): Promise<string | null> {
    const row = await this.readyRow(request.agentId);
    if (row.installState !== 'installed') return null;
    try {
      return await withDeadline(this.askToolFree(row, request), request.timeoutMs);
    } catch (error) {
      this.deps.log.info(
        { err: error, agentId: row.id, sessionId: request.sessionId },
        'agents: the agent answered no question',
      );
      return null;
    }
  }

  private async askToolFree(
    row: ReturnType<AgentsService['loadAgent']>,
    request: RunnerAskRequest,
  ): Promise<string | null> {
    const { service, adapters } = this.deps;
    const oneshot = {
      prompt: request.prompt,
      maxTokens: request.maxTokens ?? ASK_MAX_TOKENS,
      timeoutMs: request.timeoutMs,
    };

    const live = this.sessions.get(request.sessionId);
    if (live && !isClosed(live.session) && live.session.oneshot) {
      return live.session.oneshot(oneshot);
    }

    const target = service.targetFor(row, request.workspace, {
      sessionRef: null,
      cwd: null,
      model: request.model,
      provider: request.provider,
      reasoningEffort: null,
    });
    const adapter = adapters.byKind(row.adapterKind);
    if (adapter.oneshot) {
      try {
        return await adapter.oneshot(target, oneshot);
      } catch (error) {
        if (!(error instanceof OneshotUnavailable)) throw error;
      }
    }

    // The conversation's model straight from its provider: the `builtin` adapter is one model
    // request with no tools, whatever agent the conversation itself runs on.
    if (!target.modelProviderId || !target.model) return null;
    const direct = adapters.byKind('builtin');
    const session = await direct.start({
      ...target,
      // The agent's own settings (a system prompt, for the `builtin` agent) are not the question.
      settings: {},
      sessionRef: null,
    });
    let text = '';
    try {
      const collect = (async () => {
        for await (const event of session.stream()) {
          if (event.type === 'message.delta') text += event.text;
          if (event.type === 'run.completed' || event.type === 'run.failed') return;
        }
      })();
      await Promise.all([
        session.send({
          text: request.prompt,
          model: target.model,
          modelProvider: target.modelProvider ?? null,
          modelProviderId: target.modelProviderId,
        }),
        collect,
      ]);
    } finally {
      await session.close().catch(() => undefined);
    }
    return text.trim() === '' ? null : text;
  }

  onSubagent(listener: (sessionId: string, signal: RunnerSubagentSignal) => void): () => void {
    this.subagentListeners.add(listener);
    return () => this.subagentListeners.delete(listener);
  }

  subagents(sessionId: string): RunnerSubagentControl | null {
    const live = this.sessions.get(sessionId);
    const control = live && !isClosed(live.session) ? live.session.subagents : undefined;
    if (!control) return null;
    // Only the verbs: `watch` stays here, where every report is already forwarded.
    return {
      support: control.support,
      ...(control.list ? { list: () => control.list!() } : {}),
      ...(control.interrupt ? { interrupt: (id: string) => control.interrupt!(id) } : {}),
      ...(control.steer ? { steer: (id: string, text: string) => control.steer!(id, text) } : {}),
      ...(control.tail ? { tail: (id: string) => control.tail!(id) } : {}),
    };
  }

  /** Shutdown: end every live agent session (ACP children exit, Hermes streams close). */
  async closeAll(): Promise<void> {
    const open = [...this.sessions.values()];
    for (const live of open) live.gateway?.revoke();
    this.sessions.clear();
    await Promise.all(
      open.map((live) =>
        live.session.close().catch((error: unknown) => {
          this.deps.log.warn({ err: error, sessionId: live.sessionId }, 'agents: close failed');
        }),
      ),
    );
    for (const run of this.runs.values()) this.end(run);
    this.runs.clear();
  }

  // -------------------------------------------------------------- internals

  /**
   * This turn's reader of the session's events. The session's stream outlives the turn, so the
   * reader is let go when the turn ends however it ended (`end` → `release`): a turn failed by the
   * runner itself (the agent refused the prompt) left one waiting, and the next turn's events were
   * then dealt out between the two (owner, 2026-09-30: every other word lost, and the turn never
   * ended when its `run.completed` went to the stale reader).
   */
  private async pump(run: LiveRun): Promise<void> {
    const events = run.live.session.stream()[Symbol.asyncIterator]();
    run.release = () => {
      void events.return?.();
    };
    try {
      while (!run.ended) {
        const next = await events.next();
        if (next.done) break;
        const mapped = this.translate(run, next.value);
        for (const out of mapped) this.push(run, out);
        if (mapped.some((out) => out.type === 'completed' || out.type === 'failed')) break;
      }
      void events.return?.();
      if (!run.ended) {
        // The session closed under the run (agent exited): the engine reads a silent
        // end as `agent_error` on its own; say why when the adapter told us.
        this.end(run);
      }
    } catch (error) {
      this.push(run, {
        type: 'failed',
        code: 'agent_error',
        message: error instanceof Error ? error.message : 'adapter stream failed',
      });
    }
  }

  private translate(run: LiveRun, event: AgentEvent): RunnerEvent[] {
    if (
      event.type === 'usage' &&
      run.viaGateway &&
      event.modelLabel?.endsWith(SUBAGENT_USAGE_SUFFIX) === true
    ) {
      return [];
    }
    if (event.type === 'file.produced') {
      const copied = handOver(event.path, run.outputDir);
      if (copied.ok) {
        run.handedOver.push(copied.path);
        this.deps.log.debug({ runId: run.runId, file: copied.path }, 'agents: produced file');
      } else {
        this.deps.log.warn(
          { runId: run.runId, file: event.path, reason: copied.reason },
          'agents: a file the agent produced could not be handed to the reply',
        );
      }
      return [];
    }
    if (event.type === 'tool.started') {
      const started = { name: event.name ?? event.title, input: event.input };
      this.deps.leases?.toolStarted(run.runId, started.name, started.input);
      run.tools.set(event.id, started);
    }
    if (event.type === 'tool.completed' || event.type === 'tool.failed') {
      const started = run.tools.get(event.id);
      this.deps.leases?.toolEnded(run.runId, started?.name, started?.input);
      run.tools.delete(event.id);
    }
    if (event.type === 'question.asked') {
      run.questions.add(event.id);
      return [
        {
          type: 'approval_requested',
          ref: event.id,
          kind: 'question',
          title: event.question,
          description: null,
          command: null,
          // The value is the words: a chosen answer reaches the agent as the text it offered.
          choices: event.choices.map((label) => ({ value: label, label })),
          allowAlways: false,
          // Always a line to write one's own answer, as Hermes's clarify promises.
          answerMode: event.choices.length > 0 ? 'both' : 'text',
          toolRef: event.toolId ?? null,
          // The card counts this down; when it runs out the hub skips the question.
          expiresInMs: QUESTION_WAIT_MS,
        },
      ];
    }
    if (event.type === 'approval.requested') {
      const { choices, decisions } = approvalChoices(event.options);
      run.decisions.set(event.id, decisions);
      return [toRunnerEvent(event, { choices, interruptRequested: run.interruptRequested })];
    }
    return [toRunnerEvent(event, { interruptRequested: run.interruptRequested })].filter(
      (out): out is RunnerEvent => out !== null,
    );
  }

  private push(run: LiveRun, event: RunnerEvent): void {
    if (run.ended) return;
    // However the agent put it ("API Error: 429 …", or its own words after giving up), a turn
    // whose model the provider said is out of quota fails as that: which provider, which model,
    // and that another model is the way on (owner, 2026-09-30).
    // An agent that gives up by writing the error as its answer and ending the turn (Goose,
    // Kimi Code, Pi) did not answer either.
    if (
      run.quota &&
      (event.type === 'completed' || (event.type === 'failed' && event.code !== 'cancelled'))
    ) {
      event = {
        type: 'failed',
        code: 'rate_limited',
        message: quotaSentence(run.quota),
        details: {
          reason: run.quota.reason ?? 'quota_exhausted',
          provider: run.quota.providerLabel,
          model: run.quota.modelLabel,
          provider_id: run.quota.providerId,
          model_id: run.quota.model,
          // The provider's own words, with nothing of the hub's or anyone's secrets in them.
          said: run.quota.said,
        },
      };
    }
    if (event.type === 'completed' || event.type === 'failed') {
      // Before the engine hears the end and reads the output folder.
      const dropped = dropDuplicateHandOvers(run.handedOver, run.outputDir);
      if (dropped.length > 0) {
        this.deps.log.debug(
          { runId: run.runId, files: dropped },
          'agents: the agent kept its own copy of a produced file',
        );
      }
    }
    const waiter = run.waiting.shift();
    if (waiter) waiter({ value: event, done: false });
    else run.queue.push(event);
    if (event.type === 'completed' || event.type === 'failed') this.end(run);
  }

  private end(run: LiveRun): void {
    if (run.ended) return;
    run.ended = true;
    if (run.quotaTimer) clearTimeout(run.quotaTimer);
    run.release?.();
    // A call still streaming after the turn is added to this run's ledger row by the gateway.
    run.live.gateway?.setTurn(null);
    for (const waiter of run.waiting.splice(0)) waiter({ value: undefined as never, done: true });
    this.runs.delete(run.runId);
    if (!run.read && run.queue.length > 0) {
      this.unread.set(run.runId, run.queue.splice(0));
      // Oldest first out: a Map keeps insertion order.
      while (this.unread.size > UNREAD_RUNS_KEPT) {
        this.unread.delete(this.unread.keys().next().value as string);
      }
    }
    this.deps.leases?.close(run.runId);
    // A session whose process died is not reusable; forget it so the next turn opens a
    // fresh one (an ACP child, or the Hermes TUI gateway). Hermes's HTTP sessions stay.
    if (isClosed(run.live.session)) {
      if (this.sessions.get(run.sessionId) === run.live) this.drop(run.live);
      else run.live.gateway?.revoke();
    } else if (run.live.retire && this.sessions.get(run.sessionId) === run.live) {
      // Updated under this turn: the process is the old CLI, so it goes now.
      this.drop(run.live);
      void run.live.session.close().catch(() => undefined);
    }
  }
}

/** A spent quota, in English; the sessions module says it in the person's language (`Run.error`). */
export function quotaSentence(
  failure: Pick<AgentGatewayQuotaFailure, 'providerLabel' | 'modelLabel' | 'reason'>,
): string {
  return `${limitWords(failure)}. Pick another model for this chat.`;
}

/** Why a provider refused a model, in English (the sessions module says it localised). */
export function limitWords(
  failure: Pick<AgentGatewayQuotaFailure, 'providerLabel' | 'modelLabel' | 'reason'>,
): string {
  switch (failure.reason) {
    case 'no_capacity':
      return `${failure.providerLabel} has no capacity for ${failure.modelLabel} right now`;
    case 'rate_limited':
      return `${failure.providerLabel} is limiting requests to ${failure.modelLabel} right now`;
    default:
      return `${failure.providerLabel} ran out of quota for ${failure.modelLabel}`;
  }
}

/** The agent has no such command (decision §57): `409 state_invalid`, said plainly. */
function commandUnsupported(command: string, agent: string): HubError {
  return new HubError('state_invalid', {
    details: { reason: 'command_unsupported', command, agent },
  });
}

/** Resolve, or give up. The work behind it is abandoned, never awaited. */
async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
        // Optional work: a title still being waited for must never be the reason a
        // process stays alive.
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isClosed(session: AgentSession): boolean {
  const flag = (session as { closed?: unknown }).closed;
  return flag === true;
}

/** Hermes keys a conversation by the id the client chooses: derive it from the hub's. */
export function mintSessionRef(adapterKind: string, sessionId: string): string | null {
  // New conversations say the product's name; one started before the rename keeps the ref it
  // stored (`majlis-…`), which is what Hermes knows it by.
  if (adapterKind === 'hermes') return `${derived.serviceName}-${sessionId.toLowerCase()}`;
  // The direct agent: one ref per hub conversation, so a provider that keeps a conversation of
  // its own keeps one per hub conversation (Gemini Desktop, DECISIONS §155). A session that
  // stored the older shared ref (`direct-<slug>`) keeps it.
  if (adapterKind === 'builtin') return `direct-${sessionId.toLowerCase()}`;
  return null;
}

/**
 * Hermes's own words for "this host has no provider to run with", recognised so the hub
 * can answer with a code a client branches on instead of one opaque `agent_error`.
 *
 * Why match on text: the run surface flattens the failure into one string
 * (`gateway/platforms/api_server_runs.py` finishes the run with
 * `"⚠️ Provider authentication failed: {exc}"`), so the `AuthError.code`
 * (`no_provider_configured`, raised in `hermes_cli/auth.py` §`resolve_provider`) never
 * reaches the wire. Both the code token and the sentence it is raised with are matched,
 * because Hermes prints one or the other depending on the surface. Anything we do not
 * recognise stays `agent_error` — the message is never rewritten, only labelled.
 */
const NO_PROVIDER_MARKERS = [
  'no_provider_configured',
  'no inference provider configured',
  // Hermes's own name for "the request went out with no Authorization header at all"
  // (`hermes_cli/auth.py` §_openrouter_auto_detected quotes this exact string as the
  // symptom of a credential that never reached the resolver). It is the upstream's 401,
  // but its cause is entirely ours: the key did not reach the runtime.
  'missing authentication header',
] as const;

/**
 * A key the provider looked at and refused. Different from the above in the one way that
 * matters to the person: the credential *did* travel, so the thing to change is the key,
 * not the workspace's defaults. A 401 on the hub-to-gateway hop never reaches here — the
 * transport turns that into `agent_unavailable` before a run is started.
 */
const REJECTED_KEY_MARKERS = [
  'invalid api key',
  'incorrect api key',
  'no auth credentials found',
  'invalid_api_key',
  'unauthorized',
  'http 401',
  'http 403',
] as const;

export function failureCode(message: string | null | undefined): string {
  const text = (message ?? '').toLowerCase();
  if (NO_PROVIDER_MARKERS.some((marker) => text.includes(marker))) {
    return 'provider_not_configured';
  }
  if (REJECTED_KEY_MARKERS.some((marker) => text.includes(marker))) {
    return 'provider_unauthorized';
  }
  return 'agent_error';
}

/** Marks the hub's note around a turn's words as context from Core Hub, not the person's. */
export const DOWNLOADS_NOTE_OPEN = '<corehub-context>';
export const DOWNLOADS_NOTE_CLOSE = '</corehub-context>';

export function promptText(blocks: RunnerPromptBlock[], files?: RunnerFileExchange | null): string {
  const parts: string[] = [];
  const attachments: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text') {
      parts.push(block.text);
    } else if (block.type === 'attachment') {
      attachments.push(describeAttachment(block));
    } else {
      parts.push(`[location ${block.latitude},${block.longitude}]`);
    }
  }
  if (attachments.length > 0) {
    parts.push(`Attached files (read them from these paths):\n${attachments.join('\n')}`);
  }
  if (files) {
    // Context, not a request (owner, 2026-10-01): worded as an order ("Write any file … into")
    // a model answering «هلا» took it for the task and wrote a file. It stays in the turn — the
    // folder is this run's own, so no system prompt set when the agent started can carry it.
    parts.push(
      `${DOWNLOADS_NOTE_OPEN}\n` +
        'Only if the user asks for a file they can download (a document, an image, an export), ' +
        `save it in this folder: ${files.outputDir}\n` +
        'Files left there when the turn ends are attached to your reply, and the user sees them ' +
        'under it; refer to such a file by its name only (for example `chart.png`), never by ' +
        'this folder or any other path on this machine. When the user asks for no file, ignore ' +
        'this note: do not create one.\n' +
        DOWNLOADS_NOTE_CLOSE,
    );
  }
  return parts.join('\n\n');
}

function describeAttachment(block: Extract<RunnerPromptBlock, { type: 'attachment' }>): string {
  const name = block.name ?? block.attachmentId;
  const facts = [block.mime, block.sizeBytes === undefined ? null : `${block.sizeBytes} bytes`]
    .filter((value): value is string => typeof value === 'string' && value !== '')
    .join(', ');
  const described = facts ? `${name} (${facts})` : name;
  return block.path
    ? `- ${described} — ${block.path}`
    : `- ${described} — [attachment ${block.kind} ${block.attachmentId}, not available on disk]`;
}

const TOOL_KINDS: Array<[RegExp, RunnerToolKind]> = [
  [/^(terminal|shell|bash|execute|command|process)/i, 'shell'],
  [/^(read|read_file|search_files|list|glob|view)/i, 'file_read'],
  [/^(write|write_file|edit|patch|delete|create|move)/i, 'file_write'],
  [/^(search|grep|find)/i, 'search'],
  [/^(web|fetch|browser|http|web_search|web_extract)/i, 'web'],
  [/^mcp/i, 'mcp'],
  [/^(device|phone|camera|location)/i, 'device'],
];

/** The contract's `ToolCall.kind` from the agent's own word for the tool. */
export function toolKindOf(kind: string, name?: string): RunnerToolKind {
  for (const candidate of [kind, name ?? '']) {
    for (const [pattern, mapped] of TOOL_KINDS) if (pattern.test(candidate)) return mapped;
  }
  return 'custom';
}

/** ACP permission kinds and Hermes choices, as hub decisions. */
function decisionOf(option: ApprovalOption): RunnerDecision | null {
  const word = `${option.kind} ${option.id}`.toLowerCase();
  if (/reject|deny|no\b/.test(word)) return 'deny';
  if (/always|permanent/.test(word)) return 'approve_always';
  if (/session/.test(word)) return 'approve_session';
  if (/allow|once|approve|yes\b|accept/.test(word)) return 'approve_once';
  return null;
}

export function approvalChoices(options: ApprovalOption[]): {
  choices: RunnerChoice[];
  decisions: DecisionMap;
} {
  const decisions: DecisionMap = new Map();
  const choices: RunnerChoice[] = [];
  for (const option of options) {
    const decision = decisionOf(option);
    if (!decision || decisions.has(decision)) continue;
    decisions.set(decision, option.id);
    choices.push({ value: decision, label: option.label });
  }
  return { choices, decisions };
}

/** A decision the agent did not offer degrades to the nearest one it did. */
function fallbackOption(options: DecisionMap, decision: RunnerDecision): string | undefined {
  const order: RunnerDecision[] =
    decision === 'deny'
      ? ['deny']
      : decision === 'approve_always'
        ? ['approve_always', 'approve_session', 'approve_once']
        : decision === 'approve_session'
          ? ['approve_session', 'approve_once']
          : ['approve_once'];
  for (const candidate of order) {
    const option = options.get(candidate);
    if (option) return option;
  }
  return undefined;
}

export interface TranslateContext {
  choices?: RunnerChoice[];
  interruptRequested: boolean;
}

/** Adapter event -> sessions event. Pure; `null` when the contract has no event for it. */
export function toRunnerEvent(event: AgentEvent, ctx: TranslateContext): RunnerEvent;
export function toRunnerEvent(event: AgentEvent, ctx: TranslateContext): RunnerEvent | null {
  switch (event.type) {
    case 'message.delta':
      return { type: 'message_delta', text: event.text };
    case 'reasoning.delta':
      return { type: 'reasoning_delta', text: event.text };
    case 'tool.started':
      return {
        type: 'tool_started',
        ref: event.id,
        name: event.name ?? event.title,
        kind: toolKindOf(event.kind, event.name),
        title: event.title,
        input: event.input ?? {},
        subagentId: event.subagentId ?? null,
      };
    case 'tool.completed':
      return {
        type: 'tool_completed',
        ref: event.id,
        output: event.output,
        exitCode: event.exitCode ?? null,
      };
    case 'tool.failed':
      return {
        type: 'tool_failed',
        ref: event.id,
        output: event.output,
        exitCode: event.exitCode ?? null,
      };
    case 'question.asked':
      // Handled by `translate`, which records the question on the run it belongs to.
      return null;
    case 'approval.requested': {
      const choices = ctx.choices ?? approvalChoices(event.options).choices;
      const kind: RunnerApprovalKind = 'tool_call';
      return {
        type: 'approval_requested',
        ref: event.id,
        kind,
        title: event.title,
        description: event.description ?? null,
        command: event.command ?? null,
        choices,
        allowAlways: choices.some((c) => c.value === 'approve_always'),
        answerMode: 'choice',
        toolRef: event.toolId ?? null,
      };
    }
    case 'usage':
      return {
        type: 'usage',
        modelLabel: event.modelLabel ?? null,
        providerId: event.providerId ?? null,
        ...(event.inputTokens !== undefined ? { inputTokens: event.inputTokens } : {}),
        ...(event.outputTokens !== undefined ? { outputTokens: event.outputTokens } : {}),
        ...(event.cacheReadTokens !== undefined ? { cacheReadTokens: event.cacheReadTokens } : {}),
        ...(event.cacheWriteTokens !== undefined
          ? { cacheWriteTokens: event.cacheWriteTokens }
          : {}),
        ...(event.reasoningTokens !== undefined ? { reasoningTokens: event.reasoningTokens } : {}),
        ...(event.costMicroUsd !== undefined ? { costMicroUsd: event.costMicroUsd } : {}),
        // `unknown` stays the default: an adapter that reports tokens and no price has
        // not told us what the turn cost, and zero would be a claim.
        costSource: event.costSource ?? 'unknown',
      };
    case 'context':
      return {
        type: 'context',
        usedTokens: event.usedTokens,
        windowTokens: event.windowTokens ?? null,
        ...(event.estimated ? { estimated: true } : {}),
        ...(typeof event.cacheWarmUntil === 'number'
          ? { cacheWarmUntil: event.cacheWarmUntil }
          : {}),
      };
    case 'compression':
      return { type: 'compression', phase: event.phase };
    case 'run.completed':
      if (event.interrupted && !ctx.interruptRequested) {
        // The agent stopped on its own; the hub never asked. Not a success.
        return { type: 'failed', code: 'cancelled', message: 'the agent cancelled the turn' };
      }
      return { type: 'completed' };
    case 'run.failed':
      // An adapter that made the request itself already knows the code; only the
      // gateway adapters, which get one flattened sentence, have it read out of text.
      return {
        type: 'failed',
        code: event.code ?? failureCode(event.error),
        message: event.error,
      };
    case 'model.fallback':
      return {
        type: 'model_fallback',
        failed: event.failed.map((attempt) => ({ ...attempt })),
        answered: { ...event.answered },
      };
    case 'plan':
      // No `/rt/sessions` event carries a plan yet; it is not a message.
      return null;
    case 'file.produced':
      // Handled by `translate`: the file is copied into the run's output folder, and the
      // engine attaches it to the reply when the run ends.
      return null;
  }
}

/** How deep `dropDuplicateHandOvers` looks for the agent's own copy, as the collector reads. */
const HANDOVER_SCAN_DEPTH = 3;

/**
 * As the turn ends: a copy `handOver` made is removed when the agent left the same bytes in the
 * output folder under a name of its own — the model that copies the drawn picture to
 * `out/flying_cat.png` would otherwise get the picture twice on its reply. Only the hub's own
 * copies are ever removed, and only for an identical file; anything unreadable is kept.
 * Returns the copies it removed.
 */
export function dropDuplicateHandOvers(
  copies: readonly string[],
  outputDir: string | null,
): string[] {
  if (!outputDir || copies.length === 0) return [];
  const mine = new Set(copies);
  const theirs: Array<{ path: string; size: number }> = [];
  const walk = (dir: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < HANDOVER_SCAN_DEPTH) walk(full, depth + 1);
      } else if (entry.isFile() && !mine.has(full)) {
        try {
          theirs.push({ path: full, size: lstatSync(full).size });
        } catch {
          // Gone between the listing and the look: not a copy of anything.
        }
      }
    }
  };
  walk(outputDir, 1);
  const dropped: string[] = [];
  for (const copy of copies) {
    let size: number;
    let bytes: Buffer | null = null;
    try {
      size = lstatSync(copy).size;
    } catch {
      continue;
    }
    for (const other of theirs) {
      if (other.size !== size) continue;
      try {
        bytes ??= readFileSync(copy);
        if (!bytes.equals(readFileSync(other.path))) continue;
        unlinkSync(copy);
        dropped.push(copy);
      } catch {
        // Unreadable either side: keep the copy, the person gets the picture twice at worst.
      }
      break;
    }
  }
  return dropped;
}

/** What an image or other file a tool made is allowed to be before it is handed over. */
const HANDOVER_MAX_BYTES = 25 * 1024 * 1024;

/**
 * Copy a file an agent's own tool produced (`file.produced`) into the run's output folder, where
 * the sessions engine picks up whatever the turn leaves for the person (decision §72: Hermes's
 * `image_generate` saves into its own cache). A copy, so the agent's cache stays as it was; a
 * link, a folder, a file that is gone or too large, or a run without an output folder is refused
 * and said why — the turn itself never fails for it.
 */
export function handOver(
  source: string,
  outputDir: string | null,
): { ok: true; path: string } | { ok: false; reason: string } {
  if (!outputDir) return { ok: false, reason: 'no_output_folder' };
  if (!path.isAbsolute(source)) return { ok: false, reason: 'not_absolute' };
  let stats;
  try {
    stats = lstatSync(source);
  } catch {
    return { ok: false, reason: 'missing' };
  }
  if (!stats.isFile()) return { ok: false, reason: 'not_a_file' };
  if (stats.size > HANDOVER_MAX_BYTES) return { ok: false, reason: 'too_large' };
  const name = path.basename(source);
  const extension = path.extname(name);
  const stem = name.slice(0, name.length - extension.length);
  try {
    mkdirSync(outputDir, { recursive: true });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const target = path.join(
        outputDir,
        attempt === 0 ? name : `${stem}-${attempt + 1}${extension}`,
      );
      try {
        copyFileSync(source, target, fsConstants.COPYFILE_EXCL);
        return { ok: true, path: target };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
    return { ok: false, reason: 'name_taken' };
  } catch (error) {
    return { ok: false, reason: (error as NodeJS.ErrnoException).code ?? 'copy_failed' };
  }
}
