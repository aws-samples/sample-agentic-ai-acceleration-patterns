// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * The two test modes of the demo agent (integration steps 21 and 23): the
 * per-session id and call counter, and a stream of events on a schedule.
 */

import { EventEmitter } from 'node:events';

interface Res { status: number; headers: Record<string, string>; chunks: string[]; ended: boolean }

function load(): { createHandler: (o: unknown) => (req: unknown, res: unknown) => void } {
  // The agent's session state is module state, so each test loads a fresh copy: one microVM per session.
  let mod: { createHandler: (o: unknown) => (req: unknown, res: unknown) => void } | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require('../../src/agent-ingress/agent-runtime/demo-agent/server.js');
  });
  return mod as NonNullable<typeof mod>;
}

function invoke(handler: (req: unknown, res: unknown) => void, body: unknown): { res: Res; done: Promise<void> } {
  const req = Object.assign(new EventEmitter(), { method: 'POST', url: '/invocations', headers: {}, rawHeaders: [] });
  const res: Res = { status: 0, headers: {}, chunks: [], ended: false };
  let finish: () => void = () => undefined;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  const target = {
    writeHead(status: number, headers: Record<string, string>) { res.status = status; res.headers = headers; },
    write(chunk: string) { res.chunks.push(chunk); },
    end(chunk?: string) { if (chunk !== undefined) res.chunks.push(chunk); res.ended = true; finish(); },
    on(): void { /* the real response emits `close` when the client hangs up */ },
  };
  const spy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  try {
    handler(req, target);
    req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
  } finally {
    spy.mockRestore();
  }
  return { res, done };
}

const make = () => load().createHandler({ tools: ['reports_read'], toolGatewayUrl: 'https://gw.example/mcp', fetch: jest.fn() });

describe('the session report', () => {
  test('keeps one id for the session and counts the calls 1, 2, 3', async () => {
    const handler = make();
    const seen: Array<{ id: string; calls: number }> = [];
    for (let i = 0; i < 3; i++) {
      const { res, done } = invoke(handler, { calls: [], report: 'session' });
      await done;
      seen.push(JSON.parse(res.chunks.join('')).session);
    }
    expect(seen.map((s) => s.calls)).toEqual([1, 2, 3]);
    expect(new Set(seen.map((s) => s.id)).size).toBe(1);
    expect(seen[0].id).toMatch(/^[0-9a-f-]{36}-[0-9a-z]+$/);
  });

  test('a second session (a fresh process) has another id and starts at 1', async () => {
    const first = invoke(make(), { calls: [], report: 'session' });
    await first.done;
    const second = invoke(make(), { calls: [], report: 'session' });
    await second.done;
    const a = JSON.parse(first.res.chunks.join('')).session;
    const b = JSON.parse(second.res.chunks.join('')).session;
    expect(b.calls).toBe(1);
    expect(b.id).not.toBe(a.id);
  });

  test('without the report option the answer holds results only', async () => {
    const { res, done } = invoke(make(), { calls: [] });
    await done;
    expect(JSON.parse(res.chunks.join(''))).toEqual({ results: [] });
  });
});

describe('the stream mode', () => {
  afterEach(() => jest.useRealTimers());

  test('sends one event per interval and then ends', async () => {
    jest.useFakeTimers();
    const { res } = invoke(make(), { stream: { events: 3, intervalMs: 5000 } });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/x-ndjson');
    await jest.advanceTimersByTimeAsync(5000);
    expect(res.chunks).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(10000);
    expect(res.chunks.map((c) => JSON.parse(c).event)).toEqual([1, 2, 3]);
    expect(res.ended).toBe(true);
  });

  test.each([
    [{ events: 0, intervalMs: 10 }], [{ events: 61, intervalMs: 10 }], [{ events: 3, intervalMs: 10001 }],
    [{ events: 3 }], [{ events: 1.5, intervalMs: 1 }], [null],
  ])('refuses a stream request of %j with a 400 and sends no event', async (stream) => {
    const { res, done } = invoke(make(), { stream });
    await done;
    expect(res.status).toBe(400);
    expect(res.chunks.join('')).toContain('stream needs events');
  });
});
