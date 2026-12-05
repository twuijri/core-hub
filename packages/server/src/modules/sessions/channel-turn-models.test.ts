/**
 * Which model wrote each reply of a channel conversation (contract decision §158): kept per
 * turn as the hub's plugin heard it, and a reply is its turn's — the first that ended at or after
 * it. Hermes keeps no model per message, so a reply with no such turn says none.
 */
import { describe, expect, it } from 'vitest';
import { memoryDb } from '../../../tests/unit/helpers.js';
import type { ChannelMessage } from './channel-conversations.js';
import {
  ChannelTurnModels,
  LONGEST_TURN_MS,
  TURN_MODELS_KEPT_DAYS,
  withModels,
} from './channel-turn-models.js';

const T0 = Date.parse('2026-12-05T10:00:00Z');

const message = (id: string, role: 'user' | 'assistant', at: number): ChannelMessage => ({
  id,
  role,
  text: id,
  created_at: new Date(Math.floor(at / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
  attachments: [],
  origin: 'channel',
  author_name: null,
});

describe('withModels', () => {
  it('names each reply by its turn — the fallback’s for a turn that moved down the chain', () => {
    const messages = [
      message('q1', 'user', T0),
      message('a1', 'assistant', T0 + 4_000),
      message('q2', 'user', T0 + 10_000),
      message('a2', 'assistant', T0 + 15_000),
      message('a2b', 'assistant', T0 + 16_000),
    ];
    const turns = [
      { endedAt: T0 + 5_000, model: 'gpt-6.2-sol' },
      { endedAt: T0 + 17_000, model: 'gemini-2.5-flash' },
    ];
    expect(withModels(messages, turns).map((m) => [m.id, m.model])).toEqual([
      ['q1', null],
      ['a1', 'gpt-6.2-sol'],
      ['q2', null],
      ['a2', 'gemini-2.5-flash'],
      ['a2b', 'gemini-2.5-flash'],
    ]);
  });

  it('reads Hermes’s own time where it has it: a turn may end in the second the next reply is written', () => {
    // The first turn ends at :05.400; the next reply is written at :05.800 — the same whole
    // second `created_at` keeps, which alone would hand it to the first turn.
    const reply = message('a2', 'assistant', T0 + 5_800);
    const turns = [
      { endedAt: T0 + 5_400, model: 'gpt-6.2-sol' },
      { endedAt: T0 + 6_500, model: 'gemini-2.5-flash' },
    ];
    expect(withModels([reply], turns)[0]!.model).toBe('gpt-6.2-sol');
    expect(withModels([reply], turns, () => T0 + 5_800)[0]!.model).toBe('gemini-2.5-flash');
  });

  it('names no model where no turn was heard, rather than a guessed one', () => {
    const late = message('a3', 'assistant', T0 + 60_000);
    const early = message('a0', 'assistant', T0);
    const turns = [{ endedAt: T0 + 5_000, model: 'gpt-6.2-sol' }];
    // After every turn heard: none of them wrote it.
    expect(withModels([late], turns)[0]!.model).toBeNull();
    // A turn that ended long after it is another turn's.
    expect(
      withModels([early], [{ endedAt: T0 + LONGEST_TURN_MS + 1_000, model: 'x' }])[0]!.model,
    ).toBeNull();
    // Nothing kept for the conversation: every message says so.
    expect(withModels([late, message('q', 'user', T0)], []).map((m) => m.model)).toEqual([
      null,
      null,
    ]);
  });
});

describe('ChannelTurnModels', () => {
  it('keeps each conversation’s turns apart, oldest first, and lets the oldest go', () => {
    let now = T0;
    const store = new ChannelTurnModels(memoryDb(), () => now);
    store.record('default', 'c1', T0 + 2_000, 'gemini-2.5-flash');
    store.record('default', 'c1', T0 + 1_000, ' gpt-6.2-sol ');
    store.record('default', 'c2', T0 + 1_500, 'claude-sonnet-5-5');
    store.record('work', 'c1', T0 + 1_500, 'other-profile');
    // Nothing for an empty model or conversation.
    store.record('default', 'c1', T0 + 3_000, '  ');
    store.record('default', '', T0 + 3_000, 'x');
    expect(store.of('default', 'c1')).toEqual([
      { endedAt: T0 + 1_000, model: 'gpt-6.2-sol' },
      { endedAt: T0 + 2_000, model: 'gemini-2.5-flash' },
    ]);
    expect(store.of('work', 'c1').map((turn) => turn.model)).toEqual(['other-profile']);
    // A year on, the conversation's next turn takes the old ones with it.
    now = T0 + (TURN_MODELS_KEPT_DAYS + 1) * 86_400_000;
    store.record('default', 'c1', now, 'gpt-6.2-sol');
    expect(store.of('default', 'c1')).toEqual([{ endedAt: now, model: 'gpt-6.2-sol' }]);
    expect(store.of('default', 'c2')).toHaveLength(1);
  });
});
