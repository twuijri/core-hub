/**
 * A run whose agent ended its turn but still waits on background work it started (Hermes's
 * background delegation) stays open: the engine's silence timeout does not fail it, a request
 * made meanwhile waits its turn in the session's chain, and each request ends with its own
 * answer. Before the wait was held the first run ended early, and the next request met an agent
 * that was still busy: it was refused, or answered with the previous request's reply (owner,
 * 2026-12-01).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { modules as defaultModules } from '../index.js';
import { signedInHub, type TestHub } from '../../../tests/unit/helpers.js';
import { TIMEOUT, withTimeout } from './engine.js';
import { createSessionsModule } from './index.js';
import { FakeAgentDirectory, FakeAgentRunner, fakeHermes } from './testing/fake-runner.js';

const AGENT_ID = '01J8QK3ZR2W7M5N4P6T8V9X0AG';
const PROFILE = 'default';
/** The engine's silence timeout in these tests; the waits below span several of them. */
const SILENCE_MS = 150;

/** A fake agent that can say "my turn ended, background work is still running". */
class BackgroundRunner extends FakeAgentRunner {
  readonly background = new Set<string>();
  awaitingBackground(runId: string): boolean {
    return this.background.has(runId);
  }
}

let hub: (TestHub & { token: string }) | undefined;

afterEach(async () => {
  await hub?.close();
  hub = undefined;
});

async function start(runner: FakeAgentRunner): Promise<TestHub & { token: string }> {
  const agents = new FakeAgentDirectory([fakeHermes(AGENT_ID)]);
  const sessions = createSessionsModule({ agents, runner, agentTimeoutMs: SILENCE_MS });
  const modules = defaultModules.map((module) => (module.name === 'sessions' ? sessions : module));
  hub = await signedInHub({}, { modules });
  return hub;
}

async function api(
  method: 'GET' | 'POST',
  url: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await (hub as TestHub).app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { 'x-hub-profile': PROFILE },
    ...(body === undefined ? {} : { payload: body as object }),
  });
  return { status: res.statusCode, json: res.body ? (res.json() as Record<string, unknown>) : {} };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function statusOf(sessionId: string, runId: string): Promise<string> {
  const run = await api('GET', `/sessions/${sessionId}/runs/${runId}`);
  expect(run.status).toBe(200);
  return run.json.status as string;
}

async function settled(sessionId: string, runId: string): Promise<string> {
  for (let i = 0; i < 200; i += 1) {
    const status = await statusOf(sessionId, runId);
    if (['succeeded', 'failed', 'cancelled', 'timed_out'].includes(status)) return status;
    await sleep(25);
  }
  throw new Error(`run ${runId} never settled: ${await statusOf(sessionId, runId)}`);
}

async function ask(sessionId: string, text: string): Promise<string> {
  const accepted = await api('POST', `/sessions/${sessionId}/runs`, {
    content: [{ type: 'text', text }],
  });
  expect(accepted.status).toBe(202);
  return accepted.json.run_id as string;
}

/** The text of every agent message of the session, oldest first. */
async function replies(sessionId: string): Promise<string[]> {
  const page = await api('GET', `/sessions/${sessionId}/messages`);
  expect(page.status).toBe(200);
  const items = (page.json.items ?? page.json.messages ?? []) as Array<{
    role: string;
    content: Array<{ type: string; text?: string }>;
  }>;
  return items
    .filter((message) => message.role !== 'user')
    .map((message) =>
      message.content.map((block) => (block.type === 'text' ? (block.text ?? '') : '')).join(''),
    );
}

describe('a run waiting on background work its agent started', () => {
  it('outlives the silence timeout, holds the next request in line, and each gets its own answer', async () => {
    const runner = new BackgroundRunner({
      scriptFor: (_request, prompt) =>
        prompt.includes('الأول')
          ? [
              { type: 'message_delta', text: 'بدأت العمل في الخلفية. ' },
              { type: 'await_input' },
              { type: 'message_delta', text: 'نتيجة الأول' },
              { type: 'completed' },
            ]
          : [{ type: 'message_delta', text: 'جواب الثاني' }, { type: 'completed' }],
    });
    await start(runner);
    const created = await api('POST', '/sessions', { agent_id: AGENT_ID });
    const sessionId = created.json.id as string;

    const first = await ask(sessionId, 'الطلب الأول');
    for (let i = 0; i < 100 && runner.started.length === 0; i += 1) await sleep(10);
    runner.background.add(first);

    // The second request arrives while the first still waits on its background work.
    const second = await ask(sessionId, 'الطلب الثاني');

    // Several silence timeouts pass with nothing said: the first run is still open, and the
    // second has not reached the agent.
    await sleep(SILENCE_MS * 4);
    expect(['streaming', 'running', 'starting']).toContain(await statusOf(sessionId, first));
    expect(await statusOf(sessionId, second)).toBe('queued');
    expect(runner.started).toHaveLength(1);

    // The background work delivers: the first run ends with its result, then the second runs.
    runner.background.delete(first);
    await runner.send(first, { approvalRef: 'resume', decision: 'approve', answer: null });

    expect(await settled(sessionId, first)).toBe('succeeded');
    expect(await settled(sessionId, second)).toBe('succeeded');
    expect(runner.started).toHaveLength(2);
    expect(await replies(sessionId)).toEqual(['بدأت العمل في الخلفية. نتيجة الأول', 'جواب الثاني']);
  });

  it('the silence timeout itself is only held while the wait lasts', async () => {
    // A source that never speaks, read the way the engine reads a run.
    const silent = (): AsyncIterable<never> => ({
      [Symbol.asyncIterator]: () => ({ next: () => new Promise<IteratorResult<never>>(() => {}) }),
    });
    const firstOf = async (paused: () => boolean): Promise<{ value: unknown; afterMs: number }> => {
      const began = Date.now();
      for await (const value of withTimeout(silent(), 40, paused)) {
        return { value, afterMs: Date.now() - began };
      }
      return { value: undefined, afterMs: Date.now() - began };
    };

    const plain = await firstOf(() => false);
    expect(plain.value).toBe(TIMEOUT);
    expect(plain.afterMs).toBeLessThan(150);

    let waiting = true;
    setTimeout(() => (waiting = false), 200);
    const held = await firstOf(() => waiting);
    expect(held.value).toBe(TIMEOUT);
    expect(held.afterMs).toBeGreaterThanOrEqual(200);
  });
});
