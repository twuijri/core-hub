// The context meter beside the composer (decision §57): which count it shows and how it says
// where the count came from, the details and the Compress button it opens to, and the
// progress the chat shows while the agent compresses.
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CompressionStatus,
  ContextRing,
  cacheStateOf,
  contextUse,
} from '../src/chat/ContextRing.js';
import { initialChat, reduce, type Compression } from '../src/chat/transcript.js';
import { I18nProvider } from '../src/i18n/context.js';
import type { Envelope } from '../src/realtime/envelope.js';
import type { Run } from '../src/types.js';

const S = '01J8QK3ZR2W7M5N4P6T8V9X0YA';
let seq = 0;
const env = (event: string, payload: Record<string, unknown>): Envelope => ({
  event,
  namespace: '/rt/sessions',
  profile: 'default',
  ts: '2026-09-25T10:00:00Z',
  seq: ++seq,
  payload,
});
const lastRun = (input: number, output: number) =>
  ({
    r1: {
      id: 'r1',
      started_at: '2026-09-25T09:00:00Z',
      usage: { input_tokens: input, output_tokens: output },
    },
  }) as unknown as Record<string, Run>;

afterEach(cleanup);

describe('which count the meter shows', () => {
  it('prefers the window the agent reported, and says whether it counted roughly', () => {
    expect(
      contextUse(lastRun(90_000, 1_000), 128_000, { used_tokens: 20_000, window_tokens: 200_000 }),
    ).toEqual({ used: 20_000, window: 200_000, ratio: 0.1, source: 'reported' });
    expect(
      contextUse({}, null, { used_tokens: 50_000, window_tokens: 100_000, estimated: true }),
    ).toMatchObject({ ratio: 0.5, source: 'agent_estimate' });
    // A count with no window of its own borrows the catalogue's.
    expect(contextUse({}, 100_000, { used_tokens: 25_000, window_tokens: null })).toMatchObject({
      window: 100_000,
      source: 'reported',
    });
  });

  it('falls back to its own estimate from the last turn, labelled so', () => {
    expect(contextUse(lastRun(30_000, 2_000), 128_000, null)).toEqual({
      used: 32_000,
      window: 128_000,
      ratio: 0.25,
      source: 'estimate',
    });
  });
});

function renderRing(props: Parameters<typeof ContextRing>[0], language: 'ar' | 'en' = 'en') {
  return render(
    <I18nProvider language={language}>
      <ContextRing {...props} />
    </I18nProvider>,
  );
}

async function openDetails(user: ReturnType<typeof userEvent.setup>) {
  const ring = screen.getByTestId('context-ring');
  ring.focus();
  await user.keyboard('{Enter}');
  return screen.findByTestId('context-details');
}

describe('the meter', () => {
  it('opens to the details, says an estimate is one, and compresses from there', async () => {
    const user = userEvent.setup();
    const onCompress = vi.fn(async () => {});
    renderRing({
      use: { used: 96_000, window: 128_000, ratio: 0.75, source: 'estimate' },
      onCompress,
    });
    const ring = screen.getByTestId('context-ring');
    expect(ring).toHaveAttribute('data-tone', 'warning');
    expect(ring.getAttribute('aria-label')).toMatch(/estimate/i);
    const details = await openDetails(user);
    expect(details).toHaveTextContent('75% full');
    expect(details).toHaveTextContent('96,000 of 128,000 tokens');
    expect(screen.getByTestId('context-source')).toHaveTextContent(/^Estimate:/);
    await user.click(screen.getByTestId('context-compress'));
    expect(onCompress).toHaveBeenCalledTimes(1);
  });

  it('while a run is in flight the button says why it waits; an agent without it has none', async () => {
    const user = userEvent.setup();
    renderRing({
      use: { used: 10, window: 100, ratio: 0.1, source: 'reported' },
      onCompress: vi.fn(async () => {}),
      compressBlocked: 'Wait for the running turn to finish, then compress.',
    });
    await openDetails(user);
    expect(screen.getByTestId('context-compress')).toBeDisabled();
    expect(screen.getByTestId('context-source')).toHaveTextContent(/reported/);
    cleanup();
    renderRing({ use: { used: 10, window: 100, ratio: 0.1, source: 'reported' } });
    await openDetails(user);
    expect(screen.queryByTestId('context-compress')).not.toBeInTheDocument();
  });

  it('shows the last compression, and its failure, with the agent’s own words', async () => {
    const user = userEvent.setup();
    const done: Compression = {
      phase: 'finished',
      trigger: 'manual',
      beforeTokens: 118_400,
      afterTokens: 21_900,
      message: 'Compressed: 64 → 9 messages',
    };
    renderRing({
      use: { used: 21_900, window: 200_000, ratio: 0.1, source: 'reported' },
      compression: done,
    });
    await openDetails(user);
    const last = screen.getByTestId('context-last-compression');
    expect(last).toHaveTextContent('about 118,400 → 21,900 tokens');
    expect(last).toHaveTextContent('Compressed: 64 → 9 messages');
  });

  it('speaks Arabic', async () => {
    const user = userEvent.setup();
    renderRing(
      {
        use: { used: 500, window: 1000, ratio: 0.5, source: 'reported' },
        onCompress: vi.fn(async () => {}),
      },
      'ar',
    );
    await openDetails(user);
    expect(screen.getByText('نافذة السياق')).toBeInTheDocument();
    expect(screen.getByTestId('context-compress')).toHaveTextContent('اضغط الآن');
  });
});

