/**
 * Which model answered each reply of a channel conversation (contract decision §158).
 *
 * Hermes keeps no model per message. Its session row names the model the conversation began on,
 * and a turn that moved down the fallback chain does not change it, so reading it would name the
 * primary model under a reply the fallback wrote — the very case a person looks for. What Hermes
 * does say is the model at the end of each turn: its `on_session_end` hook carries `model`
 * (`agent.model`, which the turn's fallback swapped and the next turn's start restores;
 * `agent/turn_finalizer.py`, `agent/turn_context.py`, MIT, v2026.9.14 to v0.23.6). The hub's
 * plugin in the messaging gateway reports it with the turn's end and Hermes's clock
 * (`agents.channelBridgeEvent`), this keeps it, and a reply is the turn's whose end is the first
 * at or after the reply's own time: Hermes writes a turn's replies before it ends the turn.
 *
 * A reply from before the hub kept this, from a gateway the hub does not run, or from a turn
 * whose end was not heard, says no model — never a guessed one.
 */
import { and, asc, eq, lt } from 'drizzle-orm';
import type { ModuleDatabase } from '../../db/handle.js';
import { newUlid } from '../../db/ids.js';
import type { ChannelMessage } from './channel-conversations.js';
import { channelTurnModels } from './schema.js';

/** How long a turn's model is kept. */
export const TURN_MODELS_KEPT_DAYS = 365;
/** A reply this long before the turn's end still belongs to it (a long turn with tools). */
export const LONGEST_TURN_MS = 6 * 60 * 60_000;

export interface TurnModel {
  /** Hermes's clock at the end of the turn, in milliseconds. */
  endedAt: number;
  model: string;
}

export class ChannelTurnModels {
  constructor(
    private readonly db: ModuleDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  /** A turn of `conversationId` ended at `endedAt` (ms) on `model`. */
  record(hermesProfile: string, conversationId: string, endedAt: number, model: string): void {
    const name = model.trim().slice(0, 200);
    if (!hermesProfile || !conversationId || !name || !Number.isFinite(endedAt)) return;
    this.db
      .insert(channelTurnModels)
      .values({
        id: newUlid(),
        hermesProfile,
        conversationId,
        endedAt: new Date(endedAt),
        model: name,
      })
      .run();
    this.db
      .delete(channelTurnModels)
      .where(
        and(
          eq(channelTurnModels.hermesProfile, hermesProfile),
          eq(channelTurnModels.conversationId, conversationId),
          lt(channelTurnModels.endedAt, new Date(this.now() - TURN_MODELS_KEPT_DAYS * 86_400_000)),
        ),
      )
      .run();
  }

  /** The turns of one conversation, oldest first. */
  of(hermesProfile: string, conversationId: string): TurnModel[] {
    return this.db
      .select({ endedAt: channelTurnModels.endedAt, model: channelTurnModels.model })
      .from(channelTurnModels)
      .where(
        and(
          eq(channelTurnModels.hermesProfile, hermesProfile),
          eq(channelTurnModels.conversationId, conversationId),
        ),
      )
      .orderBy(asc(channelTurnModels.endedAt))
      .all()
      .map((row) => ({ endedAt: row.endedAt.getTime(), model: row.model }));
  }
}

/**
 * Each reply with the model of its turn: the first turn that ended at or after it, no later
 * than `LONGEST_TURN_MS` after it. The person's messages, and replies with no such turn, carry
 * `model: null`. `turns` oldest first. `timeOf` is the reply's time in milliseconds — Hermes's
 * own, to the millisecond, where the caller has it: `created_at` is whole seconds, and a turn can
 * end in the same second the next one's reply is written.
 */
export function withModels(
  messages: readonly ChannelMessage[],
  turns: readonly TurnModel[],
  timeOf: (message: ChannelMessage) => number = (message) => Date.parse(message.created_at),
): ChannelMessage[] {
  if (turns.length === 0) return messages.map((message) => ({ ...message, model: null }));
  return messages.map((message) => {
    if (message.role !== 'assistant') return { ...message, model: null };
    const at = timeOf(message);
    if (!Number.isFinite(at)) return { ...message, model: null };
    const turn = firstAtOrAfter(turns, at);
    return {
      ...message,
      model: turn && turn.endedAt - at <= LONGEST_TURN_MS ? turn.model : null,
    };
  });
}

function firstAtOrAfter(turns: readonly TurnModel[], at: number): TurnModel | null {
  let low = 0;
  let high = turns.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (turns[middle]!.endedAt < at) low = middle + 1;
    else high = middle;
  }
  return turns[low] ?? null;
}
