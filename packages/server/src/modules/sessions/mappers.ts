/**
 * Database rows -> the wire shapes in `packages/contracts/openapi.yaml`.
 *
 * The contract is the source of truth; these functions are the only place
 * that knows how an internal row becomes a `Session`, `Message`, `Run`,
 * `ToolCall` or `Approval`. Two mappings are worth naming because the
 * internal model is deliberately richer than the wire:
 *
 * - **run status** — the state machine has nine states
 *   (docs/domain/README.md §run), the contract's `RunStatus` has six.
 *   `starting`/`streaming` are both `running`; `waiting_approval` and
 *   `waiting_input` are both `waiting`; `timed_out` is `failed` with
 *   `error.code = "timeout"`, so no information is lost, only nuance the
 *   clients do not render.
 * - **message role** — `tool` and `event` rows are hub-internal and render as
 *   `system`; tool output lives on `tool_calls`, never in a message
 *   (contract `MessageRole`).
 */
import type { UsageTotals } from '../audit/index.js';
import type { approvals, messages, runFileChanges, runs, sessions, toolCalls } from './schema.js';
import type { RunChangesRecord } from './run-changes.js';

export type SessionRow = typeof sessions.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type RunRow = typeof runs.$inferSelect;
/** A file a run changed, without its diff (`run_file_changes`, decision §49). */
export type RunFileChangeRow = Pick<
  typeof runFileChanges.$inferSelect,
  | 'id'
  | 'runId'
  | 'seq'
  | 'path'
  | 'oldPath'
  | 'change'
  | 'additions'
  | 'deletions'
  | 'binary'
  | 'diffState'
>;
export type ToolCallRow = typeof toolCalls.$inferSelect;
export type ApprovalRow = typeof approvals.$inferSelect;

export type WireRunStatus = 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled';
export type WireSessionStatus = 'idle' | 'running' | 'waiting';

export interface Money {
  amount: string;
  currency: string;
}
export interface WireUsage {
  input_tokens: number;
  output_tokens: number;
  cost: Money | null;
}

export const iso = (value: Date | number | null | undefined): string | null =>
  value === null || value === undefined
    ? null
    : new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z');

export const isoNow = (value: Date | number): string => iso(value) as string;

export function wireRunStatus(status: RunRow['status']): WireRunStatus {
  switch (status) {
    case 'queued':
      return 'queued';
    case 'starting':
    case 'streaming':
      return 'running';
    case 'waiting_approval':
    case 'waiting_input':
      return 'waiting';
    case 'succeeded':
      return 'succeeded';
    case 'cancelled':
      return 'cancelled';
    case 'failed':
    case 'timed_out':
      return 'failed';
  }
}

export function sessionStatusFrom(
  runStatus: RunRow['status'] | null | undefined,
): WireSessionStatus {
  if (!runStatus) return 'idle';
  const wire = wireRunStatus(runStatus);
  if (wire === 'running' || wire === 'queued') return 'running';
  if (wire === 'waiting') return 'waiting';
  return 'idle';
}

/** Micro-USD integers -> the contract's decimal-string `Money`. */
export function money(costMicroUsd: number): Money {
  const sign = costMicroUsd < 0 ? '-' : '';
  const abs = Math.abs(costMicroUsd);
  const whole = Math.floor(abs / 1_000_000);
  const fraction = String(abs % 1_000_000).padStart(6, '0');
  return { amount: `${sign}${whole}.${fraction}`, currency: 'USD' };
}

export function wireUsage(totals: UsageTotals | undefined): WireUsage | null {
  if (!totals) return null;
  if (
    totals.inputTokens === 0 &&
    totals.outputTokens === 0 &&
    totals.costMicroUsd === 0 &&
    !totals.hasCost
  ) {
    return null;
  }
  return {
    input_tokens: totals.inputTokens,
    output_tokens: totals.outputTokens,
    cost: totals.hasCost ? money(totals.costMicroUsd) : null,
  };
}

/** `Session.origin`: the entity the session serves, as a `ResourceRef`. */
function originRef(row: SessionRow | RunRow): { kind: string; id: string } | null {
  if (!row.originId) return null;
  const kind =
    row.originKind === 'task'
      ? 'task'
      : row.originKind === 'schedule'
        ? 'schedule_run'
        : row.originKind === 'workflow'
          ? 'workflow_run'
          : row.originKind === 'room'
            ? 'seat'
            : null;
  return kind ? { kind, id: row.originId } : null;
}

export interface SessionView {
  row: SessionRow;
  lastRunStatus: RunRow['status'] | null;
  activeRunId: string | null;
  usage: UsageTotals | undefined;
  match?: { message_id: string | null; snippet: string } | null;
}

