/**
 * What `agents` offers the `sessions` module.
 *
 * `sessions` declares two ports it needs (`modules/sessions/ports.ts`): `AgentDirectory`
 * ("does this agent exist here and can it take a turn?") and `AgentRunner` (the four
 * verbs of a turn). Both are the registry's business, so both are implemented here and
 * wiring them is one line in `src/modules/index.ts`:
 *
 *     createSessionsModule({ agents: agentDirectory, runner: agentRunner, scopes })
 *
 * The interfaces are restated here rather than imported because a module never imports
 * another module's internals (ARCHITECTURE §Modules); `sessions` owns the shape, this
 * file owns an implementation that satisfies it structurally. A mismatch is a type error
 * at the wiring line, which is exactly where it should surface.
 */

/**
 * What the `models` module gives `agents` (ADR 0010).
 *
 * The direction matters: `agents` never reads a provider row and never sees a key. It
 * says "this agent declares these credential families" and "this agent is of this kind",
 * and gets back an environment and a model reference. `models` registers the
 * implementation at boot (`registerAgentModelsPort`); until it does, agents start with
 * their own settings only, exactly as they did before this port existed.
 */
export interface AgentModelsPort {
  /**
   * The environment a process agent starts with: the workspace's shared provider keys
   * under the names this agent declared, then its own `env`, then its `secret_refs`.
   */
  environmentFor(
    workspace: string,
    declared: Readonly<Record<string, string>>,
    extra: {
      settingsEnv?: Readonly<Record<string, string>>;
      secretRefs?: Readonly<Record<string, string>>;
    },
  ): Record<string, string>;
  /**
   * The model this agent should use: the one pinned to it when there is one, otherwise
   * the workspace default for its kind. `null` when the workspace has chosen none.
   */
  defaultModelFor(
    workspace: string,
    adapterKind: string,
    pinnedModelId: string | null,
  ): { provider_id: string; model: string } | null;
  /**
   * What a run named, resolved to a provider and the model id that provider uses.
   *
   * A client picks from `models.listCatalogue`, whose `Model.key` is
   * `"<provider slug>/<model>"` — one string, so a `<Select>` has something to be the
   * value of. That string is not a model id any provider has ever heard of, and handing
   * it to a runtime is how the model the person chose stopped being the model that ran
   * (the defect of 2026-09-22). A bare model id is accepted too, and resolves against
   * the workspace's own catalogue.
   */
  resolveModelKey(workspace: string, key: string): { provider_id: string; model: string } | null;
  /**
   * The name the agent runtime knows a provider by — Hermes's own slug, or the
   * `providers:` block the hub wrote for an OpenAI-compatible endpoint (ADR 0010).
   * `null` when the runtime cannot be told about this provider at all.
   */
  runtimeProviderName(workspace: string, providerId: string): string | null;
  /** Which workspace assignment an agent of this kind inherits (`chat` / `coding`). */
  roleForAdapter(adapterKind: string): string;
  /**
   * What the `direct` agent must know before it builds a prompt (ADOPTION-BACKLOG
   * §2.15). `null` when the workspace has no such model row — the turn is then refused
   * rather than sent on a guess.
   */
  modelFacts(workspace: string, providerId: string, model: string): DirectModelFacts | null;
  /**
   * One streamed turn, hub to provider, with no agent runtime in between.
   *
   * This is the whole of the direct path across the module boundary: a provider row id,
   * a model, the conversation, and events back. `agents` still never sees a provider
   * row and never sees a key (ADR 0010) — it names what to run and reads what comes out.
   */
  directChat(workspace: string, request: DirectChatRequest): AsyncIterable<DirectChatEvent>;
  /**
   * The profile's chat fallback chain (contract decision §54), in every name a turn needs:
   * the provider row, the name the runtime knows it by, the hub's slug, and the model.
   */
  fallbackChain?(
    workspace: string,
  ): { providerId: string; provider: string | null; slug: string; model: string }[];
  /** The hub's slug for one of the profile's providers, or null. */
  providerSlug?(workspace: string, providerId: string): string | null;
  /**
   * A named Hermes profile is about to run a turn (ADR 0014 stage 3): `models` puts the
   * providers that profile uses where it reads them — the endpoints in its `config.yaml`,
   * and in its own `.env` the keys that differ from the root's: its own provider keys,
   * which Hermes reads before the process environment (contract decision §37). Never throws.
   */
  prepareRuntimeProfile?(profileHome: string): void;
  /**
   * A messaging gateway is about to start for the Hermes profile `profile` (`default` is the
   * root home): write the hub's endpoints and that profile's model into its `config.yaml` at
   * `home`, so the gateway resolves the providers a chat in the same profile does. A gateway
   * reads `model.provider` from its own profile's file; a block missing there is Hermes's
   * "Unknown provider" (the defect of 2026-09-24). The same preparation as
   * `prepareRuntimeProfile` for a named profile, plus the model. Never throws.
   */
  prepareGatewayProfile?(profile: string, home: string): void;
  /**
   * The model gateway (ADR 0029): the door a coding agent reaches the hub's providers through,
   * with a session token instead of a key. Absent on a hub built without it.
   */
  gateway?: AgentGatewayPort;
}

