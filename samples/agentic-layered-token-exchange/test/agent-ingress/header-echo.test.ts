// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import { EventEmitter } from 'node:events';

// The placeholder Runtime image's server is plain CommonJS JavaScript, so it is loaded with require.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { handle } = require('../../src/agent-ingress/agent-runtime/header-echo/server.js');

/** A fake request that ends at once, and a fake response that records what it is given. */
function call(method: string, url: string, headers: Record<string, string>) {
  const req = Object.assign(new EventEmitter(), { method, url, headers, resume: () => undefined });
  const res = { status: 0, body: '', writeHead(s: number) { this.status = s; }, end(b: string) { this.body = b; } };
  const lines: string[] = [];
  const spy = jest.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  });
  try {
    handle(req, res);
    req.emit('end');
  } finally {
    spy.mockRestore();
  }
  return { res, lines };
}

const TOKEN = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1MSJ9.c2lnbmF0dXJl';

describe('the header-echo placeholder', () => {
  const headers = {
    'x-amzn-bedrock-agentcore-runtime-custom-user-token': TOKEN,
    'x-amzn-bedrock-agentcore-runtime-custom-agent-token': TOKEN,
    'x-amzn-bedrock-agentcore-runtime-session-id': 'session-0000000000000000000000000000000000',
    'content-type': 'application/json',
  };

  test('logs and returns the header names and the session id', () => {
    const { res, lines } = call('POST', '/invocations', headers);
    const expected = {
      headers: Object.keys(headers).sort(),
      session: 'session-0000000000000000000000000000000000',
    };
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual(expected);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({ event: 'invocation', ...expected });
  });

  test('never writes a token value to the log or the response', () => {
    const { res, lines } = call('POST', '/invocations', headers);
    expect(res.body).not.toContain(TOKEN);
    expect(lines.join('')).not.toContain(TOKEN);
    expect(lines.join('')).not.toContain('eyJ');
  });

  test('a call with no session id reports null', () => {
    const { res } = call('POST', '/invocations', { 'content-type': 'application/json' });
    expect(JSON.parse(res.body).session).toBeNull();
  });

  test('answers the health check and refuses anything else', () => {
    expect(call('GET', '/ping', {}).res.status).toBe(200);
    expect(call('GET', '/other', {}).res.status).toBe(404);
  });
});
