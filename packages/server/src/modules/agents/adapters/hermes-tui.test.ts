/**
 * The TUI gateway adapter against a scripted process that speaks the same frames as
 * `python -m tui_gateway.entry` (ADR 0013). The real Hermes is exercised by
 * `hermes-tui.real.test.ts`; this is the fast one, and the one that can make a process die.
 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HermesTuiSession,
  parseFallbackNote,
  stdioTuiChannel,
  type Spawned,
  contextOf,
} from './hermes-tui.js';
import type { AgentEvent } from './types.js';
import { skillUseOf } from '../../sessions/index.js';

type Json = Record<string, unknown>;

/**
 * A fake gateway: answers calls with `script` (`null` answers with an error frame, as
 * Hermes does for a session it does not know), and can emit anything on command.
 */
function fakeGateway(script: (method: string, params: Json, api: Api) => Json | null | undefined) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exits = new EventEmitter();
  const received: Array<{
    method?: string;
    id?: unknown;
    params?: Json;
    result?: unknown;
    error?: unknown;
  }> = [];
  const api: Api = {
    event(sid, type, payload = {}) {
      stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type, session_id: sid, payload } })}\n`,
      );
    },
    ask(sid, method, params, id) {
      stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id, method, params: { session_id: sid, ...params } })}\n`,
      );
    },
    die() {
      stderr.end();
      exits.emit('exit', 1, null);
    },
    exit(code, lines) {
      // What `tui_gateway/entry.py` does on every way out: a line on stderr, then exit 0.
      stderr.end(lines.map((line) => `${line}\n`).join(''));
      exits.emit('exit', code, null);
    },
    stderr,
    received,
  };
  createInterface({ input: stdin }).on('line', (line) => {
    const frame = JSON.parse(line) as {
      id?: number | string;
      method?: string;
      params?: Json;
      result?: unknown;
      error?: unknown;
    };
    received.push(frame);
    if (!frame.method) return; // a response to one of our requests
    const result = script(frame.method, frame.params ?? {}, api);
    if (result === null) {
      stdout.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: frame.id, error: { code: 4040, message: 'session not found' } })}\n`,
      );
    } else if (result !== undefined) {
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: frame.id, result })}\n`);
    }
  });
  const spawned: Spawned = {
    stdin,
    stdout,
    stderr,
    kill: () => exits.emit('exit', null, 'SIGTERM'),
    on: (event, listener) => exits.on(event, listener),
  };
  setImmediate(() => api.event('', 'gateway.ready'));
  return { spawn: () => spawned, api };
}

interface Api {
  event(sid: string, type: string, payload?: Json): void;
  ask(sid: string, method: string, params: Json, id: string): void;
  die(): void;
  /** Exit with `code` after writing `lines` to stderr. */
  exit(code: number, lines: string[]): void;
  stderr: PassThrough;
  received: Array<{ method?: string; id?: unknown; result?: unknown; error?: unknown }>;
}

function channelOver(gateway: ReturnType<typeof fakeGateway>) {
  return stdioTuiChannel({ command: 'python', args: [], env: {}, spawn: gateway.spawn });
}

async function collect(session: HermesTuiSession, until: (e: AgentEvent) => boolean) {
  const events: AgentEvent[] = [];
  for await (const event of session.stream()) {
    events.push(event);
    if (until(event)) break;
  }
  return events;
}

const terminal = (e: AgentEvent) => e.type === 'run.completed' || e.type === 'run.failed';