// ------------------------------------------------- the model gateway (ADR 0029)

/** What one agent session is given: the gateway's addresses, its token, and the turn switch. */
export interface AgentGatewayGrant {
  /** Anthropic Messages, as `ANTHROPIC_BASE_URL` takes it (`…/gateway/anthropic`). */
  anthropicBaseUrl: string;
  /** OpenAI Responses and Chat Completions (`…/gateway/openai/v1`). */
  openaiBaseUrl: string;
  /** The Gemini API root (`…/gateway/google`), as `GOOGLE_GEMINI_BASE_URL` takes it. */
  googleBaseUrl: string;
  /** `http://127.0.0.1:<port>`, for an agent that takes a host and a path separately. */
  origin: string;
  token: string;
  /** The turn in flight — its model and where its usage goes — or null between turns. */
  setTurn(turn: AgentGatewayTurn | null): void;
  /** The session is over: the token stops working at once. */
  revoke(): void;
}

export interface AgentGatewayTurn {
  runId: string;
  providerId: string;
  model: string;
  /** The turn's totals so far for one model, after each call through the gateway. */
  report(usage: AgentGatewayUsage): void;
  /** The profile's fallback chain after the turn's model (§54), for a spent quota. */
  fallbacks?: readonly { providerId: string; model: string }[];
  /** The provider says the turn's model is out of quota, and no model of the chain took over. */
  exhausted?(failure: AgentGatewayQuotaFailure): void;
  /** The turn moved on down the chain after its model ran out of quota. */
  fellBack?(move: {
    failed: AgentGatewayQuotaFailure;
    answered: { providerId: string; model: string; modelLabel: string; providerLabel?: string };
  }): void;
  /** The provider refused the model for now: the gateway waits this long once, then asks again. */
  waiting?(wait: {
    providerLabel: string;
    modelLabel: string;
    seconds: number;
    reason: 'no_capacity' | 'rate_limited';
  }): void;
}

/** A provider said a model's quota is spent; the names are the ones people know. */
export interface AgentGatewayQuotaFailure {
  providerId: string;
  model: string;
  /** Why: its quota is spent, it has no capacity for the model now, or it limits for a while. */
  reason?: 'quota_exhausted' | 'no_capacity' | 'rate_limited';
  providerLabel: string;
  modelLabel: string;
  /** The provider's own words, without the hub's internal names. */
  said: string;
}

export interface AgentGatewayUsage {
  modelLabel: string;
  providerId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costMicroUsd?: number;
  costSource: 'estimated' | 'unknown';
}