/**
 * `Session.context`: the window as the agent last reported it (decision §57), kept in the
 * session's metadata by the engine. `null` until an agent has reported one.
 */
export function contextOf(metadata: SessionRow['metadata'] | null | undefined): {
  used_tokens: number;
  window_tokens: number | null;
  estimated?: boolean;
  cache_warm_until?: string;
} | null {
  const stored = metadata?.context as
    | {
        usedTokens?: unknown;
        windowTokens?: unknown;
        estimated?: unknown;
        cacheWarmUntil?: unknown;
      }
    | undefined;
  if (!stored || typeof stored.usedTokens !== 'number' || stored.usedTokens < 0) return null;
  const window =
    typeof stored.windowTokens === 'number' && stored.windowTokens >= 1
      ? stored.windowTokens
      : null;
  return {
    used_tokens: Math.round(stored.usedTokens),
    window_tokens: window === null ? null : Math.round(window),
    ...(stored.estimated === true ? { estimated: true } : {}),
    // §158: when the agent's prompt cache goes cold, as the agent said after the last turn.
    ...(typeof stored.cacheWarmUntil === 'number' && Number.isFinite(stored.cacheWarmUntil)
      ? { cache_warm_until: new Date(stored.cacheWarmUntil).toISOString() }
      : {}),
  };
}

export function toSession(view: SessionView, profile: string): Record<string, unknown> {
  const { row } = view;
  return {
    id: row.id,
    profile,
    owner_id: row.ownerId,
    created_at: isoNow(row.createdAt),
    updated_at: isoNow(row.updatedAt),
    agent_id: row.agentId,
    title: row.title ?? null,
    source: row.source,
    origin: originRef(row),
    channel: row.channel ?? null,
    model: row.modelLabel ?? null,
    provider: row.provider ?? null,
    reasoning_effort: row.reasoningEffort ?? null,
    working_dir: row.workingDir ?? null,
    pinned: row.pinned,
    archived: row.archivedAt !== null,
    category_id: row.categoryId ?? null,
    preview: row.preview ?? null,
    message_count: row.messageCount,
    usage: wireUsage(view.usage),
    context: contextOf(row.metadata),
    status: sessionStatusFrom(view.lastRunStatus),
    active_run_id: view.activeRunId,
    parent_session_id: row.parentSessionId ?? null,
    notify: row.notify,
    last_message_at: iso(row.lastMessageAt),
    match: view.match ?? null,
  };
}

export interface RunView {
  row: RunRow;
  queuePosition: number | null;
  usage: UsageTotals | undefined;
  errorMessage?: string | null;
}

export function toRun(view: RunView, profile: string): Record<string, unknown> {
  const { row } = view;
  const status = wireRunStatus(row.status);
  const code = row.status === 'timed_out' ? 'timeout' : (row.errorCode ?? null);
  return {
    id: row.id,
    profile,
    owner_id: row.ownerId,
    created_at: isoNow(row.createdAt),
    updated_at: isoNow(row.updatedAt),
    session_id: row.sessionId,
    room_id: null,
    seat_id: row.originKind === 'room' ? (row.originId ?? null) : null,
    job_id: row.jobId,
    status,
    queue_position: status === 'queued' ? view.queuePosition : null,
    trigger: triggerOf(row),
    input_message_id: row.triggerMessageId ?? null,
    output_message_id: row.finalMessageId ?? null,
    model: row.modelLabel ?? null,
    provider: row.provider ?? null,
    reasoning_effort: row.reasoningEffort ?? null,
    interrupted: row.interruptRequestedAt !== null,
    error: code
      ? {
          error: view.errorMessage ?? row.errorMessage ?? code,
          code: wireErrorCode(code),
          // Code-specific (docs/contracts/README.md §4): a spent quota names its provider and model.
          ...(row.timing?.failure?.details ? { details: { ...row.timing.failure.details } } : {}),
        }
      : null,
    usage: wireUsage(view.usage),
    fallback: row.timing?.fallback?.failed.length
      ? { failed: row.timing.fallback.failed.map((attempt) => ({ ...attempt })) }
      : null,
    started_at: iso(row.startedAt),
    finished_at: iso(row.finishedAt),
  };
}

/**
 * `Run.error` is the standard `{ error, code }` envelope, whose `code` comes
 * from the contract's fixed `ErrorCode` list. Adapter-specific codes that are
 * not on the list are reported as `agent_error` with the text preserved.
 */
const WIRE_ERROR_CODES = new Set([
  'bad_request',
  'validation_failed',
  'profile_required',
  'unauthorized',
  'token_expired',
  'forbidden',
  'not_found',
  'profile_not_found',
  'conflict',
  'state_invalid',
  'already_running',
  'payload_too_large',
  'unsupported_media_type',
  'agent_unavailable',
  'agent_error',
  'provider_not_configured',
  'provider_unauthorized',
  'rate_limited',
  'internal',
  'not_implemented',
  'service_unavailable',
]);