describe('Hermes over the TUI gateway', () => {
  it('opens a session and reports the stored id as the conversation', async () => {
    const gateway = fakeGateway((method) =>
      method === 'session.create' ? { session_id: 'live1', stored_session_id: 'stored-1' } : {},
    );
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    expect(session.id).toBe('stored-1');
  });

  it('resumes a stored conversation, and starts afresh when Hermes no longer has it', async () => {
    const gateway = fakeGateway((method, params) => {
      if (method === 'session.resume') {
        return params.session_id === 'stored-7'
          ? { session_id: 'live7', stored_session_id: 'stored-7' }
          : null;
      }
      if (method === 'session.create')
        return { session_id: 'live8', stored_session_id: 'stored-8' };
      return {};
    });
    const channel = channelOver(gateway);
    expect((await HermesTuiSession.open(channel, 'stored-7')).id).toBe('stored-7');
    expect((await HermesTuiSession.open(channel, 'corehub-gone')).id).toBe('stored-8');
  });

  it("opens a conversation in the workspace's own profile and working folder", async () => {
    const calls: Array<{ method: string; params: Json }> = [];
    const gateway = fakeGateway((method, params) => {
      calls.push({ method, params });
      if (method === 'session.create') return { session_id: 'live1', stored_session_id: 'st-1' };
      return {};
    });
    await HermesTuiSession.open(channelOver(gateway), null, {
      profile: 'design',
      cwd: '/data/workspaces/design/s1',
    });
    expect(calls).toEqual([
      {
        method: 'session.create',
        params: { source: 'corehub', profile: 'design', cwd: '/data/workspaces/design/s1' },
      },
    ]);
  });

  it('resumes in the profile it was stored in, and moves it to the working folder', async () => {
    const calls: Array<{ method: string; params: Json }> = [];
    const gateway = fakeGateway((method, params) => {
      calls.push({ method, params });
      if (method === 'session.resume') {
        return {
          session_id: 'live7',
          stored_session_id: 'stored-7',
          info: { cwd: '/data/hermes' },
        };
      }
      return {};
    });
    const session = await HermesTuiSession.open(channelOver(gateway), 'stored-7', {
      profile: 'design',
      cwd: '/data/workspaces/design/s1',
    });
    expect(session.id).toBe('stored-7');
    expect(calls).toEqual([
      {
        method: 'session.resume',
        params: { session_id: 'stored-7', omit_messages: true, profile: 'design' },
      },
      {
        method: 'session.cwd.set',
        params: { session_id: 'live7', cwd: '/data/workspaces/design/s1' },
      },
    ]);
  });

  it("sends no profile for Hermes's default one — the root home, as before", async () => {
    const calls: Array<{ method: string; params: Json }> = [];
    const gateway = fakeGateway((method, params) => {
      calls.push({ method, params });
      if (method === 'session.resume') {
        return { session_id: 'l', stored_session_id: 's', info: { cwd: '/w/default/s' } };
      }
      return { session_id: 'l2', stored_session_id: 's2' };
    });
    const channel = channelOver(gateway);
    await HermesTuiSession.open(channel, 's', { profile: 'default', cwd: '/w/default/s' });
    await HermesTuiSession.open(channel, null, { profile: null });
    expect(calls).toEqual([
      { method: 'session.resume', params: { session_id: 's', omit_messages: true } },
      { method: 'session.create', params: { source: 'corehub' } },
    ]);
  });

  it("carries the model's reasoning, each tool's result, and the usage", async () => {
    const gateway = fakeGateway((method, _params, api) => {
      if (method === 'session.create') return { session_id: 's', stored_session_id: 'st' };
      if (method === 'prompt.submit') {
        setImmediate(() => {
          api.event('s', 'thinking.delta', { text: '(°ロ°) pondering...' });
          api.event('s', 'reasoning.delta', { text: 'The user wants a file.' });
          api.event('s', 'tool.start', {
            tool_id: 't1',
            name: 'read_file',
            context: 'README.md',
            args: { path: 'README.md' },
          });
          api.event('s', 'tool.complete', {
            tool_id: 't1',
            name: 'read_file',
            duration_s: 0.1,
            result_text: '# Core Hub',
          });
          api.event('s', 'message.delta', { text: 'قرأته.' });
          api.event('s', 'reasoning.available', { text: 'قرأته.' });
          api.event('s', 'message.complete', {
            text: 'قرأته.',
            status: 'complete',
            usage: { model: 'm', input: 12, output: 3 },
          });
        });
        return { status: 'streaming' };
      }
      return {};
    });
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const reading = collect(session, terminal);
    await session.send({ text: 'read it' });
    const events = await reading;
    expect(events.map((e) => e.type)).toEqual([
      'reasoning.delta',
      'tool.started',
      'tool.completed',
      'message.delta',
      'usage',
      'run.completed',
    ]);
    expect(events[0]).toMatchObject({ text: 'The user wants a file.' });
    expect(events[1]).toMatchObject({
      name: 'read_file',
      title: 'README.md',
      input: { path: 'README.md' },
    });
    expect(events[2]).toMatchObject({ output: '# Core Hub' });
    expect(events[4]).toMatchObject({ inputTokens: 12, outputTokens: 3 });
  });

  it('carries the skill a skill_view call loads, which is what counts as its use (§50)', async () => {
    // Frames as tui_gateway/tool_progress.py sends them for Hermes's `skill_view` tool:
    // the full arguments with `tool.start`, the parsed result with `tool.complete`.
    const gateway = fakeGateway((method, _params, api) => {
      if (method === 'session.create') return { session_id: 's', stored_session_id: 'st' };
      if (method === 'prompt.submit') {
        setImmediate(() => {
          api.event('s', 'tool.start', {
            tool_id: 'k1',
            name: 'skill_view',
            context: 'arxiv',
            args: { name: 'arxiv' },
          });
          api.event('s', 'tool.complete', {
            tool_id: 'k1',
            name: 'skill_view',
            args: { name: 'arxiv' },
            result: { success: true, name: 'arxiv' },
          });
          api.event('s', 'tool.start', {
            tool_id: 'k2',
            name: 'skill_view',
            args: { name: 'missing' },
          });
          api.event('s', 'tool.complete', {
            tool_id: 'k2',
            name: 'skill_view',
            args: { name: 'missing' },
            result: { success: false, error: 'Skill not found' },
          });
          api.event('s', 'message.complete', { text: '', status: 'complete' });
        });
        return { status: 'streaming' };
      }
      return {};
    });
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const reading = collect(session, terminal);
    await session.send({ text: 'use arxiv' });
    const events = await reading;
    const uses = events
      .filter((e): e is Extract<AgentEvent, { type: 'tool.started' }> => e.type === 'tool.started')
      .map((started) => {
        const finished = events.find(
          (e) => (e.type === 'tool.completed' || e.type === 'tool.failed') && e.id === started.id,
        );
        return skillUseOf({
          name: started.name,
          input: started.input ?? {},
          status: finished?.type === 'tool.completed' ? 'succeeded' : 'failed',
        });
      });
    expect(uses).toEqual(['arxiv', null]);
  });

  it('hands on the picture Hermes’s image_generate saved, and nothing another tool names (§72)', async () => {
    // Frames as tui_gateway/tool_progress.py sends them: `image_generate`'s parsed answer, as
    // the hub's `corehub-images` backend gives it, a failed drawing, a backend that answers with
    // a link, and another tool whose answer happens to have an `image` field.
    const gateway = fakeGateway((method, _params, api) => {
      if (method === 'session.create') return { session_id: 's', stored_session_id: 'st' };
      if (method === 'prompt.submit') {
        setImmediate(() => {
          const done = (tool_id: string, name: string, result: Json) =>
            api.event('s', 'tool.complete', { tool_id, name, args: {}, result });
          done('i1', 'image_generate', {
            success: true,
            image: '/data/hermes/cache/images/corehub_20260925_1.png',
            provider: 'corehub-images',
          });
          done('i2', 'image_generate', { success: false, error: 'image_model_not_chosen' });
          done('i3', 'image_generate', { success: true, image: 'https://fal.example/a.png' });
          done('i4', 'vision_analyze', { success: true, image: '/tmp/looked-at.png' });
          api.event('s', 'message.complete', { text: 'here', status: 'complete' });
        });
        return { status: 'streaming' };
      }
      return {};
    });
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const reading = collect(session, terminal);
    await session.send({ text: 'draw a fox' });
    const events = await reading;
    expect(events.filter((e) => e.type === 'file.produced')).toEqual([
      {
        type: 'file.produced',
        path: '/data/hermes/cache/images/corehub_20260925_1.png',
        toolId: 'i1',
      },
    ]);
    // The tool calls themselves are reported as before.
    expect(
      events
        .filter((e) => e.type === 'tool.completed' || e.type === 'tool.failed')
        .map((e) => e.type),
    ).toEqual(['tool.completed', 'tool.failed', 'tool.completed', 'tool.completed']);
  });

  it("records each turn's own tokens, though Hermes reports its session's running total", async () => {
    // Hermes's `message.complete` usage adds up across the turns of a live session; a
    // counter that goes down means it started the session's agent afresh.
    const totals = [
      { model: 'm', input: 12, output: 3 },
      { model: 'm', input: 30, output: 8 },
      { model: 'm', input: 4, output: 1 },
    ];
    let turn = 0;
    const gateway = fakeGateway((method, _params, api) => {
      if (method === 'session.create') return { session_id: 's', stored_session_id: 'st' };
      if (method === 'prompt.submit') {
        const usage = totals[turn++];
        setImmediate(() => {
          api.event('s', 'message.delta', { text: 'ok' });
          api.event('s', 'message.complete', { text: 'ok', status: 'complete', usage });
        });
        return { status: 'streaming' };
      }
      return {};
    });
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const reported: Array<{ inputTokens?: number; outputTokens?: number }> = [];
    for (let i = 0; i < totals.length; i += 1) {
      const reading = collect(session, terminal);
      await session.send({ text: `turn ${i + 1}` });
      const usage = (await reading).find((e) => e.type === 'usage') as
        { inputTokens?: number; outputTokens?: number } | undefined;
      reported.push({ inputTokens: usage?.inputTokens, outputTokens: usage?.outputTokens });
    }
    expect(reported).toEqual([
      { inputTokens: 12, outputTokens: 3 },
      { inputTokens: 18, outputTokens: 5 },
      { inputTokens: 4, outputTokens: 1 },
    ]);
  });

  it('asks the person, and answers Hermes with their words, or "" when they skip', async () => {
    const gateway = fakeGateway((method, _params, api) => {
      if (method === 'session.create') return { session_id: 's', stored_session_id: 'st' };
      if (method === 'prompt.submit') {
        setImmediate(() => {
          api.event('s', 'tool.start', { tool_id: 'c1', name: 'clarify', args: {} });
          api.ask(
            's',
            'clarify',
            { question: 'Which?', choices: ['A (Recommended)', 'B'] },
            'srq-1',
          );
        });
        return { status: 'streaming' };
      }
      return {};
    });
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const reading = collect(session, (e) => e.type === 'question.asked');
    void session.send({ text: 'ask' });
    const [, question] = await reading;
    expect(question).toMatchObject({
      type: 'question.asked',
      question: 'Which?',
      choices: ['A (Recommended)', 'B'],
      toolId: 'c1',
    });
    await session.answer((question as { id: string }).id, 'A (Recommended)');
    await new Promise((resolve) => setImmediate(resolve));
    expect(gateway.api.received.find((f) => f.id === 'srq-1')).toMatchObject({
      result: { answer: 'A' },
    });
  });

  it('asks a batch one question at a time, and gives Hermes the whole set by qid', async () => {
    const gateway = fakeGateway((method, _params, api) => {
      if (method === 'session.create') return { session_id: 's', stored_session_id: 'st' };
      if (method === 'prompt.submit') {
        setImmediate(() =>
          api.ask(
            's',
            'clarify',
            {
              questions: [
                { qid: 'q0', question: 'Which device?', choices: ['Mac (Recommended)', 'PC'] },
                { qid: 'q1', question: 'Anything else?', choices: [] },
                { qid: 'q2', question: 'Which OS?', choices: ['macOS', 'Linux'] },
              ],
            },
            'srq-9',
          ),
        );
        return { status: 'streaming' };
      }
      return {};
    });
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const asked: Array<Extract<AgentEvent, { type: 'question.asked' }>> = [];
    const reading = (async () => {
      for await (const event of session.stream()) {
        if (event.type !== 'question.asked') continue;
        asked.push(event);
        // Chosen, skipped, and written by hand.
        const replies = ['Mac (Recommended)', null, 'Ubuntu'];
        await session.answer(event.id, replies[asked.length - 1] ?? null);
        if (asked.length === 3) return;
      }
    })();
    void session.send({ text: 'ask me three things' });
    await reading;
    await new Promise((resolve) => setImmediate(resolve));
    expect(asked.map((q) => [q.question, q.choices])).toEqual([
      ['Which device?', ['Mac (Recommended)', 'PC']],
      ['Anything else?', []],
      ['Which OS?', ['macOS', 'Linux']],
    ]);
    expect(gateway.api.received.find((f) => f.id === 'srq-9')).toMatchObject({
      result: { answers: { q0: 'Mac', q1: '', q2: 'Ubuntu' } },
    });
  });

  it('turns an approval into the choices Hermes offers, and sends back the one chosen', async () => {
    const gateway = fakeGateway((method, _params, api) => {
      if (method === 'session.create') return { session_id: 's', stored_session_id: 'st' };
      if (method === 'prompt.submit') {
        setImmediate(() =>
          api.ask(
            's',
            'approval',
            {
              request_id: 'r1',
              command: 'rm -rf build',
              description: 'delete build',
              choices: ['once', 'session', 'deny'],
            },
            'srq-2',
          ),
        );
        return { status: 'streaming' };
      }
      return {};
    });
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const reading = collect(session, (e) => e.type === 'approval.requested');
    void session.send({ text: 'clean' });
    const [approval] = await reading;
    expect(approval).toMatchObject({
      id: 'r1',
      command: 'rm -rf build',
      options: [{ id: 'once' }, { id: 'session' }, { id: 'deny' }],
    });
    await session.respond('r1', 'deny');
    await new Promise((resolve) => setImmediate(resolve));
    expect(gateway.api.received.find((f) => f.id === 'srq-2')).toMatchObject({
      result: { choice: 'deny' },
    });
  });

  it('refuses at once what the hub cannot answer, so the agent is not left waiting', async () => {
    const gateway = fakeGateway((method, _params, api) => {
      if (method === 'session.create') return { session_id: 's', stored_session_id: 'st' };
      if (method === 'prompt.submit') {
        setImmediate(() => api.ask('s', 'secret', { prompt: 'API key?' }, 'srq-3'));
        return { status: 'streaming' };
      }
      return {};
    });
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    void session.send({ text: 'x' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(gateway.api.received.find((f) => f.id === 'srq-3')).toMatchObject({
      error: { code: -32000 },
    });
  });

  it('switches this session to the model a turn names, and only when it changes', async () => {
    const gateway = fakeGateway((method, _params, api) => {
      if (method === 'session.create') return { session_id: 's', stored_session_id: 'st' };
      if (method === 'prompt.submit') {
        setImmediate(() => api.event('s', 'message.complete', { text: '', status: 'complete' }));
        return { status: 'streaming' };
      }
      return {};
    });
    const session = await HermesTuiSession.open(channelOver(gateway), null, {
      model: 'm1',
      provider: 'p1',
    });
    const turn = async (prompt: Parameters<HermesTuiSession['send']>[0]) => {
      const reading = collect(session, terminal);
      await session.send(prompt);
      await reading;
    };
    await turn({ text: 'a', model: 'm1', modelProvider: 'p1' });
    await turn({ text: 'b', model: 'm2', modelProvider: 'p1', reasoningEffort: 'high' });
    await turn({ text: 'c', model: 'm2', modelProvider: 'p1', reasoningEffort: 'high' });
    const sets = gateway.api.received
      .filter((frame) => frame.method === 'config.set')
      .map((frame) => (frame as { params?: Json }).params);
    expect(sets).toEqual([
      { session_id: 's', key: 'model', value: 'm2 --provider p1 --session' },
      { session_id: 's', key: 'reasoning', value: 'high', scope: 'session' },
    ]);
  });

  it('fails the turn, and closes, when the gateway process dies under it', async () => {
    const gateway = fakeGateway((method) => {
      if (method === 'session.create') return { session_id: 's', stored_session_id: 'st' };
      if (method === 'prompt.submit') return { status: 'streaming' };
      return {};
    });
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const reading = collect(session, terminal);
    const sent = session.send({ text: 'x' });
    await new Promise((resolve) => setImmediate(resolve));
    gateway.api.die();
    expect(await sent).toEqual({ stopReason: 'failed' });
    expect((await reading).at(-1)).toMatchObject({ type: 'run.failed' });
    expect(session.closed).toBe(true);
  });

  it('says why the gateway exited: the reason it printed on stderr, not only "code 0"', async () => {
    const gateway = fakeGateway((method) => {
      if (method === 'session.create') return { session_id: 's', stored_session_id: 'st' };
      if (method === 'prompt.submit') return { status: 'streaming' };
      return {};
    });
    const channel = channelOver(gateway);
    const reasons: string[] = [];
    channel.onExit((reason) => reasons.push(reason));
    const session = await HermesTuiSession.open(channel, null);
    const reading = collect(session, terminal);
    const sent = session.send({ text: 'x' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(channel.busy).toBe(true);
    gateway.api.exit(0, [
      'Traceback (most recent call last): something the hub must not keep',
      '[gateway-exit] stdin EOF (peer closed)',
    ]);
    expect(await sent).toEqual({ stopReason: 'failed' });
    const failure = (await reading).at(-1);
    expect(failure).toEqual({
      type: 'run.failed',
      error: 'the Hermes TUI gateway exited (code 0: stdin EOF (peer closed))',
    });
    expect(reasons).toEqual(['the Hermes TUI gateway exited (code 0: stdin EOF (peer closed))']);
    expect(channel.alive).toBe(false);
    expect(channel.busy).toBe(false);
  });

  it('names a signal, joins a line split across writes, and never keeps other stderr', async () => {
    const reasonOf = async (gateway: ReturnType<typeof fakeGateway>, act: () => void) => {
      const channel = channelOver(gateway);
      const reason = new Promise<string>((resolve) => channel.onExit(resolve));
      act();
      return reason;
    };
    const signalled = fakeGateway(() => ({}));
    expect(
      await reasonOf(signalled, () => signalled.api.exit(0, ['[gateway-signal] SIGTERM'])),
    ).toBe('the Hermes TUI gateway exited (code 0: signal SIGTERM)');
    const split = fakeGateway(() => ({}));
    expect(
      await reasonOf(split, () => {
        split.api.stderr.write('[gateway-exit] stdin EOF');
        split.api.stderr.write(' (peer closed)\nan ordinary log line\n');
        split.api.die();
      }),
    ).toBe('the Hermes TUI gateway exited (code 1: stdin EOF (peer closed))');
    const plain = fakeGateway(() => ({}));
    expect(await reasonOf(plain, () => plain.api.exit(0, ['an ordinary log line']))).toBe(
      'the Hermes TUI gateway exited (code 0)',
    );
  });

  it('reports the exit after a short grace when stderr is still open', async () => {
    const stderr = new PassThrough();
    const exits = new EventEmitter();
    const channel = stdioTuiChannel({
      command: 'python',
      args: [],
      env: {},
      exitGraceMs: 5,
      spawn: () => ({
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr,
        kill: () => exits.emit('exit', null, 'SIGTERM'),
        on: (event, listener) => exits.on(event, listener),
      }),
    });
    const reason = new Promise<string>((resolve) => channel.onExit(resolve));
    stderr.write('[gateway-exit] broken stdout pipe\n');
    await new Promise((resolve) => setImmediate(resolve));
    exits.emit('exit', 0, null);
    // Gone for callers at once, even while its last words are still being read.
    expect(channel.alive).toBe(false);
    expect(await reason).toBe('the Hermes TUI gateway exited (code 0: broken stdout pipe)');
  });
});

describe('Hermes moving down its fallback chain (contract decision §54)', () => {
  const chain = [
    { providerId: 'P2', provider: 'openai-codex', slug: 'openai-codex', model: 'gpt-5.5' },
  ];

  function answeringOn(model: string, notes: string[]) {
    return fakeGateway((method, _params, api) => {
      if (method === 'session.create') return { session_id: 's', stored_session_id: 'st' };
      if (method === 'prompt.submit') {
        setImmediate(() => {
          for (const text of notes) api.event('s', 'status.update', { kind: 'status', text });
          api.event('s', 'message.delta', { text: 'answered' });
          api.event('s', 'message.complete', {
            text: 'answered',
            status: 'complete',
            usage: { model, input: 5, output: 1 },
          });
        });
        return { status: 'streaming' };
      }
      return {};
    });
  }

  it("names the switch in the hub's words, with Hermes's reason", async () => {
    const gateway = answeringOn('gpt-5.5', [
      '⚠️ Model fallback: gemini-3.8-flash-high via corehub-proxy unavailable (HTTP 503: auth_unavailable); using gpt-5.5 via openai-codex.',
    ]);
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const reading = collect(session, terminal);
    await session.send({
      text: 'hi',
      model: 'gemini-3.8-flash-high',
      modelProvider: 'corehub-proxy',
      modelProviderSlug: 'proxy',
      fallbacks: chain,
    });
    const events = await reading;
    const fallback = events.find((e) => e.type === 'model.fallback');
    expect(fallback).toEqual({
      type: 'model.fallback',
      failed: [
        {
          model: 'gemini-3.8-flash-high',
          provider: 'proxy',
          code: null,
          error: 'HTTP 503: auth_unavailable',
        },
      ],
      answered: { model: 'gpt-5.5', provider: 'openai-codex' },
    });
    // Said before the turn ends, so the run is the answering model's when it does.
    expect(events.map((e) => e.type).indexOf('model.fallback')).toBeLessThan(
      events.map((e) => e.type).indexOf('run.completed'),
    );
  });

  it('reads a switch from the usage when Hermes said nothing about it', async () => {
    const gateway = answeringOn('gpt-5.5', []);
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const reading = collect(session, terminal);
    await session.send({
      text: 'hi',
      model: 'primary-model',
      modelProvider: 'corehub-proxy',
      modelProviderSlug: 'proxy',
      fallbacks: chain,
    });
    const fallback = (await reading).find((e) => e.type === 'model.fallback');
    expect(fallback).toMatchObject({
      failed: [{ model: 'primary-model', provider: 'proxy', code: null, error: null }],
      answered: { model: 'gpt-5.5', provider: 'openai-codex' },
    });
  });

  it('says nothing when the chosen model answered', async () => {
    const gateway = answeringOn('primary-model', []);
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const reading = collect(session, terminal);
    await session.send({ text: 'hi', model: 'primary-model', fallbacks: chain });
    expect((await reading).some((e) => e.type === 'model.fallback')).toBe(false);
  });

  it("reads Hermes's line back into its parts, and nothing else", () => {
    expect(
      parseFallbackNote(
        '⚠️ Model fallback: a/b-1.5 via openrouter unavailable (rate limit (429)); using c via nous. Primary retry eligible in ~30 s; recovery is not guaranteed.',
      ),
    ).toEqual({
      from: 'a/b-1.5',
      fromProvider: 'openrouter',
      reason: 'rate limit (429)',
      to: 'c',
      toProvider: 'nous',
    });
    expect(parseFallbackNote('✓ Context compression complete')).toBeNull();
    expect(parseFallbackNote(null)).toBeNull();
  });
});

describe('Hermes subagents over the TUI gateway (§56)', () => {
  it("reports each delegation on the conversation's own channel, not in the turn", async () => {
    const gateway = fakeGateway((method, _params, api) => {
      if (method === 'session.create') return { session_id: 's', stored_session_id: 'st' };
      if (method === 'prompt.submit') {
        setImmediate(() => {
          api.event('s', 'tool.start', { tool_id: 'd1', name: 'delegate_task', context: 'x' });
          // What `tui_gateway/tool_progress.py` `_progress_subagent` sends: identity on every
          // event, the tool in `tool_name`, how it ended in `status` and `summary`.
          const who = { subagent_id: 'sa-0-aa', depth: 0, model: 'm1', task_count: 2 };
          api.event('s', 'subagent.spawn_requested', { goal: 'first', task_index: 0 });
          api.event('s', 'subagent.start', { ...who, goal: 'first', task_index: 0, tool_count: 0 });
          api.event('s', 'subagent.start', {
            subagent_id: 'sa-1-bb',
            parent_id: null,
            depth: 0,
            goal: 'second',
            task_index: 1,
            tool_count: 0,
          });
          api.event('s', 'subagent.thinking', { ...who, goal: 'first', text: 'hmm' });
          api.event('s', 'subagent.tool', {
            ...who,
            goal: 'first',
            tool_name: 'read_file',
            tool_preview: 'README.md',
            text: 'README.md',
            tool_count: 1,
          });
          api.event('s', 'subagent.progress', { ...who, goal: 'first', text: '🔀 read_file' });
          api.event('s', 'subagent.complete', {
            ...who,
            goal: 'first',
            status: 'completed',
            summary: 'done reading',
            tool_count: 1,
            duration_seconds: 2.5,
          });
          api.event('s', 'subagent.complete', {
            subagent_id: 'sa-1-bb',
            goal: 'second',
            status: 'interrupted',
            summary: '',
          });
          api.event('s', 'tool.complete', {
            tool_id: 'd1',
            name: 'delegate_task',
            result_text: 'ok',
          });
          api.event('s', 'message.complete', { text: '', status: 'complete' });
        });
        return { status: 'streaming' };
      }
      return {};
    });
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    expect(session.subagents.support).toBe('full');
    const signals: unknown[] = [];
    session.subagents.watch((signal) => signals.push(signal));
    const reading = collect(session, terminal);
    await session.send({ text: 'split it' });
    const events = await reading;
    // The turn carries the delegating tool call and nothing of the subagents.
    expect(events.map((e) => e.type)).toEqual(['tool.started', 'tool.completed', 'run.completed']);
    expect(signals).toEqual([
      {
        phase: 'started',
        id: 'sa-0-aa',
        depth: 0,
        goal: 'first',
        model: 'm1',
        toolCount: 0,
        acceptingSteer: true,
      },
      {
        phase: 'started',
        id: 'sa-1-bb',
        parentId: null,
        depth: 0,
        goal: 'second',
        toolCount: 0,
        acceptingSteer: true,
      },
      {
        phase: 'tool',
        id: 'sa-0-aa',
        depth: 0,
        goal: 'first',
        model: 'm1',
        toolCount: 1,
        toolName: 'read_file',
        toolPreview: 'README.md',
      },
      {
        phase: 'completed',
        id: 'sa-0-aa',
        depth: 0,
        goal: 'first',
        model: 'm1',
        toolCount: 1,
        status: 'completed',
        summary: 'done reading',
        acceptingSteer: false,
      },
      {
        phase: 'completed',
        id: 'sa-1-bb',
        goal: 'second',
        status: 'interrupted',
        summary: null,
        acceptingSteer: false,
      },
    ]);
  });

  it("lists, stops, steers and reads a subagent with Hermes's own calls, naming the live session", async () => {
    const calls: Array<{ method: string; params: Json }> = [];
    const gateway = fakeGateway((method, params) => {
      calls.push({ method, params });
      if (method === 'session.create') return { session_id: 'live', stored_session_id: 'st' };
      if (method === 'subagent.list') {
        return {
          subagents: [
            {
              subagent_id: 'sa-0-aa',
              parent_id: null,
              depth: 0,
              goal: 'first',
              delegation_id: 'd',
              model: 'm1',
              started_at: 1790000000.5,
              status: 'running',
              tool_count: 3,
              last_tool: 'terminal',
              accepting_steer: true,
            },
            { not: 'a subagent' },
          ],
          delegations: [],
        };
      }
      if (method === 'subagent.interrupt') return { found: true, subagent_id: params.subagent_id };
      if (method === 'subagent.steer') {
        return { status: 'queued', subagent_id: params.subagent_id, text: params.text };
      }
      if (method === 'subagent.tail') {
        return { subagent_id: params.subagent_id, available: true, text: 'line', truncated: true };
      }
      return {};
    });
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const control = session.subagents;
    expect(await control.list!()).toEqual([
      {
        id: 'sa-0-aa',
        parentId: null,
        depth: 0,
        goal: 'first',
        model: 'm1',
        startedAt: 1790000000500,
        toolCount: 3,
        lastTool: 'terminal',
        acceptingSteer: true,
      },
    ]);
    expect(await control.interrupt!('sa-0-aa')).toBe(true);
    expect(await control.steer!('sa-0-aa', 'focus on tests')).toBe('queued');
    expect(await control.tail!('sa-0-aa')).toEqual({
      available: true,
      text: 'line',
      truncated: true,
    });
    expect(calls.slice(1)).toEqual([
      { method: 'subagent.list', params: { session_id: 'live' } },
      { method: 'subagent.interrupt', params: { session_id: 'live', subagent_id: 'sa-0-aa' } },
      {
        method: 'subagent.steer',
        params: { session_id: 'live', subagent_id: 'sa-0-aa', text: 'focus on tests' },
      },
      { method: 'subagent.tail', params: { session_id: 'live', subagent_id: 'sa-0-aa' } },
    ]);
  });

  it('ends every running subagent as interrupted when the gateway dies', async () => {
    const gateway = fakeGateway((method) =>
      method === 'session.create' ? { session_id: 's', stored_session_id: 'st' } : {},
    );
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const ended: unknown[] = [];
    session.subagents.watch((signal) => {
      if (signal.phase === 'completed') ended.push({ id: signal.id, status: signal.status });
    });
    gateway.api.event('s', 'subagent.start', { subagent_id: 'sa-0-aa', goal: 'g' });
    gateway.api.event('s', 'subagent.start', { subagent_id: 'sa-1-bb', goal: 'h' });
    gateway.api.event('s', 'subagent.complete', { subagent_id: 'sa-1-bb', status: 'failed' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    gateway.api.die();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(ended).toEqual([
      { id: 'sa-1-bb', status: 'failed' },
      { id: 'sa-0-aa', status: 'interrupted' },
    ]);
  });
});

describe('Hermes over the TUI gateway: a one-shot (naming a conversation)', () => {
  it('waits for the agent to be built, asks `llm.oneshot` on this session, and submits no turn', async () => {
    const gateway = fakeGateway((method, params, api) => {
      if (method === 'session.create') {
        // Hermes answers at once and builds the agent afterwards, then says so.
        setTimeout(() => api.event('live1', 'session.info', { model: 'fake-1' }), 20);
        return { session_id: 'live1', stored_session_id: 'stored-1' };
      }
      if (method === 'llm.oneshot') return { text: '  Streaming explained \n' };
      return {};
    });
    const session = await HermesTuiSession.open(channelOver(gateway), null, {
      model: 'fake-1',
      provider: 'corehub-fake',
      profile: 'work',
    });
    const answer = await session.oneshot({
      prompt: 'Name this conversation.',
      maxTokens: 512,
      timeoutMs: 5_000,
    });
    expect(answer).toBe('Streaming explained');
    const methods = gateway.api.received.map((frame) => frame.method).filter(Boolean);
    expect(methods).toEqual(['session.create', 'llm.oneshot']);
    const call = gateway.api.received.find((frame) => frame.method === 'llm.oneshot') as {
      params?: Json;
    };
    expect(call.params).toEqual({
      session_id: 'live1',
      input: 'Name this conversation.',
      task: 'title_generation',
      max_tokens: 512,
    });
    await session.close();
  });

  it('lends a conversation that has already run a turn without waiting again', async () => {
    const gateway = fakeGateway((method, _params, api) => {
      if (method === 'session.create')
        return { session_id: 'live1', stored_session_id: 'stored-1' };
      if (method === 'prompt.submit') {
        setImmediate(() =>
          api.event('live1', 'message.complete', { text: 'hi', status: 'complete' }),
        );
        return {};
      }
      if (method === 'llm.oneshot') return { text: 'A title' };
      return {};
    });
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const reading = collect(session, terminal);
    await session.send({ text: 'hello' });
    await reading;
    await expect(
      session.oneshot({ prompt: 'Name this conversation.', maxTokens: 512, timeoutMs: 1_000 }),
    ).resolves.toBe('A title');
    await session.close();
  });

  it('answers nothing when the agent could not be built, and never calls the model', async () => {
    const gateway = fakeGateway((method, _params, api) => {
      if (method === 'session.create') {
        setTimeout(() => api.event('live1', 'error', { message: 'agent init failed: no key' }), 10);
        return { session_id: 'live1', stored_session_id: 'stored-1' };
      }
      return {};
    });
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    await expect(
      session.oneshot({ prompt: 'Name this conversation.', maxTokens: 512, timeoutMs: 5_000 }),
    ).resolves.toBeNull();
    expect(gateway.api.received.some((frame) => frame.method === 'llm.oneshot')).toBe(false);
    await session.close();
  });
});

/**
 * Background delegation (decision §56 note, owner's hub 2026-11-27): Hermes's `delegate_task`
 * in the background ends the model's turn with an interim note and delivers the subagents'
 * results later, in a turn it starts on its own (`message.start` from its notification poller).
 * The run that asked for them is not finished until then, and nothing Hermes says with no run
 * of the hub's in flight may become the next run's answer.
 */
describe('Hermes over the TUI gateway: background delegation and turns Hermes starts itself', () => {
  type Ev = { sid?: string; type: string; payload?: Json };

  function scripted() {
    const calls: Array<{ method: string; params: Json }> = [];
    const gateway = fakeGateway((method, params) => {
      calls.push({ method, params });
      if (method === 'session.create') return { session_id: 's', stored_session_id: 'st' };
      if (method === 'prompt.submit') return { status: 'streaming' };
      if (method === 'subagent.interrupt') return { found: true };
      return {};
    });
    const emit = (...events: Ev[]) => {
      for (const e of events) gateway.api.event(e.sid ?? 's', e.type, e.payload ?? {});
    };
    return { gateway, calls, emit };
  }

  /** Reads one run's events as they come; `ended` settles on its terminal event. */
  function reader(session: HermesTuiSession) {
    const events: AgentEvent[] = [];
    let done = false;
    const ended = (async () => {
      for await (const event of session.stream()) {
        events.push(event);
        if (terminal(event)) break;
      }
      done = true;
      return events;
    })();
    return { events, ended, isDone: () => done };
  }

  const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
  const text = (events: AgentEvent[]) =>
    events
      .filter(
        (e): e is Extract<AgentEvent, { type: 'message.delta' }> => e.type === 'message.delta',
      )
      .map((e) => e.text)
      .join('');

  /** What the run said as progress (the reasoning channel), apart from its answer. */
  const progress = (events: AgentEvent[]) =>
    events
      .filter(
        (e): e is Extract<AgentEvent, { type: 'reasoning.delta' }> => e.type === 'reasoning.delta',
      )
      .map((e) => e.text)
      .join('');

  const dispatch = (id: string, n = 1): Ev[] => [
    { type: 'message.start' },
    { type: 'tool.start', payload: { tool_id: `t-${id}`, name: 'delegate_task', context: 'go' } },
    {
      type: 'tool.complete',
      payload: {
        tool_id: `t-${id}`,
        name: 'delegate_task',
        result: { status: 'dispatched', mode: 'background', count: n, delegation_id: id },
      },
    },
  ];
  const interim = (usage: Json): Ev[] => [
    { type: 'message.delta', payload: { text: 'أراجع المسودات الآن، وبسلّمك أقوى ثلاث أفكار.' } },
    { type: 'message.complete', payload: { status: 'complete', usage } },
  ];
  const subStart = (id: string, delegation: string): Ev => ({
    type: 'subagent.start',
    payload: { subagent_id: id, delegation_id: delegation, goal: 'g', model: 'gpt-6-sol' },
  });
  const subEnd = (id: string, delegation: string, status = 'completed'): Ev => ({
    type: 'subagent.complete',
    payload: {
      subagent_id: id,
      delegation_id: delegation,
      model: 'gpt-6-sol',
      status,
      summary: 'x',
      input_tokens: 14000,
      output_tokens: 1300,
      reasoning_tokens: 200,
      api_calls: 7,
    },
  });
  const delivery = (answer: string, usage: Json): Ev[] => [
    { type: 'message.start' },
    { type: 'message.delta', payload: { text: answer } },
    { type: 'message.complete', payload: { status: 'complete', text: answer, usage } },
  ];

  const ceiling = HermesTuiSession.deliveryCeilingMs;
  afterEach(() => {
    HermesTuiSession.deliveryCeilingMs = ceiling;
  });

  it('1. a turn with no delegation ends at its own message.complete, cached input counted apart', async () => {
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: 'hi' });
    await tick();
    emit(
      { type: 'message.start' },
      { type: 'message.delta', payload: { text: 'هلا' } },
      {
        type: 'message.complete',
        payload: {
          status: 'complete',
          usage: { model: 'm', input: 5000, prompt: 19000, output: 40 },
        },
      },
    );
    const events = await run.ended;
    expect(text(events)).toBe('هلا');
    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      inputTokens: 5000,
      cacheReadTokens: 14000,
      outputTokens: 40,
    });
    expect(events.at(-1)).toMatchObject({ type: 'run.completed', stopReason: 'completed' });
  });

  it('2. one background subagent: the interim note is not the end, the delivered answer joins the same run', async () => {
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: '3 ideas' });
    await tick();
    emit(...dispatch('deleg_1'), subStart('sa-1', 'deleg_1'));
    emit(...interim({ model: 'gpt-6-sol', input: 30000, prompt: 150000, output: 1200 }));
    await tick();
    expect(run.isDone()).toBe(false);
    expect(run.events.some((e) => e.type === 'usage')).toBe(false);
    emit(subEnd('sa-1', 'deleg_1'));
    emit(
      ...delivery('١. الاسم يجي آخر شيء', {
        model: 'gpt-6-sol',
        input: 50000,
        prompt: 220000,
        output: 2300,
      }),
    );
    const events = await run.ended;
    expect(text(events)).toBe('١. الاسم يجي آخر شيء');
    // The interim note is progress, said apart: never part of the answer (owner, 2026-11-28).
    expect(progress(events)).toContain('أراجع المسودات الآن');
    const usage = events.filter((e) => e.type === 'usage');
    expect(usage).toEqual([
      expect.objectContaining({
        modelLabel: 'gpt-6-sol',
        inputTokens: 50000,
        cacheReadTokens: 170000,
        outputTokens: 2300,
      }),
      expect.objectContaining({
        modelLabel: 'gpt-6-sol · subagents',
        inputTokens: 14000,
        outputTokens: 1300,
      }),
    ]);
    expect(events.at(-1)).toMatchObject({ type: 'run.completed', stopReason: 'completed' });
  });

  it('2b. a delivery turn Hermes announces twice (v2026.9.14) is still one turn, and joins the run', async () => {
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: '3 ideas' });
    await tick();
    emit(...dispatch('deleg_1'), subStart('sa-1', 'deleg_1'));
    emit(...interim({ model: 'gpt-6-sol', input: 300, prompt: 300, output: 12 }));
    await tick();
    emit(subEnd('sa-1', 'deleg_1'));
    // The oldest Hermes the hub supports says `message.start` twice before the delivery's words.
    emit(
      { type: 'message.start' },
      ...delivery('FINAL', { model: 'gpt-6-sol', input: 500, output: 20 }),
    );
    const events = await run.ended;
    expect(text(events)).toBe('FINAL');
    expect(events.at(-1)).toMatchObject({ type: 'run.completed', stopReason: 'completed' });
    // The next run gets its own answer, not a leftover of the doubled start.
    const next = reader(session);
    void session.send({ text: 'second' });
    await tick();
    emit(...delivery('SECOND', { model: 'gpt-6-sol', input: 600, output: 4 }));
    const second = await next.ended;
    expect(text(second)).toBe('SECOND');
    expect(second.at(-1)).toMatchObject({ type: 'run.completed', stopReason: 'completed' });
  });

  it('3. several subagents and two delegations: the run ends only after both deliveries', async () => {
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: 'campaign' });
    await tick();
    emit(...dispatch('deleg_a', 2), subStart('a1', 'deleg_a'), subStart('a2', 'deleg_a'));
    emit(...dispatch('deleg_b'), subStart('b1', 'deleg_b'));
    emit(...interim({ model: 'm', input: 10, output: 1 }));
    emit(subEnd('a1', 'deleg_a'), subEnd('a2', 'deleg_a'));
    emit(...delivery('A', { model: 'm', input: 20, output: 2 }));
    await tick();
    expect(run.isDone()).toBe(false);
    emit(subEnd('b1', 'deleg_b'));
    emit(...delivery('B', { model: 'm', input: 30, output: 3 }));
    const events = await run.ended;
    // Each delegation's delivered results are part of the answer, the first one included.
    expect(text(events)).toBe('A\n\nB');
    expect(progress(events)).not.toContain('A');
    expect(events.filter((e) => e.type === 'run.completed')).toHaveLength(1);
  });

  it('4. a late result: a subagent that keeps reporting is waited for, however long it takes', async () => {
    HermesTuiSession.deliveryCeilingMs = 60;
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: 'slow' });
    await tick();
    emit(...dispatch('deleg_slow'), subStart('s1', 'deleg_slow'));
    emit(...interim({ model: 'm', input: 10, output: 1 }));
    expect(session.awaitingBackground).toBe(true);
    // Ten ceilings long, with a sign of progress inside each: never cut short.
    for (let i = 0; i < 10; i += 1) {
      await tick(40);
      emit({
        type: 'subagent.tool',
        payload: {
          subagent_id: 's1',
          delegation_id: 'deleg_slow',
          tool_name: 'web_search',
          text: 'q',
        },
      });
    }
    expect(run.isDone()).toBe(false);
    emit(subEnd('s1', 'deleg_slow'));
    emit(...delivery('late answer', { model: 'm', input: 20, output: 2 }));
    const events = await run.ended;
    expect(events.at(-1)).toMatchObject({ type: 'run.completed' });
    expect(text(events)).toContain('late answer');
    expect(session.awaitingBackground).toBe(false);
  });

  it('4b. a subagent that stops reporting fails the run after one silent ceiling, never a success', async () => {
    HermesTuiSession.deliveryCeilingMs = 80;
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: 'stuck' });
    await tick();
    emit(...dispatch('deleg_stuck'), subStart('s1', 'deleg_stuck'));
    emit(...interim({ model: 'm', input: 10, output: 1 }));
    const events = await run.ended;
    expect(events.at(-1)).toMatchObject({ type: 'run.failed' });
    expect((events.at(-1) as { error: string }).error).toMatch(/stopped reporting/);
  });

  it('5. a new message while the run awaits is refused (the engine queues it), then gets its own answer', async () => {
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const first = reader(session);
    void session.send({ text: 'first' });
    await tick();
    emit(...dispatch('deleg_1'), subStart('sa', 'deleg_1'));
    emit(...interim({ model: 'm', input: 10, output: 1 }));
    await tick();
    await expect(session.send({ text: 'second' })).rejects.toMatchObject({
      code: 'already_running',
    });
    emit(subEnd('sa', 'deleg_1'));
    emit(...delivery('first answer', { model: 'm', input: 20, output: 2 }));
    expect(text(await first.ended)).toContain('first answer');
    const second = reader(session);
    void session.send({ text: 'second' });
    await tick();
    emit(...delivery('second answer', { model: 'm', input: 30, output: 3 }));
    const events = await second.ended;
    expect(text(events)).toBe('second answer');
  });

  it('6. results that settle out of order are each counted once', async () => {
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: 'two' });
    await tick();
    emit(...dispatch('deleg_a'), subStart('a1', 'deleg_a'));
    emit(...dispatch('deleg_b'), subStart('b1', 'deleg_b'));
    emit(...interim({ model: 'm', input: 10, output: 1 }));
    emit(subEnd('b1', 'deleg_b')); // B first
    emit(...delivery('B', { model: 'm', input: 20, output: 2 }));
    await tick();
    expect(run.isDone()).toBe(false);
    emit(subEnd('a1', 'deleg_a'));
    emit(...delivery('A', { model: 'm', input: 30, output: 3 }));
    const events = await run.ended;
    expect(text(events).endsWith('A')).toBe(true);
  });

  it('7. a reader that lets go mid-run (the page reloaded) leaves the rest for the next reader, once', async () => {
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    void session.send({ text: 'go' });
    await tick();
    emit(...dispatch('deleg_1'), subStart('sa', 'deleg_1'));
    const firstReader = await collect(session, (e) => e.type === 'tool.completed');
    expect(firstReader.at(-1)).toMatchObject({ type: 'tool.completed' });
    emit(...interim({ model: 'm', input: 10, output: 1 }), subEnd('sa', 'deleg_1'));
    emit(...delivery('done', { model: 'm', input: 20, output: 2 }));
    const rest = await collect(session, terminal);
    expect(text(rest)).toContain('done');
    expect(rest.filter((e) => e.type === 'run.completed')).toHaveLength(1);
    expect(rest.some((e) => e.type === 'tool.completed')).toBe(false);
  });

  it('8. the connection to Hermes is lost while the run awaits: the run fails, never a success', async () => {
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: 'go' });
    await tick();
    emit(...dispatch('deleg_1'), subStart('sa', 'deleg_1'));
    emit(...interim({ model: 'm', input: 10, output: 1 }));
    await tick();
    gateway.api.die();
    const events = await run.ended;
    expect(events.at(-1)?.type).toBe('run.failed');
  });

  it('9. Stop while the run awaits: its subagents are stopped and the run ends cancelled', async () => {
    const { gateway, emit, calls } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: 'go' });
    await tick();
    emit(...dispatch('deleg_1'), subStart('sa', 'deleg_1'));
    emit(...interim({ model: 'm', input: 10, output: 1 }));
    await tick();
    await session.interrupt();
    const events = await run.ended;
    expect(events.at(-1)).toMatchObject({
      type: 'run.completed',
      stopReason: 'cancelled',
      interrupted: true,
    });
    expect(
      calls.some((c) => c.method === 'subagent.interrupt' && c.params.subagent_id === 'sa'),
    ).toBe(true);
    // Its delivery, should Hermes still send one, is nobody's: the next run reads only its own.
    emit(...delivery('too late', { model: 'm', input: 20, output: 2 }));
    await tick();
    const next = reader(session);
    void session.send({ text: 'next' });
    await tick();
    emit(...delivery('fresh', { model: 'm', input: 30, output: 3 }));
    expect(text(await next.ended)).toBe('fresh');
  });

  it('10. a subagent that fails: Hermes delivers the failure, and the run ends with that answer', async () => {
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: 'go' });
    await tick();
    emit(...dispatch('deleg_1'), subStart('sa', 'deleg_1'));
    emit(...interim({ model: 'm', input: 10, output: 1 }));
    emit(subEnd('sa', 'deleg_1', 'failed'));
    emit(...delivery('تعذّر على المختص إكمال المهمة', { model: 'm', input: 20, output: 2 }));
    const events = await run.ended;
    expect(events.at(-1)).toMatchObject({ type: 'run.completed' });
    expect(text(events)).toContain('تعذّر');
  });

  it('11. an interim note whose delivery never comes fails the run instead of passing as a success', async () => {
    HermesTuiSession.deliveryCeilingMs = 80;
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: 'go' });
    await tick();
    emit(...dispatch('deleg_1'), subStart('sa', 'deleg_1'));
    emit(...interim({ model: 'm', input: 10, output: 1 }));
    emit(subEnd('sa', 'deleg_1'));
    const events = await run.ended;
    expect(events.at(-1)).toMatchObject({ type: 'run.failed' });
    expect(events.some((e) => e.type === 'run.completed')).toBe(false);
  });

  it('12. a repeated completion (and a repeated subagent end) changes nothing for the next run', async () => {
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: 'go' });
    await tick();
    emit(...dispatch('deleg_1'), subStart('sa', 'deleg_1'));
    emit(...interim({ model: 'm', input: 10, output: 1 }));
    emit(subEnd('sa', 'deleg_1'), subEnd('sa', 'deleg_1'));
    emit(...delivery('answer', { model: 'm', input: 20, output: 2 }));
    const first = await run.ended;
    expect(first.filter((e) => e.type === 'run.completed')).toHaveLength(1);
    // The child's tokens once, not twice.
    expect(
      first.find((e) => e.type === 'usage' && e.modelLabel === 'gpt-6-sol · subagents'),
    ).toMatchObject({
      inputTokens: 14000,
      outputTokens: 1300,
    });
    emit({
      type: 'message.complete',
      payload: { status: 'complete', usage: { model: 'm', input: 20, output: 2 } },
    });
    await tick();
    const next = reader(session);
    void session.send({ text: 'next' });
    await tick();
    await tick();
    expect(next.isDone()).toBe(false); // no stale completion ended it
    emit(...delivery('own answer', { model: 'm', input: 25, output: 4 }));
    const events = await next.ended;
    expect(text(events)).toBe('own answer');
    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      inputTokens: 5,
      outputTokens: 2,
    });
  });

  it("a turn Hermes starts with no run waiting (the owner's 2026-11-27 bug) never becomes the next run's answer", async () => {
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    // What the hub saw: the delivery of a delegation whose run had already ended.
    emit(...delivery('المشكلة مو أن العميل يرفض…', { model: 'm', input: 50000, output: 1100 }));
    await tick();
    session.discardStale();
    const next = reader(session);
    void session.send({ text: 'سلّمني الآن المخرجات النهائية' });
    await tick();
    await tick();
    expect(next.isDone()).toBe(false);
    emit(...delivery('## خطة الحملة', { model: 'm', input: 52000, output: 1800 }));
    const events = await next.ended;
    expect(text(events)).toBe('## خطة الحملة');
    // The orphan's tokens are not charged to this run.
    expect(events.find((e) => e.type === 'usage')).toMatchObject({
      inputTokens: 2000,
      outputTokens: 700,
    });
  });

  it("a child that says it started before the dispatch answered is still the run's, and Stop reaches it", async () => {
    const { gateway, emit, calls } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: 'go' });
    await tick();
    emit(
      { type: 'message.start' },
      { type: 'tool.start', payload: { tool_id: 't', name: 'delegate_task', context: 'go' } },
      subStart('fast', 'deleg_fast'),
      {
        type: 'tool.complete',
        payload: {
          tool_id: 't',
          name: 'delegate_task',
          // A dispatch handle without `mode`, as Hermes documents it.
          result: { status: 'dispatched', delegation_id: 'deleg_fast' },
        },
      },
    );
    emit(...interim({ model: 'm', input: 10, output: 1 }));
    await tick();
    expect(session.awaitingBackground).toBe(true);
    await session.interrupt();
    expect((await run.ended).at(-1)).toMatchObject({ type: 'run.completed', interrupted: true });
    expect(
      calls.some((c) => c.method === 'subagent.interrupt' && c.params.subagent_id === 'fast'),
    ).toBe(true);
  });

  it('a /loop or kanban turn Hermes starts while a child still runs is not taken as the delivery', async () => {
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: 'go' });
    await tick();
    emit(...dispatch('deleg_1'), subStart('sa', 'deleg_1'));
    emit(...interim({ model: 'gpt-6-sol', input: 1000, prompt: 5000, output: 100 }));
    // A loop tick while the child runs: Hermes's own turn, not the delivery.
    emit(
      ...delivery('LOOP TICK OUTPUT', {
        model: 'gpt-6-sol',
        input: 1500,
        prompt: 7000,
        output: 160,
      }),
    );
    await tick();
    expect(run.isDone()).toBe(false);
    emit(subEnd('sa', 'deleg_1'));
    emit(
      ...delivery('the real answer', {
        model: 'gpt-6-sol',
        input: 2100,
        prompt: 9500,
        output: 260,
      }),
    );
    const events = await run.ended;
    expect(text(events)).not.toContain('LOOP TICK');
    expect(text(events)).toContain('the real answer');
    // The loop turn's own tokens (500 in, 2,000 prompt, 60 out) are not this run's.
    expect(events.find((e) => e.type === 'usage' && e.modelLabel === 'gpt-6-sol')).toMatchObject({
      inputTokens: 1600,
      cacheReadTokens: 5900,
      outputTokens: 200,
    });
  });

  it('a batch child that fails early: its failure notice is part of the run, and the run waits for the batch result', async () => {
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: 'batch' });
    await tick();
    emit(...dispatch('deleg_b', 2), subStart('c1', 'deleg_b'), subStart('c2', 'deleg_b'));
    emit(...interim({ model: 'm', input: 10, output: 1 }));
    emit(subEnd('c1', 'deleg_b', 'failed'));
    // Hermes's early failure notice, while c2 still runs.
    emit(
      ...delivery('NOTICE: one task failed', {
        model: 'm',
        input: 20,
        output: 2,
        active_subagents: 1,
      }),
    );
    await tick();
    expect(run.isDone()).toBe(false);
    emit(subEnd('c2', 'deleg_b'));
    emit(...delivery('BATCH RESULT', { model: 'm', input: 30, output: 3, active_subagents: 0 }));
    const events = await run.ended;
    // A failure notice is progress; the answer is the batch result.
    expect(progress(events)).toContain('NOTICE: one task failed');
    expect(text(events)).toBe('BATCH RESULT');
    expect(events.filter((e) => e.type === 'run.completed')).toHaveLength(1);
  });

  it('a failure notice that Hermes did not send (the sibling ended in the same moment) does not keep the run waiting', async () => {
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: 'batch' });
    await tick();
    emit(...dispatch('deleg_b', 2), subStart('c1', 'deleg_b'), subStart('c2', 'deleg_b'));
    emit(...interim({ model: 'm', input: 10, output: 1 }));
    emit(subEnd('c1', 'deleg_b', 'failed'), subEnd('c2', 'deleg_b'));
    // Only the batch result comes; Hermes says no unit is left.
    emit(...delivery('BATCH RESULT', { model: 'm', input: 30, output: 3, active_subagents: 0 }));
    const events = await run.ended;
    expect(events.at(-1)).toMatchObject({ type: 'run.completed' });
    expect(text(events).endsWith('BATCH RESULT')).toBe(true);
  });

  it("Stop while a turn that is not the run's is running still stops the waiting run", async () => {
    const { gateway, emit, calls } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: 'go' });
    await tick();
    emit(...dispatch('deleg_1'), subStart('sa', 'deleg_1'));
    emit(...interim({ model: 'm', input: 10, output: 1 }));
    emit({ type: 'message.start' }, { type: 'message.delta', payload: { text: 'loop tick…' } });
    await tick();
    await session.interrupt();
    const events = await run.ended;
    expect(events.at(-1)).toMatchObject({ type: 'run.completed', interrupted: true });
    expect(text(events)).not.toContain('loop tick');
    expect(
      calls.some((c) => c.method === 'subagent.interrupt' && c.params.subagent_id === 'sa'),
    ).toBe(true);
  });

  it("a child whose dispatch was never this run's is not billed to it", async () => {
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: 'hi' });
    await tick();
    // A queued child of an earlier, ended run reports while this run is in flight.
    emit({ type: 'message.start' }, subStart('stray', 'deleg_old'), subEnd('stray', 'deleg_old'));
    emit(
      { type: 'message.delta', payload: { text: 'hello' } },
      {
        type: 'message.complete',
        payload: { status: 'complete', usage: { model: 'm', input: 9, output: 2 } },
      },
    );
    const events = await run.ended;
    expect(events.filter((e) => e.type === 'usage').map((e) => e.modelLabel)).toEqual(['m']);
  });

  describe('with Hermes saying what each turn it started was (session.history)', () => {
    /** A gateway that keeps the opening message of the latest turn, as Hermes does. */
    function withHistory() {
      let opening: Json | null = null;
      const calls: Array<{ method: string; params: Json }> = [];
      const gateway = fakeGateway((method, params) => {
        calls.push({ method, params });
        if (method === 'session.create') return { session_id: 's', stored_session_id: 'st' };
        if (method === 'prompt.submit') {
          opening = { role: 'user', text: String(params.text ?? '') };
          return { status: 'streaming' };
        }
        if (method === 'session.history') return { count: 1, messages: opening ? [opening] : [] };
        if (method === 'subagent.interrupt') return { found: true };
        return {};
      });
      const emit = (...events: Ev[]) => {
        for (const e of events) gateway.api.event('s', e.type, e.payload ?? {});
      };
      /** A turn Hermes starts by itself, opened by `open` (what `session.history` will show). */
      const selfTurn = (open: Json, answer: string, usage: Json) => {
        opening = { role: 'user', ...open };
        emit(...delivery(answer, usage));
      };
      return { gateway, calls, emit, selfTurn };
    }
    const deliveryOf = (id: string, taskCount: number, failed = 0): Json => ({
      text: `[ASYNC DELEGATION BATCH COMPLETE — ${id}]`,
      display_kind: 'async_delegation_complete',
      display_metadata: { delegation_id: id, task_count: taskCount, failed_count: failed },
    });
    const loopTick: Json = { text: 'loop wakeup: check the inbox' };

    it('a /loop turn after the child has ended is still not the delivery: Hermes says what it was', async () => {
      const { gateway, emit, selfTurn } = withHistory();
      const session = await HermesTuiSession.open(channelOver(gateway), null);
      const run = reader(session);
      void session.send({ text: 'go' });
      await tick();
      emit(...dispatch('deleg_1'), subStart('sa', 'deleg_1'));
      emit(...interim({ model: 'm', input: 10, output: 1 }));
      emit(subEnd('sa', 'deleg_1'));
      // The poller runs a due loop tick before it drains the completion (session_notifications.py).
      selfTurn(loopTick, 'LOOP OUTPUT', { model: 'm', input: 15, output: 2 });
      await tick(60);
      expect(run.isDone()).toBe(false);
      selfTurn(deliveryOf('deleg_1', 1), 'the answer', { model: 'm', input: 25, output: 4 });
      const events = await run.ended;
      expect(text(events)).not.toContain('LOOP OUTPUT');
      expect(text(events)).toContain('the answer');
      expect(events.find((e) => e.type === 'usage' && e.modelLabel === 'm')).toMatchObject({
        inputTokens: 20,
        outputTokens: 3,
      });
    });

    it("a batch's failure notice, a loop tick, then the batch result: the run ends only on the result", async () => {
      const { gateway, emit, selfTurn } = withHistory();
      const session = await HermesTuiSession.open(channelOver(gateway), null);
      const run = reader(session);
      void session.send({ text: 'batch' });
      await tick();
      emit(...dispatch('deleg_b', 2), subStart('c1', 'deleg_b'), subStart('c2', 'deleg_b'));
      emit(...interim({ model: 'm', input: 10, output: 1 }));
      emit(subEnd('c1', 'deleg_b', 'failed'));
      selfTurn(deliveryOf('deleg_b', 1, 1), 'NOTICE', {
        model: 'm',
        input: 20,
        output: 2,
        active_subagents: 1,
      });
      await tick(60);
      selfTurn(loopTick, 'LOOP', { model: 'm', input: 25, output: 3 });
      emit(subEnd('c2', 'deleg_b'));
      await tick(60);
      expect(run.isDone()).toBe(false);
      selfTurn(deliveryOf('deleg_b', 2, 1), 'RESULT', {
        model: 'm',
        input: 35,
        output: 5,
        active_subagents: 0,
      });
      const events = await run.ended;
      expect(progress(events)).toContain('NOTICE');
      expect(text(events)).not.toContain('NOTICE');
      expect(text(events)).not.toContain('LOOP');
      expect(text(events).endsWith('RESULT')).toBe(true);
    });

    it('a notice whose siblings already finished (Hermes reports no live unit) still leaves the result owed', async () => {
      const { gateway, emit, selfTurn } = withHistory();
      const session = await HermesTuiSession.open(channelOver(gateway), null);
      const run = reader(session);
      void session.send({ text: 'batch' });
      await tick();
      emit(...dispatch('deleg_b', 2), subStart('c1', 'deleg_b'), subStart('c2', 'deleg_b'));
      emit(...interim({ model: 'm', input: 10, output: 1 }));
      emit(subEnd('c1', 'deleg_b', 'failed'), subEnd('c2', 'deleg_b'));
      selfTurn(deliveryOf('deleg_b', 1, 1), 'NOTICE', {
        model: 'm',
        input: 20,
        output: 2,
        active_subagents: 0,
      });
      await tick(60);
      expect(run.isDone()).toBe(false);
      selfTurn(deliveryOf('deleg_b', 2, 1), 'RESULT', {
        model: 'm',
        input: 30,
        output: 3,
        active_subagents: 0,
      });
      const events = await run.ended;
      expect(text(events).endsWith('RESULT')).toBe(true);
    });

    it("a delivery of another run's delegation (one that was stopped) is nobody's", async () => {
      const { gateway, emit, selfTurn } = withHistory();
      const session = await HermesTuiSession.open(channelOver(gateway), null);
      const run = reader(session);
      void session.send({ text: 'go' });
      await tick();
      emit(...dispatch('deleg_new'), subStart('n1', 'deleg_new'));
      emit(...interim({ model: 'm', input: 10, output: 1 }));
      emit(subEnd('n1', 'deleg_new'));
      selfTurn(deliveryOf('deleg_old', 1), 'OLD RESULT', { model: 'm', input: 20, output: 2 });
      await tick(60);
      expect(run.isDone()).toBe(false);
      selfTurn(deliveryOf('deleg_new', 1), 'NEW RESULT', { model: 'm', input: 30, output: 3 });
      const events = await run.ended;
      expect(text(events)).not.toContain('OLD RESULT');
      expect(text(events)).toContain('NEW RESULT');
    });
  });

  it('a turn Hermes starts while the run waits and never finishes fails the run (Codex review, 2026-11-28)', async () => {
    HermesTuiSession.deliveryCeilingMs = 80;
    const { gateway, emit } = scripted();
    const session = await HermesTuiSession.open(channelOver(gateway), null);
    const run = reader(session);
    void session.send({ text: 'go' });
    await tick();
    emit(...dispatch('deleg_1'), subStart('sa', 'deleg_1'));
    emit(...interim({ model: 'm', input: 10, output: 1 }));
    emit(subEnd('sa', 'deleg_1'));
    // The delivery turn starts, says a word, and then nothing more ever comes.
    emit({ type: 'message.start' }, { type: 'message.delta', payload: { text: 'half an ans' } });
    const events = await run.ended;
    expect(events.at(-1)).toMatchObject({ type: 'run.failed' });
    expect((events.at(-1) as { error: string }).error).toMatch(/stopped without finishing/);
    expect(text(events)).not.toContain('half an ans');
  });

  it('two hub conversations on one Hermes process keep their delegations, answers and usage apart', async () => {
    let n = 0;
    const gateway = fakeGateway((method) => {
      if (method === 'session.create') {
        n += 1;
        return { session_id: `s${n}`, stored_session_id: `st${n}` };
      }
      if (method === 'prompt.submit') return { status: 'streaming' };
      return {};
    });
    const channel = channelOver(gateway);
    const one = await HermesTuiSession.open(channel, null);
    const two = await HermesTuiSession.open(channel, null);
    const runOne = reader(one);
    const runTwo = reader(two);
    void one.send({ text: 'one' });
    void two.send({ text: 'two' });
    await tick();
    const on = (sid: string, ...events: Ev[]) => {
      for (const e of events) gateway.api.event(sid, e.type, e.payload ?? {});
    };
    // Interleaved: both delegate, deliveries come back in the opposite order.
    on('s1', ...dispatch('deleg_one'), subStart('a', 'deleg_one'));
    on('s2', ...dispatch('deleg_two'), subStart('b', 'deleg_two'));
    on('s1', ...interim({ model: 'm', input: 100, output: 1 }));
    on('s2', ...interim({ model: 'm', input: 200, output: 2 }));
    on('s2', subEnd('b', 'deleg_two'));
    on('s2', ...delivery('ANSWER TWO', { model: 'm', input: 300, output: 3 }));
    on('s1', subEnd('a', 'deleg_one'));
    on('s1', ...delivery('ANSWER ONE', { model: 'm', input: 150, output: 4 }));
    const [e1, e2] = await Promise.all([runOne.ended, runTwo.ended]);
    expect(text(e1)).toBe('ANSWER ONE');
    expect(text(e2)).toBe('ANSWER TWO');
    expect(e1.find((e) => e.type === 'usage' && e.modelLabel === 'm')).toMatchObject({
      inputTokens: 150,
    });
    expect(e2.find((e) => e.type === 'usage' && e.modelLabel === 'm')).toMatchObject({
      inputTokens: 300,
    });
  });
});

describe('the window and the prompt cache Hermes reports with a turn (decisions §57, §158)', () => {
  it('takes the cache’s cold time from v0.23.6, in milliseconds, and nothing from an older Hermes', () => {
    expect(
      contextOf({ context_used: 1_200, context_max: 200_000, cache_warm_until: 1_800_000_300.5 }),
    ).toEqual({
      usedTokens: 1_200,
      windowTokens: 200_000,
      estimated: false,
      cacheWarmUntil: 1_800_000_300_500,
    });
    // `0` is Hermes's "cold now": kept, a time long past.
    expect(contextOf({ context_used: 10, cache_warm_until: 0 })).toMatchObject({
      cacheWarmUntil: 0,
    });
    // Before v0.23.6 Hermes says nothing of the cache.
    expect(contextOf({ context_used: 10, context_max: 100 })).not.toHaveProperty('cacheWarmUntil');
    expect(contextOf({ context_used: 10, cache_warm_until: -1 })).not.toHaveProperty(
      'cacheWarmUntil',
    );
  });
});