export interface AgentGatewayPort {
  /** Switched on, and the hub has CLIProxyAPI. */
  available(): boolean;
  /**
   * Switched on by the operator (`COREHUB_MODEL_GATEWAY` is not `off`), whether or not the hub has
   * CLIProxyAPI. Absent on an older port: `available()` stands in.
   */
  enabled?(): boolean;
  /** Whether a profile's provider row can be served (it has a key; not a signed-in subscription). */
  serves(workspace: string, providerId: string): boolean;
  /** The model row's context window, for the agents that must be told it. */
  contextWindow(workspace: string, providerId: string, model: string): number | null;
  /** A token for one agent process; throws when the gateway cannot start. */
  open(input: {
    workspace: string;
    agentId: string;
    agentSlug: string;
    sessionId: string;
    userId: string | null;
    alive(): boolean;
  }): Promise<AgentGatewayGrant>;
}

// ------------------------------------------------- the direct path (ADOPTION §2.15)

/** An image sent inline with a turn; the caller read the bytes and encoded them. */
export interface DirectChatImage {
  mime: string;
  dataBase64: string;
  name: string;
}

export interface DirectChatMessage {
  role: 'system' | 'user' | 'assistant';
  text: string;
  images?: DirectChatImage[];
}

export interface DirectChatRequest {
  providerId: string;
  model: string;
  messages: DirectChatMessage[];
  reasoningEffort?: string | null;
  /** Aborting it closes the provider socket; the stream then ends as `cancelled`. */
  signal?: AbortSignal;
  /** Where to move on to when this model fails (contract decision §54); in order. */
  fallbacks?: readonly { providerId: string; model: string }[];
  /** The hub conversation (`direct-<session id>`), for a provider that keeps one (§155). */
  conversation?: string | null;
}

export type DirectChatEvent =
  | { type: 'delta'; text: string }
  | { type: 'reasoning'; text: string }
  | {
      type: 'usage';
      modelLabel: string;
      providerId: string;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      reasoningTokens?: number;
      costMicroUsd?: number;
      costSource?: 'provider' | 'estimated' | 'unknown';
    }
  | { type: 'completed' }
  | {
      /** The turn moved down the fallback chain (contract decision §54); see `RunnerEvent`. */
      type: 'fallback';
      failed: RunnerFallbackAttempt[];
      answered: { model: string; provider: string | null };
    }
  | {
      /**
       * `code` is one of the contract's `ErrorCode`s, except for `cancelled`, which
       * means the hub's own abort landed and the run ended on request.
       */
      type: 'failed';
      code: string;
      message: string;
    };

export interface DirectModelFacts {
  providerSlug: string;
  providerLabel: string;
  modelLabel: string;
  /** Declared on the model row; never inferred from the model's name. */
  vision: boolean;
  maxOutputTokens: number | null;
}

/** A registry entry, reduced to what starting a turn needs. */
export interface AgentInfo {
  id: string;
  name: string;
  /** `acp` | `hermes` | `harness` (ADR 0002). Stored on the run for the UI. */
  adapterKind: string;
  defaultModel: string | null;
  defaultProvider: string | null;
  /** False when the agent is known but not installed / not running on this host. */
  available: boolean;
  /** Machine-readable reason for `available: false` (`not_installed`, `stopped`, …). */
  unavailableReason?: string;
  /** What it lets a person do with its subagents (§56); absent is `none`. */
  subagents?: 'full' | 'observe' | 'none';
}

export interface AgentDirectoryPort {
  /** `null` when the workspace has no such agent — the caller answers 404. */
  find(workspace: string, agentId: string): Promise<AgentInfo | null>;
}

// --------------------------------------------------------------- the runner port

export type RunnerPromptBlock =
  | { type: 'text'; text: string }
  | {
      type: 'attachment';
      attachmentId: string;
      kind: 'image' | 'file' | 'audio';
      name?: string;
      mime?: string;
      sizeBytes?: number;
      /** Absolute path the hub wrote the bytes to, inside the run's input folder. */
      path?: string;
    }
  | { type: 'location'; latitude: number; longitude: number };