function wireErrorCode(code: string): string {
  return WIRE_ERROR_CODES.has(code) ? code : 'agent_error';
}

function triggerOf(row: RunRow): { kind: string; id: string | null } {
  switch (row.originKind) {
    case 'task':
      return { kind: 'task', id: row.originId ?? null };
    case 'schedule':
      return { kind: 'schedule', id: row.originId ?? null };
    case 'workflow':
      return { kind: 'workflow', id: row.originId ?? null };
    case 'room':
      return { kind: 'room', id: row.originId ?? null };
    case 'api':
      return { kind: 'api', id: null };
    default:
      return { kind: 'user', id: row.ownerId };
  }
}

export function toToolCall(row: ToolCallRow): Record<string, unknown> {
  return {
    id: row.id,
    name: row.name,
    status: wireToolStatus(row.status),
    preview: row.title ?? null,
    arguments: row.input ?? null,
    output: row.output ?? null,
    output_truncated: row.outputTruncated,
    duration_ms: row.durationMs ?? null,
    subagent_id: row.subagentId ?? null,
    started_at: iso(row.startedAt),
    finished_at: iso(row.finishedAt),
  };
}

function wireToolStatus(status: ToolCallRow['status']): string {
  switch (status) {
    case 'pending':
      return 'awaiting_approval';
    case 'running':
      return 'running';
    case 'succeeded':
      return 'succeeded';
    case 'cancelled':
      return 'interrupted';
    case 'failed':
    case 'denied':
      return 'failed';
  }
}

export interface MessageAuthor {
  kind: 'user' | 'agent' | 'system';
  id: string | null;
  name: string;
  avatar: { kind: 'image' | 'generated'; url: string | null; seed: string | null } | null;
}

/** What the `knowledge` registry knows about one attachment id, for a content block. */
export interface AttachmentFacts {
  name: string;
  mime: string;
  sizeBytes: number;
}

export interface MessageView {
  row: MessageRow;
  author: MessageAuthor;
  toolCalls: ToolCallRow[];
  /** Resolved attachments of this message; absent when it carries none. */
  attachments?: ReadonlyMap<string, AttachmentFacts> | undefined;
  /** `streaming` while the run that writes it is still live. */
  status: 'complete' | 'streaming' | 'failed' | 'interrupted';
  usage: UsageTotals | undefined;
}

export function toMessage(view: MessageView, profile: string): Record<string, unknown> {
  const { row } = view;
  return {
    id: row.id,
    profile,
    owner_id: row.ownerId,
    created_at: isoNow(row.createdAt),
    updated_at: isoNow(row.updatedAt),
    session_id: row.sessionId,
    room_id: null,
    seq: row.seq,
    role: wireRole(row.role),
    author: view.author,
    content: contentBlocks(row, view.attachments),
    reasoning: row.reasoning ? { text: row.reasoning, duration_ms: null } : null,
    tool_calls: view.toolCalls.map(toToolCall),
    run_id: row.runId ?? null,
    status: view.status,
    mentions: [],
    handoff: null,
    usage: wireUsage(view.usage),
    reply_to_message_id: null,
  };
}

function wireRole(role: MessageRow['role']): string {
  switch (role) {
    case 'user':
      return 'user';
    case 'assistant':
      return 'assistant';
    case 'command':
      return 'command';
    default:
      return 'system';
  }
}

/**
 * `Message.content` is an array of `ContentBlock`. The row keeps the Markdown
 * in `content` and the structure in `parts`; text always wins position 0 when
 * there are no parts, so a client never sees an empty message body.
 */
function contentBlocks(
  row: MessageRow,
  attachments?: ReadonlyMap<string, AttachmentFacts>,
): Array<Record<string, unknown>> {
  const parts = Array.isArray(row.parts) ? row.parts : [];
  const blocks: Array<Record<string, unknown>> = [];
  let textEmitted = false;
  // `AttachmentBlockFields` says `name`, `mime` and `size_bytes` are filled on read;
  // an id whose row is gone keeps the id and the url, so the client renders "removed"
  // rather than an invented name.
  const facts = (id: string): Record<string, unknown> => {
    const known = attachments?.get(id);
    return known ? { name: known.name, mime: known.mime, size_bytes: known.sizeBytes } : {};
  };
  for (const part of parts) {
    if (part.type === 'text') {
      blocks.push({ type: 'text', text: part.text });
      textEmitted = true;
    } else if (part.type === 'image' || part.type === 'file') {
      blocks.push({
        type: part.type,
        attachment_id: part.attachmentId,
        url: attachmentUrl(part.attachmentId),
        ...facts(part.attachmentId),
      });
    } else if (part.type === 'audio') {
      blocks.push({
        type: 'audio',
        attachment_id: part.attachmentId,
        url: attachmentUrl(part.attachmentId),
        ...facts(part.attachmentId),
        duration_ms: part.durationMs ?? null,
        transcript: part.transcript ?? null,
      });
    } else if (part.type === 'location') {
      blocks.push({
        type: 'location',
        latitude: part.latitude,
        longitude: part.longitude,
        accuracy_m: part.accuracyM ?? null,
        captured_at: null,
      });
    }
  }
  if (!textEmitted && row.content.length > 0) {
    blocks.unshift({ type: 'text', text: row.content });
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: row.content });
  return blocks;
}

