// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import * as fs from 'node:fs';
import * as path from 'node:path';
import { stopOutOfBand } from './cloud';
import { AGENTCORE_ENDPOINT_NAME } from '../../src/protocol';

/** Sessions live on the pinned endpoint; a call without the qualifier hits DEFAULT and finds none (issue 152). */
describe('AgentCore calls name the pinned endpoint', () => {
  test('the out-of-band stop passes the endpoint name as qualifier', async () => {
    const send = jest.fn(async () => ({}));
    const c = { aws: { agentcore: { send } }, backendOutput: () => 'runtime-arn-placeholder' };
    await stopOutOfBand(c as never, 'agentcore', 'session-1');
    expect(send).toHaveBeenCalledTimes(1);
    const input = (send.mock.calls[0] as unknown as [{ input: Record<string, string> }])[0].input;
    expect(input.qualifier).toBe(AGENTCORE_ENDPOINT_NAME);
    expect(input.runtimeSessionId).toBe('session-1');
  });

  test.each(['src', 'test'])('no %s file builds a session call without a qualifier', (dir) => {
    const root = path.join(__dirname, '..', '..', dir);
    const files: string[] = [];
    const walk = (d: string): void => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith('.ts') && p !== __filename) files.push(p);
      }
    };
    walk(root);
    const bad: string[] = [];
    for (const f of files) {
      const text = fs.readFileSync(f, 'utf8');
      for (const m of text.matchAll(/new (StopRuntimeSession|InvokeAgentRuntime)Command\(\{([\s\S]*?)\}\)\)/g)) {
        if (!/qualifier\s*:/.test(m[2])) bad.push(`${path.relative(root, f)}: ${m[1]}Command`);
      }
    }
    expect(bad).toEqual([]);
  });
});