/** The folders one turn exchanges files through (`sessions`' `AgentFileExchange`). */
export interface RunnerFileExchange {
  inputDir: string;
  outputDir: string;
}

export interface RunnerRunRequest {
  runId: string;
  sessionId: string;
  workspace: string;
  agentId: string;
  agentSessionRef: string | null;
  workingDir: string | null;
  model: string | null;
  provider: string | null;
  reasoningEffort: string | null;
  prompt: RunnerPromptBlock[];
  files: RunnerFileExchange | null;
  allowedTools: string[];
  /** The person the run acts for; the hub's own tools act as them (contract decision §67). */
  userId?: string | null;
}

export interface RunnerRunAccepted {
  agentSessionRef?: string | null;
  agentRunRef?: string | null;
}

export type RunnerToolKind =
  'shell' | 'file_read' | 'file_write' | 'search' | 'web' | 'mcp' | 'device' | 'custom';

export type RunnerApprovalKind = 'tool_call' | 'plan' | 'memory_write' | 'skill_write' | 'question';

export interface RunnerChoice {
  value: string;
  label: string;
}

/** The sessions module's `AgentEvent`, restated. */
/** One model of the fallback chain that failed a turn (contract `RunFallbackAttempt`). */
export interface RunnerFallbackAttempt {
  model: string;
  provider: string | null;
  code: string | null;
  error: string | null;
}

export type RunnerEvent =
  | { type: 'message_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | {
      type: 'tool_started';
      ref: string;
      name: string;
      kind?: RunnerToolKind;
      title?: string | null;
      input?: Record<string, unknown>;
      subagentId?: string | null;
    }
  | { type: 'tool_completed'; ref: string; output?: string | null; exitCode?: number | null }
  | { type: 'tool_failed'; ref: string; output?: string | null; exitCode?: number | null }
  | {
      type: 'approval_requested';
      ref: string;
      kind: RunnerApprovalKind;
      title: string;
      description?: string | null;
      command?: string | null;
      choices?: RunnerChoice[];
      allowAlways?: boolean;
      answerMode?: 'choice' | 'text' | 'both';
      toolRef?: string | null;
      expiresInMs?: number | null;
    }
  | {
      type: 'usage';
      modelLabel?: string | null;
      providerId?: string | null;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      reasoningTokens?: number;
      costMicroUsd?: number;
      costSource?: 'provider' | 'estimated' | 'unknown';
    }
  | {
      type: 'context';
      usedTokens: number;
      windowTokens?: number | null;
      estimated?: boolean;
      /** When the prompt cache goes cold, epoch ms; absent: the agent does not say (§158). */
      cacheWarmUntil?: number | null;
    }
  | { type: 'compression'; phase: 'started' | 'finished' }
  | {
      /**
       * The turn moved down the fallback chain (contract decision §54): the models in
       * `failed` refused it, in order, with an error another model could get past, and
       * `answered` is the one that took it — or, when the run then failed, the last tried.
       * `provider` is the hub's provider slug, when known.
       */
      type: 'model_fallback';
      failed: RunnerFallbackAttempt[];
      answered: { model: string; provider: string | null };
    }
  /**
   * What the hub's model gateway is doing for the turn while nothing else is said (`run.status`):
   * waiting out a provider's limit on a model, or trying the next model of the chain.
   */
  | {
      type: 'model_status';
      phase: 'waiting' | 'trying';
      provider: string;
      model: string;
      seconds: number | null;
      reason: 'no_capacity' | 'rate_limited' | 'quota_exhausted' | null;
    }
  | { type: 'completed' }
  | {
      type: 'failed';
      code?: string;
      message: string;
      /** Code-specific details for `Run.error.details` (a spent quota: which provider, model). */
      details?: Record<string, unknown>;
    };

export type RunnerDecision = 'approve_once' | 'approve_session' | 'approve_always' | 'deny';