/** Where the bytes come from once `knowledge` serves them (`sessions.downloadAttachment`). */
export function attachmentUrl(attachmentId: string): string {
  return `/api/v1/attachments/${attachmentId}/content`;
}

export interface ApprovalView {
  row: ApprovalRow;
  /** `null` for a workflow step's gate, which belongs to no session. */
  sessionId: string | null;
  messageId: string | null;
  agent: { id: string; name: string };
  /** The room whose seat asked, when a seat's session asked (DECISIONS §69). */
  roomId?: string | null;
}

export function toApproval(view: ApprovalView, profile: string): Record<string, unknown> {
  const { row } = view;
  const payload = (row.payload ?? {}) as {
    command?: unknown;
    choices?: unknown;
    allow_always?: unknown;
    answer_mode?: unknown;
  };
  const response = (row.response ?? null) as {
    decision?: string | null;
    answer?: string | null;
  } | null;
  return {
    id: row.id,
    profile,
    owner_id: row.ownerId,
    created_at: isoNow(row.createdAt),
    updated_at: isoNow(row.updatedAt),
    kind: row.kind,
    status: row.status,
    session_id: view.sessionId,
    run_id: row.runId,
    message_id: view.messageId,
    room_id: view.roomId ?? null,
    workflow_run_id: row.workflowRunId ?? null,
    node_id: row.nodeId ?? null,
    agent: view.agent,
    title: row.title,
    description: row.description ?? null,
    command: typeof payload.command === 'string' ? payload.command : null,
    choices: Array.isArray(payload.choices) ? payload.choices : [],
    allow_always: payload.allow_always === true,
    answer_mode: typeof payload.answer_mode === 'string' ? payload.answer_mode : 'choice',
    response:
      response && row.respondedAt
        ? {
            decision: response.decision ?? null,
            answer: response.answer ?? null,
            responded_by: row.respondedByUserId ?? row.ownerId,
            responded_at: isoNow(row.respondedAt),
          }
        : null,
    expires_at: iso(row.expiresAt),
  };
}

/** The contract's `RunFileChange`. */
export function toRunFileChange(row: RunFileChangeRow) {
  return {
    path: row.path,
    old_path: row.oldPath,
    change: row.change,
    additions: row.additions,
    deletions: row.deletions,
    binary: row.binary,
    diff: row.diffState,
  };
}

/** The contract's `RunChanges`, for a run whose changes were recorded. */
export function toRunChanges(run: RunRow, files: readonly RunFileChangeRow[]) {
  const summary = run.changes!;
  return {
    run_id: run.id,
    source: summary.source,
    complete: summary.complete,
    files_changed: summary.filesChanged,
    additions: summary.additions,
    deletions: summary.deletions,
    truncated: summary.truncated,
    recorded_at: new Date(summary.recordedAt).toISOString(),
    files: files.map(toRunFileChange),
  };
}

/**
 * The contract's `RunChanges` for a run still going (decision §102): the folder compared with
 * the run's start at `at`, not recorded. Its files carry no diff to fetch until the run ends.
 */
export function toLiveRunChanges(runId: string, record: RunChangesRecord, at: Date) {
  return {
    run_id: runId,
    source: record.source,
    complete: record.complete,
    files_changed: record.filesChanged,
    additions: record.additions,
    deletions: record.deletions,
    truncated: record.truncated,
    recorded_at: at.toISOString(),
    files: record.files.map((file) => ({
      path: file.path,
      old_path: file.oldPath,
      change: file.change,
      additions: file.additions,
      deletions: file.deletions,
      binary: file.binary,
      diff: file.diffState,
    })),
    live: true,
  };
}

/** The contract's `RunFileDiff`. */
export function toRunFileDiff(
  runId: string,
  row: RunFileChangeRow & { diff: string | null; diffTruncated: boolean },
) {
  return {
    ...toRunFileChange(row),
    run_id: runId,
    truncated: row.diffTruncated,
    text: row.diffState === 'available' ? (row.diff ?? '') : null,
  };
}
