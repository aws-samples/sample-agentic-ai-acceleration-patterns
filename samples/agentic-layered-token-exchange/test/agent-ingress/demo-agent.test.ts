// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { EventEmitter } from 'node:events';

// The demo agent's server is plain CommonJS JavaScript, so it is loaded with require.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createHandler } = require('../../src/agent-ingress/agent-runtime/demo-agent/server.js');

const USER = 'x-amzn-bedrock-agentcore-runtime-custom-user-token';
const AGENT = 'x-amzn-bedrock-agentcore-runtime-custom-agent-token';
const HOP1 = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJl';
const ATOK = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJhMSJ9.c2lnbmF0dXJl';

async function call(
  handler: (req: unknown, res: unknown) => void,
  method: string,
  url: string,
  headers: Record<string, string>,
  body = '',
  rawHeaders?: string[],
) {
  const req = Object.assign(new EventEmitter(), {
    method, url, headers, rawHeaders: rawHeaders ?? Object.entries(headers).flat(),
  });
  const res: { status: number; body: string; writeHead(s: number): void; end(b: string): void } = {
    status: 0, body: '', writeHead(s: number) { this.status = s; }, end() { /* replaced */ },
  };
  const done = new Promise<void>((resolve) => {
    res.end = (b: string) => { res.body = b; resolve(); };
  });
  const lines: string[] = [];
  const spy = jest.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    handler(req, res);
    if (method === 'POST') {
      req.emit('data', Buffer.from(body));
      req.emit('end');
    }
    if (url !== '/invocations' || method !== 'POST') await Promise.resolve();
    else await done;
  } finally {
    spy.mockRestore();
  }
  return { res, lines };
}

const headers = { [USER]: HOP1, [AGENT]: ATOK, 'x-amzn-bedrock-agentcore-runtime-session-id': 'sess'.padEnd(64, '0'), 'x-amzn-bedrock-agentcore-runtime-user-id': 'u' };

function make(fetchImpl: jest.Mock = jest.fn()) {
  return { fetch: fetchImpl, handler: createHandler({ tools: ['reports_read'], toolGatewayUrl: 'https://gw.example/mcp', fetch: fetchImpl }) };
}

const ok = (payload: unknown, status = 200) => jest.fn(async () => ({ ok: status < 300, status, json: async () => payload }));