export interface RunnerRunInput {
  approvalRef: string;
  decision: RunnerDecision | null;
  answer: string | null;
}

/**
 * One question outside any run (`modules/sessions/ports.ts` §AgentAskRequest): no run
 * row, no job, no events, no tools. The hub asks a session's own agent to name it.
 */
export interface RunnerAskRequest {
  workspace: string;
  agentId: string;
  sessionId: string;
  prompt: string;
  model: string | null;
  provider: string | null;
  timeoutMs: number;
  /** The answer's length cap; a title's is the default (`ASK_MAX_TOKENS`). */
  maxTokens?: number;
}

/**
 * Compress one conversation's context between turns (`modules/sessions/ports.ts`
 * §AgentCompressRequest): the same conversation a run of this session would open.
 */
export interface RunnerCompressRequest {
  sessionId: string;
  workspace: string;
  agentId: string;
  agentSessionRef: string | null;
  workingDir: string | null;
  model: string | null;
  provider: string | null;
  reasoningEffort: string | null;
  focus: string | null;
}

export interface RunnerCompressResult {
  agentSessionRef: string | null;
  status: 'compressed' | 'unchanged' | 'skipped';
  beforeTokens: number | null;
  afterTokens: number | null;
  beforeMessages: number | null;
  afterMessages: number | null;
  context: { usedTokens: number; windowTokens: number | null; estimated: boolean } | null;
  message: string | null;
}

/** `adapters/types.ts` `ContextBreakdown`, restated for `sessions` (decision §102). */
export interface RunnerContextBreakdown {
  usedTokens: number;
  windowTokens: number | null;
  estimated: boolean;
  categories: Array<{ id: string; label: string; tokens: number }>;
}

export interface AgentRunnerPort {
  start(request: RunnerRunRequest): Promise<RunnerRunAccepted>;
  compress(request: RunnerCompressRequest): Promise<RunnerCompressResult>;
  /** The window by category, from the conversation the agent already has open; `null` if none. */
  contextBreakdown(sessionId: string): Promise<RunnerContextBreakdown | null>;
  steer(runId: string, text: string): Promise<'queued' | 'rejected'>;
  stream(runId: string): AsyncIterable<RunnerEvent>;
  send(runId: string, input: RunnerRunInput): Promise<void>;
  interrupt(runId: string): Promise<void>;
  ask(request: RunnerAskRequest): Promise<string | null>;
  /** Every subagent report of every live conversation, by hub session id (§56). */
  onSubagent(listener: (sessionId: string, signal: RunnerSubagentSignal) => void): () => void;
  /** What the live conversation lets a person do with its subagents; `null` when none. */
  subagents(sessionId: string): RunnerSubagentControl | null;
}

/** `adapters/subagents.ts` `SubagentSignal`, restated for `sessions` (see above). */
export interface RunnerSubagentSignal {
  phase: 'started' | 'updated' | 'tool' | 'completed';
  id: string;
  parentId?: string | null;
  depth?: number | null;
  goal?: string | null;
  model?: string | null;
  toolName?: string | null;
  toolPreview?: string | null;
  toolCount?: number | null;
  status?: 'completed' | 'failed' | 'interrupted';
  summary?: string | null;
  acceptingSteer?: boolean;
  toolCallRef?: string | null;
}

export interface RunnerLiveSubagent {
  id: string;
  parentId: string | null;
  depth: number;
  goal: string;
  model: string | null;
  startedAt: number | null;
  toolCount: number | null;
  lastTool: string | null;
  acceptingSteer: boolean;
}

export interface RunnerSubagentControl {
  readonly support: 'full' | 'observe';
  list?(): Promise<RunnerLiveSubagent[]>;
  interrupt?(id: string): Promise<boolean>;
  steer?(id: string, text: string): Promise<'queued' | 'rejected'>;
  tail?(id: string): Promise<{ available: boolean; text: string; truncated: boolean }>;
}