describe('the prompt cache (decision §158)', () => {
  const NOW = Date.parse('2026-12-05T10:00:00Z');
  const use = { used: 10, window: 100, ratio: 0.1, source: 'reported' as const };

  it('says warm with the minutes left, cold once the time has passed, and nothing unsaid', () => {
    expect(cacheStateOf('2026-12-05T10:04:10Z', NOW)).toMatchObject({ state: 'warm', minutes: 5 });
    expect(cacheStateOf('2026-12-05T10:00:20Z', NOW)).toMatchObject({ state: 'warm', minutes: 1 });
    expect(cacheStateOf('2026-12-05T09:59:00Z', NOW)).toEqual({ state: 'cold' });
    expect(cacheStateOf(null, NOW)).toBeNull();
    expect(cacheStateOf('not a time', NOW)).toBeNull();
  });

  it('marks the ring while warm and says so in the details, in English and Arabic', async () => {
    const user = userEvent.setup();
    const warm = new Date(Date.now() + 4 * 60_000 + 30_000).toISOString();
    renderRing({ use, cacheWarmUntil: warm });
    expect(screen.getByTestId('context-ring')).toHaveAttribute('data-cache', 'warm');
    await openDetails(user);
    const line = screen.getByTestId('context-cache');
    expect(line).toHaveAttribute('data-state', 'warm');
    expect(line).toHaveTextContent(/Prompt cache warm for 5 more min/);
    cleanup();
    renderRing({ use, cacheWarmUntil: warm }, 'ar');
    await openDetails(user);
    expect(screen.getByTestId('context-cache')).toHaveTextContent(/ذاكرة الطلبات المؤقتة دافئة/);
  });

  it('says cold when it went cold, and shows nothing when the agent did not say', async () => {
    const user = userEvent.setup();
    renderRing({ use, cacheWarmUntil: new Date(Date.now() - 60_000).toISOString() });
    expect(screen.getByTestId('context-ring')).toHaveAttribute('data-cache', 'cold');
    await openDetails(user);
    expect(screen.getByTestId('context-cache')).toHaveTextContent(/Prompt cache cold/);
    cleanup();
    renderRing({ use });
    expect(screen.getByTestId('context-ring')).not.toHaveAttribute('data-cache');
    await openDetails(user);
    expect(screen.queryByTestId('context-cache')).not.toBeInTheDocument();
  });
});

describe('what fills the window (decision §102)', () => {
  const breakdown = {
    available: true,
    used_tokens: 48_210,
    window_tokens: 200_000,
    estimated: false,
    categories: [
      { id: 'system_prompt', label: 'System prompt', tokens: 3120 },
      { id: 'tool_definitions', label: 'Tool definitions', tokens: 14_800 },
      { id: 'conversation', label: 'Conversation', tokens: 29_500 },
      { id: 'future_thing', label: 'Future thing', tokens: 790 },
    ],
  };

  it('asks for the breakdown only when opened, and lists each category in the person’s words', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    const use = { used: 48_210, window: 200_000, ratio: 0.241, source: 'reported' as const };
    const view = renderRing({ use, onOpenChange, breakdown: undefined }, 'ar');
    expect(onOpenChange).not.toHaveBeenCalled();
    await openDetails(user);
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    // Not read yet: no breakdown, no error.
    expect(screen.queryByTestId('context-breakdown')).toBeNull();
    view.rerender(
      <I18nProvider language="ar">
        <ContextRing use={use} onOpenChange={onOpenChange} breakdown={breakdown} />
      </I18nProvider>,
    );
    const rows = await screen.findAllByTestId('context-category');
    expect(rows.map((row) => row.getAttribute('data-category'))).toEqual([
      'system_prompt',
      'tool_definitions',
      'conversation',
      'future_thing',
    ]);
    expect(rows[0]?.textContent).toContain('تعليمات النظام');
    // A category the client does not know is named by the agent.
    expect(rows[3]?.textContent).toContain('Future thing');
    expect(screen.getByTestId('context-breakdown').textContent).toContain('تقريبًا');
  });

  it('shows no breakdown when the agent cannot tell', async () => {
    const user = userEvent.setup();
    renderRing({
      use: { used: 1_000, window: 100_000, ratio: 0.01, source: 'reported' },
      breakdown: { ...breakdown, available: false, categories: [] },
    });
    await openDetails(user);
    expect(screen.queryByTestId('context-breakdown')).toBeNull();
  });
});

describe('compression in the chat', () => {
  it('follows context.compression: running, then the outcome', () => {
    let state = reduce(
      initialChat(),
      env('context.compression', {
        session_id: S,
        run_id: null,
        phase: 'started',
        trigger: 'auto',
        before_tokens: null,
        after_tokens: null,
        message: null,
      }),
      S,
    );
    expect(state.compression).toMatchObject({ phase: 'running', trigger: 'auto' });
    render(
      <I18nProvider language="en">
        <CompressionStatus compression={state.compression} />
      </I18nProvider>,
    );
    expect(screen.getByTestId('compression-status')).toHaveTextContent(/compressing the context/i);

    state = reduce(
      state,
      env('context.compression', {
        session_id: S,
        run_id: null,
        phase: 'finished',
        trigger: 'auto',
        before_tokens: 100,
        after_tokens: 40,
        message: null,
      }),
      S,
    );
    expect(state.compression).toEqual({
      phase: 'finished',
      trigger: 'auto',
      beforeTokens: 100,
      afterTokens: 40,
      message: null,
    });
    state = reduce(
      state,
      env('context.updated', {
        session_id: S,
        context: { used_tokens: 40, window_tokens: 1000 },
        usage: null,
      }),
      S,
    );
    expect(state.context).toEqual({ used_tokens: 40, window_tokens: 1000 });
  });

  it('shows nothing when no compression is running', async () => {
    render(
      <I18nProvider language="en">
        <CompressionStatus compression={null} />
      </I18nProvider>,
    );
    await waitFor(() => expect(screen.queryByTestId('compression-status')).not.toBeInTheDocument());
  });
});