describe('the demo agent', () => {
  test('calls the tool gateway with the hop-1 token as bearer and its own token in x-agent-token', async () => {
    const { handler, fetch } = make(ok({ result: { rows: 3 } }));
    const { res } = await call(handler, 'POST', '/invocations', headers, JSON.stringify({ calls: [{ tool: 'reports_read', arguments: { q: 1 } }] }));
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ results: [{ tool: 'reports_read', status: 'ok', output: { rows: 3 } }] });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://gw.example/mcp');
    expect(init.headers.authorization).toBe(`Bearer ${HOP1}`);
    expect(init.headers['x-agent-token']).toBe(ATOK);
    expect(JSON.parse(init.body)).toMatchObject({ method: 'tools/call', params: { name: 'reports_read', arguments: { q: 1 } } });
  });

  test('sends the name the gateway lists, not the declared name, when it is given one', async () => {
    const fetchImpl = ok({ result: {} });
    const handler = createHandler({
      tools: ['reports_read'],
      toolGatewayUrl: 'https://gw.example/mcp',
      fetch: fetchImpl,
      listedNames: { reports_read: 'reports-read___reports_read' },
    });
    const { res } = await call(handler, 'POST', '/invocations', headers, '{"calls":[{"tool":"reports_read"}]}');
    expect(res.status).toBe(200);
    expect(JSON.parse((fetchImpl.mock.calls[0] as unknown as [string, { body: string }])[1].body).params.name).toBe('reports-read___reports_read');
    expect(JSON.parse(res.body).results[0].tool).toBe('reports_read');
  });

  test('no calls gives an empty result list and makes no request', async () => {
    const { handler, fetch } = make();
    const { res } = await call(handler, 'POST', '/invocations', headers, '{"calls":[]}');
    expect(JSON.parse(res.body)).toEqual({ results: [] });
    expect(fetch).not.toHaveBeenCalled();
  });

  test('a refusal of the tool gateway is a refused result with a reason', async () => {
    const { handler } = make(ok({ error: { code: -32001, message: 'agent mismatch' } }));
    const { res } = await call(handler, 'POST', '/invocations', headers, '{"calls":[{"tool":"reports_read"}]}');
    expect(JSON.parse(res.body).results[0]).toEqual({ tool: 'reports_read', status: 'refused', reason: 'agent mismatch' });
  });

  test('an HTTP error and a network error are refused results', async () => {
    const a = make(ok({}, 500));
    expect(JSON.parse((await call(a.handler, 'POST', '/invocations', headers, '{"calls":[{"tool":"reports_read"}]}')).res.body).results[0].reason).toBe('tool gateway status 500');
    const b = make(jest.fn(async () => { throw new Error('down'); }));
    expect(JSON.parse((await call(b.handler, 'POST', '/invocations', headers, '{"calls":[{"tool":"reports_read"}]}')).res.body).results[0].reason).toBe('tool gateway unreachable');
  });

  test('without a token header a call is refused and nothing is sent', async () => {
    const { handler, fetch } = make();
    const { res } = await call(handler, 'POST', '/invocations', { [USER]: HOP1 }, '{"calls":[{"tool":"reports_read"}]}');
    expect(JSON.parse(res.body).results[0]).toMatchObject({ status: 'refused', reason: 'no token' });
    expect(fetch).not.toHaveBeenCalled();
  });

  test('a token header that arrived twice is not used', async () => {
    const { handler, fetch } = make();
    const raw = [USER, HOP1, USER, 'forged', AGENT, ATOK];
    const { res } = await call(handler, 'POST', '/invocations', { [USER]: `${HOP1}, forged`, [AGENT]: ATOK }, '{"calls":[{"tool":"reports_read"}]}', raw);
    expect(JSON.parse(res.body).results[0].reason).toBe('no token');
    expect(fetch).not.toHaveBeenCalled();
  });

  test.each([
    ['not JSON', 'nope'],
    ['no calls list', '{}'],
    ['too many calls', JSON.stringify({ calls: Array.from({ length: 21 }, () => ({ tool: 'reports_read' })) })],
    ['an unknown tool', '{"calls":[{"tool":"drop_tables"}]}'],
    ['a call with no tool', '{"calls":[{}]}'],
    ['arguments that are a list', '{"calls":[{"tool":"reports_read","arguments":[1]}]}'],
  ])('%s is a 400', async (_l, body) => {
    const { handler, fetch } = make();
    const { res } = await call(handler, 'POST', '/invocations', headers, body);
    expect(res.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  test('a body over 1 MB is a 400', async () => {
    const { handler } = make();
    const { res } = await call(handler, 'POST', '/invocations', headers, 'x'.repeat(1024 * 1024 + 1));
    expect(res.status).toBe(400);
  });

  test('an error while answering is a 500 with no detail', async () => {
    const { handler } = make(jest.fn(async () => ({ ok: true, status: 200, json: async () => ({ result: { big: 1n } }) })));
    const { res } = await call(handler, 'POST', '/invocations', headers, '{"calls":[{"tool":"reports_read"}]}');
    expect(res.status).toBe(500);
    expect(JSON.parse(res.body)).toEqual({ error: 'internal error' });
  });

  test('health check and unknown paths', async () => {
    const { handler } = make();
    expect((await call(handler, 'GET', '/ping', {})).res.status).toBe(200);
    expect((await call(handler, 'GET', '/other', {})).res.status).toBe(404);
  });
});

describe('the demo agent never echoes a token', () => {
  test('not in the log line, and not in the response even when a tool returns it', async () => {
    const { handler } = make(ok({ result: { leaked: HOP1, again: `x ${ATOK} y`, opaque: 'opaque-agent-value' } }));
    const opaque = { ...headers, [AGENT]: 'opaque-agent-value' };
    const { res, lines } = await call(handler, 'POST', '/invocations', opaque, '{"calls":[{"tool":"reports_read"}]}');
    for (const text of [res.body, lines.join('')]) {
      expect(text).not.toContain(HOP1);
      expect(text).not.toContain(ATOK);
      expect(text).not.toContain('opaque-agent-value');
      expect(text).not.toContain('eyJ');
    }
    expect(res.body).toContain('[redacted]');
  });

  test('the log line names headers and shapes only', async () => {
    const { handler } = make();
    const { lines } = await call(handler, 'POST', '/invocations', headers, '{"calls":[]}');
    expect(JSON.parse(lines[0])).toEqual({
      event: 'invocation',
      headers: Object.keys(headers).sort(),
      session: 'sess'.padEnd(64, '0'),
      userIdPresent: true,
      userToken: { count: 1, jwtShape: true },
      agentToken: { count: 1, jwtShape: true },
    });
  });

  test('a forged value that arrived in a second header shows as a count of two', async () => {
    const { handler } = make();
    const raw = [USER, HOP1, USER.toUpperCase(), 'forged-user-token', AGENT, ATOK];
    const { lines } = await call(handler, 'POST', '/invocations', { [USER]: `${HOP1}, forged-user-token`, [AGENT]: ATOK }, '{"calls":[]}', raw);
    expect(JSON.parse(lines[0]).userToken).toEqual({ count: 2, jwtShape: false });
  });
});
